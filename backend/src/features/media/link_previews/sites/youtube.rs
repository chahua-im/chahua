//! YouTube watch pages can exceed the HTML limit. Request the video's metadata
//! directly via https://www.youtube.com/oembed, without forwarding share parameters.
use serde::Deserialize;
use url::Url;

use super::super::{fetch::FetchedLinkPreview, metadata::normalize, validate_url};

// The caller has matched the configured YouTube hosts.
pub(crate) fn oembed_url(page: &Url) -> Option<Url> {
    let path = page.path().strip_prefix('/')?.trim_end_matches('/');
    let id = if page.host_str() == Some("youtu.be") {
        path.into()
    } else if path == "watch" {
        page.query_pairs().find(|(key, _)| key == "v")?.1
    } else {
        let (kind, id) = path.split_once('/')?;
        if !matches!(kind, "shorts" | "live" | "embed" | "v") {
            return None;
        }
        id.into()
    };
    if id.len() != 11
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
    {
        return None;
    }
    let mut endpoint = Url::parse("https://www.youtube.com/oembed").expect("static YouTube URL");
    endpoint
        .query_pairs_mut()
        .append_pair("url", &format!("https://www.youtube.com/watch?v={id}"))
        .append_pair("format", "json");
    Some(endpoint)
}

#[derive(Deserialize)]
struct Video {
    title: String,
    author_name: Option<String>,
    thumbnail_url: Option<String>,
}

pub(crate) fn extract_preview(bytes: &[u8]) -> Option<FetchedLinkPreview> {
    let video: Video = serde_json::from_slice(bytes).ok()?;
    Some(FetchedLinkPreview {
        title: normalize(&video.title)?,
        description: video.author_name.as_deref().and_then(normalize),
        image_url: video.thumbnail_url.as_deref().and_then(validate_url),
    })
}
