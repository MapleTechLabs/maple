//! CloudWatch metric streams, delivered by AWS Firehose.
use std::sync::Arc;
use std::time::Instant;

use axum::body::Bytes;
use axum::extract::{Path, State};
use axum::http::header::{CONTENT_ENCODING, RETRY_AFTER};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use maple_ingest::aws_metric_stream;
use maple_ingest::decode_budget::{self, DecodeReservation};
use maple_ingest::decompress::{gunzip_declared, GunzipError};
use maple_ingest::metrics;
use maple_ingest::retention::RetentionSignal;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use prost::Message;
use serde::Serialize;
use tracing::{debug, error, warn, Instrument, Span};

use crate::admission::{
    admit_org_request_for_connector, read_body_limited, record_accepted_usage, ApiError,
    InFlightGuard,
};
use crate::config::batch_was_stored;
use crate::credentials::MAX_CONNECTOR_SECRET_LEN;
use crate::delivery::{
    delivery_error_kind, native_destination_for, process_decoded_payload, record_stored_bytes,
    Received,
};
use crate::enrichment::Retained;
use crate::payload::{decode_busy, DecodedPayload, PayloadFormat};
use crate::{current_time_millis, record_rejection_reason, AppState, ResolvedIngestKey, Signal};

/// What an acked Firehose delivery did.
enum AwsStreamOutcome {
    Accepted {
        item_count: usize,
    },
    /// The body or a record can never decode, so a retry is pointless.
    Undecodable,
    /// The connection's integration source is paused.
    SourcePaused,
}

/// The plaintext stream secret Firehose sends with every delivery.
pub(crate) const FIREHOSE_ACCESS_KEY_HEADER: &str = "x-amz-firehose-access-key";
pub(crate) const FIREHOSE_REQUEST_ID_HEADER: &str = "x-amz-firehose-request-id";

/// What Firehose's HTTP endpoint destination expects back.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct FirehoseResponseBody<'a> {
    request_id: &'a str,
    timestamp: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_message: Option<&'a str>,
}

fn firehose_response(status: StatusCode, request_id: &str, error: Option<&ApiError>) -> Response {
    let body = FirehoseResponseBody {
        request_id,
        timestamp: current_time_millis(),
        error_message: error.map(|error| error.message.as_str()),
    };
    let mut response = (status, axum::Json(body)).into_response();
    let retry_after = error.and_then(|error| error.kind.retry_after_seconds);
    if let Some(value) =
        retry_after.and_then(|seconds| HeaderValue::from_str(&seconds.to_string()).ok())
    {
        response.headers_mut().insert(RETRY_AFTER, value);
    }
    response
}

