//! Pub/Sub push authentication. A push subscription set up with a service
//! account sends `Authorization: Bearer <ID token>`, signed by Google, naming
//! that account (`email`) and the audience the subscription was given (`aud`).
//! Only someone who may act as the account can make Pub/Sub sign as it, so the
//! token stands in for a secret in the push URL.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ring::signature::{RsaPublicKeyComponents, RSA_PKCS1_2048_8192_SHA256};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use tokio::sync::{Mutex, RwLock};

use crate::telemetry::HttpClient;

const GOOGLE_CERTS_URL: &str = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS: [&str; 2] = ["https://accounts.google.com", "accounts.google.com"];
/// Tolerated difference between Google's clock and this host's.
const CLOCK_SKEW_SECS: u64 = 60;
/// Google publishes a signing key well before it uses it, and answers with a
/// `max-age` of several hours. An hour keeps rotation far inside that.
const KEYS_TTL: Duration = Duration::from_hours(1);
/// A token naming a key not in hand fetches the keys again at most this often,
/// so made-up key ids can't turn every push into a fetch.
const REFETCH_INTERVAL: Duration = Duration::from_mins(1);

/// An RSA public key, as the big-endian bytes of its modulus and exponent.
#[derive(Clone, Debug)]
pub struct RsaKey {
    pub n: Vec<u8>,
    pub e: Vec<u8>,
}

/// Google's signing keys by key id.
pub type Keys = HashMap<String, RsaKey>;

/// What a valid token says.
#[derive(Debug, PartialEq, Eq)]
pub struct VerifiedPush {
    /// The service account the subscription signs as.
    pub email: String,
    pub audience: String,
}

#[derive(Debug, PartialEq, Eq)]
pub enum TokenError {
    /// Signed with a key not among those given.
    UnknownKey,
    /// Never a token to accept: malformed, forged, expired, not Google's.
    Invalid(&'static str),
}

#[derive(Debug)]
pub enum PushAuthError {
    /// The push is refused.
    Invalid(&'static str),
    /// Google's keys could not be fetched: the push is not to blame and is
    /// worth delivering again.
    KeysUnavailable(String),
}

#[derive(Deserialize)]
struct Header {
    alg: String,
    kid: Option<String>,
}

#[derive(Deserialize)]
struct Claims {
    iss: String,
    aud: String,
    exp: u64,
    #[serde(default)]
    iat: u64,
    #[serde(default)]
    nbf: Option<u64>,
    email: Option<String>,
    #[serde(default)]
    email_verified: bool,
}

#[derive(Deserialize)]
struct Jwk {
    kty: String,
    kid: Option<String>,
    n: Option<String>,
    e: Option<String>,
}

#[derive(Deserialize)]
struct JwkSet {
    keys: Vec<Jwk>,
}

fn decode_json<T: DeserializeOwned>(segment: &str) -> Option<T> {
    serde_json::from_slice(&URL_SAFE_NO_PAD.decode(segment).ok()?).ok()
}

/// Checks a token's RS256 signature against `keys`, and its claims at
/// `now_secs`. The algorithm is fixed: a token that names another is refused.
pub fn verify_with_keys(
    token: &str,
    keys: &Keys,
    now_secs: u64,
) -> Result<VerifiedPush, TokenError> {
    let invalid = TokenError::Invalid;
    let mut segments = token.split('.');
    let (Some(header), Some(claims), Some(signature), None) = (
        segments.next(),
        segments.next(),
        segments.next(),
        segments.next(),
    ) else {
        return Err(invalid("not a JWT"));
    };
    let parsed: Header = decode_json(header).ok_or(invalid("malformed header"))?;
    if parsed.alg != "RS256" {
        return Err(invalid("unsupported algorithm"));
    }
    let key = parsed
        .kid
        .as_deref()
        .and_then(|kid| keys.get(kid))
        .ok_or(TokenError::UnknownKey)?;
    let signature = URL_SAFE_NO_PAD
        .decode(signature)
        .map_err(|_| invalid("malformed signature"))?;
    let signed = &token[..header.len() + 1 + claims.len()];
    RsaPublicKeyComponents {
        n: &key.n,
        e: &key.e,
    }
    .verify(&RSA_PKCS1_2048_8192_SHA256, signed.as_bytes(), &signature)
    .map_err(|_| invalid("bad signature"))?;

    let claims: Claims = decode_json(claims).ok_or(invalid("malformed claims"))?;
    if !GOOGLE_ISSUERS.contains(&claims.iss.as_str()) {
        return Err(invalid("not issued by Google"));
    }
    if claims.exp.saturating_add(CLOCK_SKEW_SECS) < now_secs {
        return Err(invalid("expired"));
    }
    if claims.iat > now_secs.saturating_add(CLOCK_SKEW_SECS) {
        return Err(invalid("issued in the future"));
    }
    if claims
        .nbf
        .is_some_and(|nbf| nbf > now_secs.saturating_add(CLOCK_SKEW_SECS))
    {
        return Err(invalid("not yet valid"));
    }
    let email = claims
        .email
        .filter(|_| claims.email_verified)
        .ok_or(invalid("no verified email"))?;
    Ok(VerifiedPush {
        email,
        audience: claims.aud,
    })
}

fn parse_keys(body: &[u8]) -> Result<Keys, String> {
    let set: JwkSet = serde_json::from_slice(body).map_err(|error| error.to_string())?;
    let mut keys = Keys::new();
    for jwk in set.keys {
        if jwk.kty != "RSA" {
            continue;
        }
        let (Some(kid), Some(n), Some(e)) = (jwk.kid, jwk.n, jwk.e) else {
            continue;
        };
        let n = URL_SAFE_NO_PAD
            .decode(&n)
            .map_err(|error| error.to_string())?;
        let e = URL_SAFE_NO_PAD
            .decode(&e)
            .map_err(|error| error.to_string())?;
        keys.insert(kid, RsaKey { n, e });
    }
    if keys.is_empty() {
        return Err("Google signing key set contains no usable RSA keys".to_owned());
    }
    Ok(keys)
}

enum Source {
    Google { client: HttpClient, url: String },
    Fixed,
}

struct Cached {
    keys: Arc<Keys>,
    fetched_at: Option<Instant>,
    /// Timestamp of the last refresh attempt, whether it succeeded or failed, so
    /// a failing certs endpoint or forged `kid` cannot hammer Google on every push.
    last_attempt_at: Option<Instant>,
    last_error: Option<String>,
}

/// Verifies push tokens against Google's published keys, fetched on first use
/// and kept for `KEYS_TTL`.
pub struct GooglePushAuth {
    source: Source,
    cached: RwLock<Cached>,
    /// Serializes key refreshes without holding `cached`'s write lock across
    /// network I/O, so readers with warm keys are never blocked by a fetch.
    refresh_lock: Mutex<()>,
}

impl std::fmt::Debug for GooglePushAuth {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("GooglePushAuth")
            .finish_non_exhaustive()
    }
}

impl GooglePushAuth {
    pub fn new(client: impl Into<HttpClient>) -> Self {
        Self::with_url(client, GOOGLE_CERTS_URL.to_owned())
    }

