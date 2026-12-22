use super::*;
use maple_ingest::clickhouse_insert_mappings::SCHEMA_VERSION as CLICKHOUSE_SCHEMA_VERSION;
use maple_ingest::telemetry::{
    AttributeMappingRule, ClickHouseTargetProvider, ExportDestination, MappingOperation,
    MappingSourceContext,
};

use crate::config::SecretKeyring;
use crate::delivery::native_destination_for;
use crate::key_store::{
    required_schema_revision, schema_revision_at_least, schema_revision_is_compatible,
    StaticKeyStore,
};
use crate::resolvers::{
    cap_attribute_mappings, infer_ingest_key_type, DEFAULT_SOURCE_USE_WRITE_INTERVAL,
    MAX_ATTRIBUTE_MAPPINGS, MAX_SOURCE_CLAIMS,
};
use crate::sources::SourceSignal;

/// A source's use is recorded again after every interval, not once per process: the
/// second record lands on an expired entry, which moka treats as an update.
#[tokio::test]
async fn source_use_is_recorded_again_after_each_interval() {
    let recent = recent_key_uses_cache();
    let interval = Duration::from_millis(40);
    let mut recorded = 0;
    for _ in 0..4 {
        if !recent.contains_key("source") {
            if recent
                .entry("source".to_owned())
                .or_insert(interval)
                .await
                .is_fresh()
            {
                recorded += 1;
            }
        }
        tokio::time::sleep(interval * 2).await;
    }
    assert_eq!(recorded, 4);
}

/// The rules an org's spans get are its first, in a stable order, up to both caps.
#[test]
fn attribute_mappings_past_the_caps_are_not_applied() {
    let rule = |index: usize, key_len: usize| AttributeMappingRule {
        source_context: MappingSourceContext::Span,
        source_key: format!("s{index}"),
        target_key: format!("t{index}").repeat(key_len),
        operation: MappingOperation::Copy,
    };
    let kept = cap_attribute_mappings("org", (0..100).map(|index| rule(index, 1)));
    assert_eq!(kept.len(), MAX_ATTRIBUTE_MAPPINGS);
    assert_eq!(kept[0].source_key, "s0");
    assert_eq!(kept[MAX_ATTRIBUTE_MAPPINGS - 1].source_key, "s63");

    // Four rules of 6 KiB keys pass the byte cap at the third.
    let kept = cap_attribute_mappings("org", (0..4).map(|index| rule(index, 3 * 1024)));
    assert_eq!(kept.len(), 2);
}

#[tokio::test]
async fn unresolvable_clickhouse_target_is_only_looked_up_once_per_ttl() {
    // The export retry loop calls this on every attempt of every batch, and a
    // `None` used to be the one outcome nothing cached — so an org with no
    // target row (or one stamped with a schema revision this binary predates)
    // drove `INGEST_EXPORT_MAX_ATTEMPTS` Postgres queries per batch, against
    // the same 8-connection pool the accept path resolves ingest keys
    // through.
    let store = Arc::new(FakeKeyStore::default());
    let resolver =
        ClickHouseTargetResolver::new(Arc::clone(&store) as Arc<dyn KeyStore>, None, 16);

    for _ in 0..20 {
        assert!(resolver
            .resolve_clickhouse_target("org_missing")
            .await
            .unwrap()
            .is_none());
    }
    assert_eq!(
        store.target_fetches.load(Ordering::Relaxed),
        1,
        "a missing target must be remembered, not re-queried on every attempt"
    );

    // A row stamped with a revision this binary refuses — here the legacy
    // content-hash shape, which parses to -1 — is equally unresolvable, and
    // equally pointless to re-query.
    store.insert_clickhouse_target(
        "org_legacy_revision",
        ClickHouseTargetRow {
            ch_url: "https://ch.example.com".to_owned(),
            ch_user: "ingest".to_owned(),
            ch_password_ciphertext: None,
            ch_password_iv: None,
            ch_password_tag: None,
            ch_database: "maple".to_owned(),
            schema_version: "2967fa9b".to_owned(),
        },
    );
    for _ in 0..20 {
        assert!(resolver
            .resolve_clickhouse_target("org_legacy_revision")
            .await
            .unwrap()
            .is_none());
    }
    assert_eq!(
        store.target_fetches.load(Ordering::Relaxed),
        2,
        "a refused schema revision must be remembered too"
    );
}