/// Receives a CloudWatch metric stream through Amazon Data Firehose's HTTP
/// endpoint destination. Firehose retries anything but a 200 until its retry
/// window ends, so a delivery that can never decode is acked.
pub(crate) async fn handle_aws_firehose(
    State(state): State<Arc<AppState>>,
    Path(connection_id): Path<String>,
    headers: HeaderMap,
    body: axum::body::Body,
) -> Response {
    let start = Instant::now();

    metrics::request_started();
    let _guard = InFlightGuard;

    let span = tracing::info_span!(
        "aws_firehose",
        otel.name = "POST /v1/firehose/aws/{connection_id}",
        otel.kind = "server",
        otel.status_code = tracing::field::Empty,
        otel.status_description = tracing::field::Empty,
        "maple.ingest.reject_reason" = tracing::field::Empty,
        "http.request.method" = "POST",
        "http.route" = "/v1/firehose/aws/{connection_id}",
        "http.request.body.size" = tracing::field::Empty,
        "http.response.status_code" = tracing::field::Empty,
        "error.type" = tracing::field::Empty,
        "maple.signal" = "metrics",
        "maple.org_id" = tracing::field::Empty,
        "maple.aws.connection_id" = tracing::field::Empty,
        "maple.ingest.self_managed" = tracing::field::Empty,
        "maple.ingest.clickhouse_ready" = tracing::field::Empty,
        "maple.ingest.destination" = tracing::field::Empty,
        "maple.ingest.rules.count" = tracing::field::Empty,
        "maple.ingest.rules.dropped_items" = tracing::field::Empty,
        "maple.ingest.rules.redacted_values" = tracing::field::Empty,
        "maple.ingest.rules.parse_failed" = tracing::field::Empty,
        "maple.ingest.decoded_bytes" = tracing::field::Empty,
        "maple.ingest.item_count" = tracing::field::Empty,
    );
    let span_handle = span.clone();

    let header = |name: &str| headers.get(name).and_then(|value| value.to_str().ok());
    // The body's `requestId` replaces this once the body is read.
    let mut request_id = header(FIREHOSE_REQUEST_ID_HEADER)
        .unwrap_or_default()
        .to_owned();
    let content_encoding = header(CONTENT_ENCODING.as_str())
        .map(|value| value.trim().to_ascii_lowercase())
        .filter(|value| !value.is_empty() && value != "identity");
    let result = handle_aws_firehose_inner(
        &state,
        &connection_id,
        header(FIREHOSE_ACCESS_KEY_HEADER),
        content_encoding.as_deref(),
        body,
        &mut request_id,
    )
    .instrument(span)
    .await;
    let duration = start.elapsed().as_secs_f64();
    let signal = Signal::Metrics.path();

    match result {
        Ok(outcome) => {
            span_handle.record("http.response.status_code", StatusCode::OK.as_u16());
            match outcome {
                AwsStreamOutcome::Accepted { item_count } => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.ingest.item_count", item_count);
                    metrics::request_completed(signal, "ok", "none", duration);
                }
                AwsStreamOutcome::Undecodable => {
                    // Acked, but the metrics are gone: an `Error` like every
                    // other rejection that loses the sender's data.
                    span_handle.record("error.type", "decode");
                    record_rejection_reason(
                        &span_handle,
                        200,
                        "decode",
                        "Firehose delivery is not OpenTelemetry 1.0 metric stream records",
                    );
                    metrics::request_completed(signal, "error", "decode", duration);
                }
                AwsStreamOutcome::SourcePaused => {
                    span_handle.record("otel.status_code", "Ok");
                    span_handle.record("maple.ingest.reject_reason", "source_paused");
                    metrics::request_completed(signal, "ok", "none", duration);
                }
            }
            firehose_response(StatusCode::OK, &request_id, None)
        }
        Err((error, error_kind)) => {
            let status = error.status.as_u16();
            span_handle.record("http.response.status_code", status);
            span_handle.record("error.type", error_kind);
            record_rejection_reason(&span_handle, status, error_kind, error.reason().as_str());
            metrics::request_completed(signal, "error", error_kind, duration);
            firehose_response(error.status, &request_id, Some(&error))
        }
    }
}

