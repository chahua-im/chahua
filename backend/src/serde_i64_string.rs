//! Serialize i64 as JSON string (for JS safe integer range); deserialize from string or number.

use serde::{Deserialize, Deserializer, Serialize, Serializer};

pub fn serialize<S>(value: &i64, serializer: S) -> Result<S::Ok, S::Error>
where
    S: Serializer,
{
    value.to_string().serialize(serializer)
}

/// Requires a decimal string for fields that reject JSON numbers.
pub fn deserialize_str<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    let value = String::deserialize(deserializer)?;
    value.parse().map_err(serde::de::Error::custom)
}

pub fn deserialize<'de, D>(deserializer: D) -> Result<i64, D::Error>
where
    D: Deserializer<'de>,
{
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum StringOrNumber {
        Str(String),
        Num(i64),
    }
    match StringOrNumber::deserialize(deserializer)? {
        StringOrNumber::Str(s) => s.parse().map_err(serde::de::Error::custom),
        StringOrNumber::Num(n) => Ok(n),
    }
}

pub mod opt {
    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S>(value: &Option<i64>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        match value {
            Some(v) => v.to_string().serialize(serializer),
            None => serializer.serialize_none(),
        }
    }

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<i64>, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum StringOrNumberOrNull {
            Str(String),
            Num(i64),
            Null,
        }
        let v = Option::<StringOrNumberOrNull>::deserialize(deserializer)?;
        match v {
            None => Ok(None),
            Some(StringOrNumberOrNull::Null) => Ok(None),
            Some(StringOrNumberOrNull::Str(s)) => {
                s.parse().map(Some).map_err(serde::de::Error::custom)
            }
            Some(StringOrNumberOrNull::Num(n)) => Ok(Some(n)),
        }
    }
}

pub mod vec {
    use serde::{Deserialize, Deserializer};

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Vec<i64>, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum StringOrNumber {
            Str(String),
            Num(i64),
        }

        Vec::<StringOrNumber>::deserialize(deserializer)?
            .into_iter()
            .map(|value| match value {
                StringOrNumber::Str(s) => s.parse().map_err(serde::de::Error::custom),
                StringOrNumber::Num(n) => Ok(n),
            })
            .collect()
    }
}

pub mod double_opt {
    use serde::{Deserialize, Deserializer};

    pub fn deserialize<'de, D>(deserializer: D) -> Result<Option<Option<i64>>, D::Error>
    where
        D: Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum StringOrNumberOrNull {
            Str(String),
            Num(i64),
            Null,
        }

        let v = StringOrNumberOrNull::deserialize(deserializer)?;
        match v {
            StringOrNumberOrNull::Null => Ok(Some(None)),
            StringOrNumberOrNull::Str(s) => s
                .parse()
                .map(Some)
                .map(Some)
                .map_err(serde::de::Error::custom),
            StringOrNumberOrNull::Num(n) => Ok(Some(Some(n))),
        }
    }
}

/// Wire schema shared by HTTP and RPC codecs; the marker is not a validation rule.
pub fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
    serde_json::from_value(serde_json::json!({"type": "string", "x-snowflake-id": true}))
        .expect("valid static Snowflake schema")
}

pub fn schema_opt() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
    serde_json::from_value(serde_json::json!({
        "oneOf": [{"type": "string", "x-snowflake-id": true}, {"type": "null"}],
    }))
    .expect("valid static optional Snowflake schema")
}

#[cfg(test)]
mod tests;