    fn with_url(client: impl Into<HttpClient>, url: String) -> Self {
        Self {
            source: Source::Google {
                client: client.into(),
                url,
            },
            cached: RwLock::new(Cached {
                keys: Arc::new(Keys::new()),
                fetched_at: None,
                last_attempt_at: None,
                last_error: None,
            }),
            refresh_lock: Mutex::new(()),
        }
    }

    /// Never fetches: for tests and hosts without network access.
    pub fn with_keys(keys: Keys) -> Self {
        let now = Instant::now();
        Self {
            source: Source::Fixed,
            cached: RwLock::new(Cached {
                keys: Arc::new(keys),
                fetched_at: Some(now),
                last_attempt_at: Some(now),
                last_error: None,
            }),
            refresh_lock: Mutex::new(()),
        }
    }

    pub async fn verify(&self, token: &str, now_secs: u64) -> Result<VerifiedPush, PushAuthError> {
        let keys = self.keys(false).await?;
        let verified = match verify_with_keys(token, &keys, now_secs) {
            // Google may have started signing with a key published since.
            Err(TokenError::UnknownKey) => {
                verify_with_keys(token, &*self.keys(true).await?, now_secs)
            }
            other => other,
        };
        verified.map_err(|error| match error {
            TokenError::UnknownKey => PushAuthError::Invalid("unknown key"),
            TokenError::Invalid(reason) => PushAuthError::Invalid(reason),
        })
    }

