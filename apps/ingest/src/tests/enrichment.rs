use super::*;
use maple_ingest::ai_session;
use maple_ingest::vercel_ai_gateway_drain;
use maple_ingest::vercel_event_drains::EventDrain;
use maple_ingest::vercel_logs;

use crate::enrichment::{
    apply_header_source_claim, claimed_source_ids, enrich_resource_attributes, stamp_drain_source,
    SOURCE_ID_HEADER,
};
use crate::otlp_ingest::{handle_signal_inner, Ingress};
use crate::payload::{decode_vercel_ai_gateway, decode_vercel_event_drain, decode_vercel_logs};
use crate::resolvers::{MAX_SOURCE_CLAIMS, SOURCE_USE_WRITE_INTERVAL};
use crate::sources::{SourcePolicy, SourceRef, MAX_PUBLIC_ID_LEN};
use crate::INGEST_SOURCE;

#[test]
fn enrichment_overwrites_tenant_fields() {
    let mut attributes = vec![
        KeyValue {
            key: "org_id".to_owned(),
            key_strindex: 0,
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue("spoofed".to_owned())),
            }),
        },
        KeyValue {
            key: "maple_org_id".to_owned(),
            key_strindex: 0,
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValue("spoofed".to_owned())),
            }),
        },
    ];

    let resolved = ResolvedIngestKey {
        org_id: "org_real".to_owned(),
        key_type: IngestKeyType::Private,
        key_id: "abc".to_owned(),
        self_managed: false,
        clickhouse_ready: false,
        source: None,
        default_source: None,
        org_retention: RetentionOverrides::default(),
        retention: RetentionStamps::default(),
    };

    enrich_resource_attributes(&mut attributes, &resolved, &[]);

    let mut values = std::collections::HashMap::new();
    for attribute in &attributes {
        if let Some(AnyValue {
            value: Some(any_value::Value::StringValue(value)),
        }) = &attribute.value
        {
            values.insert(attribute.key.clone(), value.clone());
        }
    }

    assert_eq!(values.get("maple_org_id"), Some(&"org_real".to_owned()));
    assert_eq!(
        values.get("maple_ingest_key_type"),
        Some(&"private".to_owned())
    );
    assert_eq!(
        values.get("maple_ingest_source"),
        Some(&INGEST_SOURCE.to_owned())
    );
    assert!(!values.contains_key("org_id"));
}

#[test]
fn vercel_ai_gateway_requests_reach_agent_sessions_as_gateway_calls() {
    let mut decoded = decode_vercel_ai_gateway(
        br#"[{"eventType":"request","generationId":"gen_1","gatewayTimestamp":1794307651806,"requestDurationMs":1315,"responseStatusCode":200,"provider":"openai","model":"openai/gpt-4o-mini","modelType":"language","inputTokens":107,"outputTokens":33,"cost":"0.00022785","costCurrency":"USD"}]"#,
    )
    .expect("a drain delivery decodes");
    enrich_decoded_payload(&mut decoded, &test_key(), &[]);
    stamp_drain_source(&mut decoded, vercel_ai_gateway_drain::INGEST_SOURCE);
    let DecodedPayload::Traces(request) = decoded else {
        panic!("an AI Gateway delivery decodes to traces");
    };
    let resource_spans = &request.resource_spans[0];
    let string_value = |attributes: &[KeyValue], key: &str| {
        attributes
            .iter()
            .find(|attribute| attribute.key == key)
            .and_then(|attribute| match attribute.value.clone()?.value? {
                any_value::Value::StringValue(value) => Some(value),
                _ => None,
            })
    };
    let resource = &resource_spans.resource.as_ref().unwrap().attributes;
    assert_eq!(
        string_value(resource, "maple_ingest_source").as_deref(),
        Some(vercel_ai_gateway_drain::INGEST_SOURCE)
    );
    let span = &resource_spans.scope_spans[0].spans[0];
    assert_eq!(
        string_value(&span.attributes, ai_session::VENDOR_ID_ATTR).as_deref(),
        Some("vercel_ai_gateway")
    );
    assert_eq!(
        string_value(&span.attributes, "gen_ai.usage.cost").as_deref(),
        Some("0.00022785")
    );
}

