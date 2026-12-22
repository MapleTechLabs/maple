use super::*;
use maple_ingest::aws_metric_stream;
use maple_ingest::clickhouse_insert_mappings::SCHEMA_VERSION as CLICKHOUSE_SCHEMA_VERSION;

async fn aws_firehose_state(
    name: &str,
    clickhouse_url: &str,
    max_decoded_body_bytes: usize,
) -> (Arc<AppState>, Arc<FakeKeyStore>, PathBuf) {
    let queue_dir = unique_main_test_dir(name);
    let store = Arc::new(FakeKeyStore::default());
    store.insert_aws_connection(
        AWS_CONNECTION,
        AWS_STREAM_SECRET,
        AwsConnectionRow {
            org_id: "org_aws".to_owned(),
            self_managed: true,
            clickhouse_ready: true,
            source: None,
            org_retention: RetentionOverrides::default(),
        },
    );
    store.insert_clickhouse_target(
        "org_aws",
        ClickHouseTargetRow {
            ch_url: clickhouse_url.to_owned(),
            ch_user: "ingest".to_owned(),
            ch_password_ciphertext: None,
            ch_password_iv: None,
            ch_password_tag: None,
            ch_database: "maple".to_owned(),
            schema_version: CLICKHOUSE_SCHEMA_VERSION.to_owned(),
        },
    );
    let mut state = test_app_state(
        Arc::clone(&store),
        queue_dir.clone(),
        "http://127.0.0.1:1".to_owned(),
        Duration::from_mins(1),
    )
    .await;
    state.config.max_decoded_body_bytes = max_decoded_body_bytes;
    (Arc::new(state), store, queue_dir)
}

#[tokio::test]
async fn aws_firehose_rejects_bad_credentials_without_a_lookup_for_malformed_ids() {
    let (state, store, queue_dir) =
        aws_firehose_state("aws-firehose-auth", "http://127.0.0.1:1", 8 * 1024 * 1024).await;
    let body = || Bytes::from(firehose_body(&[]));

    for (case, connection_id) in [
        ("uppercase uuid", "6F1C2B9E-1D3A-4C5B-9E8F-0A1B2C3D4E5F"),
        ("not a uuid", "aws_conn_1"),
        ("path-like", "../6f1c2b9e-1d3a-4c5b-9e8f-0a1b2c3d4e"),
    ] {
        let (status, response) = aws_deliver(
            &state,
            connection_id,
            Some(AWS_STREAM_SECRET),
            body(),
            false,
        )
        .await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{case}");
        assert_eq!(response["requestId"], "header-request-id", "{case}");
        assert!(response["errorMessage"].is_string(), "{case}");
    }
    assert_eq!(store.connector_fetches.load(Ordering::Relaxed), 0);

    for (case, secret) in [("missing key", None), ("wrong key", Some("wrong-secret"))] {
        let (status, _) = aws_deliver(&state, AWS_CONNECTION, secret, body(), false).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{case}");
    }
    let (status, _) = aws_deliver(
        &state,
        "00000000-0000-4000-8000-000000000000",
        Some(AWS_STREAM_SECRET),
        body(),
        false,
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(store.aws_stream_health.lock().unwrap().is_empty());

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn aws_firehose_stores_a_gzipped_metric_stream_and_acks_an_unreadable_record() {
    let (ch_url, mut ch_rx) = spawn_fake_clickhouse().await;
    let (state, store, queue_dir) =
        aws_firehose_state("aws-firehose-accept", &ch_url, 8 * 1024 * 1024).await;

    let body = gzip_bytes(&firehose_body(&[
        &cloudwatch_record(),
        &cloudwatch_record(),
    ]));
    let (status, response) =
        aws_deliver(&state, AWS_CONNECTION, Some(AWS_STREAM_SECRET), body, true).await;
    assert_eq!(status, StatusCode::OK, "{response}");
    assert_eq!(response["requestId"], "body-request-id");
    assert!(response["timestamp"].is_i64());
    assert!(response.get("errorMessage").is_none());

    let mut stored = Vec::new();
    while let Ok(Some(import)) =
        tokio::time::timeout(Duration::from_secs(2), ch_rx.recv()).await
    {
        stored.push(import);
        if stored.len() == 2 {
            break;
        }
    }
    let gauges = stored
        .iter()
        .find(|import| import.query.starts_with("INSERT INTO metrics_gauge"))
        .expect("the average, min and max gauges should be stored");
    assert!(
        gauges.body.contains("aws.ecs.cpu_utilization.max"),
        "{}",
        gauges.body
    );
    assert!(gauges.body.contains("checkout"), "{}", gauges.body);
    let sums = stored
        .iter()
        .find(|import| import.query.starts_with("INSERT INTO metrics_sum"))
        .expect("the sum and count should be stored");
    assert!(
        sums.body.contains("aws.ecs.cpu_utilization.count"),
        "{}",
        sums.body
    );
    assert_eq!(
        *store.aws_stream_health.lock().unwrap(),
        [(AWS_CONNECTION.to_owned(), None)]
    );

    // Bad base64 never decodes, so it is acked rather than retried by Firehose.
    // Sent twice: the `stream_last_error` write is throttled to one.
    for _ in 0..2 {
        let (status, _) = aws_deliver(
            &state,
            AWS_CONNECTION,
            Some(AWS_STREAM_SECRET),
            Bytes::from(firehose_body(&["!!not base64!!"])),
            false,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }
    assert_eq!(
        *store.aws_stream_health.lock().unwrap(),
        [
            (AWS_CONNECTION.to_owned(), None),
            (
                AWS_CONNECTION.to_owned(),
                Some(aws_metric_stream::UNREADABLE_DELIVERY.to_owned())
            ),
        ]
    );
    assert!(
        tokio::time::timeout(Duration::from_millis(50), ch_rx.recv())
            .await
            .is_err(),
        "an unreadable record must not be stored"
    );

    drop(std::fs::remove_dir_all(queue_dir));
}

#[tokio::test]
async fn aws_firehose_refuses_a_delivery_that_decodes_past_the_limit() {
    let (state, store, queue_dir) =
        aws_firehose_state("aws-firehose-too-large", "http://127.0.0.1:1", 64).await;

    let (status, response) = aws_deliver(
        &state,
        AWS_CONNECTION,
        Some(AWS_STREAM_SECRET),
        Bytes::from(firehose_body(&[&cloudwatch_record()])),
        false,
    )
    .await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert!(response["errorMessage"].is_string());
    assert_eq!(
        *store.aws_stream_health.lock().unwrap(),
        [(
            AWS_CONNECTION.to_owned(),
            Some(aws_metric_stream::DELIVERY_TOO_LARGE.to_owned())
        )]
    );

    drop(std::fs::remove_dir_all(queue_dir));
}
