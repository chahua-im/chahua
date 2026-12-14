use super::*;

fn request(id: &str, time: i64, auto: bool) -> UpdateStickerPackOrderItem {
    UpdateStickerPackOrderItem {
        sticker_pack_id: id.to_owned(),
        last_used_on: time,
        is_auto_sort: Some(auto),
    }
}

#[test]
fn auto_sort_respects_limit_and_does_not_insert_missing_packs() {
    let mut current: Vec<_> = (0..=MAX_AUTO_SORT_LIMIT)
        .map(|id| StickerPackOrderItem {
            sticker_pack_id: id.to_string(),
            last_used_on: -(id as i64),
        })
        .collect();
    let accessible = (0..100).collect();
    let outside = MAX_AUTO_SORT_LIMIT.to_string();
    merge_order(
        &mut current,
        vec![
            request("0", 10, true),
            request(&outside, 99, true),
            request("99", 99, true),
        ],
        &accessible,
    );
    assert_eq!(current[0].last_used_on, 10);
    assert_eq!(
        current.last().unwrap().last_used_on,
        -(MAX_AUTO_SORT_LIMIT as i64)
    );
    assert_eq!(current.len(), MAX_AUTO_SORT_LIMIT + 1);
}

#[test]
fn manual_order_preserves_other_items_and_ignores_inaccessible_ids() {
    let mut current = vec![StickerPackOrderItem {
        sticker_pack_id: "1".to_owned(),
        last_used_on: i64::MIN,
    }];
    merge_order(
        &mut current,
        vec![
            request("2", 12, false),
            request("3", 20, false),
            request("bad", 22, false),
        ],
        &HashSet::from([1, 2]),
    );
    assert_eq!(current.len(), 2);
    assert_eq!(current[0].last_used_on, i64::MIN);
    assert_eq!(current[1].sticker_pack_id, "2");
    assert_eq!(current[1].last_used_on, 12);
}