#[tokio::test]
async fn resolve_ingest_key_returns_self_managed_false_when_no_settings_row() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_private(
        "maple_sk_test_shared",
        KeyRow {
            org_id: "org_shared".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );

    let resolved = make_resolver(store)
        .resolve_ingest_key("maple_sk_test_shared")
        .await
        .expect("resolve should succeed")
        .expect("key should be found");

    assert_eq!(resolved.org_id, "org_shared");
    assert!(!resolved.self_managed);
    assert!(!resolved.clickhouse_ready);
}

#[tokio::test]
async fn resolve_ingest_key_returns_self_managed_true_when_active_settings_row() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_private(
        "maple_sk_test_byo",
        KeyRow {
            org_id: "org_byo".to_owned(),
            self_managed: true,
            clickhouse_ready: true,
        },
    );

    let resolved = make_resolver(store)
        .resolve_ingest_key("maple_sk_test_byo")
        .await
        .expect("resolve should succeed")
        .expect("key should be found");

    assert_eq!(resolved.org_id, "org_byo");
    assert!(resolved.self_managed);
    assert!(resolved.clickhouse_ready);
}

#[tokio::test]
async fn resolve_ingest_key_keeps_stale_schema_on_managed_native_path() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_private(
        "maple_sk_test_stale_schema",
        KeyRow {
            org_id: "org_stale".to_owned(),
            self_managed: true,
            clickhouse_ready: false,
        },
    );

    let resolved = make_resolver(store)
        .resolve_ingest_key("maple_sk_test_stale_schema")
        .await
        .expect("resolve should succeed")
        .expect("key should be found");

    assert!(resolved.self_managed);
    assert!(!resolved.clickhouse_ready);
    assert_eq!(
        native_destination_for(&resolved),
        ExportDestination::Tinybird
    );
}