#[test]
fn vercel_logs_keep_the_drain_source_through_enrichment() {
    let mut decoded = decode_vercel_logs(br#"{"projectId":"prj_1"}"#)
        .expect("a drain delivery decodes");
    // The handler's order: enrichment, then the drain's own source.
    enrich_decoded_payload(&mut decoded, &test_key(), &[]);
    stamp_drain_source(&mut decoded, vercel_logs::INGEST_SOURCE);
    let DecodedPayload::Logs(request) = decoded else {
        panic!("a drain delivery decodes to logs");
    };
    let attributes = &request.resource_logs[0]
        .resource
        .as_ref()
        .unwrap()
        .attributes;
    let value = |key: &str| {
        attributes
            .iter()
            .find(|attribute| attribute.key == key)
            .and_then(|attribute| attribute.value.clone()?.value)
    };
    assert_eq!(
        value("maple_ingest_source"),
        Some(any_value::Value::StringValue(
            vercel_logs::INGEST_SOURCE.to_owned()
        ))
    );
    assert_eq!(
        value("maple_org_id"),
        Some(any_value::Value::StringValue("org_real".to_owned()))
    );
}

#[test]
fn vercel_event_drains_reach_logs_under_their_own_source() {
    let mut decoded = decode_vercel_event_drain(
        EventDrain::AuditLog,
        br#"[{"schema":"vercel.audit_log.v1","id":"evt_1","teamId":"team_1","action":"drain-created","timestamp":1694723400000,"actor":{"type":"user","id":"usr_1","name":"Test User"}}]"#,
    )
    .expect("a drain delivery decodes");
    enrich_decoded_payload(&mut decoded, &test_key(), &[]);
    stamp_drain_source(&mut decoded, EventDrain::AuditLog.ingest_source());
    let DecodedPayload::Logs(request) = decoded else {
        panic!("an Audit Log delivery decodes to logs");
    };
    let resource_logs = &request.resource_logs[0];
    let attributes = &resource_logs.resource.as_ref().unwrap().attributes;
    let value = |key: &str| {
        attributes
            .iter()
            .find(|attribute| attribute.key == key)
            .and_then(|attribute| attribute.value.clone()?.value)
    };
    let string = |value: &str| Some(any_value::Value::StringValue(value.to_owned()));
    assert_eq!(
        value("maple_ingest_source"),
        string("vercel_audit_log_drain")
    );
    assert_eq!(value("service.name"), string("vercel-audit-log"));
    assert_eq!(value("maple_org_id"), string("org_real"));
    assert_eq!(
        resource_logs.scope_logs[0].log_records[0]
            .body
            .clone()
            .unwrap()
            .value,
        string("drain-created by Test User")
    );
}

/// Enrichment still has to reach a request whose resource we normalized away.
#[test]
fn enrichment_applies_to_a_payload_with_no_resource() {
    let decoded = decode_json(
        Signal::Logs,
        r#"{"resourceLogs":[{"resource":{},"scopeLogs":[{"logRecords":[{"timeUnixNano":"1"}]}]}]}"#,
    )
    .expect("payload accepted");

    let DecodedPayload::Logs(request) = decoded else {
        panic!("expected logs");
    };
    let attributes = &request.resource_logs[0]
        .resource
        .as_ref()
        .expect("resource re-inserted")
        .attributes;
    assert!(attributes.iter().any(|a| a.key == "maple_org_id"
        && matches!(
            &a.value,
            Some(AnyValue { value: Some(any_value::Value::StringValue(v)) }) if v == "org_real"
        )));
}

/// Decode-time enrichment stamps AI vendor/session attributes onto spans,
/// so both the native rows and the forwarded OTLP payload carry them.
#[test]
fn enrichment_stamps_ai_vendor_attributes_on_spans() {
    let decoded = decode_json(
        Signal::Traces,
        r#"{"resourceSpans":[{"resource":{"attributes":[]},"scopeSpans":[{"scope":{"name":"@mastra/otel-exporter"},"spans":[{"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","name":"agent.generate","startTimeUnixNano":"1753660000000000000","endTimeUnixNano":"1753660000000000001","attributes":[{"key":"gen_ai.conversation.id","value":{"stringValue":"conv-42"}},{"key":"maple_ai.vendor.id","value":{"stringValue":"spoofed"}}]}]}]}]}"#,
    )
    .expect("payload accepted");

    let DecodedPayload::Traces(request) = decoded else {
        panic!("expected traces");
    };
    let attributes = &request.resource_spans[0].scope_spans[0].spans[0].attributes;
    let value = |key: &str| {
        attributes
            .iter()
            .find(|a| a.key == key)
            .map(|a| match &a.value {
                Some(AnyValue {
                    value: Some(any_value::Value::StringValue(v)),
                }) => v.clone(),
                other => panic!("expected string value for {key}, got {other:?}"),
            })
    };
    assert_eq!(value("maple_ai.vendor.id").as_deref(), Some("mastra"));
    assert_eq!(value("maple_ai.vendor.version").as_deref(), Some("0"));
    assert_eq!(value("maple_ai.session.id").as_deref(), Some("conv-42"));
    assert_eq!(
        attributes
            .iter()
            .filter(|a| a.key == "maple_ai.vendor.id")
            .count(),
        1,
        "the spoofed customer stamp must be stripped, not kept alongside ours"
    );
}

#[test]
fn source_overrides_apply_before_the_maple_stamps() {
    let policy = SourcePolicy::from_row(&source_config(
        None,
        None,
        r#"[{"key":"service.name","value":"checkout","mode":"set"},
                {"key":"deployment.environment","value":"prod","mode":"default"},
                {"key":"team","value":"payments","mode":"default"},
                {"key":"maple_ingest_source","value":"spoofed","mode":"set"},
                {"key":"maple_org_id","value":"org_evil","mode":"set"}]"#,
    ));
    let resolved = ResolvedIngestKey {
        org_id: "org_real".to_owned(),
        key_type: IngestKeyType::Source,
        key_id: "abc".to_owned(),
        self_managed: false,
        clickhouse_ready: false,
        source: Some(Arc::new(policy)),
        default_source: None,
        org_retention: RetentionOverrides::default(),
        retention: RetentionStamps::default(),
    };
    let mut attributes = vec![
        string_attribute("service.name", "from-sdk"),
        string_attribute("deployment.environment", "staging"),
        string_attribute("maple_source_id", "spoofed"),
    ];

    enrich_resource_attributes(&mut attributes, &resolved, &[]);
    let values = string_attributes(&attributes);

    assert_eq!(values["service.name"], "checkout");
    assert_eq!(values["deployment.environment"], "staging");
    assert_eq!(values["team"], "payments");
    assert_eq!(values["maple_org_id"], "org_real");
    assert_eq!(values["maple_ingest_key_type"], "source");
    assert_eq!(values["maple_ingest_source"], INGEST_SOURCE);
    assert_eq!(values["maple_source_id"], SOURCE_PUBLIC_ID);
    assert_eq!(
        attributes
            .iter()
            .filter(|attribute| attribute.key == "service.name")
            .count(),
        1
    );
}

