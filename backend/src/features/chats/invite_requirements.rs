use std::collections::HashSet;

use diesel::prelude::*;
use diesel::sql_query;
use diesel::sql_types::{Array, BigInt, Integer, Nullable, Text};
use diesel::PgConnection;

use super::dto::invites::{InviteMedal, InviteReadAccessGroup, InviteRequirement};
use crate::features::identity::user::quoted_discuz_schema;

#[derive(Default, QueryableByName)]
struct ForumFacts {
    #[diesel(sql_type = Nullable<Integer>)]
    readaccess: Option<i32>,
    #[diesel(sql_type = Nullable<Text>)]
    medals: Option<String>,
}

// The forum schema is connection-specific. Independent scalar subqueries keep a
// missing group or profile from hiding a match on the other side of an OR.
fn forum_facts(
    conn: &mut PgConnection,
    uid: i32,
    rule: &InviteRequirement,
) -> QueryResult<ForumFacts> {
    let conditions = rule.conditions();
    let access = conditions
        .iter()
        .any(|r| matches!(r, InviteRequirement::MinimumReadAccess { .. }));
    let medals = conditions
        .iter()
        .any(|r| matches!(r, InviteRequirement::Medals { .. }));
    if !access && !medals {
        return Ok(ForumFacts::default());
    }
    let schema = quoted_discuz_schema(conn);
    let access_query = if access {
        format!("(SELECT f.readaccess FROM {schema}.common_member m
                  JOIN {schema}.common_usergroup_field f ON f.groupid = m.groupid WHERE m.uid = $1)")
    } else {
        "NULL::integer".into()
    };
    let medals_query = if medals {
        format!("(SELECT medals FROM {schema}.common_member_field_forum WHERE uid = $1)")
    } else {
        "NULL::text".into()
    };
    sql_query(format!(
        "SELECT {access_query} AS readaccess, {medals_query} AS medals"
    ))
    .bind::<Integer, _>(uid)
    .get_result(conn)
}

pub(super) fn qualifies(
    conn: &mut PgConnection,
    uid: i32,
    rule: &InviteRequirement,
) -> QueryResult<bool> {
    let membership = rule
        .membership_chat()
        .map(|chat_id| super::db::is_member(conn, chat_id, uid))
        .transpose()?
        .unwrap_or(false);
    let facts = forum_facts(conn, uid, rule)?;
    Ok(evaluate(
        rule,
        membership,
        &facts,
        chrono::Utc::now().timestamp(),
    ))
}

fn evaluate(rule: &InviteRequirement, membership: bool, facts: &ForumFacts, now: i64) -> bool {
    use InviteRequirement::*;
    let qualifies = |child: &InviteRequirement| evaluate(child, membership, facts, now);
    match rule {
        AllOf { rules } => rules.iter().all(qualifies),
        AnyOf { rules } => rules.iter().any(qualifies),
        ChatMembership { .. } => membership,
        MinimumReadAccess { minimum } => facts.readaccess.is_some_and(|access| access >= *minimum),
        // Availability controls new invitations. Existing rules use ownership and expiry.
        Medals { medal_ids } => facts
            .medals
            .as_deref()
            .is_some_and(|owned| matches_medals(owned, medal_ids, now)),
    }
}

fn matches_medals(medals: &str, required: &[i32], now: i64) -> bool {
    // Discuz stores permanent medals as IDs and timed medals as ID|UnixSeconds.
    let owned: HashSet<i32> = medals
        .split('\t')
        .filter_map(|entry| {
            let (id, expiry) = entry.split_once('|').unwrap_or((entry, ""));
            let id: i32 = id.parse().ok()?;
            let expiry: i64 = if expiry.is_empty() {
                0
            } else {
                expiry.parse().ok()?
            };
            (id > 0 && (expiry == 0 || expiry > now)).then_some(id)
        })
        .collect();
    required.iter().any(|id| owned.contains(id))
}

pub(super) fn read_access_groups(
    conn: &mut PgConnection,
) -> QueryResult<Vec<InviteReadAccessGroup>> {
    let schema = quoted_discuz_schema(conn);
    sql_query(format!(
        "SELECT g.groupid AS id, g.grouptitle AS name, f.readaccess AS read_access,
                uge.chat_group_color, uge.chat_group_color_dark
         FROM {schema}.common_usergroup g
         JOIN {schema}.common_usergroup_field f USING (groupid)
         LEFT JOIN usergroup_extra uge ON uge.groupid = g.groupid
         ORDER BY f.readaccess, g.groupid"
    ))
    .load(conn)
}

pub(super) fn medal_catalog(conn: &mut PgConnection) -> QueryResult<Vec<InviteMedal>> {
    let schema = quoted_discuz_schema(conn);
    sql_query(format!(
        "SELECT medalid AS id, name FROM {schema}.forum_medal
         WHERE available = 1 AND medalid > 0 ORDER BY displayorder, medalid"
    ))
    .load(conn)
}

pub(super) fn medals_available(conn: &mut PgConnection, ids: &[i32]) -> QueryResult<bool> {
    #[derive(QueryableByName)]
    struct Row {
        #[diesel(sql_type = BigInt)]
        count: i64,
    }

    let schema = quoted_discuz_schema(conn);
    sql_query(format!(
        "SELECT count(*) FROM {schema}.forum_medal WHERE available = 1 AND medalid = ANY($1)"
    ))
    .bind::<Array<Integer>, _>(ids)
    .get_result::<Row>(conn)
    .map(|row| row.count as usize == ids.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn matches_only_exact_active_medal_ids() {
        let medals = "\t14\t17|101\t18|100\t19|0\t20|\t21|oops\t22|-1\t23|200|200\t";
        for id in [14, 17, 19, 20] {
            assert!(matches_medals(medals, &[id], 100));
        }
        assert!(matches_medals(medals, &[4, 17], 100));
        assert!(!matches_medals(medals, &[4, 18, 21, 22, 23], 100));
    }
}
