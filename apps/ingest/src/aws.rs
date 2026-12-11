//! SigV4 signing, ECS credentials, and the handful of S3 verbs this binary
//! issues.
//!
//! Deliberately not `aws-sdk-s3`. The gateway needs PUT/GET/LIST/DELETE against
//! one bucket, plus the conditional PUT that makes orphan claiming safe; that is
//! a few hundred lines on top of the `hmac`/`sha2`/`chrono`/`reqwest` crates
//! already linked for ingest-key hashing, against the whole smithy stack and its
//! compile time in a binary whose image size is a deploy-latency cost.
//!
//! Two callers: `r2.rs` (replay chunks, static keys, Cloudflare R2) and
//! `wal_store.rs` (WAL segments, task-role credentials, AWS S3).

use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use crate::telemetry::HttpClient;

type HmacSha256 = Hmac<Sha256>;

const ALGORITHM: &str = "AWS4-HMAC-SHA256";

/// Credentials for one signed request. `session_token` is present for the
/// temporary credentials an ECS task role hands out and absent for static keys.
#[derive(Clone)]
pub struct Credentials {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
}

/// Hand-written so the secret is not one `{:?}` away from a log line.
impl std::fmt::Debug for Credentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Credentials")
            .field("access_key_id", &self.access_key_id)
            .field("session_token", &self.session_token.is_some())
            .finish_non_exhaustive()
    }
}

/// Where a request's credentials come from.
///
/// `Static` is a pair of long-lived keys from the environment. `Container`
/// fetches from the ECS agent's credentials endpoint and refreshes before the
/// credentials expire — which is what lets the task carry an IAM role instead of
/// a secret.
pub enum CredentialsProvider {
    Static(Credentials),
    Container {
        client: HttpClient,
        url: String,
        authorization: Option<String>,
        cached: Mutex<Option<CachedCredentials>>,
    },
}

/// Hand-written so `Container.authorization` is not one `{:?}` away from a log line.
impl std::fmt::Debug for CredentialsProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Static(credentials) => f.debug_tuple("Static").field(credentials).finish(),
            Self::Container {
                client,
                url,
                authorization,
                cached,
            } => f
                .debug_struct("Container")
                .field("client", client)
                .field("url", url)
                .field(
                    "authorization",
                    &authorization.as_ref().map(|_| "[REDACTED]"),
                )
                .field("cached", cached)
                .finish(),
        }
    }
}

pub struct CachedCredentials {
    credentials: Credentials,
    /// Refresh once this passes, rather than at expiry: a request signed with
    /// credentials that expire mid-flight is a 403 with nothing to retry.
    refresh_after: Instant,
}

impl std::fmt::Debug for CachedCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CachedCredentials").finish_non_exhaustive()
    }
}

#[derive(Deserialize)]
struct ContainerCredentialsResponse {
    #[serde(rename = "AccessKeyId")]
    access_key_id: String,
    #[serde(rename = "SecretAccessKey")]
    secret_access_key: String,
    #[serde(rename = "Token")]
    token: Option<String>,
    #[serde(rename = "Expiration")]
    expiration: Option<String>,
}

/// Refresh this far before the credentials actually expire.
const CREDENTIAL_REFRESH_MARGIN: Duration = Duration::from_secs(5 * 60);
/// How long credentials without a parseable expiry are trusted.
const CREDENTIAL_FALLBACK_TTL: Duration = Duration::from_secs(15 * 60);

impl CredentialsProvider {
    /// The provider ECS gives a task, or `None` when the environment has no
    /// container credentials endpoint (a dev machine, or a container without a
    /// task role).
    pub fn from_ecs_environment(client: HttpClient) -> Option<Self> {
        let url = std::env::var("AWS_CONTAINER_CREDENTIALS_FULL_URI")
            .ok()
            .or_else(|| {
                std::env::var("AWS_CONTAINER_CREDENTIALS_RELATIVE_URI")
                    .ok()
                    .map(|path| format!("http://169.254.170.2{path}"))
            })?;
        Some(Self::Container {
            client,
            url,
            authorization: std::env::var("AWS_CONTAINER_AUTHORIZATION_TOKEN").ok(),
            cached: Mutex::new(None),
        })
    }

    pub fn from_static(access_key_id: String, secret_access_key: String) -> Self {
        Self::Static(Credentials {
            access_key_id,
            secret_access_key,
            session_token: None,
        })
    }

    /// Drops any cached container credentials so the next request fetches a
    /// fresh set from the ECS credentials endpoint.
    pub async fn invalidate(&self) {
        if let Self::Container { cached, .. } = self {
            *cached.lock().await = None;
        }
    }

    const fn is_refreshable(&self) -> bool {
        matches!(self, Self::Container { .. })
    }

