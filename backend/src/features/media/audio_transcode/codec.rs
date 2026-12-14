use std::path::{Path, PathBuf};

use aws_sdk_s3::primitives::ByteStream;
use uuid::Uuid;

use crate::features::media::storage::MediaStore;
use crate::models::Attachment;

pub struct TranscodedAttachment {
    pub id: i64,
    pub file_name: String,
    pub kind: String,
    pub external_reference: String,
    pub size: i64,
    pub width: Option<i32>,
    pub height: Option<i32>,
}

pub fn is_canonical_attachment(attachment: &Attachment) -> bool {
    attachment.kind == "audio/ogg"
        && Path::new(&attachment.file_name)
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("ogg"))
}

/// Uploads the canonical Ogg/Opus object without deleting the original. The
/// caller must commit the replacement attachment before removing its source.
pub async fn transcode_attachment(
    media: &MediaStore,
    attachment: &Attachment,
) -> Result<TranscodedAttachment, String> {
    let source_bytes = media
        .get_object(&attachment.external_reference)
        .await
        .map_err(|err| format!("download source object: {err:?}"))?;

    let output_bytes = transcode_with_ffmpeg(&attachment.file_name, source_bytes).await?;

    let size = output_bytes.len() as i64;
    let object_id = Uuid::new_v4().to_string();
    let canonical_file_name = canonical_file_name(&attachment.file_name);
    let storage_key = media.attachment_key(&canonical_file_name, &object_id);
    media
        .put_object(&storage_key, "audio/ogg", ByteStream::from(output_bytes))
        .await
        .map_err(|err| format!("upload canonical object: {err:?}"))?;

    Ok(TranscodedAttachment {
        id: attachment.id,
        file_name: canonical_file_name,
        kind: "audio/ogg".to_string(),
        external_reference: storage_key,
        size,
        width: None,
        height: None,
    })
}

async fn transcode_with_ffmpeg(file_name: &str, source_bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    let file_name = file_name.to_string();
    tokio::task::spawn_blocking(move || {
        let ext = Path::new(&file_name)
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or("bin");
        let input_path = temp_path("chahua-audio-input", ext);
        let output_path = temp_path("chahua-audio-output", "ogg");

        std::fs::write(&input_path, &source_bytes)
            .map_err(|err| format!("write temp input: {err}"))?;

        let output = std::process::Command::new("ffmpeg")
            .arg("-y")
            .arg("-i")
            .arg(&input_path)
            .arg("-c:a")
            .arg("libopus")
            .arg("-f")
            .arg("ogg")
            .arg(&output_path)
            .output()
            .map_err(|err| format!("spawn ffmpeg: {err}"))?;

        let _ = std::fs::remove_file(&input_path);

        if !output.status.success() {
            let _ = std::fs::remove_file(&output_path);
            return Err(format!(
                "ffmpeg failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            ));
        }

        let bytes =
            std::fs::read(&output_path).map_err(|err| format!("read ffmpeg output: {err}"))?;
        let _ = std::fs::remove_file(&output_path);
        Ok(bytes)
    })
    .await
    .map_err(|err| format!("join ffmpeg task: {err}"))?
}

fn temp_path(prefix: &str, extension: &str) -> PathBuf {
    std::env::temp_dir().join(format!("{prefix}-{}.{}", Uuid::new_v4(), extension))
}

fn canonical_file_name(original_file_name: &str) -> String {
    let stem = Path::new(original_file_name)
        .file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| !stem.is_empty())
        .unwrap_or("audio");
    format!("{stem}.ogg")
}
