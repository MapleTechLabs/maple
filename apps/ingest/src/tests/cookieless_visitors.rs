use super::*;
use maple_ingest::cookieless;

use crate::replay_meta::handle_replay_meta_inner;

fn cookieless_headers(key: &str, ip: &str, user_agent: &str) -> HeaderMap {
    let mut headers = bearer_headers(key);
    headers.insert("cf-connecting-ip", ip.parse().unwrap());
    headers.insert("user-agent", user_agent.parse().unwrap());
    headers
}

async fn cookieless_visitor(state: &AppState, headers: &HeaderMap, org_id: &str) -> String {
    let mut row = serde_json::json!({ "visitor_id": "cookieless", "visitor_is_new": 1 });
    let obj = row.as_object_mut().unwrap();
    assert!(cookieless::is_cookieless(obj));
    let visitor = state
        .cookieless
        .visitor_id(headers, state.config.trust_proxy_geo, org_id)
        .await;
    cookieless::apply(obj, visitor.as_deref());
    let visitor = obj["visitor_id"].as_str().unwrap().to_owned();
    // Unknown history only for an identified row; an unidentified one is not new.
    let expected_is_new = if visitor.is_empty() { 0 } else { 2 };
    assert_eq!(obj["visitor_is_new"], expected_is_new);
    visitor
}