    pub async fn credentials(&self) -> Result<Credentials, String> {
        match self {
            Self::Static(credentials) => Ok(credentials.clone()),
            Self::Container {
                client,
                url,
                authorization,
                cached,
            } => {
                let mut slot = cached.lock().await;
                if let Some(current) = slot.as_ref() {
                    if Instant::now() < current.refresh_after {
                        return Ok(current.credentials.clone());
                    }
                }
                let mut request = client.get(url).timeout(Duration::from_secs(5));
                if let Some(token) = authorization {
                    request = request.header("authorization", token);
                }
                let response = request
                    .send()
                    .await
                    .map_err(|error| format!("fetch container credentials: {error}"))?;
                if !response.status().is_success() {
                    return Err(format!(
                        "container credentials endpoint responded {}",
                        response.status().as_u16()
                    ));
                }
                let body: ContainerCredentialsResponse = response
                    .json()
                    .await
                    .map_err(|error| format!("decode container credentials: {error}"))?;
                let ttl = credential_refresh_ttl(body.expiration.as_deref(), Utc::now());
                let credentials = Credentials {
                    access_key_id: body.access_key_id,
                    secret_access_key: body.secret_access_key,
                    session_token: body.token,
                };
                *slot = if ttl.is_zero() {
                    None
                } else {
                    Some(CachedCredentials {
                        credentials: credentials.clone(),
                        refresh_after: Instant::now() + ttl,
                    })
                };
                Ok(credentials)
            }
        }
    }
}

/// How long to cache container credentials before refreshing.
///
/// Missing or unparseable expirations fall back to `CREDENTIAL_FALLBACK_TTL`.
/// Parseable expirations inside `CREDENTIAL_REFRESH_MARGIN` refresh quickly
/// instead of falling back to the 15-minute TTL, and already-expired
/// credentials return `Duration::ZERO` so the next call fetches immediately.
fn credential_refresh_ttl(expiration: Option<&str>, now: DateTime<Utc>) -> Duration {
    let Some(expiry) = expiration
        .and_then(|raw| DateTime::parse_from_rfc3339(raw).ok())
        .map(|stamp| stamp.with_timezone(&Utc))
    else {
        return CREDENTIAL_FALLBACK_TTL;
    };
    let Ok(remaining) = (expiry - now).to_std() else {
        return Duration::ZERO;
    };
    if remaining.is_zero() {
        Duration::ZERO
    } else if remaining <= CREDENTIAL_REFRESH_MARGIN {
        (remaining / 2).max(Duration::from_secs(1))
    } else {
        remaining - CREDENTIAL_REFRESH_MARGIN
    }
}

#[expect(
    missing_debug_implementations,
    reason = "carries the signing secret; a derived Debug would put it one {:?} from a log line"
)]
pub struct SigningParams<'a> {
    pub method: &'a str,
    pub canonical_uri: &'a str,
    pub canonical_query: &'a str,
    /// Lowercase header names; sorted internally, so call order is free.
    pub headers: &'a [(String, String)],
    pub payload_sha256: &'a str,
    pub now: DateTime<Utc>,
    pub access_key_id: &'a str,
    pub secret_access_key: &'a str,
    pub region: &'a str,
    pub service: &'a str,
}

pub fn authorization_header(params: &SigningParams) -> String {
    let mut headers: Vec<(String, String)> = params
        .headers
        .iter()
        .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_owned()))
        .collect();
    headers.sort_by(|a, b| a.0.cmp(&b.0));

    let signed_headers = headers
        .iter()
        .map(|(name, _)| name.as_str())
        .collect::<Vec<_>>()
        .join(";");
    let canonical_headers = headers
        .iter()
        .fold(String::new(), |mut out, (name, value)| {
            out.push_str(name);
            out.push(':');
            out.push_str(value);
            out.push('\n');
            out
        });

    let canonical_request = format!(
        "{}\n{}\n{}\n{}\n{}\n{}",
        params.method,
        params.canonical_uri,
        params.canonical_query,
        canonical_headers,
        signed_headers,
        params.payload_sha256,
    );

    let datestamp = params.now.format("%Y%m%d").to_string();
    let scope = format!(
        "{}/{}/{}/aws4_request",
        datestamp, params.region, params.service
    );
    let string_to_sign = format!(
        "{}\n{}\n{}\n{}",
        ALGORITHM,
        amz_date(params.now),
        scope,
        hex(&Sha256::digest(canonical_request.as_bytes())),
    );

    let signing_key = signing_key(
        params.secret_access_key,
        &datestamp,
        params.region,
        params.service,
    );
    let signature = hex(&hmac(&signing_key, string_to_sign.as_bytes()));

    format!(
        "{ALGORITHM} Credential={}/{scope}, SignedHeaders={signed_headers}, Signature={signature}",
        params.access_key_id,
    )
}

fn signing_key(secret_access_key: &str, datestamp: &str, region: &str, service: &str) -> Vec<u8> {
    let mut key = hmac(
        format!("AWS4{secret_access_key}").as_bytes(),
        datestamp.as_bytes(),
    );
    key = hmac(&key, region.as_bytes());
    key = hmac(&key, service.as_bytes());
    hmac(&key, b"aws4_request")
}

