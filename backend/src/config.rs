//! Central startup configuration. Secrets are read only from the environment.

mod link_previews;
pub use link_previews::{LinkPreviewConfig, LinkPreviewSettings};
pub(crate) use link_previews::{LinkPreviewHandler, ZHIHU_CHALLENGE_HOSTS};

use axum::http::HeaderValue;
use base64::Engine;
use serde::Deserialize;
use std::{net::SocketAddr, sync::Arc};

pub const DEFAULT_MAX_ATTACHMENT_FILE_SIZE_BYTES: i64 = 50 * 1024 * 1024;
pub const DEFAULT_DISCUZ_SCHEMA: &str = "discuz";

const INVALID_DISCUZ_SCHEMA_ERROR: &str = "discuz.schema must be a valid PostgreSQL identifier (1-63 ASCII letters, digits, or underscores, starting with a letter or underscore)";

pub(crate) fn validate_discuz_schema(raw: &str) -> Result<String, &'static str> {
    let bytes = raw.as_bytes();
    if bytes.is_empty() || bytes.len() > 63 {
        return Err(INVALID_DISCUZ_SCHEMA_ERROR);
    }
    if !(bytes[0].is_ascii_alphabetic() || bytes[0] == b'_') {
        return Err(INVALID_DISCUZ_SCHEMA_ERROR);
    }
    if !bytes[1..]
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'_')
    {
        return Err(INVALID_DISCUZ_SCHEMA_ERROR);
    }
    Ok(raw.to_string())
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LogFormat {
    Pretty,
    Json,
}

pub struct ServerConfig {
    pub app_addr: SocketAddr,
    pub metrics_addr: SocketAddr,
    pub cors_allowed_origins: Option<Vec<HeaderValue>>,
}

pub struct MediaConfig {
    pub bucket: String,
    pub attachment_prefix: String,
    pub base_url: Option<String>,
    pub endpoint_url: Option<String>,
    pub upload_proxy_path: Option<String>,
    pub max_attachment_file_size_bytes: i64,
}

pub struct DiscuzAvatarConfig {
    pub public_url: String,
    pub path: String,
}

pub struct AuthConfig {
    pub debug_auth_enabled: bool,
    pub jwt_signing_key: Vec<u8>,
    pub service_token_hash_key: Arc<[u8]>,
}

pub struct PushConfig {
    pub vapid_public_key: String,
    pub vapid_private_key: String,
    pub vapid_subject: String,
    pub apns: Option<ApnsConfig>,
}

pub struct ApnsConfig {
    pub key_id: String,
    pub team_id: String,
    pub private_key_path: String,
    pub topic: String,
}

pub struct AppConfig {
    pub server: ServerConfig,
    pub database_url: String,
    pub discuz_schema: String,
    pub medal_public_url: Option<url::Url>,
    pub database_pool_max_size: u32,
    pub database_slow_query_threshold_ms: u64,
    pub media: Arc<MediaConfig>,
    pub link_previews: Arc<LinkPreviewConfig>,
    pub avatars: Option<Arc<DiscuzAvatarConfig>>,
    pub auth: AuthConfig,
    pub restricted_user_group_ids: Arc<[i32]>,
    pub aws_region: Option<String>,
    pub node_id: u64,
    pub message_search_enabled: bool,
    pub message_search: Option<crate::features::messages::message_search::MessageSearchConfig>,
    pub message_sync_retention_hours: u32,
    pub list_sync_retention_days: u32,
    pub push: Option<Arc<PushConfig>>,
}

