use std::sync::Arc;

use serde::Deserialize;
use url::Url;

use super::nonempty;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SiteDefaults {
    public_url: String,
    profile_path: String,
    medal_path: String,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct DiscuzSettings {
    pub(super) schema: Option<String>,
    public_url: Option<String>,
    profile_path: Option<String>,
    medal_path: Option<String>,
    avatar_url_path: Option<String>,
    avatar_dir: Option<String>,
}

#[derive(Clone)]
pub struct DiscuzUrls {
    pub space: String,
    pub medals: Url,
}

pub struct DiscuzAvatarConfig {
    pub public_url: String,
    pub path: String,
}

impl DiscuzSettings {
    pub(super) fn resolve(
        self,
        env: impl Fn(&str) -> Option<String>,
    ) -> (DiscuzUrls, Option<Arc<DiscuzAvatarConfig>>) {
        let defaults: SiteDefaults =
            toml::from_str(include_str!("discuz.toml")).expect("invalid built-in Discuz defaults");
        let raw = self.public_url.unwrap_or(defaults.public_url);
        let root = Url::parse(&format!("{}/", raw.trim().trim_end_matches('/')))
            .ok()
            .filter(|url| {
                matches!(url.scheme(), "http" | "https")
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.query().is_none()
                    && url.fragment().is_none()
            })
            .expect("discuz.public_url must be an HTTP(S) site URL without credentials, query or fragment");

        let directory = |name: &str, path: String| {
            let path = path.trim().trim_end_matches('/');
            assert!(
                !path.contains([':', '?', '#', '\\'])
                    && !path.split('/').any(|part| matches!(part, "" | "." | "..")),
                "discuz.{name} must be a relative directory path"
            );
            let url = root
                .join(&format!("{path}/"))
                .expect("invalid Discuz directory");
            assert!(
                url.as_str().starts_with(root.as_str()),
                "discuz.{name} must remain under the site URL"
            );
            url
        };
        let urls = DiscuzUrls {
            space: directory(
                "profile_path",
                self.profile_path.unwrap_or(defaults.profile_path),
            )
            .into(),
            medals: directory("medal_path", self.medal_path.unwrap_or(defaults.medal_path)),
        };

        // The environment can point at a CDN or a path served by the PWA itself.
        let avatar_url = env("DISCUZ_AVATAR_PUBLIC_URL").or_else(|| {
            self.avatar_url_path
                .map(|path| directory("avatar_url_path", path).into())
        });
        let avatars = match (
            nonempty(avatar_url),
            nonempty(env("DISCUZ_AVATAR_PATH").or(self.avatar_dir)),
        ) {
            (Some(public_url), Some(path)) => Some(Arc::new(DiscuzAvatarConfig {
                public_url: public_url.trim_end_matches('/').to_owned(),
                path,
            })),
            (None, None) => None,
            _ => {
                tracing::warn!("Only one avatar setting is set; avatar resolution is disabled");
                None
            }
        };
        (urls, avatars)
    }
}