#[expect(
    clippy::expect_used,
    reason = "HMAC accepts keys of any length, so `new_from_slice` cannot fail here"
)]
fn hmac(key: &[u8], data: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("hmac accepts any key length");
    mac.update(data);
    mac.finalize().into_bytes().to_vec()
}

pub fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        out.push(char::from(HEX_LOWER[usize::from(byte >> 4)]));
        out.push(char::from(HEX_LOWER[usize::from(byte & 0x0f)]));
    }
    out
}

const HEX_LOWER: &[u8; 16] = b"0123456789abcdef";
const HEX_UPPER: &[u8; 16] = b"0123456789ABCDEF";

pub fn amz_date(now: DateTime<Utc>) -> String {
    now.format("%Y%m%dT%H%M%SZ").to_string()
}

/// RFC 3986 encoding for a URI path: `/` stays a separator, everything outside
/// the unreserved set is percent-encoded with uppercase hex. A signature that
/// disagrees with the request line by one byte is a 403 with no useful message,
/// so encode properly rather than trusting the caller.
pub fn uri_encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for byte in path.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(*byte as char);
            }
            _ => {
                out.push('%');
                out.push(char::from(HEX_UPPER[usize::from(byte >> 4)]));
                out.push(char::from(HEX_UPPER[usize::from(byte & 0x0f)]));
            }
        }
    }
    out
}

/// Same rules as a path segment, except `/` is also encoded — query values are
/// not path separators.
fn uri_encode_query(value: &str) -> String {
    uri_encode_path(value).replace('/', "%2F")
}

pub fn host_from_endpoint(endpoint: &str) -> String {
    endpoint
        .split_once("://")
        .map_or(endpoint, |(_, rest)| rest)
        .split('/')
        .next()
        .unwrap_or("")
        .to_owned()
}

#[derive(Debug)]
pub enum S3Error {
    /// The request never got a response (DNS, TLS, connect, timeout).
    Transport(String),
    /// A non-2xx status, with a bounded prefix of the XML error document.
    Status { status: u16, body: String },
}

impl std::fmt::Display for S3Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Transport(message) => write!(f, "s3 transport error: {message}"),
            Self::Status { status, body } => write!(f, "s3 responded {status}: {body}"),
        }
    }
}

impl std::error::Error for S3Error {}

impl S3Error {
    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Transport(_) => None,
            Self::Status { status, .. } => Some(*status),
        }
    }

    pub fn is_retryable(&self) -> bool {
        match self {
            Self::Transport(_) => true,
            Self::Status { status, .. } => matches!(status, 429 | 500 | 502 | 503 | 504),
        }
    }

    /// Stable low-cardinality label for `error.type`.
    pub fn error_kind(&self) -> &'static str {
        match self {
            Self::Transport(_) => "s3_transport",
            Self::Status { status, .. } => match status {
                412 => "s3_precondition_failed",
                429 => "s3_throttled",
                500..=599 => "s3_server_error",
                _ => "s3_rejected",
            },
        }
    }
}

/// One object in a `ListObjectsV2` page.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct S3Object {
    pub key: String,
    pub last_modified: Option<DateTime<Utc>>,
    pub size: u64,
    /// Unquoted, so it compares equal to what a PUT response returned.
    pub etag: Option<String>,
}

/// What a PUT requires of the key's current state.
#[derive(Clone, Copy, Debug)]
pub enum PutCondition<'a> {
    Always,
    /// `If-None-Match: *`: only if the key does not exist (412 when it does).
    Absent,
    /// `If-Match`: only if the object is still the version with this ETag (412
    /// when it changed, 404 when it is gone). A fencing write.
    Matches(&'a str),
}

/// An ETag as S3 sends it, quoted (and XML-escaped in a listing), reduced to its value.
fn normalize_etag(raw: &str) -> String {
    raw.trim()
        .replace("&quot;", "\"")
        .replace("&#34;", "\"")
        .trim_matches('"')
        .to_owned()
}

/// A bucket, addressed path-style, signed per request.
///
/// Path-style keeps one host for signing and DNS, which matters for the S3
/// gateway endpoint the ingest VPC routes through (there is no NAT, so a
/// virtual-hosted name that resolves outside the endpoint's prefix list would
/// simply not be reachable).
pub struct S3Client {
    client: HttpClient,
    endpoint: String,
    host: String,
    bucket: String,
    region: String,
    credentials: Arc<CredentialsProvider>,
    timeout: Duration,
}

impl std::fmt::Debug for S3Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("S3Client")
            .field("endpoint", &self.endpoint)
            .field("bucket", &self.bucket)
            .field("region", &self.region)
            .finish_non_exhaustive()
    }
}

impl S3Client {
    pub fn new(
        client: impl Into<HttpClient>,
        endpoint: &str,
        bucket: String,
        region: String,
        credentials: Arc<CredentialsProvider>,
        timeout: Duration,
    ) -> Self {
        let endpoint = endpoint.trim_end_matches('/').to_owned();
        let host = host_from_endpoint(&endpoint);
        Self {
            client: client.into(),
            endpoint,
            host,
            bucket,
            region,
            credentials,
            timeout,
        }
    }

