//! Reads the credential a request carries: an ingest key or a connector secret.
use axum::http::header::AUTHORIZATION;
use axum::http::HeaderMap;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::Deserialize;

use crate::admission::ApiError;
use crate::{is_sentinel_token, AppState, ResolvedIngestKey};

/// Extracts and resolves the ingest key from HTTP headers without source policy
/// checks. `Ok(None)` is the sentinel token.
pub(crate) async fn resolve_ingest_key_from_headers(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<Option<ResolvedIngestKey>, ApiError> {
    let ingest_key = extract_ingest_key(headers)
        .ok_or_else(|| ApiError::unauthorized(missing_ingest_key_message(headers, false)))?;
    if is_sentinel_token(&ingest_key) {
        return Ok(None);
    }
    state
        .resolver
        .resolve_ingest_key(&ingest_key)
        .await
        .map_err(|_| ApiError::service_unavailable("Ingest authentication unavailable"))?
        .ok_or_else(|| ApiError::unauthorized(state.config.invalid_key_message))
        .map(Some)
}

#[derive(Deserialize)]
pub(crate) struct LogpushQuery {
    pub(crate) secret: Option<String>,
}

/// Longer than any connector secret Maple issues. Longer values are rejected
/// before hashing, lookup, or negative caching.
pub(crate) const MAX_CONNECTOR_SECRET_LEN: usize = 256;

pub(crate) fn is_connector_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

/// Longer than any key Maple issues. A longer value is not a key, and is
/// refused here so it is never hashed, looked up or held in the unknown-key cache.
pub(crate) const MAX_INGEST_KEY_LEN: usize = 256;

pub(crate) fn extract_ingest_key(headers: &HeaderMap) -> Option<String> {
    if let Some(value) = headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
    {
        if value.len() > 7 && value[..7].eq_ignore_ascii_case("Bearer ") {
            let token = value[7..].trim();
            if !token.is_empty() {
                return (token.len() <= MAX_INGEST_KEY_LEN).then(|| token.to_owned());
            }
        }
    }

    headers
        .get("x-maple-ingest-key")
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= MAX_INGEST_KEY_LEN)
        .map(str::to_owned)
}

pub(crate) fn missing_ingest_key_message(headers: &HeaderMap, allows_basic_auth: bool) -> &'static str {
    if headers.contains_key(AUTHORIZATION) {
        if allows_basic_auth {
            "Missing ingest key: Authorization header must use 'Bearer <key>' or 'Basic' with the key as password (or pass 'x-maple-ingest-key: <key>')."
        } else {
            "Missing ingest key: Authorization header must use 'Bearer <key>' (or pass 'x-maple-ingest-key: <key>')."
        }
    } else if allows_basic_auth {
        "Missing ingest key: pass 'x-maple-ingest-key: <key>', 'Authorization: Bearer <key>', or 'Authorization: Basic' with the key as password."
    } else {
        "Missing ingest key: pass 'x-maple-ingest-key: <key>' or 'Authorization: Bearer <key>'."
    }
}

/// A basic-auth header this long is not a username and an ingest key.
const MAX_BASIC_AUTH_LEN: usize = 1024;

/// The ingest key of a Prometheus remote write: a bearer token or the
/// `x-maple-ingest-key` header like OTLP, or the basic-auth password, for a
/// `remote_write` configured with `basic_auth`. The username is ignored.
pub(crate) fn extract_prometheus_ingest_key(headers: &HeaderMap) -> Option<String> {
    if let Some(key) = extract_ingest_key(headers) {
        return Some(key);
    }
    let value = headers.get(AUTHORIZATION)?.to_str().ok()?;
    if value.len() > MAX_BASIC_AUTH_LEN || !value.get(..6)?.eq_ignore_ascii_case("Basic ") {
        return None;
    }
    let decoded = STANDARD.decode(value[6..].trim()).ok()?;
    let (_username, password) = std::str::from_utf8(&decoded).ok()?.split_once(':')?;
    let password = password.trim();
    (!password.is_empty() && password.len() <= MAX_INGEST_KEY_LEN).then(|| password.to_owned())
}
