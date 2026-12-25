use crate::features::chats::dto::groups::{GroupSearchMode, GroupSelectorScope};
use crate::features::inbox::dto::conversations::ConversationView;
use crate::features::media::attachments::dto::{AttachmentState, ChatAttachmentKindFilter};
use crate::features::messages::dto::threads::ThreadOrder;
use crate::features::{
    identity::user::UserSearchMode, messages::message_search::MessageSearchSort,
};
use crate::transport::snowflake::apply_snowflake_markers;
use crate::{
    features::{
        inbox::dto::{
            chats::ChatArchiveStateChangedPayload, read_receipts::ReadReceiptChangedPayload,
        },
        messages::dto::{
            pins::PinUpdatePayload,
            threads::{ThreadMembershipChangedPayload, ThreadUpdatePayload},
            ReactionUpdatePayload,
        },
        presence::dto::{
            GroupPresenceResponse, PresenceSnapshotPayload, PresenceUpdatePayload,
            UserPresenceResponse,
        },
        social::dto::friends::{
            FriendRequestReceivedPayload, FriendRequestResolvedPayload, FriendshipRemovedPayload,
        },
    },
    services::events::ServerWsMessage,
};
use utoipa::openapi::security::{Http, HttpAuthScheme, SecurityScheme};
use utoipa::OpenApi;

#[derive(OpenApi)]
#[openapi(
    info(
        title = "Wetty Chat API",
        version = "0.1.0",
        description = "Real-time chat application backend API supporting groups, messaging, threads, stickers, invites, and push notifications.",
        license(name = "GPL-3.0", url = "https://www.gnu.org/licenses/gpl-3.0.html"),
    ),
    components(
        schemas(
            crate::features::social::dto::friends::PrivacyExceptionKind,
            ChatAttachmentKindFilter,
            AttachmentState,
            ConversationView,
            MessageSearchSort,
            crate::features::stickers::dto::StickerPackSort,
            GroupSearchMode,
            GroupSelectorScope,
            UserSearchMode,
            ThreadOrder,
            ServerWsMessage,
            crate::features::chats::dto::speaking::SpeakingRestrictedResponse,
            ReactionUpdatePayload,
            PresenceUpdatePayload,
            PresenceSnapshotPayload,
            UserPresenceResponse,
            GroupPresenceResponse,
            ThreadUpdatePayload,
            ThreadMembershipChangedPayload,
            ChatArchiveStateChangedPayload,
            ReadReceiptChangedPayload,
            PinUpdatePayload,
            crate::features::messages::dto::pins::PinOrderPayload,
            FriendRequestReceivedPayload,
            FriendRequestResolvedPayload,
            FriendshipRemovedPayload,
        )
    ),
    modifiers(&SecurityAddon),
)]
pub struct ApiDoc;

struct SecurityAddon;

impl utoipa::Modify for SecurityAddon {
    fn modify(&self, openapi: &mut utoipa::openapi::OpenApi) {
        let components = openapi.components.get_or_insert_with(Default::default);
        components.add_security_scheme(
            "bearer_jwt",
            SecurityScheme::Http(Http::new(HttpAuthScheme::Bearer)),
        );
        components.add_security_scheme(
            "service_token_bearer",
            SecurityScheme::Http(Http::new(HttpAuthScheme::Bearer)),
        );
    }
}

/// Returns the complete HTTP OpenAPI document without initializing runtime
/// configuration or application services.
pub fn document() -> utoipa::openapi::OpenApi {
    from_routes(super::api_router().into_openapi())
}

/// Add security and shared components to the schema from the mounted routes.
pub fn from_routes(routes: utoipa::openapi::OpenApi) -> utoipa::openapi::OpenApi {
    let mut document = ApiDoc::openapi();
    document.merge(routes);
    apply_snowflake_markers(&mut document);
    document
}

#[cfg(test)]
mod tests;
