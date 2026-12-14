pub mod activity;
pub mod attachments;
pub mod auth;
pub mod blocks;
pub mod chats;
pub mod connections;
mod error;
pub mod external;
pub mod extractors;
pub mod friends;
pub mod groups;
pub mod invites;
pub mod members;
pub mod messages;
pub mod metrics;
mod notification_preferences;
pub mod openapi;
pub mod pins;
pub mod push;
mod saved_messages;
mod server;
pub mod service_tokens;
mod sessions;
pub mod stickers;
pub mod threads;
pub mod users;

pub use server::router;

use crate::AppState;
use utoipa_axum::router::OpenApiRouter;

/// Registers the API routes shared by the HTTP server and OpenAPI generation.
pub fn api_router() -> OpenApiRouter<AppState> {
    OpenApiRouter::new()
        .merge(friends::presence_settings_router())
        .nest("/auth", sessions::router())
        .nest("/ws", connections::router())
        .nest("/chats", chats::router())
        .nest("/messages", messages::router())
        .nest("/threads", threads::router())
        .nest("/group", groups::router())
        .nest("/invites", invites::router())
        .nest("/push", push::router())
        .nest("/saved-messages", saved_messages::router())
        .nest("/external", external::router())
        .nest("/service-tokens", service_tokens::router())
        .nest("/stickers", stickers::router())
        .nest("/users", users::router())
        .nest("/attachments", attachments::router())
        .nest("/friends", friends::router())
        .nest("/blocks", blocks::router())
}
