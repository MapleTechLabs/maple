use super::*;
use maple_ingest::usage_metrics::billable_gb;
use serde_json::Map as JsonMap;

use crate::cloudflare_logpush::{
    build_cloudflare_logs_request, handle_cloudflare_logpush_inner, parse_cloudflare_payload,
    parse_cloudflare_timestamp, LogpushOutcome, ParsedCloudflarePayload, CLOUDFLARE_LOGPUSH_SOURCE,
};
use crate::ResolvedCloudflareConnector;

#[test]
fn cloudflare_validation_payload_is_detected() {
    let parsed = parse_cloudflare_payload(br#"{"content":"tests"}"#).unwrap();
    assert!(matches!(parsed, ParsedCloudflarePayload::Validation));
}

#[test]
fn cloudflare_ndjson_payload_parses_multiple_records() {
    let parsed = parse_cloudflare_payload(
        br#"{"RayID":"a","EdgeResponseStatus":200}
{"RayID":"b","EdgeResponseStatus":503}"#,
    )
    .unwrap();

    match parsed {
        ParsedCloudflarePayload::Validation => panic!("expected records"),
        ParsedCloudflarePayload::Records(records) => {
            assert_eq!(records.len(), 2);
            assert_eq!(
                records[0].get("RayID").and_then(JsonValue::as_str),
                Some("a")
            );
            assert_eq!(
                records[1].get("RayID").and_then(JsonValue::as_str),
                Some("b")
            );
        }
    }
}

#[test]
fn cloudflare_timestamps_support_rfc3339_unix_and_unix_nano() {
    let rfc3339 = JsonValue::String("2025-03-07T12:34:56Z".to_owned());
    let unix = JsonValue::Number(serde_json::Number::from(1_741_351_296u64));
    let unix_nano = JsonValue::Number(serde_json::Number::from(1_741_351_296_123_456_789u64));

    assert_eq!(
        parse_cloudflare_timestamp(&rfc3339),
        Some(1_741_350_896_000_000_000)
    );
    assert_eq!(
        parse_cloudflare_timestamp(&unix),
        Some(1_741_351_296_000_000_000)
    );
    assert_eq!(
        parse_cloudflare_timestamp(&unix_nano),
        Some(1_741_351_296_123_456_789)
    );
}

#[test]
fn cloudflare_log_record_maps_body_severity_and_attributes() {
    let resolved = ResolvedCloudflareConnector {
        connector_id: "connector_1".to_owned(),
        org_id: "org_1".to_owned(),
        service_name: "cloudflare/example.com".to_owned(),
        zone_name: "example.com".to_owned(),
        dataset: "http_requests".to_owned(),
        secret_key_id: "secret".to_owned(),
        self_managed: false,
        clickhouse_ready: false,
        source: None,
        source_pause: PauseWindow::default(),
        retention: RetentionRow::default(),
    };
    let record = serde_json::from_str::<JsonMap<String, JsonValue>>(
        r#"{
                "EdgeStartTimestamp": "2025-03-07T12:34:56Z",
                "ClientRequestMethod": "GET",
                "ClientRequestHost": "example.com",
                "ClientRequestURI": "/status",
                "EdgeResponseStatus": 503,
                "RayID": "abc123",
                "ClientCountry": "US",
                "ZoneName": "example.com"
            }"#,
    )
    .unwrap();

    let otlp = build_cloudflare_logs_request(&resolved, vec![record]);
    let resource_log = &otlp.resource_logs[0];
    let log_record = &resource_log.scope_logs[0].log_records[0];

    assert_eq!(log_record.severity_text, "ERROR");
    assert_eq!(log_record.severity_number, 17);
    assert_eq!(
        log_record.body.as_ref().and_then(|body| match &body.value {
            Some(any_value::Value::StringValue(value)) => Some(value.as_str()),
            _ => None,
        }),
        Some("GET example.com/status -> 503")
    );

    let mut resource_values = std::collections::HashMap::new();
    for attribute in &resource_log.resource.as_ref().unwrap().attributes {
        if let Some(AnyValue {
            value: Some(any_value::Value::StringValue(value)),
        }) = &attribute.value
        {
            resource_values.insert(attribute.key.as_str(), value.as_str());
        }
    }
    assert_eq!(
        resource_values.get("maple_ingest_source"),
        Some(&CLOUDFLARE_LOGPUSH_SOURCE)
    );
    assert_eq!(
        resource_values.get("service.name"),
        Some(&"cloudflare/example.com")
    );

    let mut log_values = std::collections::HashMap::new();
    for attribute in &log_record.attributes {
        if let Some(AnyValue {
            value: Some(any_value::Value::StringValue(value)),
        }) = &attribute.value
        {
            log_values.insert(attribute.key.as_str(), value.as_str());
        }
    }

    assert_eq!(log_values.get("RayID"), Some(&"abc123"));
    assert_eq!(log_values.get("ClientCountry"), Some(&"US"));
}

