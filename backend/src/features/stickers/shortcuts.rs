use std::{cmp::Reverse, collections::HashMap, sync::Arc, time::Duration};

use diesel::prelude::*;
use tokio::{sync::RwLock, time::Instant};
use unicode_segmentation::UnicodeSegmentation;

use super::dto::StickerSearchShortcutsResponse;
use crate::{
    errors::AppError,
    models::StickerPackVisibility,
    schema::{sticker_packs, stickers},
    state::DbPool,
};

const REFRESH: Duration = Duration::from_secs(24 * 60 * 60);
const RETRY: Duration = Duration::from_secs(5 * 60);

#[derive(Default)]
struct Snapshot {
    emojis: Vec<String>,
    refresh_at: Option<Instant>,
}

#[derive(Default)]
pub(super) struct Shortcuts(Arc<RwLock<Snapshot>>);

impl Shortcuts {
    pub fn start(&self, pool: DbPool) {
        let cache = self.0.clone();
        tokio::spawn(async move {
            loop {
                let db = pool.clone();
                let result = tokio::task::spawn_blocking(move || {
                    let mut conn = db.get()?;
                    load(&mut conn)
                })
                .await;
                let mut snapshot = cache.write().await;
                let delay = match result {
                    Ok(Ok(emojis)) => {
                        snapshot.emojis = emojis;
                        REFRESH
                    }
                    error => {
                        tracing::warn!(?error, "Failed to refresh sticker search shortcuts");
                        RETRY
                    }
                };
                snapshot.refresh_at = Some(Instant::now() + delay);
                drop(snapshot);
                tokio::time::sleep(delay).await;
            }
        });
    }

    pub async fn read(&self) -> StickerSearchShortcutsResponse {
        let snapshot = self.0.read().await;
        let remaining = snapshot.refresh_at.map_or(Duration::ZERO, |at| {
            at.saturating_duration_since(Instant::now())
        });
        StickerSearchShortcutsResponse {
            emojis: snapshot.emojis.clone(),
            max_age_seconds: (remaining.as_secs() as u32).max(1),
        }
    }
}

fn load(conn: &mut PgConnection) -> Result<Vec<String>, AppError> {
    let captions = stickers::table
        .inner_join(sticker_packs::table)
        .filter(sticker_packs::visibility.eq(StickerPackVisibility::Public))
        .filter(sticker_packs::deleted_at.is_null())
        .filter(stickers::emoji.is_not_null())
        .group_by(stickers::emoji)
        .select((stickers::emoji.assume_not_null(), diesel::dsl::count_star()))
        .load::<(String, i64)>(conn)?;
    Ok(rank(captions))
}

fn rank(captions: Vec<(String, i64)>) -> Vec<String> {
    let mut counts = HashMap::new();
    for (caption, count) in captions {
        // Each sticker contributes once per whole emoji, including presentation variants.
        let mut seen = Vec::new();
        for emoji in caption.graphemes(true).filter_map(emojis::get) {
            let key = emoji.as_str();
            if !seen.contains(&key) {
                seen.push(key);
                *counts.entry(key).or_insert(0_i64) += count;
            }
        }
    }
    let mut ranked: Vec<_> = counts.into_iter().collect();
    ranked.sort_unstable_by_key(|&(emoji, count)| (Reverse(count), emoji));
    ranked
        .into_iter()
        .take(50)
        .map(|(emoji, _)| emoji.to_owned())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use diesel::connection::SimpleConnection;

    #[test]
    fn ranks_by_distinct_sticker_count_and_breaks_ties_consistently() {
        assert_eq!(
            rank(vec![
                ("❤❤️👩‍💻".into(), 2),
                ("❤️".into(), 1),
                ("😂😂".into(), 4),
                ("🍵".into(), 2),
            ]),
            ["😂", "❤️", "🍵", "👩‍💻"]
        );
        let captions = emojis::iter()
            .take(51)
            .enumerate()
            .map(|(i, emoji)| (emoji.as_str().to_owned(), i as i64 + 1))
            .collect();
        let result = rank(captions);
        assert_eq!(result.len(), 50);
        assert!(!result.contains(&emojis::iter().next().unwrap().as_str().to_owned()));
    }

    #[test]
    fn counts_only_stickers_in_live_public_packs() {
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.batch_execute(
            "
            CREATE TEMP TABLE sticker_packs (LIKE public.sticker_packs INCLUDING ALL);
            CREATE TEMP TABLE stickers (LIKE public.stickers INCLUDING ALL);
            INSERT INTO sticker_packs (id,owner_uid,name,visibility) VALUES
                (1,1,'a','public'),(2,1,'b','private'),(3,1,'c','public');
            UPDATE sticker_packs SET deleted_at=now() WHERE id=3;
            INSERT INTO stickers(id,media_id,pack_id,emoji) VALUES
                (1,1,1,'😂🍵'),(2,2,1,'😂'),(3,3,1,NULL),(4,4,2,'🐶'),
                (5,5,3,'🫖'),(6,6,NULL,'🎈');
        ",
        )
        .unwrap();
        assert_eq!(load(&mut conn).unwrap(), ["😂", "🍵"]);
    }

    #[tokio::test(start_paused = true)]
    async fn clients_share_the_remaining_daily_lifetime() {
        let cache = Shortcuts::default();
        *cache.0.write().await = Snapshot {
            emojis: vec!["🍵".into()],
            refresh_at: Some(Instant::now() + REFRESH),
        };
        assert_eq!(cache.read().await.max_age_seconds, 86400);
        tokio::time::advance(Duration::from_secs(86390)).await;
        assert_eq!(cache.read().await.max_age_seconds, 10);
        tokio::time::advance(Duration::from_secs(11)).await;
        assert_eq!(cache.read().await.emojis, ["🍵"]);
        assert_eq!(cache.read().await.max_age_seconds, 1);
    }
}
