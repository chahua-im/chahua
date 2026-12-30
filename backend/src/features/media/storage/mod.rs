use aws_sdk_s3::presigning::PresigningConfig;
use aws_sdk_s3::primitives::ByteStream;
use axum::http::StatusCode;
use chrono::Duration;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use std::collections::BTreeMap;

use std::sync::Arc;

use crate::config::MediaConfig;
use crate::errors::AppError;

pub const PUBLIC_MEDIA_CACHE_CONTROL: &str = "public,max-age=31536000,immutable";
// Bounds the entire SDK operation, including its existing retry policy.
const PREVIEW_STORAGE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// RFC 5987 allows only `attr-char` unescaped in an extended parameter value,
/// so everything outside that set is percent-encoded.
const CONTENT_DISPOSITION_ENCODE_SET: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'!')
    .remove(b'#')
    .remove(b'$')
    .remove(b'&')
    .remove(b'+')
    .remove(b'-')
    .remove(b'.')
    .remove(b'^')
    .remove(b'_')
    .remove(b'`')
    .remove(b'|')
    .remove(b'~');

pub struct PresignedUpload {
    pub upload_url: String,
    pub upload_headers: BTreeMap<String, String>,
}

/// Object storage for user media: attachments, avatars and stickers.
///
/// Owns the S3 client together with the bucket it addresses, so callers never
/// have to thread `(client, bucket, prefix)` triples around. Cloning is two
/// refcount bumps — the AWS client is internally reference counted.
#[derive(Clone)]
pub struct MediaStore {
    client: aws_sdk_s3::Client,
    config: Arc<MediaConfig>,
}

impl MediaStore {
    pub fn new(client: aws_sdk_s3::Client, config: Arc<MediaConfig>) -> Self {
        Self { client, config }
    }

    /// Storage key for an attachment, under the configured attachment prefix.
    pub fn attachment_key(&self, filename: &str, object_id: &str) -> String {
        build_storage_key(&self.config.attachment_prefix, filename, object_id)
    }

    /// Publicly reachable URL for an already-uploaded object.
    pub fn public_url(&self, storage_key: &str) -> String {
        match self.config.base_url.as_deref() {
            Some(base_url) => format!("{}/{}", base_url, storage_key),
            None => format!(
                "https://{}.s3.amazonaws.com/{}",
                self.config.bucket, storage_key
            ),
        }
    }

    /// Presigned `PUT` URL letting a client upload directly to the bucket.
    pub async fn presign_upload(
        &self,
        storage_key: &str,
        content_type: &str,
        content_length: i64,
        content_disposition: Option<&str>,
        expires_in: Duration,
    ) -> Result<PresignedUpload, AppError> {
        let presigning_config = PresigningConfig::expires_in(
            expires_in
                .to_std()
                .map_err(|_| AppError::Internal("Invalid URL expiry"))?,
        )
        .map_err(|error| {
            tracing::error!(?error, "presigning config error");
            AppError::Internal("Failed to configure presigned URL")
        })?;

        let mut request = self
            .client
            .put_object()
            .bucket(&self.config.bucket)
            .key(storage_key)
            .content_type(content_type)
            .cache_control(PUBLIC_MEDIA_CACHE_CONTROL)
            .content_length(content_length)
            .acl(aws_sdk_s3::types::ObjectCannedAcl::PublicRead);
        if let Some(content_disposition) = content_disposition {
            request = request.content_disposition(content_disposition);
        }
        let presigned_request = request
            .presigned(presigning_config)
            .await
            .map_err(|error| {
                tracing::error!(?error, "failed to generate presigned URL");
                AppError::Internal("Failed to generate upload URL")
            })?;

        let mut upload_headers: BTreeMap<String, String> = presigned_request
            .headers()
            .filter(|(name, _)| !name.eq_ignore_ascii_case("content-length"))
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect();
        if content_disposition.is_none() {
            upload_headers.remove("content-disposition");
        }
        Ok(PresignedUpload {
            upload_url: self.browser_url(presigned_request.uri()),
            upload_headers,
        })
    }