    pub fn bucket(&self) -> &str {
        &self.bucket
    }

    /// PUT an object. `if_none_match` set to `*` makes the write conditional on
    /// the key not existing, which S3 answers with 412 when it does — the
    /// primitive orphan claiming is built on.
    pub async fn put(&self, key: &str, body: Vec<u8>, if_none_match: bool) -> Result<(), S3Error> {
        let condition = if if_none_match {
            PutCondition::Absent
        } else {
            PutCondition::Always
        };
        self.put_with(key, body, condition).await.map(drop)
    }

    /// PUT under `condition`, returning the new object's ETag when S3 sent one.
    pub async fn put_with(
        &self,
        key: &str,
        body: Vec<u8>,
        condition: PutCondition<'_>,
    ) -> Result<Option<String>, S3Error> {
        // Explicit because hyper omits `Content-Length: 0` for an empty body, and
        // S3 answers a PUT without it with 411 — the heartbeat's empty PUT never
        // landed, so no owner was ever claimable.
        let mut headers = vec![
            (
                "content-type".to_owned(),
                "application/octet-stream".to_owned(),
            ),
            ("content-length".to_owned(), body.len().to_string()),
        ];
        match condition {
            PutCondition::Always => {}
            PutCondition::Absent => headers.push(("if-none-match".to_owned(), "*".to_owned())),
            PutCondition::Matches(etag) => {
                headers.push(("if-match".to_owned(), format!("\"{etag}\"")));
            }
        }
        self.send_full("PUT", key, "", headers, body, false)
            .await
            .map(|response| response.etag)
    }

    pub async fn get(&self, key: &str) -> Result<Vec<u8>, S3Error> {
        self.send("GET", key, "", Vec::new(), Vec::new()).await
    }

    pub async fn delete(&self, key: &str) -> Result<(), S3Error> {
        self.delete_with(key, Vec::new()).await
    }

    /// DELETE only while the key is still the version with this ETag (412 when it changed).
    pub async fn delete_if_match(&self, key: &str, etag: &str) -> Result<(), S3Error> {
        self.delete_with(key, vec![("if-match".to_owned(), format!("\"{etag}\""))])
            .await
    }