// These types deliberately contain no secret fields. Strict deserialization also
// rejects misspelled keys and attempts to put secrets in the configuration file.
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct ConfigFile {
    server: ServerSettings,
    discuz: DiscuzSettings,
    database: DatabaseSettings,
    media: MediaSettings,
    auth: AuthSettings,
    group_chat: GroupChatSettings,
    avatars: AvatarSettings,
    message_search: SearchSettings,
    message_sync: MessageSyncSettings,
    list_sync: ListSyncSettings,
    push: PushSettings,
    ids: IdSettings,
    logging: LoggingSettings,
    link_previews: LinkPreviewSettings,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ServerSettings {
    app_addr: Option<String>,
    metrics_addr: Option<String>,
    cors_allowed_origins: Option<Vec<String>>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct DiscuzSettings {
    medal_public_url: Option<String>,
    schema: Option<String>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct DatabaseSettings {
    pool_max_size: Option<toml::Value>,
    slow_query_threshold_ms: Option<u64>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct MediaSettings {
    bucket: Option<String>,
    attachment_prefix: Option<String>,
    base_url: Option<String>,
    endpoint_url: Option<String>,
    upload_proxy_path: Option<String>,
    max_attachment_file_size_bytes: Option<i64>,
    region: Option<String>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct AuthSettings {
    debug_auth_enabled: Option<bool>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct GroupChatSettings {
    write: GroupChatWriteSettings,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct GroupChatWriteSettings {
    restricted_user_group_ids: Vec<i32>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct AvatarSettings {
    public_url: Option<String>,
    path: Option<String>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct SearchSettings {
    enabled: Option<bool>,
    meili_url: Option<String>,
    index_uid: Option<String>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct MessageSyncSettings {
    retention_hours: Option<toml::Value>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ListSyncSettings {
    retention_days: Option<toml::Value>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct PushSettings {
    vapid_public_key: Option<String>,
    vapid_subject: Option<String>,
    apns: ApnsSettings,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct ApnsSettings {
    key_id: Option<String>,
    team_id: Option<String>,
    topic: Option<String>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct IdSettings {
    node_id: Option<u64>,
}
#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct LoggingSettings {
    format: Option<String>,
    filter: Option<String>,
}

impl ConfigFile {
    /// Load the optional file once, before logging and application setup.
    pub fn from_env() -> Self {
        Self::load_with(|name| match std::env::var(name) {
            Ok(value) => Some(value),
            Err(std::env::VarError::NotPresent) => None,
            Err(std::env::VarError::NotUnicode(_)) => {
                panic!("CHAHUA_CONFIG_PATH must be valid Unicode")
            }
        })
        .unwrap_or_else(|error| panic!("{error}"))
    }

    fn load_with(env: impl Fn(&str) -> Option<String>) -> Result<Self, String> {
        let Some(path) = env("CHAHUA_CONFIG_PATH") else {
            return Ok(Self::default());
        };
        let contents = match std::fs::read_to_string(path) {
            Ok(contents) => contents,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // Tracing is initialized only after loading the file's logging settings.
                eprintln!("warning: CHAHUA_CONFIG_PATH file not found; using environment variables and defaults");
                return Ok(Self::default());
            }
            Err(_) => return Err("CHAHUA_CONFIG_PATH could not be read".to_string()),
        };
        toml::from_str(&contents)
            .map_err(|_| "CHAHUA_CONFIG_PATH contains invalid or unknown configuration".to_string())
    }

    pub fn logging_from_env(&self) -> (LogFormat, String) {
        self.logging_with(|name| std::env::var(name).ok())
    }

    fn logging_with(&self, env: impl Fn(&str) -> Option<String>) -> (LogFormat, String) {
        let format = env("BACKEND_LOG_FORMAT").or_else(|| self.logging.format.clone());
        let format = match format.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            None => LogFormat::Pretty,
            Some(v) if v.eq_ignore_ascii_case("pretty") => LogFormat::Pretty,
            Some(v) if v.eq_ignore_ascii_case("json") => LogFormat::Json,
            _ => panic!("logging format must be one of: pretty, json"),
        };
        (
            format,
            env("RUST_LOG")
                .or_else(|| self.logging.filter.clone())
                .unwrap_or_else(|| "error".into()),
        )
    }
}

impl AppConfig {
    pub fn from_env(file: ConfigFile) -> Self {
        Self::resolve(
            file,
            |name| match std::env::var(name) {
                Ok(value) => Some(value),
                Err(std::env::VarError::NotUnicode(_))
                    if name == "MESSAGE_SYNC_RETENTION_HOURS" =>
                {
                    panic!("MESSAGE_SYNC_RETENTION_HOURS must be an integer from 1 to 2160")
                }
                Err(std::env::VarError::NotUnicode(_)) if name == "LIST_SYNC_RETENTION_DAYS" => {
                    panic!("LIST_SYNC_RETENTION_DAYS must be an integer from 1 to 365")
                }
                Err(_) => None,
            },
            cfg!(debug_assertions),
        )
    }

    fn resolve(file: ConfigFile, env: impl Fn(&str) -> Option<String>, debug_build: bool) -> Self {
        let ConfigFile {
            server,
            discuz,
            database,
            media,
            auth,
            group_chat,
            avatars,
            message_search,
            message_sync,
            list_sync,
            push,
            ids,
            logging: _,
            link_previews,
        } = file;
        let jwt_signing_key = decode_key(
            "JWT_SIGNING_KEY_BASE64",
            &required(env("JWT_SIGNING_KEY_BASE64"), "JWT_SIGNING_KEY_BASE64"),
        );
        let service_token_hash_key = match env("SERVICE_TOKEN_HASH_KEY_BASE64") {
            Some(raw) => decode_key("SERVICE_TOKEN_HASH_KEY_BASE64", &raw),
            None => {
                tracing::warn!(
                    "SERVICE_TOKEN_HASH_KEY_BASE64 not set; falling back to JWT signing key"
                );
                jwt_signing_key.clone()
            }
        };
        let debug_override = match env("ENABLE_DEBUG_AUTH") {
            Some(value) => match value.as_str() {
                "true" => true,
                "false" => false,
                _ => panic!("ENABLE_DEBUG_AUTH must be true or false"),
            },
            None => auth.debug_auth_enabled.unwrap_or(false),
        };
        let debug_auth_enabled = debug_build || debug_override;
        if debug_auth_enabled {
            tracing::warn!(
                "Development authentication is enabled; arbitrary UID impersonation is available"
            );
        }
        let origins = match env("CORS_ALLOWED_ORIGINS") {
            Some(raw) if raw.trim().is_empty() => None,
            Some(raw) => {
                let values: Vec<_> = raw
                    .split(',')
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .collect();
                assert!(
                    !values.is_empty(),
                    "CORS_ALLOWED_ORIGINS must contain at least one origin"
                );
                Some(values)
            }
            None => server.cors_allowed_origins,
        };
        let cors_allowed_origins = origins.and_then(|origins: Vec<String>| {
            if origins.is_empty() {
                return None;
            }
            Some(
                origins
                    .into_iter()
                    .map(|origin| {
                        let origin = origin.trim();
                        assert!(
                            !origin.is_empty() && origin != "*",
                            "CORS_ALLOWED_ORIGINS must list explicit origins"
                        );
                        HeaderValue::from_str(origin).unwrap_or_else(|_| {
                            panic!("CORS_ALLOWED_ORIGINS contains an invalid origin")
                        })
                    })
                    .collect(),
            )
        });
        let max_size = match env("ATTACHMENT_MAX_FILE_SIZE_BYTES") {
            Some(value) => value.parse::<i64>().ok(),
            None => Some(
                media
                    .max_attachment_file_size_bytes
                    .unwrap_or(DEFAULT_MAX_ATTACHMENT_FILE_SIZE_BYTES),
            ),
        }
        .filter(|n| *n > 0)
        .expect("ATTACHMENT_MAX_FILE_SIZE_BYTES must be a positive integer");
        let avatars = match (
            env("DISCUZ_AVATAR_PUBLIC_URL").or(avatars.public_url),
            env("DISCUZ_AVATAR_PATH").or(avatars.path),
        ) {
            (Some(public_url), Some(path)) => {
                Some(Arc::new(DiscuzAvatarConfig { public_url, path }))
            }
            (None, None) => None,
            _ => {
                tracing::warn!("Only one avatar setting is set; avatar resolution is disabled");
                None
            }
        };
        let enabled = match env("MESSAGE_SEARCH_ENABLED") {
            Some(value) => match value.trim().to_ascii_lowercase().as_str() {
                "true" | "1" | "yes" | "on" => true,
                "false" | "0" | "no" | "off" | "" => false,
                _ => panic!("MESSAGE_SEARCH_ENABLED must be a boolean"),
            },
            None => message_search.enabled.unwrap_or(false),
        };
        let url = nonempty(env("MEILI_URL").or(message_search.meili_url));
        let key = nonempty(env("MEILI_MASTER_KEY"));
        let search = match (url, key) {
            (Some(meili_url), Some(meili_master_key)) => Some(
                crate::features::messages::message_search::MessageSearchConfig {
                    meili_url,
                    meili_master_key,
                    index_uid: nonempty(env("MESSAGE_SEARCH_INDEX").or(message_search.index_uid))
                        .unwrap_or_else(|| {
                            crate::features::messages::message_search::DEFAULT_INDEX_UID.into()
                        }),
                },
            ),
            _ if enabled => {
                panic!("MESSAGE_SEARCH_ENABLED requires MEILI_URL and MEILI_MASTER_KEY")
            }
            _ => None,
        };
        let apns_key_id = nonempty(env("APNS_KEY_ID").or(push.apns.key_id));
        let apns_team_id = nonempty(env("APNS_TEAM_ID").or(push.apns.team_id));
        let apns_topic = nonempty(env("APNS_TOPIC").or(push.apns.topic));
        let apns_path = nonempty(env("APNS_PRIVATE_KEY_PATH"));
        let apns = match (apns_key_id, apns_team_id, apns_path, apns_topic) {
            (None, None, None, None) => None,
            (Some(key_id), Some(team_id), Some(private_key_path), Some(topic)) => Some(ApnsConfig { key_id, team_id, private_key_path, topic }),
            _ => panic!("APNS configuration requires APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY_PATH and APNS_TOPIC"),
        };
        let node_id = match env("NODE_ID") {
            Some(value) => value.parse::<u64>().ok(),
            None => Some(ids.node_id.unwrap_or(0)),
        }
        .filter(|id| *id <= 15)
        .expect("NODE_ID must be an integer from 0 to 15");
        let message_sync_retention_hours = match env("MESSAGE_SYNC_RETENTION_HOURS") {
            Some(value) => value.parse::<i64>().ok(),
            None => match message_sync.retention_hours {
                Some(value) => value.as_integer(),
                None => Some(72),
            },
        }
        .filter(|hours| (1..=2160).contains(hours))
        .unwrap_or_else(|| panic!("MESSAGE_SYNC_RETENTION_HOURS must be an integer from 1 to 2160"))
            as u32;
        let list_sync_retention_days = match env("LIST_SYNC_RETENTION_DAYS") {
            Some(value) => value.parse::<i64>().ok(),
            None => match list_sync.retention_days {
                Some(value) => value.as_integer(),
                None => Some(30),
            },
        }
        .filter(|days| (1..=365).contains(days))
        .unwrap_or_else(|| panic!("LIST_SYNC_RETENTION_DAYS must be an integer from 1 to 365"))
            as u32;
        let database_pool_max_size = match env("DATABASE_POOL_MAX_SIZE") {
            Some(value) => value.parse::<u32>().ok(),
            None => match database.pool_max_size {
                Some(value) => value.as_integer().and_then(|n| u32::try_from(n).ok()),
                None => Some(10),
            },
        }
        .filter(|size| *size > 0)
        .expect("DATABASE_POOL_MAX_SIZE must be an integer from 1 to 4294967295");
        Self {
            server: ServerConfig {
                app_addr: socket(
                    env("APP_ADDR").or(server.app_addr),
                    "APP_ADDR",
                    ([0, 0, 0, 0], 3000).into(),
                ),
                metrics_addr: socket(
                    env("METRICS_ADDR").or(server.metrics_addr),
                    "METRICS_ADDR",
                    ([0, 0, 0, 0], 3001).into(),
                ),
                cors_allowed_origins,
            },
            database_url: required(env("DATABASE_URL"), "DATABASE_URL"),
            medal_public_url: env("DISCUZ_MEDAL_PUBLIC_URL")
                .or(discuz.medal_public_url)
                .filter(|raw| !raw.trim().is_empty())
                .map(|raw| {
                    let base = format!("{}/", raw.trim().trim_end_matches('/'));
                    url::Url::parse(&base)
                        .ok()
                        .filter(|url| {
                            matches!(url.scheme(), "http" | "https")
                                && url.query().is_none()
                                && url.fragment().is_none()
                        })
                        .expect("DISCUZ_MEDAL_PUBLIC_URL must be an HTTP(S) directory URL")
                }),
            discuz_schema: validate_discuz_schema(
                discuz.schema.as_deref().unwrap_or(DEFAULT_DISCUZ_SCHEMA),
            )
            .unwrap_or_else(|error| panic!("{error}")),
            database_pool_max_size,
            database_slow_query_threshold_ms: database.slow_query_threshold_ms.unwrap_or(200),
            media: Arc::new(MediaConfig {
                bucket: required(env("S3_BUCKET_NAME").or(media.bucket), "S3_BUCKET_NAME"),
                attachment_prefix: env("ATTACHMENTS_PREFIX")
                    .or(media.attachment_prefix)
                    .unwrap_or_else(|| "attachments".into()),
                base_url: env("S3_BASE_URL").or(media.base_url),
                endpoint_url: env("S3_ENDPOINT_URL").or(media.endpoint_url),
                upload_proxy_path: env("S3_UPLOAD_PROXY_PATH").or(media.upload_proxy_path),
                max_attachment_file_size_bytes: max_size,
            }),
            link_previews: Arc::new(
                LinkPreviewConfig::from_settings(link_previews, &env)
                    .unwrap_or_else(|error| panic!("link_previews: {error}")),
            ),
            avatars,
            auth: AuthConfig {
                debug_auth_enabled,
                jwt_signing_key,
                service_token_hash_key: service_token_hash_key.into(),
            },
            restricted_user_group_ids: group_chat.write.restricted_user_group_ids.into(),
            aws_region: env("AWS_REGION")
                .or_else(|| env("AWS_DEFAULT_REGION"))
                .or(media.region),
            node_id,
            message_search_enabled: enabled,
            message_search: search,
            message_sync_retention_hours,
            list_sync_retention_days,
            push: {
                let public_key = env("VAPID_PUBLIC_KEY").or(push.vapid_public_key);
                let private_key = env("VAPID_PRIVATE_KEY");
                let subject = env("VAPID_SUBJECT").or(push.vapid_subject);
                // Offline search reindexing does not require push credentials.
                if public_key.is_none()
                    && private_key.is_none()
                    && subject.is_none()
                    && apns.is_none()
                {
                    None
                } else {
                    Some(Arc::new(PushConfig {
                        vapid_public_key: required(public_key, "VAPID_PUBLIC_KEY"),
                        vapid_private_key: required(private_key, "VAPID_PRIVATE_KEY"),
                        vapid_subject: required(subject, "VAPID_SUBJECT"),
                        apns,
                    }))
                }
            },
        }
    }
}

fn required(value: Option<String>, name: &str) -> String {
    value.unwrap_or_else(|| panic!("{name} must be set"))
}

fn nonempty(value: Option<String>) -> Option<String> {
    value.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

fn socket(value: Option<String>, name: &str, default: SocketAddr) -> SocketAddr {
    value
        .map(|v| {
            v.parse()
                .unwrap_or_else(|_| panic!("{name} must be a valid socket address"))
        })
        .unwrap_or(default)
}

fn decode_key(name: &str, raw: &str) -> Vec<u8> {
    let key = base64::engine::general_purpose::STANDARD
        .decode(raw)
        .unwrap_or_else(|_| panic!("{name} must be valid base64"));
    assert!(key.len() >= 32, "{name} must decode to at least 32 bytes");
    key
}

#[cfg(test)]
mod tests;
