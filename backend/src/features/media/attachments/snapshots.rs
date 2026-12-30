use std::collections::{HashMap, HashSet};

use diesel::prelude::*;

use crate::{
    errors::AppError,
    features::media::attachments::dto::{AttachmentResponse, AttachmentSnapshot},
    features::media::storage::MediaStore,
    models::Attachment,
    schema::attachments,
};

impl AttachmentSnapshot {
    // The same file may be used in several snapshots with different masks.
    pub(in crate::features) fn resolve(
        &self,
        rows: &HashMap<i64, AttachmentResponse>,
    ) -> Option<AttachmentResponse> {
        Some(AttachmentResponse {
            spoilered: self.spoilered,
            ..rows.get(&self.id)?.clone()
        })
    }
}

/// Resolves all distinct attachment IDs for a snapshot, including deleted rows.
pub(in crate::features) fn load_attachment_responses(
    conn: &mut PgConnection,
    media: &MediaStore,
    ids: impl IntoIterator<Item = i64>,
) -> Result<HashMap<i64, AttachmentResponse>, AppError> {
    let ids: HashSet<_> = ids.into_iter().collect();
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = attachments::table
        .filter(attachments::id.eq_any(ids))
        .select(Attachment::as_select())
        .load::<Attachment>(conn)?;
    Ok(rows
        .into_iter()
        .map(|row| {
            (
                row.id,
                AttachmentResponse {
                    id: row.id,
                    spoilered: false,
                    url: media.public_url(&row.external_reference),
                    state: row.deleted_at.is_some().into(),
                    kind: row.kind,
                    size: row.size,
                    file_name: row.file_name,
                    width: row.width,
                    height: row.height,
                },
            )
        })
        .collect())
}