#[test]
fn default_keys_without_a_default_source_strip_the_source_stamp() {
    // A sender-supplied source id that is not verified must not survive a default key.
    let mut attributes = vec![
        string_attribute("service.name", "from-sdk"),
        string_attribute("maple_source_id", "src_spoofed"),
    ];
    enrich_resource_attributes(&mut attributes, &test_key(), &[]);
    let values = string_attributes(&attributes);
    assert_eq!(values["service.name"], "from-sdk");
    assert_eq!(values["maple_ingest_key_type"], "private");
    assert!(!values.contains_key("maple_source_id"));
}

fn default_key_with_source() -> ResolvedIngestKey {
    ResolvedIngestKey {
        default_source: SourceRef::from_id(DEFAULT_SOURCE_UUID.to_owned()),
        ..test_key()
    }
}

fn stamped_source_id(
    claim: Option<&str>,
    resolved: &ResolvedIngestKey,
    verified: &[String],
) -> Option<String> {
    let mut attributes = vec![string_attribute("service.name", "from-sdk")];
    if let Some(claim) = claim {
        attributes.push(string_attribute("maple_source_id", claim));
    }
    enrich_resource_attributes(&mut attributes, resolved, verified);
    assert_eq!(
        attributes
            .iter()
            .filter(|attribute| attribute.key == "maple_source_id")
            .count(),
        usize::from(string_attributes(&attributes).contains_key("maple_source_id")),
    );
    string_attributes(&attributes).remove("maple_source_id")
}