    /// Apply download headers to this GET only. The public preview keeps its original MIME type.
    pub async fn presign_download(
        &self,
        storage_key: &str,
        filename: &str,
    ) -> Result<String, AppError> {
        let config = PresigningConfig::expires_in(std::time::Duration::from_secs(900))
            .map_err(|_| AppError::Internal("Failed to configure presigned URL"))?;
        let request = self
            .client
            .get_object()
            .bucket(&self.config.bucket)
            .key(storage_key)
            // WebKit can display a previewable type after a cross-origin redirect despite attachment.
            .response_content_type("application/octet-stream")
            .response_content_disposition(attachment_content_disposition(filename))
            .presigned(config)
            .await
            .map_err(|error| {
                tracing::error!(?error, "Failed to presign attachment download");
                AppError::Internal("Failed to generate download URL")
            })?;
        Ok(self.browser_url(request.uri()))
    }

    fn browser_url(&self, signed_uri: &str) -> String {
        match self.config.upload_proxy_path.as_deref() {
            Some(prefix) => {
                // Keep the encoded path and query intact: both participate in the signature.
                let uri: axum::http::Uri = signed_uri
                    .parse()
                    .expect("S3 presigner returns a valid HTTP URI");
                format!(
                    "{}{}",
                    prefix.trim_end_matches('/'),
                    uri.path_and_query().unwrap()
                )
            }
            None => signed_uri.to_owned(),
        }
    }

    /// Upload an object the server already holds in memory.
    pub async fn put_object(
        &self,
        storage_key: &str,
        content_type: &str,
        body: ByteStream,
    ) -> Result<(), (StatusCode, &'static str)> {
        self.put_object_with_timeout(storage_key, content_type, body, None)
            .await
    }

    pub async fn put_preview_object(
        &self,
        storage_key: &str,
        content_type: &str,
        body: ByteStream,
    ) -> Result<(), (StatusCode, &'static str)> {
        self.put_object_with_timeout(
            storage_key,
            content_type,
            body,
            Some(PREVIEW_STORAGE_TIMEOUT),
        )
        .await
    }

    async fn put_object_with_timeout(
        &self,
        storage_key: &str,
        content_type: &str,
        body: ByteStream,
        timeout: Option<std::time::Duration>,
    ) -> Result<(), (StatusCode, &'static str)> {
        let request = self
            .client
            .put_object()
            .bucket(&self.config.bucket)
            .key(storage_key)
            .content_type(content_type)
            .cache_control(PUBLIC_MEDIA_CACHE_CONTROL)
            .acl(aws_sdk_s3::types::ObjectCannedAcl::PublicRead)
            .body(body);
        let mut request = request.customize();
        if let Some(timeout) = timeout {
            request = request.config_override(self.preview_timeout_config(timeout));
        }
        request.send().await.map_err(|e| {
            tracing::error!("Failed to upload object: {:?}", e);
            (StatusCode::INTERNAL_SERVER_ERROR, "Failed to upload media")
        })?;

        Ok(())
    }

    /// Download an object in full.
    pub async fn get_object(
        &self,
        storage_key: &str,
    ) -> Result<Vec<u8>, (StatusCode, &'static str)> {
        self.download_object(storage_key, None).await
    }

    /// Bound actual bytes read, rather than trusting client-provided attachment metadata.
    pub async fn get_object_limited(
        &self,
        storage_key: &str,
        max_bytes: usize,
    ) -> Result<Vec<u8>, (StatusCode, &'static str)> {
        self.download_object(storage_key, Some(max_bytes)).await
    }

