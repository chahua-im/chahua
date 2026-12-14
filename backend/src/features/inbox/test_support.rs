use super::*;
use crate::{config::MediaConfig, metrics::Metrics};

impl InboxApi {
    pub(super) fn for_tests(metrics: &Metrics) -> Self {
        let media = MediaStore::new(
            aws_sdk_s3::Client::from_conf(
                aws_sdk_s3::Config::builder()
                    .behavior_version_latest()
                    .build(),
            ),
            Arc::new(MediaConfig {
                bucket: "test".into(),
                attachment_prefix: "attachments".into(),
                base_url: None,
                endpoint_url: None,
                upload_proxy_path: None,
                max_attachment_file_size_bytes: 1,
            }),
        );
        Self::new(
            Arc::new(UnreadService::new()),
            media,
            Arc::new(AvatarService::new(None, metrics.avatars.clone())),
            AuthorizationService::start(),
            Arc::new(ConnectionRegistry::new(metrics.ws.clone())),
            b"list-test-secret",
        )
    }
}
