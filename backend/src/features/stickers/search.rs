use std::collections::{HashMap, HashSet};

use diesel::prelude::*;
use diesel::sql_types::{Array, BigInt, Bool, Integer, Nullable, Text};
use unicode_segmentation::UnicodeSegmentation;

use super::dto::{StickerSearchItem, StickerSearchResponse, StickersSearchParams};
use super::summaries::created_sticker_summary;
use crate::errors::AppError;
use crate::features::media::storage::MediaStore;
use crate::models::{Media, Sticker};
use crate::schema::{media, stickers};

fn terms(params: &StickersSearchParams) -> Result<HashSet<String>, AppError> {
    let q = params.q.trim();
    if q.is_empty() || q.chars().count() > 255 || q.contains('\0') {
        return Err(AppError::BadRequest("Expected 1 to 255 search characters"));
    }
    if !(1..=50).contains(&params.limit) || params.offset < 0 {
        return Err(AppError::BadRequest("Invalid search pagination"));
    }
    if params.emojis.len() > 64 || params.emojis.iter().any(|s| emojis::get(s).is_none()) {
        return Err(AppError::BadRequest("Expected up to 64 individual emoji"));
    }
    let terms: HashSet<_> = q
        .graphemes(true)
        .filter(|g| emojis::get(g).is_some())
        .chain(params.emojis.iter().map(String::as_str))
        .map(|g| g.replace('\u{fe0f}', ""))
        .collect();
    if terms.len() > 64 {
        return Err(AppError::BadRequest("Too many emoji search terms"));
    }
    Ok(terms)
}

// A caption stores up to four concatenated emoji. Check grapheme boundaries in
// Rust before pagination so e.g. a profession never matches just its person.
fn matching_captions(conn: &mut PgConnection, terms: &HashSet<String>) -> QueryResult<Vec<String>> {
    if terms.is_empty() {
        return Ok(Vec::new());
    }
    // Match the GIN expression. The first scalar is present even when the
    // stored sequence uses a different presentation selector.
    let initials: HashSet<_> = terms
        .iter()
        .filter_map(|term| term.chars().next())
        .collect();
    let chars: Vec<_> = initials.into_iter().map(|ch| ch.to_string()).collect();
    let mut captions = stickers::table
        .filter(stickers::emoji.is_not_null())
        .filter(
            diesel::dsl::sql::<Bool>("string_to_array(emoji, NULL) && ")
                .bind::<Array<Text>, _>(chars),
        )
        .select(stickers::emoji.assume_not_null())
        .distinct()
        .load::<String>(conn)?;
    captions.retain(|caption| {
        caption
            .graphemes(true)
            .any(|g| terms.contains(&g.replace('\u{fe0f}', "")))
    });
    Ok(captions)
}

#[derive(QueryableByName)]
struct Hit {
    #[diesel(sql_type = BigInt)]
    id: i64,
    #[diesel(sql_type = Nullable<BigInt>)]
    pack_id: Option<i64>,
    #[diesel(sql_type = Bool)]
    favorite: bool,
}

// Diesel cannot reuse the same bind across the index predicate and relevance
// buckets. A character set alone loses order, so verify the literal substring.
// Rank narrow rows before fetching media. The conditional join also masks a
// favorite's inaccessible source pack. All three joins are unique for this user.
const SEARCH_SQL: &str = r#"
    SELECT s.id, p.id AS pack_id, f.uid IS NOT NULL AS favorite
    FROM stickers s
    LEFT JOIN user_favorite_stickers f ON f.uid = $1 AND f.sticker_id = s.id
    LEFT JOIN user_sticker_pack_subscriptions u ON u.uid = $1 AND u.pack_id = s.pack_id
    LEFT JOIN sticker_packs p ON p.id = s.pack_id AND (
        (p.visibility = 'public' AND (p.deleted_at IS NULL OR u.uid IS NOT NULL))
        OR (p.owner_uid = $1 AND p.deleted_at IS NULL)
    )
    WHERE (p.id IS NOT NULL OR f.uid IS NOT NULL)
      AND (string_to_array(lower(s.name), NULL) @> string_to_array(lower($2), NULL)
           OR s.emoji = ANY($3))
      AND (s.emoji = ANY($3) OR strpos(lower(s.name), lower($2)) > 0)
    ORDER BY CASE WHEN $4 OR lower(s.name) = lower($2) THEN 0
                  WHEN cardinality($3) = 0 OR strpos(lower(s.name), lower($2)) > 0 THEN 1
                  ELSE 2 END,
             favorite DESC, (u.uid IS NOT NULL AND p.id IS NOT NULL) DESC, s.id DESC
    LIMIT $5 OFFSET $6
"#;

fn ranked(
    conn: &mut PgConnection,
    uid: i32,
    params: &StickersSearchParams,
) -> Result<(Vec<Hit>, bool), AppError> {
    let terms = terms(params)?;
    let captions = matching_captions(conn, &terms)?;
    let q = params.q.trim();
    let mut hits = diesel::sql_query(SEARCH_SQL)
        .bind::<Integer, _>(uid)
        .bind::<Text, _>(q)
        .bind::<Array<Text>, _>(captions)
        .bind::<Bool, _>(q.graphemes(true).all(|g| emojis::get(g).is_some()))
        .bind::<BigInt, _>(params.limit + 1)
        .bind::<BigInt, _>(params.offset)
        .load::<Hit>(conn)?;
    let more = hits.len() > params.limit as usize;
    hits.truncate(params.limit as usize);
    Ok((hits, more))
}

