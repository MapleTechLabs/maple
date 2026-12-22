use super::*;
use crate::replay_meta::{derive_country, handle_replay_meta_inner};

fn geo_headers(country: &str) -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("cf-ipcountry", country.parse().unwrap());
    headers
}

#[test]
fn country_is_empty_unless_the_proxy_is_trusted() {
    // The gateway is reachable directly on its load balancer origin, so an
    // untrusted deployment must ignore the header entirely rather than let
    // a client label its own traffic.
    assert_eq!(derive_country(&geo_headers("DE"), false), "");
    assert_eq!(derive_country(&HeaderMap::new(), true), "");
}

#[test]
fn country_normalizes_and_rejects_non_countries() {
    assert_eq!(derive_country(&geo_headers("de"), true), "DE");
    assert_eq!(derive_country(&geo_headers(" us "), true), "US");
    // Cloudflare's unknown/Tor sentinels are not countries — keeping them
    // would put two junk buckets in every breakdown.
    assert_eq!(derive_country(&geo_headers("XX"), true), "");
    assert_eq!(derive_country(&geo_headers("T1"), true), "");
    // Anything off-shape is dropped, which is what bounds the LowCardinality
    // dictionary to ~250 values.
    assert_eq!(derive_country(&geo_headers("DE; DROP"), true), "");
    assert_eq!(derive_country(&geo_headers("DEU"), true), "");
    assert_eq!(derive_country(&geo_headers("1"), true), "");
}

#[tokio::test]
async fn session_metadata_bills_a_repeated_session_start_once() {
    let queue_dir = unique_main_test_dir("replay-meta-billing");
    let state = replay_blob_test_state(
        "maple_sk_test_meta_bill",
        "org_meta_bill",
        queue_dir.clone(),
    )
    .await;
    let (state, mut rx) = with_fake_autumn(state).await;

    let body = r#"{"session_id":"sess_1","version":1,"billable_start":1}"#.to_owned() + "\n";
    let accepted = handle_replay_meta_inner(
        &state,
        &bearer_headers("maple_sk_test_meta_bill"),
        Bytes::from(body.repeat(1000)),
    )
    .await
    .expect("session metadata should be accepted");
    assert_eq!(accepted, 1000, "every row is still stored");

    let calls = drain_autumn_calls(&mut rx).await;
    assert_eq!(
        tracked(&calls),
        vec![("browser_sessions", 1.0)],
        "{calls:?}"
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}
