/// Clamp an optional user-supplied limit to `[1, max]`, defaulting to `max`.
pub fn validate_limit(limit: Option<i64>, max: i64) -> i64 {
    limit.map(|l| l.min(max)).unwrap_or(max).max(1)
}

#[cfg(test)]
mod tests;