    async fn delete_with(&self, key: &str, headers: Vec<(String, String)>) -> Result<(), S3Error> {
        match self
            .send_full("DELETE", key, "", headers, Vec::new(), false)
            .await
        {
            // S3 answers 204 for a key that was never there; treat an explicit
            // 404 the same way so a re-run of a half-finished cleanup is a no-op.
            Err(S3Error::Status { status: 404, .. }) | Ok(_) => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// Every object under `prefix`, following continuation tokens.
    ///
    /// `max_keys` bounds one page; the loop is bounded by `max_pages` so a
    /// pathological prefix cannot turn a boot into an unbounded listing.
    pub async fn list(&self, prefix: &str, max_pages: usize) -> Result<Vec<S3Object>, S3Error> {
        let mut objects = Vec::new();
        let mut token: Option<String> = None;
        for _ in 0..max_pages {
            // Query parameters must be sorted by key for the canonical request.
            let mut query = format!(
                "continuation-token={}&list-type=2&max-keys=1000&prefix={}",
                token.as_deref().map(uri_encode_query).unwrap_or_default(),
                uri_encode_query(prefix),
            );
            if token.is_none() {
                query = format!(
                    "list-type=2&max-keys=1000&prefix={}",
                    uri_encode_query(prefix)
                );
            }
            let body = self.send("GET", "", &query, Vec::new(), Vec::new()).await?;
            let body = String::from_utf8_lossy(&body);
            objects.extend(parse_list_objects(&body));
            match parse_tag(&body, "NextContinuationToken") {
                Some(next) if parse_tag(&body, "IsTruncated").as_deref() == Some("true") => {
                    token = Some(next);
                }
                _ => return Ok(objects),
            }
        }
        Ok(objects)
    }

    async fn send(
        &self,
        method: &str,
        key: &str,
        canonical_query: &str,
        extra_headers: Vec<(String, String)>,
        body: Vec<u8>,
    ) -> Result<Vec<u8>, S3Error> {
        self.send_full(method, key, canonical_query, extra_headers, body, true)
            .await
            .map(|response| response.body)
    }

    async fn send_full(
        &self,
        method: &str,
        key: &str,
        canonical_query: &str,
        extra_headers: Vec<(String, String)>,
        body: Vec<u8>,
        read_body: bool,
    ) -> Result<S3Response, S3Error> {
        let body = bytes::Bytes::from(body);
        let deadline = tokio::time::Instant::now() + self.timeout;
        let first = self
            .send_once(
                method,
                key,
                canonical_query,
                &extra_headers,
                body.clone(),
                read_body,
                deadline,
            )
            .await;
        match first {
            Err(error)
                if self.credentials.is_refreshable() && is_credential_rejection(&error) =>
            {
                let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
                if remaining.is_zero() {
                    return Err(error);
                }
                self.credentials.invalidate().await;
                self.send_once(
                    method,
                    key,
                    canonical_query,
                    &extra_headers,
                    body,
                    read_body,
                    deadline,
                )
                .await
            }
            other => other,
        }
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "internal single-attempt helper threading S3 signing parameters and the shared deadline"
    )]
    async fn send_once(
        &self,
        method: &str,
        key: &str,
        canonical_query: &str,
        extra_headers: &[(String, String)],
        body: bytes::Bytes,
        read_body: bool,
        deadline: tokio::time::Instant,
    ) -> Result<S3Response, S3Error> {
        let cred_budget = deadline.saturating_duration_since(tokio::time::Instant::now());
        if cred_budget.is_zero() {
            return Err(S3Error::Transport(
                "S3 operation deadline elapsed before credential acquisition".to_owned(),
            ));
        }
        let credentials = tokio::time::timeout(cred_budget, self.credentials.credentials())
            .await
            .map_err(|_| {
                S3Error::Transport("timed out acquiring AWS credentials within S3 deadline".to_owned())
            })?
            .map_err(S3Error::Transport)?;
        let canonical_uri = if key.is_empty() {
            format!("/{}", self.bucket)
        } else {
            format!("/{}/{}", self.bucket, uri_encode_path(key))
        };
        let payload_sha256 = hex(&Sha256::digest(&body));
        let now = Utc::now();

        let mut headers = Vec::with_capacity(extra_headers.len() + 4);
        headers.extend_from_slice(extra_headers);
        headers.push(("host".to_owned(), self.host.clone()));
        headers.push(("x-amz-content-sha256".to_owned(), payload_sha256.clone()));
        headers.push(("x-amz-date".to_owned(), amz_date(now)));
        if let Some(token) = &credentials.session_token {
            headers.push(("x-amz-security-token".to_owned(), token.clone()));
        }

        let authorization = authorization_header(&SigningParams {
            method,
            canonical_uri: &canonical_uri,
            canonical_query,
            headers: &headers,
            payload_sha256: &payload_sha256,
            now,
            access_key_id: &credentials.access_key_id,
            secret_access_key: &credentials.secret_access_key,
            region: &self.region,
            service: "s3",
        });

        let url = if canonical_query.is_empty() {
            format!("{}{}", self.endpoint, canonical_uri)
        } else {
            format!("{}{}?{}", self.endpoint, canonical_uri, canonical_query)
        };
        let request_budget = deadline.saturating_duration_since(tokio::time::Instant::now());
        if request_budget.is_zero() {
            return Err(S3Error::Transport(
                "S3 operation deadline elapsed before request dispatch".to_owned(),
            ));
        }
        let mut request = self
            .client
            .request(
                method
                    .parse()
                    .map_err(|_| S3Error::Transport(format!("bad method {method}")))?,
                url,
            )
            .timeout(request_budget)
            .header("authorization", authorization);
        for (name, value) in &headers {
            // `host` is set by reqwest from the URL; re-setting it risks a
            // mismatch with what we just signed.
            if name != "host" {
                request = request.header(name.as_str(), value.as_str());
            }
        }

        let response = request
            .body(body)
            .send()
            .await
            .map_err(|error| S3Error::Transport(error.to_string()))?;
        let status = response.status();
        let etag = response
            .headers()
            .get("etag")
            .and_then(|value| value.to_str().ok())
            .map(normalize_etag);
        if status.is_success() {
            if !read_body {
                // Best-effort drain for keep-alive reuse without turning a post-commit
                // PUT/DELETE body read failure into an error that drops the ETag.
                drop(response.bytes().await);
                return Ok(S3Response {
                    body: Vec::new(),
                    etag,
                });
            }
            let body = response
                .bytes()
                .await
                .map_err(|error| S3Error::Transport(error.to_string()))?;
            return Ok(S3Response {
                body: body.into(),
                etag,
            });
        }
        let body = match response.bytes().await {
            Ok(bytes) => String::from_utf8_lossy(&bytes).chars().take(512).collect(),
            Err(error) => format!("<failed to read error body: {error}>"),
        };
        Err(S3Error::Status {
            status: status.as_u16(),
            body,
        })
    }
}

fn is_credential_rejection(error: &S3Error) -> bool {
    match error {
        S3Error::Status { status: 403, .. } => true,
        S3Error::Status { status: 400, body } => body.contains("ExpiredToken"),
        S3Error::Transport(_) | S3Error::Status { .. } => false,
    }
}

struct S3Response {
    body: Vec<u8>,
    etag: Option<String>,
}

/// First value of `<tag>…</tag>`, or `None`.
fn parse_tag(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = xml.find(&open)? + open.len();
    let end = xml[start..].find(&close)? + start;
    Some(xml[start..end].to_owned())
}

/// The `<Contents>` entries of a `ListObjectsV2` response.
///
/// A hand-rolled reader rather than an XML crate: the response shape is fixed,
/// the fields are three, and the keys this binary lists are its own — they
/// contain no characters that would need entity decoding.
fn parse_list_objects(xml: &str) -> Vec<S3Object> {
    let mut objects = Vec::new();
    for chunk in xml.split("<Contents>").skip(1) {
        let Some(entry) = chunk.split("</Contents>").next() else {
            continue;
        };
        let Some(key) = parse_tag(entry, "Key") else {
            continue;
        };
        objects.push(S3Object {
            key,
            last_modified: parse_tag(entry, "LastModified")
                .and_then(|raw| DateTime::parse_from_rfc3339(&raw).ok())
                .map(|stamp| stamp.with_timezone(&Utc)),
            size: parse_tag(entry, "Size")
                .and_then(|raw| raw.parse::<u64>().ok())
                .unwrap_or(0),
            etag: parse_tag(entry, "ETag").map(|raw| normalize_etag(&raw)),
        });
    }
    objects
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn list_objects_parses_keys_sizes_and_timestamps() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult>
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>wal/v1/segments/task-a/000000000007.seg</Key>
    <LastModified>2026-08-29T10:11:12.000Z</LastModified>
    <Size>8388608</Size>
    <ETag>&quot;9b2cf535f27731c974343645a3985328&quot;</ETag>
  </Contents>
  <Contents>
    <Key>wal/v1/owners/task-a</Key>
    <LastModified>2026-08-29T10:12:00.000Z</LastModified>
    <Size>0</Size>
  </Contents>
</ListBucketResult>"#;
        let objects = parse_list_objects(xml);
        assert_eq!(objects.len(), 2);
        assert_eq!(objects[0].key, "wal/v1/segments/task-a/000000000007.seg");
        assert_eq!(objects[0].size, 8_388_608);
        assert_eq!(
            objects[0].last_modified.unwrap().to_rfc3339(),
            "2026-08-29T10:11:12+00:00"
        );
        assert_eq!(objects[1].size, 0);
        assert_eq!(
            objects[0].etag.as_deref(),
            Some("9b2cf535f27731c974343645a3985328"),
            "a listed ETag compares equal to the unquoted one a PUT returns"
        );
        assert_eq!(objects[1].etag, None);
        assert_eq!(
            normalize_etag("&#34;abc&#34;"),
            "abc",
            "numeric escaping too"
        );
        assert_eq!(normalize_etag("\"abc\""), "abc");
    }