/// Returns what the ack means, or Err((ApiError, error_kind_label)).
/// `request_id` takes the body's `requestId` once the body is read.
async fn handle_aws_firehose_inner(
    state: &AppState,
    connection_id: &str,
    access_key: Option<&str>,
    content_encoding: Option<&str>,
    body: impl Into<axum::body::Body>,
    request_id: &mut String,
) -> Result<AwsStreamOutcome, (ApiError, &'static str)> {
    let unauthorized = || {
        (
            ApiError::unauthorized("Invalid connection credentials"),
            "auth",
        )
    };
    let access_key = access_key
        .map(str::trim)
        .filter(|key| !key.is_empty() && key.len() <= MAX_CONNECTOR_SECRET_LEN);
    let (Some(access_key), true) = (access_key, is_aws_connection_id(connection_id)) else {
        warn!("Missing Firehose access key or malformed AWS connection id");
        return Err(unauthorized());
    };
    Span::current().record("maple.aws.connection_id", connection_id);

    let resolved = state
        .aws_resolver
        .resolve_connection(connection_id, access_key)
        .await
        .map_err(|error| {
            error!(error = %error, connection_id, "AWS connection resolution failed");
            (
                ApiError::service_unavailable("Connection authentication unavailable"),
                "auth",
            )
        })?
        .ok_or_else(|| {
            warn!(connection_id, "Invalid AWS metric stream credentials");
            unauthorized()
        })?;
    let org_id = resolved.key.org_id.as_str();
    let signal = Signal::Metrics.path();

    Span::current().record("maple.org_id", org_id);
    Span::current().record("maple.ingest.self_managed", resolved.key.self_managed);
    Span::current().record(
        "maple.ingest.clickhouse_ready",
        resolved.key.clickhouse_ready,
    );

    // A paused integration source: acked like a paused token source, nothing stored or billed.
    if resolved.source_pause.is_paused(current_time_millis()) {
        metrics::source_paused_drop(org_id, signal);
        debug!(
            org_id,
            connection_id, "AWS integration source paused; delivery acked and dropped"
        );
        return Ok(AwsStreamOutcome::SourcePaused);
    }

    // Before the body is decoded, so a denied org's delivery is not gunzipped.
    let org_admission =
        match admit_org_request_for_connector(state, org_id, connection_id, Some(signal)).await {
        Ok(permit) => permit,
        Err(error) if error.status == StatusCode::PAYMENT_REQUIRED => {
            state
                .aws_resolver
                .record_health(connection_id, Some(aws_metric_stream::OVER_PLAN_LIMIT))
                .await;
            return Err((error, "billing_limit"));
        }
        Err(error) => return Err((error, "throttle")),
    };

    let (body, reservation) = read_body_limited(
        body.into(),
        state.config.max_request_body_bytes,
        &state.decode_memory,
        &org_admission,
    )
    .await
    .map_err(|error| {
        let kind = error.error_kind();
        (error, kind)
    })?;
    Span::current().record("http.request.body.size", body.len());

    let Some((requests, decoded_heap, decode_memory)) = read_delivery(
        state,
        connection_id,
        org_id,
        content_encoding,
        body,
        reservation,
        request_id,
    )
    .await?
    else {
        return Ok(AwsStreamOutcome::Undecodable);
    };
    let item_count = store_delivery(
        state,
        connection_id,
        &resolved.key,
        requests,
        decoded_heap,
        decode_memory,
    )
    .await?;
    Ok(AwsStreamOutcome::Accepted { item_count })
}

