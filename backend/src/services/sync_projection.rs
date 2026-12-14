use diesel::{prelude::*, sql_types::Integer};

pub(crate) fn check_projection(conn: &mut PgConnection) -> QueryResult<()> {
    // Legacy projection can swallow query errors. A failed transaction must
    // never produce a checkpoint, even when the projection returned a value.
    diesel::select(diesel::dsl::sql::<Integer>("1")).get_result::<i32>(conn)?;
    Ok(())
}

#[cfg(test)]
mod tests;