#[test]
fn default_keys_stamp_the_default_source_unless_a_verified_claim_names_another() {
    let resolved = default_key_with_source();
    let default_id = public_id(DEFAULT_SOURCE_UUID);
    let integration_id = public_id(INTEGRATION_SOURCE_UUID);
    let verified = vec![integration_id.clone()];

    assert_eq!(
        stamped_source_id(None, &resolved, &verified),
        Some(default_id.clone())
    );
    // An integration poller's own source, verified as this org's, is kept.
    assert_eq!(
        stamped_source_id(Some(&integration_id), &resolved, &verified),
        Some(integration_id.clone())
    );
    // Unknown or foreign ids and undecodable values give way to the default.
    let foreign = public_id(SOURCE_UUID);
    assert_eq!(
        stamped_source_id(Some(&foreign), &resolved, &verified),
        Some(default_id.clone())
    );
    assert_eq!(
        stamped_source_id(Some("src_not-base58!"), &resolved, &verified),
        Some(default_id)
    );
    // With no default source an unverified claim is removed.
    assert_eq!(
        stamped_source_id(Some(&foreign), &test_key(), &verified),
        None
    );
    assert_eq!(
        stamped_source_id(Some(&integration_id), &test_key(), &verified),
        Some(integration_id)
    );
}

#[test]
fn source_tokens_always_overwrite_the_sender_source_id() {
    let resolved = ResolvedIngestKey {
        key_type: IngestKeyType::Source,
        source: Some(Arc::new(SourcePolicy::from_row(&source_config(
            None, None, "[]",
        )))),
        ..test_key()
    };
    let claimed = public_id(INTEGRATION_SOURCE_UUID);
    // Even a claim some caller verified never wins over the token's own source.
    assert_eq!(
        stamped_source_id(Some(&claimed), &resolved, std::slice::from_ref(&claimed)),
        Some(SOURCE_PUBLIC_ID.to_owned())
    );
    assert!(!resolved.accepts_source_claims());
}

#[test]
fn claims_are_collected_once_and_only_for_default_keys() {
    let claimed = public_id(INTEGRATION_SOURCE_UUID);
    let mut request = test_log_request("claims");
    request.resource_logs[0]
        .resource
        .as_mut()
        .expect("resource")
        .attributes
        .push(string_attribute("maple_source_id", &claimed));
    let duplicate = request.resource_logs[0].clone();
    request.resource_logs.push(duplicate);
    let decoded = DecodedPayload::Logs(request);

    assert_eq!(claimed_source_ids(&decoded, &test_key()), vec![claimed]);
    let token = ResolvedIngestKey {
        key_type: IngestKeyType::Source,
        ..test_key()
    };
    assert!(claimed_source_ids(&decoded, &token).is_empty());
}

#[tokio::test]
async fn default_key_end_to_end_keeps_verified_claims_and_records_unclaimed_default_use() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let queue_dir = unique_main_test_dir("default-source-e2e");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_default_source_e2e";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_default_e2e".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    store.insert_source_row("org_default_e2e", DEFAULT_SOURCE_UUID, "default");
    store.insert_source_row("org_default_e2e", INTEGRATION_SOURCE_UUID, "integration");
    store.insert_source_row("org_someone_else", SOURCE_UUID, "token");
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;
    let mut request = test_log_request("claims");
    let template = request.resource_logs[0].clone();
    request.resource_logs.clear();
    let claims = [
        Some(public_id(INTEGRATION_SOURCE_UUID)),
        Some(public_id(SOURCE_UUID)),
        Some("src_garbage!".to_owned()),
        None,
    ];
    for claim in &claims {
        let mut resource_logs = template.clone();
        if let Some(claim) = claim {
            let resource = resource_logs.resource.as_mut().expect("resource");
            resource
                .attributes
                .push(string_attribute("maple_source_id", claim));
        }
        request.resource_logs.push(resource_logs);
    }

    let (response, ..) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        Bytes::from(request.encode_to_vec()),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("default key traffic is accepted");
    assert_eq!(response.status(), StatusCode::OK);
    let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
        .await
        .expect("the export is forwarded")
        .expect("forward channel should stay open");
    let forwarded = ExportLogsServiceRequest::decode(forwarded).expect("forwarded protobuf");
    let stamped: Vec<String> = forwarded
        .resource_logs
        .iter()
        .map(|resource_logs| {
            let resource = resource_logs.resource.as_ref().expect("resource");
            string_attributes(&resource.attributes)["maple_source_id"].clone()
        })
        .collect();
    let default_id = public_id(DEFAULT_SOURCE_UUID);
    assert_eq!(
        stamped,
        vec![
            public_id(INTEGRATION_SOURCE_UUID),
            default_id.clone(),
            default_id.clone(),
            default_id,
        ]
    );
    // The batch kept a poller's claim: its source is used, the default source is not.
    assert_eq!(
        recorded_key_uses(&store).await,
        vec![INTEGRATION_SOURCE_UUID.to_owned()]
    );

    let (response, ..) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        Bytes::from(test_log_request("no claims").encode_to_vec()),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("default key traffic is accepted");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        recorded_key_uses(&store).await,
        vec![
            INTEGRATION_SOURCE_UUID.to_owned(),
            DEFAULT_SOURCE_UUID.to_owned()
        ]
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