#[tokio::test]
async fn logpush_gate_precedes_decode_and_admits_an_allowed_org() {
    let (forward_url, mut forward_rx) = spawn_forward_collector().await;
    let queue_dir = unique_main_test_dir("logpush-gate");
    let store = Arc::new(FakeKeyStore::default());
    for (connector_id, org_id) in [
        ("connector_denied", "org_logpush_denied"),
        ("connector_allowed", "org_logpush_allowed"),
    ] {
        store.insert_connector(
            connector_id,
            "connector-secret",
            ConnectorRow {
                org_id: org_id.to_owned(),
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
    }
    let state = with_autumn_denying(
        test_app_state(
            store,
            queue_dir.clone(),
            forward_url,
            Duration::from_millis(5),
        )
        .await,
        "org_logpush_denied",
    )
    .await;
    let push = |connector_id: &'static str, gzip: bool, body: &'static [u8]| {
        let state = &state;
        async move {
            let mut headers = HeaderMap::new();
            if gzip {
                headers.insert(CONTENT_ENCODING, "gzip".parse().unwrap());
            }
            handle_cloudflare_logpush_inner(
                state,
                connector_id,
                Some("connector-secret"),
                &headers,
                Bytes::from_static(body),
            )
            .await
        }
    };

    let (error, error_kind) = push("connector_denied", true, UNDECODABLE_BODY)
        .await
        .expect_err("a denied org must be refused");
    assert_eq!(error.status, StatusCode::PAYMENT_REQUIRED);
    assert_eq!(error_kind, "billing_limit");

    // An allowed org's validation ping and log batch both pass the gate.
    let (response, _, _, outcome) = push("connector_allowed", false, br#"{"content":"tests"}"#)
        .await
        .expect("a validation ping is accepted");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(outcome, LogpushOutcome::Validation);

    let (response, item_count, org_id, outcome) = push(
        "connector_allowed",
        false,
        b"{\"ClientRequestHost\":\"example.com\",\"EdgeResponseStatus\":200}\n\
          {\"ClientRequestHost\":\"example.com\",\"EdgeResponseStatus\":404}\n",
    )
    .await
    .expect("a log batch is accepted");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!((item_count, org_id.as_str()), (2, "org_logpush_allowed"));
    assert_eq!(outcome, LogpushOutcome::Accepted);
    tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
        .await
        .expect("an allowed batch is forwarded")
        .expect("forward channel should stay open");

    drop(std::fs::remove_dir_all(&queue_dir));
}

/// Two Cloudflare Logpush connectors of one org: `cf_with_source`, linked to
/// `INTEGRATION_SOURCE_UUID`, and `cf_without_source`, whose org has no OAuth link.
async fn cloudflare_logpush_state(
    name: &str,
) -> (
    AppState,
    Arc<FakeKeyStore>,
    PathBuf,
    tokio::sync::mpsc::UnboundedReceiver<Bytes>,
) {
    let (forward_url, forward_rx) = spawn_capturing_logs_collector().await;
    let queue_dir = unique_main_test_dir(name);
    let store = Arc::new(FakeKeyStore::default());
    for connector_id in ["cf_with_source", "cf_without_source"] {
        store.insert_connector(
            connector_id,
            "connector-secret",
            ConnectorRow {
                org_id: "org_cf_source".to_owned(),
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
    }
    store.insert_source_row("org_cf_source", INTEGRATION_SOURCE_UUID, "integration");
    store.link_connector_source("cf_with_source", INTEGRATION_SOURCE_UUID);
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;
    (state, store, queue_dir, forward_rx)
}

async fn cloudflare_push(
    state: &AppState,
    connector_id: &str,
) -> Result<(Response, usize, String, LogpushOutcome), (ApiError, &'static str)> {
    handle_cloudflare_logpush_inner(
        state,
        connector_id,
        Some("connector-secret"),
        &HeaderMap::new(),
        Bytes::from_static(CLOUDFLARE_BATCH),
    )
    .await
}

#[tokio::test]
async fn cloudflare_logpush_stamps_and_uses_its_connector_source_only_when_it_has_one() {
    let (state, store, queue_dir, mut forward_rx) =
        cloudflare_logpush_state("cloudflare-logpush-source").await;

    let mut stamped = Vec::new();
    for connector_id in ["cf_with_source", "cf_without_source"] {
        let (response, item_count, _, outcome) = cloudflare_push(&state, connector_id)
            .await
            .expect("a log batch is accepted");
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!((item_count, outcome), (1, LogpushOutcome::Accepted));
        let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("the batch is forwarded")
            .expect("forward channel should stay open");
        let forwarded =
            ExportLogsServiceRequest::decode(forwarded).expect("forwarded protobuf");
        let resource = forwarded.resource_logs[0]
            .resource
            .as_ref()
            .expect("resource");
        stamped.push(string_attributes(&resource.attributes).remove("maple_source_id"));
    }
    assert_eq!(
        stamped,
        vec![Some(public_id(INTEGRATION_SOURCE_UUID)), None]
    );
    assert_eq!(
        recorded_key_uses(&store).await,
        vec![INTEGRATION_SOURCE_UUID.to_owned()]
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn cloudflare_logpush_acks_and_drops_while_its_source_is_paused() {
    let (state, store, queue_dir, mut forward_rx) =
        cloudflare_logpush_state("cloudflare-logpush-paused").await;
    store.pause_source(INTEGRATION_SOURCE_UUID, 1, None);

    let (response, item_count, org_id, outcome) = cloudflare_push(&state, "cf_with_source")
        .await
        .expect("a paused source's batch is acked");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        (item_count, org_id.as_str(), outcome),
        (0, "org_cf_source", LogpushOutcome::SourcePaused)
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
            .await
            .is_err(),
        "nothing may be stored while the source is paused"
    );
    assert!(recorded_key_uses(&store).await.is_empty());
    assert_eq!(store.connector_successes.load(Ordering::Relaxed), 0);

    // The org's other connector has no source, so it is not paused with it.
    let (_, item_count, _, outcome) = cloudflare_push(&state, "cf_without_source")
        .await
        .expect("a log batch is accepted");
    assert_eq!((item_count, outcome), (1, LogpushOutcome::Accepted));

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn cloudflare_batches_meter_only_what_the_rules_leave() {
    let (state, store, queue_dir, mut forward_rx) =
        cloudflare_logpush_state("rules-cloudflare-meter").await;
    // Drops the INFO (200) record and keeps the WARN (404) one.
    store.set_ingest_rules(
        "org_cf_source",
        &[serde_json::json!({
            "signals": ["logs"],
            "conditions": [{ "field": "severity", "op": "lt", "value": "warn" }],
            "action": { "_tag": "drop", "keepPercent": 0 }
        })],
    );
    let state = with_ingest_rules(state, &store);
    let (state, mut autumn_rx) = with_fake_autumn(state).await;
    const BATCH: &[u8] = b"{\"ClientRequestHost\":\"example.com\",\"EdgeResponseStatus\":200}\n\
        {\"ClientRequestHost\":\"example.com\",\"EdgeResponseStatus\":404}\n";

    let (response, ..) = handle_cloudflare_logpush_inner(
        &state,
        "cf_without_source",
        Some("connector-secret"),
        &HeaderMap::new(),
        Bytes::from_static(BATCH),
    )
    .await
    .expect("accepted");
    assert_eq!(response.status(), StatusCode::OK);
    let forwarded = next_forwarded_logs(&mut forward_rx).await;
    assert_eq!(forwarded.resource_logs[0].scope_logs[0].log_records.len(), 1);
    let calls = drain_autumn_calls(&mut autumn_rx).await;
    let tracked = tracked(&calls);
    let unscaled = billable_gb(BATCH.len() as u64);
    assert_eq!(tracked.len(), 1, "{tracked:?}");
    assert_eq!(tracked[0].0, "logs");
    assert!(tracked[0].1 > 0.0 && tracked[0].1 < unscaled, "{} of {unscaled}", tracked[0].1);

    drop(std::fs::remove_dir_all(&queue_dir));
}