    #[test]
    fn list_objects_ignores_common_prefixes() {
        // A delimited listing carries <CommonPrefixes>, which has no <Key> and
        // must not be mistaken for an object.
        let xml = "<ListBucketResult><CommonPrefixes><Prefix>wal/v1/segments/task-a/</Prefix>\
                   </CommonPrefixes></ListBucketResult>";
        assert!(parse_list_objects(xml).is_empty());
    }

    #[test]
    fn signing_matches_the_aws_sigv4_get_vanilla_case() {
        // The canonical example from AWS's SigV4 test suite (get-vanilla), which
        // pins header sorting, the scope string and the key derivation together.
        let now = DateTime::parse_from_rfc3339("2015-08-30T12:36:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let headers = vec![
            ("host".to_owned(), "example.amazonaws.com".to_owned()),
            ("x-amz-date".to_owned(), amz_date(now)),
        ];
        let authorization = authorization_header(&SigningParams {
            method: "GET",
            canonical_uri: "/",
            canonical_query: "",
            headers: &headers,
            payload_sha256: &hex(&Sha256::digest(b"")),
            now,
            access_key_id: "AKIDEXAMPLE",
            secret_access_key: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
            region: "us-east-1",
            service: "service",
        });
        assert_eq!(
            authorization,
            "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, \
             SignedHeaders=host;x-amz-date, \
             Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31"
        );
    }

    #[test]
    fn query_encoding_escapes_slashes() {
        assert_eq!(uri_encode_query("wal/v1/a b"), "wal%2Fv1%2Fa%20b");
        assert_eq!(uri_encode_path("wal/v1/a b"), "wal/v1/a%20b");
    }

