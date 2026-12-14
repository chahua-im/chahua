use std::sync::Arc;

use axum::extract::{Json, State};
use utoipa_axum::router::OpenApiRouter;
use utoipa_axum::routes;

use super::dto::social::{
    RelationshipPendingRequest, RelationshipQueryRequest, RelationshipQueryResponse,
    RelationshipRequestDirection, RelationshipStatus,
};
use crate::errors::AppError;
use crate::features::identity::authentication::Principal;
use crate::features::social::SocialApi;
use crate::transport::http::extractors::DbConn;

/// Report stored relationship facts for arbitrary UID pairs.
///
/// Unknown user IDs are reported with empty facts; this endpoint deliberately
/// avoids profile hydration and existence checks.
/// Empty lists return no relationships; entries equal to `uid` are ignored.
#[utoipa::path(
    post,
    path = "/relationships",
    tag = "external-social",
    request_body = RelationshipQueryRequest,
    responses((status = 200, description = "Relationship status per peer", body = RelationshipQueryResponse)),
    security(("service_token_bearer" = []))
)]
async fn post_relationships(
    principal: Principal,
    State(social): State<Arc<SocialApi>>,
    conn: DbConn,
    Json(body): Json<RelationshipQueryRequest>,
) -> Result<Json<RelationshipQueryResponse>, AppError> {
    conn.run(move |mut conn| async move {
        let relationships =
            social.query_relationships(&mut conn, principal, body.uid, body.peer_uids)?;
        Ok(Json(RelationshipQueryResponse {
            uid: body.uid,
            relationships: relationships
                .map(|(peer_uid, facts)| {
                    let is_friend = facts.friends_since.is_some();
                    let pending_request =
                        facts
                            .pending_request
                            .map(
                                |(id, uid_is_sender, created_at)| RelationshipPendingRequest {
                                    id,
                                    direction: if uid_is_sender {
                                        RelationshipRequestDirection::Outgoing
                                    } else {
                                        RelationshipRequestDirection::Incoming
                                    },
                                    created_at,
                                },
                            );

                    RelationshipStatus {
                        peer_uid,
                        is_friend,
                        friends_since: facts.friends_since,
                        dm_chat_id: facts.dm_chat_id,
                        blocking: facts.blocking,
                        blocked_by: facts.blocked_by,
                        can_dm: facts.can_dm(),
                        pending_request,
                    }
                })
                .collect(),
        }))
    })
    .await
}

pub fn router() -> OpenApiRouter<crate::AppState> {
    OpenApiRouter::new().routes(routes!(post_relationships))
}