    async fn download_object(
        &self,
        storage_key: &str,
        max_bytes: Option<usize>,
    ) -> Result<Vec<u8>, (StatusCode, &'static str)> {
        let mut object = self
            .client
            .get_object()
            .bucket(&self.config.bucket)
            .key(storage_key)
            .send()
            .await
            .map_err(|e| {
                tracing::error!("Failed to download object {}: {:?}", storage_key, e);
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Failed to download media",
                )
            })?;

        let mut bytes = Vec::new();
        while let Some(chunk) = object.body.try_next().await.map_err(|e| {
            tracing::error!("Failed to read object body {}: {:?}", storage_key, e);
            (StatusCode::INTERNAL_SERVER_ERROR, "Failed to read media")
        })? {
            if max_bytes.is_some_and(|limit| chunk.len() > limit.saturating_sub(bytes.len())) {
                return Err((StatusCode::PAYLOAD_TOO_LARGE, "Media file too large"));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    }

    /// Best-effort delete, used to roll back an upload whose database write
    /// failed. A leaked object is preferable to failing the rollback path.
    pub async fn delete_object(&self, storage_key: &str) {
        self.delete_object_with_timeout(storage_key, None).await;
    }

    pub async fn delete_preview_object(&self, storage_key: &str) {
        self.delete_object_with_timeout(storage_key, Some(PREVIEW_STORAGE_TIMEOUT))
            .await;
    }

    async fn delete_object_with_timeout(
        &self,
        storage_key: &str,
        timeout: Option<std::time::Duration>,
    ) {
        let request = self
            .client
            .delete_object()
            .bucket(&self.config.bucket)
            .key(storage_key);
        let mut request = request.customize();
        if let Some(timeout) = timeout {
            request = request.config_override(self.preview_timeout_config(timeout));
        }
        if let Err(e) = request.send().await {
            tracing::error!("Failed to delete object {}: {:?}", storage_key, e);
        }
    }

    fn preview_timeout_config(&self, timeout: std::time::Duration) -> aws_sdk_s3::config::Builder {
        let mut timeouts = self
            .client
            .config()
            .timeout_config()
            .map(|config| config.to_builder())
            .unwrap_or_default();
        timeouts.set_operation_timeout(Some(timeout));
        aws_sdk_s3::config::Builder::new().timeout_config(timeouts.build())
    }
}

/// Storage key for an object under an explicit prefix. Prefer
/// [`MediaStore::attachment_key`] unless the caller owns a different prefix
/// (stickers, for instance).
pub fn build_storage_key(prefix: &str, filename: &str, object_id: &str) -> String {
    let extension = std::path::Path::new(filename)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("bin");
    format!("{}/{}.{}", prefix, object_id, extension)
}

/// Builds a safe RFC 5987 attachment disposition without trusting filename syntax.
pub fn attachment_content_disposition(filename: &str) -> String {
    let fallback: String = filename
        .chars()
        .map(|c| {
            if c.is_ascii() && !c.is_control() && c != '"' && c != '\\' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let fallback = if fallback.is_empty() {
        "attachment"
    } else {
        &fallback
    };
    format!(
        "attachment; filename=\"{fallback}\"; filename*=UTF-8''{}",
        utf8_percent_encode(filename, CONTENT_DISPOSITION_ENCODE_SET)
    )
}

#[cfg(test)]
pub fn test_media_store(base_url: &str) -> MediaStore {
    MediaStore::new(
        aws_sdk_s3::Client::from_conf(
            aws_sdk_s3::Config::builder()
                .behavior_version_latest()
                .region(aws_sdk_s3::config::Region::new("us-west-2"))
                .credentials_provider(aws_sdk_s3::config::Credentials::new(
                    "test", "test", None, None, "test",
                ))
                .build(),
        ),
        Arc::new(MediaConfig {
            bucket: "media-bucket".to_string(),
            attachment_prefix: "attachments".to_string(),
            base_url: Some(base_url.to_string()),
            endpoint_url: None,
            upload_proxy_path: None,
            max_attachment_file_size_bytes: 1,
        }),
    )
}

#[cfg(test)]
mod tests;