#[tokio::test]
async fn cookieless_rows_get_a_visitor_id_per_client_only_behind_the_trusted_proxy() {
    let queue_dir = unique_main_test_dir("cookieless-visitor-id");
    let mut state =
        replay_blob_test_state("maple_sk_test_cl_id", "org_cl_id", queue_dir.clone()).await;
    let alice = cookieless_headers("maple_sk_test_cl_id", "203.0.113.7", "Firefox");
    let bob = cookieless_headers("maple_sk_test_cl_id", "198.51.100.2", "Firefox");

    assert_eq!(
        cookieless_visitor(&state, &alice, "org_cl_id").await,
        "",
        "an untrusted client IP identifies no one"
    );

    state.config.trust_proxy_geo = true;
    let first = cookieless_visitor(&state, &alice, "org_cl_id").await;
    assert!(uuid::Uuid::parse_str(&first).is_ok(), "{first}");
    assert_eq!(first, cookieless_visitor(&state, &alice, "org_cl_id").await);
    assert_ne!(first, cookieless_visitor(&state, &bob, "org_cl_id").await);
    assert_ne!(first, cookieless_visitor(&state, &alice, "org_other").await);

    // A first-party proxy forwards the visitor's public IP in `x-forwarded-for`
    // while Cloudflare places the proxy's IP in `cf-connecting-ip`; `x-forwarded-for`
    // must take precedence so visitors behind a first-party proxy are not merged.
    let mut via_first_party_proxy =
        cookieless_headers("maple_sk_test_cl_id", "192.0.2.50", "Firefox");
    via_first_party_proxy.insert("x-forwarded-for", "203.0.113.7, 192.0.2.50".parse().unwrap());
    assert_eq!(
        first,
        cookieless_visitor(&state, &via_first_party_proxy, "org_cl_id").await
    );

    // When only `x-forwarded-for` is present (no `cf-connecting-ip`), it still resolves.
    let mut xff_only = bearer_headers("maple_sk_test_cl_id");
    xff_only.insert("x-forwarded-for", "203.0.113.7, 192.0.2.50".parse().unwrap());
    xff_only.insert("user-agent", "Firefox".parse().unwrap());
    assert_eq!(first, cookieless_visitor(&state, &xff_only, "org_cl_id").await);

    let stored = serde_json::json!({ "visitor_id": "kept-visitor" });
    let row = stored.as_object().unwrap();
    assert!(!cookieless::is_cookieless(row));
    assert_eq!(row["visitor_id"], "kept-visitor");

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_cookieless_heartbeat_extends_the_visit_and_a_start_does_not() {
    let queue_dir = unique_main_test_dir("cookieless-touch");
    let store = Arc::new(FakeKeyStore::default());
    store.insert_private(
        "maple_sk_test_cl_touch",
        KeyRow {
            org_id: "org_cl_touch".to_owned(),
            self_managed: true,
            clickhouse_ready: true,
        },
    );
    let mut state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_secs(30),
    )
    .await;
    state.config.trust_proxy_geo = true;
    let alice = cookieless_headers("maple_sk_test_cl_touch", "203.0.113.7", "Firefox");
    let row = |version: u32, billable: u8| {
        Bytes::from(format!(
            r#"{{"session_id":"sess_t","version":{version},"billable_start":{billable},"visitor_id":"cookieless"}}"#
        ))
    };

    handle_replay_meta_inner(&state, &alice, row(1, 1)).await.unwrap();
    assert!(store.cookieless_touches.lock().unwrap().is_empty(), "a start claims, not touches");

    handle_replay_meta_inner(&state, &alice, row(2, 0)).await.unwrap();
    // Throttled: a second heartbeat inside the interval writes nothing.
    handle_replay_meta_inner(&state, &alice, row(3, 0)).await.unwrap();
    let visitor = cookieless_visitor(&state, &alice, "org_cl_touch").await;
    assert_eq!(*store.cookieless_touches.lock().unwrap(), vec![visitor]);

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn cookieless_session_starts_bill_once_per_visit() {
    let queue_dir = unique_main_test_dir("cookieless-billing");
    let mut state =
        replay_blob_test_state("maple_sk_test_cl_bill", "org_cl_bill", queue_dir.clone()).await;
    state.config.trust_proxy_geo = true;
    let (state, mut rx) = with_fake_autumn(state).await;
    let start = |session: &str| {
        Bytes::from(format!(
            r#"{{"session_id":"{session}","version":1,"billable_start":1,"visitor_id":"cookieless"}}"#
        ))
    };

    // Three page loads by one visitor (each a new in-memory session), then another visitor.
    let alice = cookieless_headers("maple_sk_test_cl_bill", "203.0.113.7", "Firefox");
    for session in ["sess_a1", "sess_a2", "sess_a3"] {
        handle_replay_meta_inner(&state, &alice, start(session))
            .await
            .expect("session metadata should be accepted");
    }
    let bob = cookieless_headers("maple_sk_test_cl_bill", "198.51.100.2", "Firefox");
    handle_replay_meta_inner(&state, &bob, start("sess_b1"))
        .await
        .expect("session metadata should be accepted");
    // One body with many starts from a new visitor: one claim, one bill.
    let dave = cookieless_headers("maple_sk_test_cl_bill", "192.0.2.44", "Safari");
    let many: Vec<String> = (0..50)
        .map(|n| {
            format!(
                r#"{{"session_id":"sess_d{n}","version":1,"billable_start":1,"visitor_id":"cookieless"}}"#
            )
        })
        .collect();
    handle_replay_meta_inner(&state, &dave, Bytes::from(many.join("\n")))
        .await
        .expect("session metadata should be accepted");
    // A body whose billing slots are full claims no visit, so Frank's next start still bills.
    let frank = cookieless_headers("maple_sk_test_cl_bill", "192.0.2.66", "Opera");
    let full: Vec<String> = (0..4)
        .map(|n| {
            format!(
                r#"{{"session_id":"sess_p{n}","version":1,"billable_start":1,"visitor_id":"00000000-0000-4000-8000-00000000000{n}"}}"#
            )
        })
        .chain(std::iter::once(
            r#"{"session_id":"sess_f1","version":1,"billable_start":1,"visitor_id":"cookieless"}"#
                .to_owned(),
        ))
        .collect();
    handle_replay_meta_inner(&state, &frank, Bytes::from(full.join("\n")))
        .await
        .expect("session metadata should be accepted");
    handle_replay_meta_inner(&state, &frank, start("sess_f2"))
        .await
        .expect("session metadata should be accepted");
    // A cookieless start reusing a counted session id claims nothing, so Gina's next start bills.
    let gina = cookieless_headers("maple_sk_test_cl_bill", "192.0.2.77", "Vivaldi");
    let shared = concat!(
        r#"{"session_id":"sess_g1","version":1,"billable_start":1,"visitor_id":"00000000-0000-4000-8000-0000000000aa"}"#,
        "\n",
        r#"{"session_id":"sess_g1","version":1,"billable_start":1,"visitor_id":"cookieless"}"#,
    );
    handle_replay_meta_inner(&state, &gina, Bytes::from_static(shared.as_bytes()))
        .await
        .expect("session metadata should be accepted");
    handle_replay_meta_inner(&state, &gina, start("sess_g2"))
        .await
        .expect("session metadata should be accepted");
    // No trusted client IP: no visitor to claim a visit for, so not billed.
    handle_replay_meta_inner(&state, &bearer_headers("maple_sk_test_cl_bill"), start("sess_c1"))
        .await
        .expect("session metadata should be accepted");

    let calls = drain_autumn_calls(&mut rx).await;
    let billed: f64 = tracked(&calls)
        .iter()
        .filter(|(feature, _)| *feature == "browser_sessions")
        .map(|(_, count)| count)
        .sum();
    // Alice, Bob and Dave once each, the four persistent starts, Frank's later start,
    // Gina's shared-id request once and her later start.
    assert!((billed - 10.0).abs() < f64::EPSILON, "{calls:?}");

    drop(std::fs::remove_dir_all(&queue_dir));
}