    #[tokio::test]
    async fn send_full_propagates_body_stream_transport_error() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let mut req_buf = [0u8; 1024];
            drop(stream.read(&mut req_buf).await);
            // Claim a 1000-byte body, send 7 bytes, then drop the socket so reading the body fails.
            drop(
                stream
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\npartial")
                    .await,
            );
        });

        let creds = Arc::new(CredentialsProvider::from_static(
            "AKIDEXAMPLE".to_owned(),
            "secret".to_owned(),
        ));
        let client = S3Client::new(
            reqwest::Client::new(),
            &format!("http://{addr}"),
            "bucket".to_owned(),
            "us-east-1".to_owned(),
            creds,
            Duration::from_secs(5),
        );

        let err = client
            .get("wal/v1/segments/owner/shard-000-tinybird/000000000001.seg")
            .await
            .expect_err("truncated response body must not return Ok(empty)");
        assert!(
            matches!(err, S3Error::Transport(_)),
            "expected S3Error::Transport, got {err:?}"
        );
    }

    #[tokio::test]
    async fn put_with_returns_etag_when_response_body_stream_fails() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.expect("accept");
            let mut req_buf = [0u8; 1024];
            drop(stream.read(&mut req_buf).await);
            // Commit 200 OK with an ETag, then drop the socket mid-body.
            drop(
                stream
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nETag: \"committed-claim-etag\"\r\nContent-Length: 1000\r\n\r\npartial",
                    )
                    .await,
            );
        });

        let creds = Arc::new(CredentialsProvider::from_static(
            "AKIDEXAMPLE".to_owned(),
            "secret".to_owned(),
        ));
        let client = S3Client::new(
            reqwest::Client::new(),
            &format!("http://{addr}"),
            "bucket".to_owned(),
            "us-east-1".to_owned(),
            creds,
            Duration::from_secs(5),
        );

        let etag = client
            .put_with(
                "wal/v1/claims/owner",
                b"claim".to_vec(),
                PutCondition::Absent,
            )
            .await
            .expect("committed 2xx PUT must return ETag even if body read fails");
        assert_eq!(etag.as_deref(), Some("committed-claim-etag"));
    }

    #[test]
    fn credential_refresh_ttl_does_not_pin_near_expired_credentials_for_fallback_ttl() {
        let now = DateTime::parse_from_rfc3339("2026-08-29T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let in_two_min = (now + chrono::Duration::minutes(2)).to_rfc3339();
        let ttl = credential_refresh_ttl(Some(&in_two_min), now);
        assert_eq!(ttl, Duration::from_secs(60));
        assert!(ttl < CREDENTIAL_FALLBACK_TTL);

        let in_one_sec = (now + chrono::Duration::seconds(1)).to_rfc3339();
        assert_eq!(
            credential_refresh_ttl(Some(&in_one_sec), now),
            Duration::from_secs(1)
        );

        let in_ten_min = (now + chrono::Duration::minutes(10)).to_rfc3339();
        assert_eq!(
            credential_refresh_ttl(Some(&in_ten_min), now),
            Duration::from_secs(5 * 60)
        );
    }

    #[test]
    fn credential_refresh_ttl_refreshes_already_expired_immediately() {
        let now = DateTime::parse_from_rfc3339("2026-08-29T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let past = (now - chrono::Duration::seconds(30)).to_rfc3339();
        assert_eq!(credential_refresh_ttl(Some(&past), now), Duration::ZERO);
        let exact = now.to_rfc3339();
        assert_eq!(credential_refresh_ttl(Some(&exact), now), Duration::ZERO);
    }

    #[test]
    fn credential_refresh_ttl_uses_fallback_when_expiration_missing_or_unparseable() {
        let now = DateTime::parse_from_rfc3339("2026-08-29T10:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(credential_refresh_ttl(None, now), CREDENTIAL_FALLBACK_TTL);
        assert_eq!(
            credential_refresh_ttl(Some("not-a-timestamp"), now),
            CREDENTIAL_FALLBACK_TTL
        );
    }

    #[tokio::test]
    async fn container_credentials_refresh_immediately_when_expired_and_after_invalidate() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let fetches = Arc::new(AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let server_fetches = Arc::clone(&fetches);
        tokio::spawn(async move {
            loop {
                let Ok((mut stream, _)) = listener.accept().await else {
                    break;
                };
                let n = server_fetches.fetch_add(1, Ordering::SeqCst);
                let mut req_buf = [0u8; 1024];
                drop(stream.read(&mut req_buf).await);
                let expiry = if n == 0 {
                    // First response is already expired under clock skew.
                    (Utc::now() - chrono::Duration::seconds(10)).to_rfc3339()
                } else {
                    (Utc::now() + chrono::Duration::hours(1)).to_rfc3339()
                };
                let json = format!(
                    r#"{{"AccessKeyId":"AKIA{n}","SecretAccessKey":"secret-{n}","Token":"tok-{n}","Expiration":"{expiry}"}}"#
                );
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{json}",
                    json.len()
                );
                drop(stream.write_all(response.as_bytes()).await);
            }
        });

        let provider = CredentialsProvider::Container {
            client: reqwest::Client::new().into(),
            url: format!("http://{addr}/creds"),
            authorization: None,
            cached: Mutex::new(None),
        };

        let first = provider.credentials().await.expect("first fetch");
        assert_eq!(first.access_key_id, "AKIA0");
        // Expired credentials must not be pinned: next call fetches immediately.
        let second = provider.credentials().await.expect("second fetch");
        assert_eq!(second.access_key_id, "AKIA1");
        assert_eq!(fetches.load(Ordering::SeqCst), 2);

        // Fresh 1h credentials stay cached until invalidated.
        let cached = provider.credentials().await.expect("cached fetch");
        assert_eq!(cached.access_key_id, "AKIA1");
        assert_eq!(fetches.load(Ordering::SeqCst), 2);

        provider.invalidate().await;
        let refreshed = provider.credentials().await.expect("post-invalidate fetch");
        assert_eq!(refreshed.access_key_id, "AKIA2");
        assert_eq!(fetches.load(Ordering::SeqCst), 3);
    }

    async fn run_credential_retry_case(
        reject_status: axum::http::StatusCode,
        reject_body: &'static str,
        always_reject: bool,
    ) -> (Result<Vec<u8>, S3Error>, usize, usize) {
        use axum::extract::State;
        use axum::http::{HeaderMap, StatusCode};
        use axum::routing::get;
        use axum::Router;
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Clone)]
        struct MockS3 {
            calls: Arc<AtomicUsize>,
            reject_status: StatusCode,
            reject_body: &'static str,
            always_reject: bool,
        }

        async fn serve_creds(State(fetches): State<Arc<AtomicUsize>>) -> String {
            let n = fetches.fetch_add(1, Ordering::SeqCst);
            let key = if n == 0 { "AKIASTALE" } else { "AKIAFRESH" };
            let expiry = (Utc::now() + chrono::Duration::hours(1)).to_rfc3339();
            format!(
                r#"{{"AccessKeyId":"{key}","SecretAccessKey":"secret-{n}","Token":"tok-{n}","Expiration":"{expiry}"}}"#
            )
        }

        async fn serve_s3(
            State(state): State<MockS3>,
            headers: HeaderMap,
        ) -> (StatusCode, String) {
            state.calls.fetch_add(1, Ordering::SeqCst);
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or_default();
            if !state.always_reject && auth.contains("AKIAFRESH") {
                (StatusCode::OK, "ok".to_owned())
            } else {
                (state.reject_status, state.reject_body.to_owned())
            }
        }

        let cred_fetches = Arc::new(AtomicUsize::new(0));
        let cred_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind creds");
        let cred_addr = cred_listener.local_addr().expect("cred addr");
        let cred_app = Router::new()
            .route("/creds", get(serve_creds))
            .with_state(Arc::clone(&cred_fetches));
        tokio::spawn(async move {
            axum::serve(cred_listener, cred_app).await.unwrap();
        });

        let s3_calls = Arc::new(AtomicUsize::new(0));
        let s3_listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .expect("bind s3");
        let s3_addr = s3_listener.local_addr().expect("s3 addr");
        let s3_app = Router::new()
            .route("/bucket/{*key}", get(serve_s3).put(serve_s3))
            .with_state(MockS3 {
                calls: Arc::clone(&s3_calls),
                reject_status,
                reject_body,
                always_reject,
            });
        tokio::spawn(async move {
            axum::serve(s3_listener, s3_app).await.unwrap();
        });

        let creds = Arc::new(CredentialsProvider::Container {
            client: reqwest::Client::new().into(),
            url: format!("http://{cred_addr}/creds"),
            authorization: None,
            cached: Mutex::new(None),
        });
        let client = S3Client::new(
            reqwest::Client::new(),
            &format!("http://{s3_addr}"),
            "bucket".to_owned(),
            "us-east-1".to_owned(),
            creds,
            Duration::from_secs(5),
        );
        let result = client.get("wal/v1/segments/o/lane/000000000001.seg").await;
        (
            result,
            cred_fetches.load(Ordering::SeqCst),
            s3_calls.load(Ordering::SeqCst),
        )
    }

    #[tokio::test]
    async fn s3_client_invalidates_credentials_and_retries_once_on_403_and_expired_token() {
        use axum::http::StatusCode;

        // 403 invalidates stale credentials and retries once with fresh credentials.
        let (res, fetches, calls) =
            run_credential_retry_case(StatusCode::FORBIDDEN, "AccessDenied", false).await;
        assert_eq!(res.expect("403 retry should succeed"), b"ok");
        assert_eq!(fetches, 2);
        assert_eq!(calls, 2);

        // 400 ExpiredToken invalidates stale credentials and retries once.
        let (res, fetches, calls) = run_credential_retry_case(
            StatusCode::BAD_REQUEST,
            "<Error><Code>ExpiredToken</Code></Error>",
            false,
        )
        .await;
        assert_eq!(res.expect("ExpiredToken retry should succeed"), b"ok");
        assert_eq!(fetches, 2);
        assert_eq!(calls, 2);

        // Persistent 403 stops after a single retry (2 total S3 calls, 2 credential fetches).
        let (res, fetches, calls) =
            run_credential_retry_case(StatusCode::FORBIDDEN, "AccessDenied", true).await;
        assert_eq!(res.expect_err("persistent 403 must fail").status(), Some(403));
        assert_eq!(fetches, 2);
        assert_eq!(calls, 2);
    }
}