pub(super) fn search(
    conn: &mut PgConnection,
    store: &MediaStore,
    uid: i32,
    params: StickersSearchParams,
) -> Result<StickerSearchResponse, AppError> {
    let (hits, has_more) = ranked(conn, uid, &params)?;
    if hits.is_empty() {
        return Ok(StickerSearchResponse {
            stickers: Vec::new(),
            has_more,
        });
    }
    let mut rows: HashMap<_, _> = stickers::table
        .inner_join(media::table)
        .filter(stickers::id.eq_any(hits.iter().map(|hit| hit.id)))
        .select((Sticker::as_select(), Media::as_select()))
        .load::<(Sticker, Media)>(conn)?
        .into_iter()
        .map(|(s, m)| (s.id, (s, m)))
        .collect();
    let stickers = hits
        .into_iter()
        .map(|hit| {
            let (row, media) = rows
                .remove(&hit.id)
                .ok_or(AppError::Internal("Missing search result"))?;
            let mut sticker = created_sticker_summary(store, row, media);
            sticker.is_favorited = hit.favorite;
            Ok(StickerSearchItem {
                sticker,
                pack_id: hit.pack_id,
            })
        })
        .collect::<Result<_, AppError>>()?;
    Ok(StickerSearchResponse { stickers, has_more })
}

#[cfg(test)]
mod tests {
    use super::*;
    use diesel::connection::SimpleConnection;
    use serde_json::json;

    fn query(q: &str) -> StickersSearchParams {
        serde_json::from_value(json!({"q":q})).unwrap()
    }

    #[test]
    fn defaults_and_invalid_input() {
        let default = query(" 猫 ");
        assert_eq!((default.limit, default.offset), (40, 0));
        assert!(terms(&default).unwrap().is_empty());
        for input in [
            json!({"q":"  "}),
            json!({"q":"猫".repeat(256)}),
            json!({"q":"a","emojis":["ab"]}),
            json!({"q":"a","emojis":["😂🤣"]}),
            json!({"q":"a","emojis":vec!["😂";65]}),
            json!({"q":"a","limit":0}),
            json!({"q":"a","limit":51}),
            json!({"q":"a","offset":-1}),
        ] {
            assert!(terms(&serde_json::from_value(input).unwrap()).is_err());
        }
    }

    #[test]
    fn matches_whole_emoji_and_pages_visible_stickers_by_relevance() {
        let Ok(url) = std::env::var("WETTY_TEST_DATABASE_URL") else {
            return;
        };
        let mut conn = PgConnection::establish(&url).unwrap();
        conn.batch_execute("
            CREATE TEMP TABLE sticker_packs (LIKE public.sticker_packs INCLUDING ALL);
            CREATE TEMP TABLE stickers (LIKE public.stickers INCLUDING ALL);
            CREATE TEMP TABLE user_favorite_stickers (LIKE public.user_favorite_stickers INCLUDING ALL);
            CREATE TEMP TABLE user_sticker_pack_subscriptions (LIKE public.user_sticker_pack_subscriptions INCLUDING ALL);
            INSERT INTO sticker_packs (id,owner_uid,name,visibility) VALUES
                (1,2,'猫','public'),(2,2,'b','public'),(3,2,'c','private'),
                (4,1,'d','private'),(5,2,'e','public'),(6,2,'f','public');
            UPDATE sticker_packs SET deleted_at=now() WHERE id IN (5,6);
            INSERT INTO user_sticker_pack_subscriptions (uid,pack_id) VALUES (1,2),(1,3),(1,5);
            INSERT INTO stickers(id,media_id,pack_id,name,emoji) VALUES
                (1,1,1,'猫','😂🤣'),(2,2,1,'猫','👩‍💻'),(3,3,2,'猫',NULL),
                (4,4,1,'猫猫','🤣'),(5,5,1,NULL,'😂'),(6,6,3,'猫',NULL),
                (7,7,4,'猫',NULL),(8,8,5,'猫',NULL),(9,9,6,'猫',NULL),
                (10,10,NULL,'猫',NULL),(11,11,3,'猫',NULL),(12,12,NULL,'猫',NULL),
                (13,13,1,'aB%_','❤️'),(14,14,1,NULL,'👩'),(15,15,1,'小狗狗呀',NULL),(16,16,1,'BA',NULL);
            INSERT INTO user_favorite_stickers(uid,sticker_id) VALUES (1,1),(1,11),(1,12),(2,2);
        ").unwrap();
        let mut params = query(" 猫 ");
        params.emojis = vec!["😂".to_owned(), "🤣".to_owned()];
        params.limit = 4;
        let ids = |hits: &[Hit]| hits.iter().map(|h| h.id).collect::<Vec<_>>();
        let (first, more) = ranked(&mut conn, 1, &params).unwrap();
        assert!(more);
        assert_eq!(ids(&first), [12, 11, 1, 8]);
        assert_eq!(first[1].pack_id, None);
        assert!(first[1].favorite);
        assert_eq!(first[2].pack_id, Some(1));
        params.offset = 4;
        let (next, more) = ranked(&mut conn, 1, &params).unwrap();
        assert_eq!(ids(&next), [3, 7, 2, 4]);
        assert!(more);
        params.offset = 8;
        let (last, more) = ranked(&mut conn, 1, &params).unwrap();
        assert_eq!(ids(&last), [5]);
        assert!(!more);
        for (q, expected) in [
            ("👩", vec![14]),
            ("😂", vec![1, 5]),
            ("❤", vec![13]),
            ("AB", vec![13]),
            ("狗", vec![15]),
            ("狗小", vec![]),
            ("%_", vec![13]),
        ] {
            assert_eq!(
                ids(&ranked(&mut conn, 1, &query(q)).unwrap().0),
                expected,
                "{q}"
            );
        }
    }
}