fn header_claimed_logs(header: Option<&str>, own_claim: Option<&str>) -> DecodedPayload {
    let mut request = test_log_request("header claim");
    let mut claimed = request.resource_logs[0].clone();
    if let Some(own_claim) = own_claim {
        claimed
            .resource
            .as_mut()
            .expect("resource")
            .attributes
            .push(string_attribute("maple_source_id", own_claim));
    }
    request.resource_logs.push(claimed);
    request.resource_logs.push(ResourceLogs::default());
    let mut decoded = DecodedPayload::Logs(request);
    let mut headers = HeaderMap::new();
    if let Some(header) = header {
        headers.insert(SOURCE_ID_HEADER, header.parse().expect("header value"));
    }
    apply_header_source_claim(&mut decoded, &headers, &test_key());
    decoded
}

#[test]
fn the_source_header_claims_every_resource_without_its_own() {
    let header = public_id(INTEGRATION_SOURCE_UUID);
    let own = public_id(SOURCE_UUID);
    assert_eq!(
        resource_claims(&header_claimed_logs(Some(&header), Some(&own))),
        vec![Some(header.clone()), Some(own), Some(header)]
    );
    assert_eq!(
        resource_claims(&header_claimed_logs(Some("  "), None)),
        vec![None, None, None]
    );
    let oversized = "s".repeat(MAX_PUBLIC_ID_LEN + 1);
    assert_eq!(
        resource_claims(&header_claimed_logs(Some(&oversized), None)),
        vec![None, None, None]
    );
}

#[test]
fn the_source_header_is_ignored_for_source_tokens() {
    let mut decoded = DecodedPayload::Logs(test_log_request("token"));
    let mut headers = HeaderMap::new();
    headers.insert(
        SOURCE_ID_HEADER,
        public_id(INTEGRATION_SOURCE_UUID)
            .parse()
            .expect("header value"),
    );
    let token = ResolvedIngestKey {
        key_type: IngestKeyType::Source,
        ..test_key()
    };
    apply_header_source_claim(&mut decoded, &headers, &token);
    assert_eq!(resource_claims(&decoded), vec![None]);
}

