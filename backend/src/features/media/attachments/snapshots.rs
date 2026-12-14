use std::collections::{HashMap, HashSet};

use diesel::prelude::*;

use crate::{
    errors::AppError, features::media::attachments::dto::AttachmentResponse,
    features::media::storage::MediaStore, models::Attachment, schema::attachments,
};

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