    async fn keys(&self, unknown_key: bool) -> Result<Arc<Keys>, PushAuthError> {
        let due = |cached: &Cached| {
            if cached
                .last_attempt_at
                .is_some_and(|at| at.elapsed() <= REFETCH_INTERVAL)
            {
                return false;
            }
            match cached.fetched_at {
                None => true,
                Some(at) => at.elapsed() > KEYS_TTL || unknown_key,
            }
        };
        let cached_answer = |cached: &Cached| -> Result<Arc<Keys>, PushAuthError> {
            if !cached.keys.is_empty() {
                return Ok(Arc::clone(&cached.keys));
            }
            Err(PushAuthError::KeysUnavailable(
                cached
                    .last_error
                    .clone()
                    .unwrap_or_else(|| "Google signing keys unavailable".to_owned()),
            ))
        };
        {
            let cached = self.cached.read().await;
            if !due(&cached) {
                return cached_answer(&cached);
            }
        }
        let Source::Google { client, url } = &self.source else {
            return Ok(Arc::clone(&self.cached.read().await.keys));
        };
        let _refresh_guard = self.refresh_lock.lock().await;
        // Another push may have fetched while this one waited for the refresh lock.
        {
            let cached = self.cached.read().await;
            if !due(&cached) {
                return cached_answer(&cached);
            }
        }
        let fetched = fetch_keys(client, url).await;
        let now = Instant::now();
        let mut cached = self.cached.write().await;
        cached.last_attempt_at = Some(now);
        match fetched {
            Ok(keys) => {
                cached.keys = Arc::new(keys);
                cached.fetched_at = Some(now);
                cached.last_error = None;
                Ok(Arc::clone(&cached.keys))
            }
            Err(error) => {
                cached.last_error = Some(error.clone());
                // Keys still in hand keep verifying until a fetch succeeds.
                if cached.keys.is_empty() {
                    Err(PushAuthError::KeysUnavailable(error))
                } else {
                    Ok(Arc::clone(&cached.keys))
                }
            }
        }
    }
}

async fn fetch_keys(client: &HttpClient, url: &str) -> Result<Keys, String> {
    let response = client
        .get(url)
        .send()
        .await
        .map_err(|error| format!("fetching Google's signing keys failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "fetching Google's signing keys failed: HTTP {}",
            response.status()
        ));
    }
    let body = response
        .bytes()
        .await
        .map_err(|error| format!("reading Google's signing keys failed: {error}"))?;
    parse_keys(&body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ring::rand::SystemRandom;
    use ring::signature::{RsaKeyPair, RSA_PKCS1_SHA256};
    use serde_json::json;

    const TEST_KEY: &[u8] = include_bytes!("testdata/gcp-push-test-key.pk8");
    const TEST_KEY_N: &str = include_str!("testdata/gcp-push-test-key.n");
    const NOW: u64 = 1_792_000_000;

    fn keys() -> Keys {
        Keys::from([(
            "key-1".to_owned(),
            RsaKey {
                n: URL_SAFE_NO_PAD.decode(TEST_KEY_N.trim()).unwrap(),
                e: vec![1, 0, 1],
            },
        )])
    }

    fn sign(header: &serde_json::Value, claims: &serde_json::Value) -> String {
        let encode = |value: &serde_json::Value| URL_SAFE_NO_PAD.encode(value.to_string());
        let signed = format!("{}.{}", encode(header), encode(claims));
        let pair = RsaKeyPair::from_pkcs8(TEST_KEY).unwrap();
        let mut signature = vec![0; pair.public().modulus_len()];
        pair.sign(
            &RSA_PKCS1_SHA256,
            &SystemRandom::new(),
            signed.as_bytes(),
            &mut signature,
        )
        .unwrap();
        format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature))
    }

    fn claims() -> serde_json::Value {
        json!({
            "iss": "https://accounts.google.com",
            "aud": "https://ingest.test/v1/logpush/gcp/c1",
            "exp": NOW + 3600,
            "iat": NOW,
            "email": "maple-push-0a1b@acme.iam.gserviceaccount.com",
            "email_verified": true,
            "sub": "1234",
        })
    }

    fn token(claims: &serde_json::Value) -> String {
        sign(
            &json!({ "alg": "RS256", "kid": "key-1", "typ": "JWT" }),
            claims,
        )
    }

    #[test]
    fn accepts_a_token_google_signed_for_a_verified_account() {
        assert_eq!(
            verify_with_keys(&token(&claims()), &keys(), NOW),
            Ok(VerifiedPush {
                email: "maple-push-0a1b@acme.iam.gserviceaccount.com".to_owned(),
                audience: "https://ingest.test/v1/logpush/gcp/c1".to_owned(),
            })
        );
    }

    #[test]
    fn refuses_tokens_that_are_not_google_signed_current_and_verified() {
        let changed = |key: &str, value: serde_json::Value| {
            let mut claims = claims();
            claims[key] = value;
            verify_with_keys(&token(&claims), &keys(), NOW)
        };
        assert_eq!(
            changed("iss", json!("https://evil.test")),
            Err(TokenError::Invalid("not issued by Google"))
        );
        assert_eq!(
            changed("exp", json!(NOW - 61)),
            Err(TokenError::Invalid("expired"))
        );
        assert_eq!(
            changed("iat", json!(NOW + 61)),
            Err(TokenError::Invalid("issued in the future"))
        );
        assert_eq!(
            changed("nbf", json!(NOW + 61)),
            Err(TokenError::Invalid("not yet valid"))
        );
        // Within the tolerated clock difference for nbf as well.
        assert!(changed("nbf", json!(NOW + 59)).is_ok());
        assert_eq!(
            changed("email_verified", json!(false)),
            Err(TokenError::Invalid("no verified email"))
        );
        // Within the tolerated clock difference.
        assert!(changed("exp", json!(NOW - 59)).is_ok());

        // Another account's claims under a genuine signature.
        let valid = token(&claims());
        let segments: Vec<&str> = valid.split('.').collect();
        let mut forged = claims();
        forged["email"] = json!("someone-else@acme.iam.gserviceaccount.com");
        let swapped = format!(
            "{}.{}.{}",
            segments[0],
            URL_SAFE_NO_PAD.encode(forged.to_string()),
            segments[2]
        );
        assert_eq!(
            verify_with_keys(&swapped, &keys(), NOW),
            Err(TokenError::Invalid("bad signature"))
        );

        let none = sign(&json!({ "alg": "none", "kid": "key-1" }), &claims());
        assert_eq!(
            verify_with_keys(&none, &keys(), NOW),
            Err(TokenError::Invalid("unsupported algorithm"))
        );
        let other_key = sign(&json!({ "alg": "RS256", "kid": "key-2" }), &claims());
        assert_eq!(
            verify_with_keys(&other_key, &keys(), NOW),
            Err(TokenError::UnknownKey)
        );
        assert_eq!(
            verify_with_keys("a.b", &keys(), NOW),
            Err(TokenError::Invalid("not a JWT"))
        );
    }

    #[test]
    fn reads_google_jwk_sets() {
        let parsed = parse_keys(
            json!({ "keys": [{ "kid": "abc", "n": TEST_KEY_N.trim(), "e": "AQAB", "kty": "RSA", "alg": "RS256", "use": "sig" }] })
                .to_string()
                .as_bytes(),
        )
        .unwrap();
        assert_eq!(parsed["abc"].e, vec![1, 0, 1]);
        assert!(verify_with_keys(
            &sign(&json!({ "alg": "RS256", "kid": "abc" }), &claims()),
            &parsed,
            NOW
        )
        .is_ok());
    }

    #[tokio::test]
    async fn fixed_keys_verify_without_fetching() {
        let auth = GooglePushAuth::with_keys(keys());
        assert!(auth.verify(&token(&claims()), NOW).await.is_ok());
        let other_key = sign(&json!({ "alg": "RS256", "kid": "key-2" }), &claims());
        assert!(matches!(
            auth.verify(&other_key, NOW).await,
            Err(PushAuthError::Invalid("unknown key"))
        ));
    }

    #[test]
    fn parse_keys_skips_non_rsa_jwks() {
        let parsed = parse_keys(
            json!({
                "keys": [
                    { "kid": "ec-1", "kty": "EC", "crv": "P-256", "x": "abc", "y": "def" },
                    { "kid": "rsa-1", "kty": "RSA", "n": TEST_KEY_N.trim(), "e": "AQAB" }
                ]
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();
        assert_eq!(parsed.len(), 1);
        assert!(parsed.contains_key("rsa-1"));
    }

    #[tokio::test]
    async fn failed_fetch_backs_off_via_last_attempt_at() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let calls = Arc::new(AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let calls_bg = Arc::clone(&calls);
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                calls_bg.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 512];
                drop(stream.read(&mut buf).await);
                drop(
                    stream
                        .write_all(
                            b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n",
                        )
                        .await,
                );
            }
        });

        let auth = GooglePushAuth::with_url(reqwest::Client::new(), format!("http://{addr}/certs"));
        assert!(matches!(
            auth.verify(&token(&claims()), NOW).await,
            Err(PushAuthError::KeysUnavailable(_))
        ));
        assert!(matches!(
            auth.verify(&token(&claims()), NOW).await,
            Err(PushAuthError::KeysUnavailable(_))
        ));
        assert_eq!(
            calls.load(Ordering::SeqCst),
            1,
            "second call within REFETCH_INTERVAL must not re-fetch"
        );
    }

    #[tokio::test]
    async fn readers_with_warm_keys_are_not_blocked_by_in_flight_refresh() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let jwk_body = json!({
            "keys": [{ "kid": "key-1", "kty": "RSA", "n": TEST_KEY_N.trim(), "e": "AQAB" }]
        })
        .to_string();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            drop(stream.read(&mut buf).await);
            let _ = entered_tx.send(());
            drop(release_rx.await);
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                jwk_body.len(),
                jwk_body
            );
            drop(stream.write_all(response.as_bytes()).await);
        });

        let auth = Arc::new(GooglePushAuth::with_url(
            reqwest::Client::new(),
            format!("http://{addr}/certs"),
        ));
        {
            // Seed warm keys whose last_attempt_at is old enough to allow an unknown-key refresh.
            let mut cached = auth.cached.write().await;
            cached.keys = Arc::new(keys());
            cached.fetched_at = Some(Instant::now());
            cached.last_attempt_at =
                Instant::now().checked_sub(REFETCH_INTERVAL + Duration::from_secs(1));
        }

        let auth_refresh = Arc::clone(&auth);
        let refresh_task = tokio::spawn(async move { auth_refresh.keys(true).await });
        entered_rx.await.unwrap();

        // While the refresh is stalled in network I/O, a reader for known keys completes immediately.
        let warm = tokio::time::timeout(Duration::from_millis(200), auth.verify(&token(&claims()), NOW))
            .await
            .expect("reader must not block on in-flight refresh");
        assert!(warm.is_ok());

        let _ = release_tx.send(());
        assert!(refresh_task.await.unwrap().is_ok());
    }

    #[tokio::test]
    async fn empty_key_refresh_keeps_warm_keys_and_retries_cold_cache() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let calls = Arc::new(AtomicUsize::new(0));
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let addr = listener.local_addr().unwrap();
        let calls_bg = Arc::clone(&calls);
        let valid_body = json!({
            "keys": [{ "kid": "key-1", "kty": "RSA", "n": TEST_KEY_N.trim(), "e": "AQAB" }]
        })
        .to_string();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let n = calls_bg.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 512];
                drop(stream.read(&mut buf).await);
                // First two calls return no usable RSA keys; third returns a valid key.
                let body = if n < 2 {
                    r#"{"keys":[]}"#.to_owned()
                } else {
                    valid_body.clone()
                };
                let response = format!(
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}",
                    body.len(),
                    body
                );
                drop(stream.write_all(response.as_bytes()).await);
            }
        });

        // 1. Warm cache: empty refresh must NOT wipe existing RSA keys.
        let warm = GooglePushAuth::with_url(reqwest::Client::new(), format!("http://{addr}/certs"));
        {
            let mut cached = warm.cached.write().await;
            cached.keys = Arc::new(keys());
            cached.fetched_at = Instant::now().checked_sub(KEYS_TTL + Duration::from_secs(1));
            cached.last_attempt_at =
                Instant::now().checked_sub(REFETCH_INTERVAL + Duration::from_secs(1));
        }
        assert!(
            warm.verify(&token(&claims()), NOW).await.is_ok(),
            "warm keys must remain usable when refresh returns no usable RSA keys"
        );

        // 2. Cold cache: empty refresh returns KeysUnavailable, then recovers after REFETCH_INTERVAL.
        let cold = GooglePushAuth::with_url(reqwest::Client::new(), format!("http://{addr}/certs"));
        assert!(matches!(
            cold.verify(&token(&claims()), NOW).await,
            Err(PushAuthError::KeysUnavailable(_))
        ));
        {
            let mut cached = cold.cached.write().await;
            cached.last_attempt_at =
                Instant::now().checked_sub(REFETCH_INTERVAL + Duration::from_secs(1));
        }
        assert!(
            cold.verify(&token(&claims()), NOW).await.is_ok(),
            "cold cache must retry and recover once REFETCH_INTERVAL elapses"
        );
    }
}