/// The delivery's metric requests, 1x decoded heap estimate, and held decode
/// reservation, or `None` for one that can never decode (already acked and
/// recorded as lost). Sets `request_id` from the body.
async fn read_delivery(
    state: &AppState,
    connection_id: &str,
    org_id: &str,
    content_encoding: Option<&str>,
    body: Bytes,
    mut reservation: DecodeReservation,
    request_id: &mut String,
) -> Result<Option<(Vec<ExportMetricsServiceRequest>, u64, DecodeReservation)>, (ApiError, &'static str)>
{
    let gzip = match content_encoding {
        None => false,
        Some("gzip") => true,
        Some(_) => {
            ack_undecodable_delivery(state, connection_id, org_id).await;
            return Ok(None);
        }
    };
    let max_decoded = state.config.max_decoded_body_bytes;
    let heap_budget = state.config.max_decode_heap_bytes;
    if !reservation.try_reserve_to(body.len() as u64) {
        return Err((decode_busy(), "decode_busy"));
    }

    enum DeliveryDecode {
        Ok(Vec<ExportMetricsServiceRequest>, u64, DecodeReservation),
        Busy,
        TooLarge,
        Unreadable,
    }

    let (body_request_id, outcome) = tokio::task::spawn_blocking(move || {
        let payload = if gzip {
            let Some(declared) = decode_budget::gzip_declared_len(&body) else {
                return (None, DeliveryDecode::Unreadable);
            };
            let declared = usize::try_from(declared).unwrap_or(usize::MAX);
            if declared > max_decoded {
                return (None, DeliveryDecode::TooLarge);
            }
            if !reservation.try_add(declared as u64) {
                return (None, DeliveryDecode::Busy);
            }
            let inflated = match gunzip_declared(&body, declared) {
                Ok(inflated) => inflated,
                Err(GunzipError::TooLarge) => return (None, DeliveryDecode::TooLarge),
                Err(GunzipError::Invalid(_)) => return (None, DeliveryDecode::Unreadable),
            };
            drop(body);
            reservation.shrink_to(inflated.len() as u64);
            Bytes::from(inflated)
        } else {
            body
        };
        let Ok(estimate) = decode_budget::json_cost(&payload, heap_budget) else {
            return (None, DeliveryDecode::TooLarge);
        };
        if !reservation.try_add(estimate) {
            return (None, DeliveryDecode::Busy);
        }
        let Some(delivery) = aws_metric_stream::parse_delivery(&payload) else {
            return (None, DeliveryDecode::Unreadable);
        };
        drop(payload);
        // Raw/inflated bytes are gone; only the parsed delivery envelope remains alive.
        let envelope_bytes = delivery.retained_bytes().min(estimate);
        reservation.shrink_to(envelope_bytes);
        let body_request_id = delivery.request_id.clone();
        match delivery.metric_requests_budgeted(max_decoded, heap_budget, &mut reservation) {
            Ok((requests, decoded_heap)) => {
                drop(delivery);
                // Hold 2x the decoded protobuf heap across `build_metrics_request` where
                // the decoded requests and mapped output coexist, then shrink back to 1x
                // once `requests` is dropped in `store_delivery`.
                let peak_2x = decoded_heap.saturating_mul(2);
                if reservation.held_bytes() > peak_2x {
                    reservation.shrink_to(peak_2x);
                } else if !reservation.try_reserve_to(peak_2x) {
                    return (body_request_id, DeliveryDecode::Busy);
                }
                (
                    body_request_id,
                    DeliveryDecode::Ok(requests, decoded_heap, reservation),
                )
            }
            Err(aws_metric_stream::RecordError::Busy) => (body_request_id, DeliveryDecode::Busy),
            Err(aws_metric_stream::RecordError::TooLarge) => {
                (body_request_id, DeliveryDecode::TooLarge)
            }
            Err(aws_metric_stream::RecordError::Unreadable) => {
                (body_request_id, DeliveryDecode::Unreadable)
            }
        }
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "AWS Firehose decode task failed");
        (
            ApiError::service_unavailable("Ingest gateway failed to decode the request"),
            "decode_panic",
        )
    })?;

    if let Some(body_request_id) = body_request_id {
        *request_id = body_request_id;
    }
    match outcome {
        DeliveryDecode::Ok(requests, decoded_heap, reservation) => {
            Ok(Some((requests, decoded_heap, reservation)))
        }
        DeliveryDecode::Busy => Err((decode_busy(), "decode_busy")),
        DeliveryDecode::TooLarge => {
            Err(refuse_oversized_delivery(state, connection_id, org_id).await)
        }
        DeliveryDecode::Unreadable => {
            ack_undecodable_delivery(state, connection_id, org_id).await;
            Ok(None)
        }
    }
}