#[tokio::test]
async fn resolve_ingest_key_refreshes_routing_before_auth_cache_expires() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_private(
        "maple_sk_test_becomes_ready",
        KeyRow {
            org_id: "org_transition".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );

    let resolver = make_resolver_with_routing_ttl(Arc::clone(&store), Duration::from_millis(5));
    let first = resolver
        .resolve_ingest_key("maple_sk_test_becomes_ready")
        .await
        .expect("resolve should succeed")
        .expect("key should be found");
    assert!(!first.clickhouse_ready);
    assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 1);

    store.set_org_routing(
        "org_transition",
        OrgRouting {
            self_managed: true,
            clickhouse_ready: true,
        },
    );
    tokio::time::sleep(Duration::from_millis(10)).await;

    let second = resolver
        .resolve_ingest_key("maple_sk_test_becomes_ready")
        .await
        .expect("resolve should succeed")
        .expect("key should be found");
    assert!(second.self_managed);
    assert!(second.clickhouse_ready);
    assert_eq!(
        native_destination_for(&second),
        ExportDestination::ClickHouse
    );
    assert_eq!(
        store.ingest_key_fetches.load(Ordering::Relaxed),
        1,
        "auth identity should stay cached while routing refreshes"
    );
    assert_eq!(store.routing_fetches.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn resolve_ingest_key_serves_last_known_routing_when_refresh_fails() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_private(
        "maple_sk_test_d1_blip",
        KeyRow {
            org_id: "org_d1_blip".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );

    let resolver = make_resolver_with_routing_ttl(Arc::clone(&store), Duration::from_millis(5));
    let first = resolver
        .resolve_ingest_key("maple_sk_test_d1_blip")
        .await
        .expect("initial resolve should succeed")
        .expect("key should be found");
    assert!(!first.clickhouse_ready);

    store.set_org_routing(
        "org_d1_blip",
        OrgRouting {
            self_managed: true,
            clickhouse_ready: true,
        },
    );
    tokio::time::sleep(Duration::from_millis(10)).await;

    let ready = resolver
        .resolve_ingest_key("maple_sk_test_d1_blip")
        .await
        .expect("routing refresh should succeed")
        .expect("key should be found");
    assert!(ready.clickhouse_ready);

    store.routing_errors.store(true, Ordering::Relaxed);
    tokio::time::sleep(Duration::from_millis(10)).await;

    let stale = resolver
        .resolve_ingest_key("maple_sk_test_d1_blip")
        .await
        .expect("warm key should not 503 when routing refresh fails")
        .expect("key should be found");
    assert!(
        stale.clickhouse_ready,
        "last-known ready routing should be served during a routing-store outage"
    );
    assert_eq!(
        store.ingest_key_fetches.load(Ordering::Relaxed),
        1,
        "auth identity should stay cached through the routing-store outage"
    );
    assert!(
        store.routing_fetches.load(Ordering::Relaxed) >= 2,
        "routing refresh should have been attempted before falling back to stale"
    );
}

#[tokio::test]
async fn resolve_connector_refreshes_routing_before_auth_cache_expires() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_connector(
        "connector_ready_later",
        "secret-before-ready",
        ConnectorRow {
            org_id: "org_logpush_transition".to_owned(),
            service_name: "cloudflare/example.com".to_owned(),
            zone_name: "example.com".to_owned(),
            dataset: "http_requests".to_owned(),
            enabled: true,
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            org_retention: RetentionOverrides::default(),
        },
    );
    let routing = make_routing_resolver(Arc::clone(&store), Duration::from_millis(5));
    let key_store: Arc<dyn KeyStore> = Arc::<FakeKeyStore>::clone(&store);
    let resolver = CloudflareConnectorResolver::new(
        key_store,
        "test-hmac-key".to_owned(),
        routing,
        Duration::from_mins(1),
    );

    let first = resolver
        .resolve_connector("connector_ready_later", "secret-before-ready")
        .await
        .expect("resolve should succeed")
        .expect("connector should be found");
    assert!(!first.clickhouse_ready);
    assert_eq!(store.connector_fetches.load(Ordering::Relaxed), 1);

    store.set_org_routing(
        "org_logpush_transition",
        OrgRouting {
            self_managed: true,
            clickhouse_ready: true,
        },
    );
    tokio::time::sleep(Duration::from_millis(10)).await;

    let second = resolver
        .resolve_connector("connector_ready_later", "secret-before-ready")
        .await
        .expect("resolve should succeed")
        .expect("connector should be found");
    assert!(second.self_managed);
    assert!(second.clickhouse_ready);
    assert_eq!(
        store.connector_fetches.load(Ordering::Relaxed),
        1,
        "connector identity should stay cached while routing refreshes"
    );
    assert_eq!(store.routing_fetches.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn cloudflare_resolver_caches_negative_lookups_and_throttles_health_writes() {
    let store = Arc::new(FakeKeyStore::default());
    let routing = make_routing_resolver(Arc::clone(&store), Duration::from_secs(60));
    let key_store: Arc<dyn KeyStore> = Arc::<FakeKeyStore>::clone(&store);
    let resolver = CloudflareConnectorResolver::new(
        key_store,
        "test-hmac-key".to_owned(),
        routing,
        Duration::from_mins(1),
    );

    assert!(resolver
        .resolve_connector("missing_conn", "bad-secret")
        .await
        .unwrap()
        .is_none());
    assert!(resolver
        .resolve_connector("missing_conn", "bad-secret")
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        store.connector_fetches.load(Ordering::Relaxed),
        1,
        "repeated misses for the same (connector, secret) must hit negative_cache"
    );

    resolver.record_success("conn_1").await;
    resolver.record_success("conn_1").await;
    assert_eq!(store.connector_successes.load(Ordering::Relaxed), 1);

    resolver.record_failure("conn_1", "bad payload").await;
    resolver.record_failure("conn_1", "bad payload").await;
    assert_eq!(store.connector_failures.lock().unwrap().len(), 1);

    // Recording a failure invalidates the success throttle so recovery clears last_error promptly.
    resolver.record_success("conn_1").await;
    assert_eq!(store.connector_successes.load(Ordering::Relaxed), 2);

    // Alternating failures/successes stay bounded to at most 1 failure and 2 successes per interval.
    resolver.record_failure("conn_1", "bad payload").await;
    resolver.record_success("conn_1").await;
    assert_eq!(store.connector_failures.lock().unwrap().len(), 1);
    assert_eq!(store.connector_successes.load(Ordering::Relaxed), 2);
}

#[test]
fn schema_revision_accepts_newer_schemas_and_rejects_older_ones() {
    let needed = required_schema_revision();
    assert!(needed > 0, "generated SCHEMA_VERSION should be numeric");

    // Exactly current, and ahead of this binary: both writable. The second
    // is the rollout window — an org stamped at the new revision before the
    // matching binary ships keeps writing to its own ClickHouse instead of
    // silently falling back to Tinybird.
    assert!(schema_revision_is_compatible(&needed.to_string()));
    assert!(schema_revision_is_compatible(&(needed + 1).to_string()));

    // Behind this binary: the columns genuinely are not there yet.
    assert!(!schema_revision_is_compatible(&(needed - 1).to_string()));

    // Legacy content-hash revisions are not comparable — treated as older.
    assert!(!schema_revision_is_compatible("old-revision"));
    assert!(!schema_revision_is_compatible(""));
}

#[test]
fn schema_revision_compares_numerically_not_lexicographically() {
    // Revisions are stored as text, where "12" sorts *before* "9". A string
    // comparison would call an org at revision 12 "behind" revision 9 and
    // strand every org the moment the count reached double digits.
    assert!(schema_revision_at_least("12", 9), "12 is ahead of 9");
    assert!(!schema_revision_at_least("9", 12), "9 is behind 12");
    assert!(schema_revision_at_least("100", 99), "100 is ahead of 99");
}

#[tokio::test]
async fn clickhouse_target_resolver_requires_current_schema() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_clickhouse_target(
        "org_old",
        ClickHouseTargetRow {
            ch_url: "https://clickhouse.example".to_owned(),
            ch_user: "ingest".to_owned(),
            ch_password_ciphertext: None,
            ch_password_iv: None,
            ch_password_tag: None,
            ch_database: "maple".to_owned(),
            schema_version: "old-revision".to_owned(),
        },
    );

    let resolver = ClickHouseTargetResolver::new(store, None, 16);

    let target = resolver
        .resolve_clickhouse_target("org_old")
        .await
        .expect("target lookup should not fail");
    assert!(target.is_none());
}

#[tokio::test]
async fn clickhouse_target_resolver_decrypts_current_schema_password() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_clickhouse_target(
        "org_fixture",
        ClickHouseTargetRow {
            ch_url: format!("{CH_URL}/"),
            ch_user: "ingest".to_owned(),
            // The fixture password in v3 for this exact `ch_url`, trailing slash included.
            ch_password_ciphertext: Some(V3_CIPHERTEXT.to_owned()),
            ch_password_iv: Some(V3_IV.to_owned()),
            ch_password_tag: Some("jkCOg5e0Y+nPj6FCPR0IPA==".to_owned()),
            ch_database: "maple".to_owned(),
            schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
        },
    );

    let resolver = ClickHouseTargetResolver::new(
        store,
        Some(
            SecretKeyring::parse("BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU=", None).unwrap(),
        ),
        16,
    );

    let target = resolver
        .resolve_clickhouse_target("org_fixture")
        .await
        .expect("target lookup should not fail")
        .expect("target should resolve");
    assert_eq!(target.endpoint, CH_URL);
    assert_eq!(target.user, "ingest");
    assert_eq!(target.password, "ch-secret-123");
    assert_eq!(target.database, "maple");
}