#[tokio::test]
async fn header_claims_are_verified_like_attribute_claims() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let queue_dir = unique_main_test_dir("header-source-claim");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_header_source_claim";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_header_claim".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    store.insert_source_row("org_header_claim", DEFAULT_SOURCE_UUID, "default");
    store.insert_source_row("org_header_claim", INTEGRATION_SOURCE_UUID, "integration");
    store.insert_source_row("org_someone_else", SOURCE_UUID, "token");
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;

    let mut stamped = Vec::new();
    for header in [public_id(INTEGRATION_SOURCE_UUID), public_id(SOURCE_UUID)] {
        let mut headers = test_headers(raw_key);
        headers.insert(SOURCE_ID_HEADER, header.parse().expect("header value"));
        let (response, ..) = handle_signal_inner(
            &state,
            &headers,
            Bytes::from(test_log_request("header claim").encode_to_vec()),
            Ingress::Otlp(Signal::Logs),
        )
        .await
        .expect("default key traffic is accepted");
        assert_eq!(response.status(), StatusCode::OK);
        let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
            .await
            .expect("the export is forwarded")
            .expect("forward channel should stay open");
        let forwarded =
            ExportLogsServiceRequest::decode(forwarded).expect("forwarded protobuf");
        let resource = forwarded.resource_logs[0]
            .resource
            .as_ref()
            .expect("resource");
        stamped.push(string_attributes(&resource.attributes)["maple_source_id"].clone());
    }
    // The org's own source is kept; another org's id gives way to the default source.
    assert_eq!(
        stamped,
        vec![
            public_id(INTEGRATION_SOURCE_UUID),
            public_id(DEFAULT_SOURCE_UUID)
        ]
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn paused_pull_source_claims_drop_only_their_resources() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let queue_dir = unique_main_test_dir("paused-pull-source");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_paused_pull_source";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_paused".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    store.insert_source_row("org_paused", DEFAULT_SOURCE_UUID, "default");
    store.insert_source_row("org_paused", INTEGRATION_SOURCE_UUID, "integration");
    store.insert_source_row("org_paused", SOURCE_UUID, "integration");
    // One paused until resumed; one whose timed pause already ended.
    store.pause_source(INTEGRATION_SOURCE_UUID, 1, None);
    store.pause_source(SOURCE_UUID, 1, Some(2));
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;
    let request_with = |claims: &[Option<String>]| {
        let mut request = test_log_request("paused");
        let template = request.resource_logs[0].clone();
        request.resource_logs = claims
            .iter()
            .map(|claim| {
                let mut resource_logs = template.clone();
                if let Some(claim) = claim {
                    let resource = resource_logs.resource.as_mut().expect("resource");
                    resource
                        .attributes
                        .push(string_attribute("maple_source_id", claim));
                }
                resource_logs
            })
            .collect();
        Bytes::from(request.encode_to_vec())
    };
    let paused = Some(public_id(INTEGRATION_SOURCE_UUID));

    let (response, ..) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        request_with(&[paused.clone(), Some(public_id(SOURCE_UUID)), None]),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("default key traffic is accepted");
    assert_eq!(response.status(), StatusCode::OK);
    let forwarded = tokio::time::timeout(Duration::from_secs(2), forward_rx.recv())
        .await
        .expect("the kept resources are forwarded")
        .expect("forward channel should stay open");
    let forwarded = ExportLogsServiceRequest::decode(forwarded).expect("forwarded protobuf");
    let stamped: Vec<String> = forwarded
        .resource_logs
        .iter()
        .map(|resource_logs| {
            let resource = resource_logs.resource.as_ref().expect("resource");
            string_attributes(&resource.attributes)["maple_source_id"].clone()
        })
        .collect();
    assert_eq!(
        stamped,
        vec![public_id(SOURCE_UUID), public_id(DEFAULT_SOURCE_UUID)]
    );

    // Only paused resources: success to the sender, nothing forwarded.
    let (response, item_count, ..) = handle_signal_inner(
        &state,
        &test_headers(raw_key),
        request_with(&[paused.clone(), paused.clone()]),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("a paused source's batch is acked");
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(item_count, 0);
    assert!(
        tokio::time::timeout(Duration::from_millis(100), forward_rx.recv())
            .await
            .is_err(),
        "a paused source's batch must not be forwarded"
    );
    // A poller's batch, even with unclaimed resources beside a paused claim, is not default use.
    // Only the unpaused claim whose data was kept counts as used.
    handle_signal_inner(
        &state,
        &test_headers(raw_key),
        request_with(&[paused, None]),
        Ingress::Otlp(Signal::Logs),
    )
    .await
    .expect("default key traffic is accepted");
    assert_eq!(
        recorded_key_uses(&store).await,
        vec![SOURCE_UUID.to_owned()]
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn paused_drops_meter_only_the_rest_and_the_claim_cap_is_no_bypass() {
    let (forward_url, mut forward_rx) = spawn_capturing_logs_collector().await;
    let queue_dir = unique_main_test_dir("paused-pull-metering");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_paused_pull_metering";
    let org = "org_paused_meter";
    let key = KeyRow {
        org_id: org.to_owned(),
        self_managed: false,
        clickhouse_ready: false,
    };
    store.insert_private(raw_key, key);
    store.insert_source_row(org, DEFAULT_SOURCE_UUID, "default");
    store.insert_source_row(org, INTEGRATION_SOURCE_UUID, "integration");
    store.pause_source(INTEGRATION_SOURCE_UUID, 1, None);
    let others: Vec<String> = (0..MAX_SOURCE_CLAIMS)
        .map(|_| uuid::Uuid::new_v4().to_string())
        .collect();
    for id in &others {
        store.insert_source_row(org, id, "integration");
    }
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;
    let paused = Some(public_id(INTEGRATION_SOURCE_UUID));
    let send = |claims: Vec<Option<String>>| {
        let mut request = test_log_request("metering");
        let template = request.resource_logs[0].clone();
        request.resource_logs = claims
            .iter()
            .map(|claim| {
                let mut resource_logs = template.clone();
                if let Some(claim) = claim {
                    let resource = resource_logs.resource.as_mut().expect("resource");
                    resource
                        .attributes
                        .push(string_attribute("maple_source_id", claim));
                }
                resource_logs
            })
            .collect();
        let body = request.encode_to_vec();
        let state = &state;
        async move {
            let len = body.len();
            let (.., metered) = handle_signal_inner(
                state,
                &test_headers(raw_key),
                Bytes::from(body),
                Ingress::Otlp(Signal::Logs),
            )
            .await
            .expect("default key traffic is accepted");
            (len, metered)
        }
    };
    async fn forwarded_resources(
        rx: &mut tokio::sync::mpsc::UnboundedReceiver<Bytes>,
    ) -> usize {
        let body = tokio::time::timeout(Duration::from_secs(2), rx.recv())
            .await
            .expect("forwarded")
            .expect("forward channel should stay open");
        ExportLogsServiceRequest::decode(body)
            .expect("protobuf")
            .resource_logs
            .len()
    }

    // Nothing dropped: metered exactly as received.
    let (len, metered) = send(vec![None]).await;
    assert_eq!(metered, len);
    assert_eq!(forwarded_resources(&mut forward_rx).await, 1);
    // Half dropped: only the retained share is metered.
    let (len, metered) = send(vec![paused.clone(), None]).await;
    assert!(metered > 0 && metered < len, "{metered} of {len}");
    assert_eq!(forwarded_resources(&mut forward_rx).await, 1);

    // The paused claim comes after the cap's worth of others: still dropped.
    let mut claims: Vec<Option<String>> = others.iter().map(|id| Some(public_id(id))).collect();
    claims.extend([paused, None]);
    let (len, metered) = send(claims).await;
    assert!(metered < len);
    assert_eq!(
        forwarded_resources(&mut forward_rx).await,
        MAX_SOURCE_CLAIMS + 1
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}

#[tokio::test]
async fn a_verified_claim_records_use_for_its_source_once_per_interval() {
    let (forward_url, _forward_rx) = spawn_capturing_logs_collector().await;
    let queue_dir = unique_main_test_dir("claimed-source-use");
    let store = Arc::new(FakeKeyStore::default());
    let raw_key = "maple_sk_claimed_source_use";
    store.insert_private(
        raw_key,
        KeyRow {
            org_id: "org_claimed_use".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
        },
    );
    store.insert_source_row("org_claimed_use", DEFAULT_SOURCE_UUID, "default");
    store.insert_source_row("org_claimed_use", INTEGRATION_SOURCE_UUID, "integration");
    // A token source claimed with the default key is not verified, so not used.
    store.insert_source_row("org_claimed_use", SOURCE_UUID, "token");
    let state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        forward_url,
        Duration::from_secs(30),
    )
    .await;
    let mut request = test_log_request("claimed use");
    let template = request.resource_logs[0].clone();
    request.resource_logs = [INTEGRATION_SOURCE_UUID, SOURCE_UUID]
        .iter()
        .map(|id| {
            let mut resource_logs = template.clone();
            let resource = resource_logs.resource.as_mut().expect("resource");
            resource
                .attributes
                .push(string_attribute("maple_source_id", &public_id(id)));
            resource_logs
        })
        .collect();
    let body = Bytes::from(request.encode_to_vec());

    for _ in 0..2 {
        let (response, ..) =
            handle_signal_inner(&state, &test_headers(raw_key), body.clone(), Ingress::Otlp(Signal::Logs))
                .await
                .expect("default key traffic is accepted");
        assert_eq!(response.status(), StatusCode::OK);
    }
    assert_eq!(
        recorded_key_uses(&store).await,
        vec![INTEGRATION_SOURCE_UUID.to_owned()]
    );
    assert_eq!(
        state
            .resolver
            .recent_key_uses
            .get(INTEGRATION_SOURCE_UUID)
            .await,
        Some(SOURCE_USE_WRITE_INTERVAL)
    );

    drop(std::fs::remove_dir_all(&queue_dir));
}