/// Converts, stores and meters a delivery's metrics; returns the points stored.
async fn store_delivery(
    state: &AppState,
    connection_id: &str,
    key: &ResolvedIngestKey,
    requests: Vec<ExportMetricsServiceRequest>,
    decoded_heap: u64,
    mut decode_memory: DecodeReservation,
) -> Result<usize, (ApiError, &'static str)> {
    let org_id = key.org_id.as_str();
    let signal = Signal::Metrics.path();
    let build_connection_id = connection_id.to_owned();
    let build_org_id = org_id.to_owned();
    let build_source_id = key.source_public_id().map(str::to_owned);
    // Metered as CloudWatch sent it, not as the larger expansion Maple stores.
    let (received_bytes, build_result) = tokio::task::spawn_blocking(move || {
        let received_bytes: usize = requests.iter().map(Message::encoded_len).sum();
        let built = aws_metric_stream::build_metrics_request(
            &requests,
            &aws_metric_stream::Connection {
                id: &build_connection_id,
                org_id: &build_org_id,
                source_id: build_source_id.as_deref(),
            },
        );
        drop(requests);
        let build_result = built.map(|built| {
            decode_memory.shrink_to(decoded_heap);
            (DecodedPayload::Metrics(built), decode_memory)
        });
        (received_bytes, build_result)
    })
    .await
    .map_err(|join_error| {
        error!(error = %join_error, "AWS Firehose metrics build task failed");
        (
            ApiError::service_unavailable("Ingest gateway failed to decode the request"),
            "decode_panic",
        )
    })?;
    Span::current().record("maple.ingest.decoded_bytes", received_bytes);

    let Ok((mut decoded, mut decode_memory)) = build_result else {
        return Err(refuse_oversized_delivery(state, connection_id, org_id).await);
    };
    let item_count = decoded.item_count();
    let mut retained = Retained::default();
    if item_count > 0 {
        let decode_heap = decode_memory.held_bytes();
        let response = match process_decoded_payload(
            state,
            Signal::Metrics,
            PayloadFormat::Protobuf,
            None,
            &mut decoded,
            key,
            &[],
            &mut retained,
            Received {
                bytes: received_bytes,
                decode_heap,
            },
            Some(&mut decode_memory),
        )
        .await
        {
            Ok(response) => response,
            Err(error) => {
                state
                    .aws_resolver
                    .record_health(connection_id, Some(aws_metric_stream::DELIVERY_NOT_STORED))
                    .await;
                let kind = delivery_error_kind(&error);
                return Err((error, kind));
            }
        };
        if !batch_was_stored(
            response.status().is_success(),
            state.config.write_mode,
            native_destination_for(key),
        ) {
            state
                .aws_resolver
                .record_health(connection_id, Some(aws_metric_stream::DELIVERY_NOT_STORED))
                .await;
            return Err((
                ApiError::new(
                    response.status(),
                    format!(
                        "Upstream collector rejected delivery (HTTP {})",
                        response.status().as_u16()
                    ),
                ),
                "forward",
            ));
        }
    }
    state.aws_resolver.record_health(connection_id, None).await;
    state.resolver.note_source_use(key, false);

    // Only the share the ingest rules left is metered.
    let metered_bytes = retained.metered_bytes(received_bytes);
    let stored = retained.metered_items(item_count);
    if stored > 0 && metered_bytes > 0 {
        record_accepted_usage(state, org_id, signal, metered_bytes as u64, stored as u64);
        let shares = [(key.retention.get(RetentionSignal::Metrics), 1_usize)];
        record_stored_bytes(state, key, signal, &shares, metered_bytes as u64);
    }
    Ok(stored)
}

/// A delivery that can never decode: acked so Firehose does not retry it, and
/// counted as lost.
async fn ack_undecodable_delivery(state: &AppState, connection_id: &str, org_id: &str) {
    // Not `warn!`: a stream in the wrong output format fails this way on every delivery.
    debug!(
        org_id,
        connection_id, "AWS metric stream delivery cannot be decoded; acked and dropped"
    );
    metrics::org_data_loss(org_id, Signal::Metrics.path(), "decode");
    state
        .aws_resolver
        .record_health(connection_id, Some(aws_metric_stream::UNREADABLE_DELIVERY))
        .await;
}

/// Firehose does not retry a 413, so the delivery is lost.
async fn refuse_oversized_delivery(
    state: &AppState,
    connection_id: &str,
    org_id: &str,
) -> (ApiError, &'static str) {
    warn!(
        org_id,
        connection_id, "AWS metric stream delivery decodes past the size limit"
    );
    metrics::org_data_loss(org_id, Signal::Metrics.path(), "payload_too_large");
    state
        .aws_resolver
        .record_health(connection_id, Some(aws_metric_stream::DELIVERY_TOO_LARGE))
        .await;
    (
        ApiError::payload_too_large("Decoded delivery too large"),
        "payload_too_large",
    )
}

/// `aws_connections.id` is a lowercase UUID; anything else is refused before
/// it reaches Postgres.
fn is_aws_connection_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte),
        })
}