#[tokio::test]
async fn clickhouse_target_resolver_rejects_password_over_http() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_clickhouse_target(
        "org_fixture",
        ClickHouseTargetRow {
            ch_url: "http://clickhouse.example/".to_owned(),
            ch_user: "ingest".to_owned(),
            // The fixture password sealed in v3 for this exact `ch_url`.
            ch_password_ciphertext: Some(V3_CIPHERTEXT.to_owned()),
            ch_password_iv: Some(V3_IV.to_owned()),
            ch_password_tag: Some("5P0wvEF8hm5nYU3du07Jtg==".to_owned()),
            ch_database: "maple".to_owned(),
            schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
        },
    );

    let resolver = ClickHouseTargetResolver::new(
        store,
        Some(
            SecretKeyring::parse("BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQU=", None).unwrap(),
        ),
        16,
    );

    let error = resolver
        .resolve_clickhouse_target("org_fixture")
        .await
        .expect_err("password-authenticated http endpoint should be rejected");
    assert!(error.contains("https"));
}

#[tokio::test]
async fn resolve_ingest_key_returns_none_when_hash_missing() {
    // Unknown key (e.g. before the API has written the row, or after a
    // reroll under a different HMAC) must produce Ok(None) so the caller
    // emits a 401 rather than crashing.
    let store = Arc::new(FakeKeyStore::default());
    let resolved = make_resolver(store)
        .resolve_ingest_key("maple_sk_unknown")
        .await
        .expect("resolve should succeed");
    assert!(resolved.is_none());
}

#[tokio::test]
async fn resolve_ingest_key_negative_caches_unknown_keys() {
    // A repeated unknown key must be answered from the negative cache, not
    // by a store lookup per request — that's the unauthenticated
    // DB-amplification path.
    let store = Arc::new(FakeKeyStore::default());
    let resolver = make_resolver(Arc::clone(&store));
    for _ in 0..3 {
        let resolved = resolver
            .resolve_ingest_key("maple_sk_unknown")
            .await
            .expect("resolve should succeed");
        assert!(resolved.is_none());
    }
    assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 1);
}

#[test]
fn source_token_prefix_infers_the_source_type() {
    assert!(matches!(
        infer_ingest_key_type("maple_src_abcdefghijklmnopqrstuvwxyz012345"),
        Some(IngestKeyType::Source)
    ));
    assert_eq!(IngestKeyType::Source.as_str(), "source");
    assert!(infer_ingest_key_type("maple_xk_abc").is_none());
}

#[tokio::test]
async fn source_token_resolves_from_sources_with_policy() {
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_src_resolves_from_custom_table_0000000";
    store.insert_source(
        raw_key,
        source_row(
            "org_custom",
            source_config(Some(r#"["logs"]"#), Some(10), "[]"),
        ),
    );
    let resolver = make_resolver(Arc::clone(&store));

    let resolved = resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("resolution should not fail")
        .expect("an enabled source resolves");
    assert_eq!(resolved.org_id, "org_custom");
    assert!(matches!(resolved.key_type, IngestKeyType::Source));
    let source = resolved.source.expect("source tokens carry their policy");
    assert_eq!(source.public_id, SOURCE_PUBLIC_ID);
    assert_eq!(source.rate_limit_rps, Some(10));
    assert!(source.allows(SourceSignal::Logs));
    assert!(!source.allows(SourceSignal::Traces));

    // A source token never falls through to the default key table.
    store.insert_private(
        "maple_src_only_in_default_table_000000000000",
        KeyRow {
            org_id: "org_wrong_table".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    assert!(resolver
        .resolve_ingest_key("maple_src_only_in_default_table_000000000000")
        .await
        .expect("resolution should not fail")
        .is_none());
}

#[tokio::test]
async fn accepted_source_data_records_its_use_once_per_interval() {
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_src_records_use_000000000000000000000";
    store.insert_source(
        raw_key,
        source_row("org_custom", source_config(None, None, "[]")),
    );
    let resolver = make_resolver(Arc::clone(&store));
    let resolved = resolver
        .resolve_ingest_key(raw_key)
        .await
        .expect("resolution should not fail")
        .expect("the key resolves");

    for _ in 0..3 {
        resolver.note_source_use(&resolved, false);
    }
    // The writes run on spawned tasks; give them a moment to land.
    for _ in 0..50 {
        if !store.source_uses.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        *store.source_uses.lock().unwrap(),
        vec![SOURCE_UUID.to_owned()]
    );
}

#[tokio::test]
async fn static_store_resolves_source_tokens_without_a_policy() {
    let store: Arc<dyn KeyStore> = Arc::new(StaticKeyStore {
        org_id: "org_static".to_owned(),
    });
    let resolver = IngestKeyResolver {
        store: Arc::clone(&store),
        lookup_hmac_key: "test-hmac-key".to_owned(),
        cache: Cache::builder().max_capacity(16).build(),
        last_known: ingest_key_last_known_cache(INGEST_KEY_STALE_GRACE),
        refresh_backoff: ingest_key_refresh_backoff_cache(INGEST_KEY_REFRESH_BACKOFF),
        negative_cache: Cache::builder().max_capacity(16).build(),
        routing: Arc::new(OrgRoutingResolver {
            store,
            cache: Cache::builder().max_capacity(16).build(),
            last_known: org_routing_last_known_cache(),
            refresh_backoff: org_routing_refresh_backoff_cache(),
            read_timeout: ORG_ROUTING_READ_TIMEOUT,
        }),
        recent_key_uses: recent_key_uses_cache(),
        recent_key_rejections: recent_key_rejections_cache(),
        in_flight_key_uses: Arc::new(DashMap::new()),
        in_flight_key_rejections: Arc::new(DashMap::new()),
        lookup_semaphore: key_lookup_semaphore(),
        refresh_lookup_semaphore: key_refresh_semaphore(),
        source_claims: source_claims_cache(Duration::from_mins(1)),
        blocked_keys: Arc::default(),
    };
    let resolved = resolver
        .resolve_ingest_key("maple_src_static_backend_key_0000000000000")
        .await
        .expect("resolution should not fail")
        .expect("the static store accepts any well-formed key");
    assert_eq!(resolved.org_id, "org_static");
    assert!(matches!(resolved.key_type, IngestKeyType::Source));
    assert!(resolved.source.is_none());
}

#[tokio::test]
async fn default_keys_resolve_the_org_default_source_with_the_key() {
    let store = Arc::new(FakeKeyStore::default());
    let org_key = KeyRow {
        org_id: "org_with_default".to_owned(),
        self_managed: false,
        clickhouse_ready: false,
    };
    store.insert_private("maple_sk_with_default", org_key.clone());
    store.insert_private(
        "maple_sk_without_default",
        KeyRow {
            org_id: "org_without_default".to_owned(),
            ..org_key
        },
    );
    store.insert_source_row("org_with_default", DEFAULT_SOURCE_UUID, "default");
    store.insert_source_row("org_with_default", INTEGRATION_SOURCE_UUID, "token");
    let resolver = make_resolver(Arc::clone(&store));

    for _ in 0..3 {
        let resolved = resolver
            .resolve_ingest_key("maple_sk_with_default")
            .await
            .unwrap()
            .expect("key resolves");
        assert_eq!(
            resolved.source_public_id(),
            Some(public_id(DEFAULT_SOURCE_UUID).as_str())
        );
        assert_eq!(resolved.source_row_id(), Some(DEFAULT_SOURCE_UUID));
    }
    // Read in the key's own query and cached with it: one lookup for three requests.
    assert_eq!(store.ingest_key_fetches.load(Ordering::Relaxed), 1);
    assert_eq!(store.source_row_fetches.load(Ordering::Relaxed), 0);

    let without = resolver
        .resolve_ingest_key("maple_sk_without_default")
        .await
        .unwrap()
        .expect("key resolves");
    assert_eq!(without.default_source, None);
    assert_eq!(without.source_public_id(), None);
}

#[tokio::test]
async fn source_claims_verify_pull_sources_of_the_org_and_cache_both_answers() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_source_row("org_a", INTEGRATION_SOURCE_UUID, "integration");
    // A push (token) source of the org itself is not claimable.
    store.insert_source_row("org_a", SOURCE_UUID, "token");
    store.insert_source_row("org_b", DEFAULT_SOURCE_UUID, "integration");
    let resolver = make_resolver(Arc::clone(&store));
    let own = public_id(INTEGRATION_SOURCE_UUID);
    let claims = vec![
        own.clone(),
        public_id(SOURCE_UUID),
        public_id(DEFAULT_SOURCE_UUID),
        "src_garbage!".to_owned(),
        "not-a-source".to_owned(),
    ];

    for _ in 0..2 {
        assert_eq!(
            resolver
                .verify_source_claims("org_a", claims.clone())
                .await
                .active,
            vec![own.clone()]
        );
    }
    // One query for the three decodable claims; the second pass is all cache.
    assert_eq!(store.source_row_fetches.load(Ordering::Relaxed), 1);
    assert_eq!(store.claim_lookups.lock().unwrap()[0].len(), 3);
    assert_eq!(
        resolver
            .verify_source_claims("org_b", vec![public_id(DEFAULT_SOURCE_UUID)])
            .await
            .active,
        vec![public_id(DEFAULT_SOURCE_UUID)]
    );
}

#[tokio::test]
async fn source_claims_are_deduped_and_capped_in_one_lookup() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_source_row("org_a", INTEGRATION_SOURCE_UUID, "integration");
    let resolver = make_resolver(Arc::clone(&store));
    let own = public_id(INTEGRATION_SOURCE_UUID);
    let mut claims = vec![own.clone(), own.clone()];
    claims.extend((0..2_000).map(|_| public_id(&uuid::Uuid::new_v4().to_string())));

    assert_eq!(
        resolver
            .verify_source_claims("org_a", claims.clone())
            .await
            .active,
        vec![own.clone()]
    );
    let lookups = store.claim_lookups.lock().unwrap().clone();
    assert_eq!(lookups.len(), 1, "one query per request");
    assert_eq!(lookups[0].len(), MAX_SOURCE_CLAIMS);
    assert_eq!(lookups[0][0], INTEGRATION_SOURCE_UUID);

    // A real claim past the cap is never looked up, so it stays unverified.
    // Seven claims answered above plus one undecodable: none reach the store.
    let mut late = claims[2..1 + MAX_SOURCE_CLAIMS].to_vec();
    late.push("src_garbage!".to_owned());
    late.push(own);
    assert!(resolver
        .verify_source_claims("org_a", late)
        .await
        .active
        .is_empty());
    assert_eq!(store.claim_lookups.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn a_cached_claim_of_a_timed_pause_resumes_at_its_deadline() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_source_row("org_a", INTEGRATION_SOURCE_UUID, "integration");
    store.pause_source(
        INTEGRATION_SOURCE_UUID,
        1,
        Some(current_time_millis() + 150),
    );
    let resolver = make_resolver(Arc::clone(&store));
    let own = public_id(INTEGRATION_SOURCE_UUID);

    let verified = resolver
        .verify_source_claims("org_a", vec![own.clone()])
        .await;
    assert_eq!(verified.paused, vec![own.clone()]);
    assert!(verified.active.is_empty());
    tokio::time::sleep(Duration::from_millis(200)).await;
    let verified = resolver
        .verify_source_claims("org_a", vec![own.clone()])
        .await;
    assert_eq!(verified.active, vec![own]);
    assert!(verified.paused.is_empty());
    // Judged from the cached window: no second lookup.
    assert_eq!(store.source_row_fetches.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn source_claim_lookup_errors_leave_claims_unverified_and_uncached() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_source_row("org_a", INTEGRATION_SOURCE_UUID, "integration");
    let resolver = make_resolver(Arc::clone(&store));
    let own = public_id(INTEGRATION_SOURCE_UUID);

    store.source_errors.store(true, Ordering::Relaxed);
    assert!(resolver
        .verify_source_claims("org_a", vec![own.clone()])
        .await
        .active
        .is_empty());
    store.source_errors.store(false, Ordering::Relaxed);
    assert_eq!(
        resolver
            .verify_source_claims("org_a", vec![own.clone()])
            .await
            .active,
        vec![own]
    );
    assert_eq!(store.source_row_fetches.load(Ordering::Relaxed), 2);
}

#[tokio::test]
async fn default_source_use_is_held_longer_and_skipped_for_claimed_batches() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_private(
        "maple_sk_default_use",
        KeyRow {
            org_id: "org_default_use".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    store.insert_source_row("org_default_use", DEFAULT_SOURCE_UUID, "default");
    let resolver = make_resolver(Arc::clone(&store));
    let resolved = resolver
        .resolve_ingest_key("maple_sk_default_use")
        .await
        .unwrap()
        .expect("key resolves");

    // A poller's batch (it kept a verified claim) is not default-source use.
    resolver.note_source_use(&resolved, true);
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert!(store.source_uses.lock().unwrap().is_empty());

    resolver.note_source_use(&resolved, false);
    for _ in 0..50 {
        if !store.source_uses.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(
        *store.source_uses.lock().unwrap(),
        vec![DEFAULT_SOURCE_UUID.to_owned()]
    );
    assert_eq!(
        resolver.recent_key_uses.get(DEFAULT_SOURCE_UUID).await,
        Some(DEFAULT_SOURCE_USE_WRITE_INTERVAL),
        "the default source is rewritten at most every five minutes"
    );
}

#[tokio::test]
async fn source_claims_are_accepted_only_for_integration_sources() {
    let store = Arc::new(FakeKeyStore::default());
    store.insert_source_row("org_kinds", DEFAULT_SOURCE_UUID, "default");
    store.insert_source_row("org_kinds", SOURCE_UUID, "token");
    store.insert_source_row("org_kinds", INTEGRATION_SOURCE_UUID, "integration");
    let resolver = make_resolver(Arc::clone(&store));

    let verified = resolver
        .verify_source_claims(
            "org_kinds",
            vec![
                public_id(DEFAULT_SOURCE_UUID),
                public_id(SOURCE_UUID),
                public_id(INTEGRATION_SOURCE_UUID),
            ],
        )
        .await;
    assert_eq!(verified.active, vec![public_id(INTEGRATION_SOURCE_UUID)]);
    assert!(verified.paused.is_empty());
}
