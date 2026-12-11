use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::body::Bytes;
use axum::extract::{Request, State};
use axum::http::header::CONTENT_TYPE;
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::Response;
use axum::Router;
use maple_ingest::decode_budget::DecodeReservation;
use maple_ingest::metrics;
use maple_ingest::otel::grpc_server_span;
use maple_ingest::retention::{RetentionOverrides, RetentionStamps};
use maple_ingest::rpc_status::Status as RpcStatus;
use opentelemetry_proto::tonic::collector::logs::v1::{
    ExportLogsPartialSuccess, ExportLogsServiceRequest,
};
use opentelemetry_proto::tonic::collector::metrics::v1::{
    ExportMetricsPartialSuccess, ExportMetricsServiceRequest,
};
use opentelemetry_proto::tonic::collector::trace::v1::{
    ExportTracePartialSuccess, ExportTraceServiceRequest,
};
use prost::Message as _;
use tracing::{debug, warn, Instrument, Span};

use crate::admission::{
    authorize_source, entitlement_rejection, record_accepted_usage, ApiError, InFlightGuard,
    KeyAdmission, INGEST_ENCODE_FAILED, INGEST_RULES_SCAN_BUDGET,
};
use crate::config::batch_was_stored;
use crate::{
    decode_busy, decode_otlp_body, extract_ingest_key, is_sentinel_token, native_destination_for,
    process_decoded_payload, record_stored_bytes, request_stamp_shares, verify_claims_and_enrich,
    AppState, BodyEncoding, ClaimOutcome, DecodeRefusal, DecodedBody, DecodedPayload, ExportKind,
    IngestKeyType, Ingress, PayloadFormat, Processed, Received, Rejected, ResolvedIngestKey,
    Signal, SENTINEL_ORG_ID,
};

/// gRPC counterpart of `otel_status_for_rejection`, applying the same rule: a
/// caller-caused rejection leaves the SERVER span `Ok`, only a server-side
/// failure is `Error`. `accept_grpc_decoded` maps the pipeline's 429 to
/// `ResourceExhausted` and everything else to `Unavailable`, so the split here
/// mirrors the 4xx/5xx split on the HTTP path. tonic's own refusals of an export
/// are classified here too: `Unimplemented` is a `grpc-encoding` these services
/// do not accept, this path's 415.
pub(crate) fn grpc_otel_status_for_rejection(code: tonic::Code) -> &'static str {
    match code {
        tonic::Code::Unauthenticated
        | tonic::Code::PermissionDenied
        | tonic::Code::ResourceExhausted
        | tonic::Code::Unimplemented
        | tonic::Code::InvalidArgument
        | tonic::Code::NotFound
        | tonic::Code::FailedPrecondition
        | tonic::Code::OutOfRange
        | tonic::Code::Cancelled => "Ok",
        _ => "Error",
    }
}

/// Fully-qualified `rpc.service` names, per the OTel semantic conventions.
pub(crate) const GRPC_TRACE_SERVICE: &str = "opentelemetry.proto.collector.trace.v1.TraceService";
pub(crate) const GRPC_LOGS_SERVICE: &str = "opentelemetry.proto.collector.logs.v1.LogsService";
pub(crate) const GRPC_METRICS_SERVICE: &str = "opentelemetry.proto.collector.metrics.v1.MetricsService";

/// Record the resolved caller on the current gRPC server span, mirroring what
/// `handle_signal_inner` records on the HTTP one.
pub(crate) fn record_grpc_identity(resolved: &ResolvedIngestKey) {
    let span = Span::current();
    span.record("maple.org_id", resolved.org_id.as_str());
    span.record("maple.ingest.key_type", resolved.key_type.as_str());
    if let Some(source_id) = resolved.source_public_id() {
        span.record("maple.source.id", source_id);
    }
}

/// Fill in the deferred outcome fields on a gRPC server span. tonic answers a
/// failed unary call trailers-only, with `grpc-status` in the response headers;
/// a response without one succeeded.
pub(crate) fn record_grpc_outcome(span: &Span, response: &Response) {
    let Some(status) = tonic::Status::from_header_map(response.headers()) else {
        span.record("rpc.grpc.status_code", tonic::Code::Ok as i32);
        span.record("otel.status_code", "Ok");
        return;
    };
    let code = status.code();
    span.record("rpc.grpc.status_code", code as i32);
    span.record("error.type", code.description());
    span.record("maple.ingest.reject_reason", status.message());
    if grpc_otel_status_for_rejection(code) == "Error" {
        // See `record_rejection_reason`: the description is only kept on a span
        // whose status stays `Error`.
        span.record("otel.status_description", status.message());
    } else {
        span.record("otel.status_code", "Ok");
    }
}

pub(crate) fn grpc_server_builder() -> tonic::transport::Server {
    tonic::transport::Server::builder()
        .max_concurrent_streams(256_u32)
        .concurrency_limit_per_connection(256)
        .tcp_keepalive(Some(Duration::from_secs(60)))
        .http2_keepalive_interval(Some(Duration::from_secs(30)))
        .http2_keepalive_timeout(Some(Duration::from_secs(10)))
}

pub(crate) async fn run_grpc_server(
    state: Arc<AppState>,
    listener: tokio::net::TcpListener,
    shutdown: impl std::future::Future<Output = ()>,
) -> Result<(), tonic::transport::Error> {
    grpc_server_builder()
        .add_routes(grpc_router(state).into())
        .serve_with_incoming_shutdown(
            tonic::transport::server::TcpIncoming::from(listener),
            shutdown,
        )
        .await
}

pub(crate) fn grpc_error_kind(code: tonic::Code) -> &'static str {
    match code {
        tonic::Code::Unauthenticated => "auth",
        tonic::Code::PermissionDenied => "forbidden",
        tonic::Code::ResourceExhausted => "throttle",
        tonic::Code::InvalidArgument => "bad_request",
        tonic::Code::Unimplemented => "unsupported_media",
        tonic::Code::DeadlineExceeded => "timeout",
        tonic::Code::Unavailable => "unavailable",
        _ => "error",
    }
}

pub(crate) fn grpc_status_for_collector_rejection(status: StatusCode) -> tonic::Status {
    match status {
        // OTLP/gRPC treats UNAVAILABLE as retryable (whereas RESOURCE_EXHAUSTED
        // without RetryInfo is non-retryable), so transient collector throttling
        // maps to UNAVAILABLE while oversized payloads stay RESOURCE_EXHAUSTED.
        StatusCode::TOO_MANY_REQUESTS => {
            tonic::Status::unavailable("Upstream collector rate-limited this batch")
        }
        StatusCode::UNAUTHORIZED => {
            tonic::Status::unauthenticated("Upstream collector rejected authentication")
        }
        StatusCode::FORBIDDEN => {
            tonic::Status::permission_denied("Upstream collector denied this batch")
        }
        StatusCode::PAYLOAD_TOO_LARGE => {
            tonic::Status::resource_exhausted("Upstream collector rejected oversized batch")
        }
        StatusCode::REQUEST_TIMEOUT => {
            tonic::Status::deadline_exceeded("Upstream collector timed out")
        }
        _ => tonic::Status::invalid_argument(format!(
            "Upstream collector rejected this batch (HTTP {})",
            status.as_u16()
        )),
    }
}

/// The gateway's own throttle. An exporter retries `RESOURCE_EXHAUSTED` only when it
/// carries a `RetryInfo`, so a throttle with no known delay is `UNAVAILABLE` instead.
pub(crate) fn grpc_status_for_throttle(error: &ApiError) -> tonic::Status {
    let Some(seconds) = error.kind.retry_after_seconds else {
        return tonic::Status::unavailable(error.message.clone());
    };
    let code = tonic::Code::ResourceExhausted;
    let details = RpcStatus::new(code as i32, error.message.clone()).with_retry_delay(seconds);
    tonic::Status::with_details(code, error.message.clone(), details.encode_to_vec().into())
}

/// The three OTLP services behind `grpc_admission`, which decodes every export
/// itself and hands tonic one empty message, so tonic never parses client bytes.
pub(crate) fn grpc_router(state: Arc<AppState>) -> Router {
    use opentelemetry_proto::tonic::collector::logs::v1::logs_service_server::LogsServiceServer;
    use opentelemetry_proto::tonic::collector::metrics::v1::metrics_service_server::MetricsServiceServer;
    use opentelemetry_proto::tonic::collector::trace::v1::trace_service_server::TraceServiceServer;

    tonic::service::Routes::new(TraceServiceServer::new(GrpcTraceService {
        state: Arc::clone(&state),
    }))
    .add_service(LogsServiceServer::new(GrpcLogsService {
        state: Arc::clone(&state),
    }))
    .add_service(MetricsServiceServer::new(GrpcMetricsService {
        state: Arc::clone(&state),
    }))
    .into_axum_router()
    .layer(axum::middleware::from_fn_with_state(state, grpc_admission))
}

/// A gRPC frame holding one zero-length (all-default) message, uncompressed.
pub(crate) const EMPTY_GRPC_MESSAGE: &[u8] = &[0, 0, 0, 0, 0];

/// Framed protobuf `grpc.health.v1.HealthCheckResponse { status: SERVING (1) }`.
pub(crate) const GRPC_HEALTH_SERVING_FRAME: &[u8] = &[0, 0, 0, 0, 2, 0x08, 0x01];

/// Admits an OTLP/gRPC export on its headers alone, so a refused one is never read,
/// then decodes it under the HTTP path's limits (`decode_grpc_export`). The export
/// reaches the service through the request extensions; tonic gets an empty message.
pub(crate) async fn grpc_admission(
    State(state): State<Arc<AppState>>,
    mut request: Request,
    next: Next,
) -> Response {
    let path = request.uri().path();
    if matches!(path, "/AWS.ALB/healthcheck" | "/grpc.health.v1.Health/Check") {
        if !state.key_store_ready.load(Ordering::Acquire) {
            return tonic::Status::unavailable("DEGRADED: key store unavailable").into_http();
        }
        return if path == "/grpc.health.v1.Health/Check" {
            Response::builder()
                .status(StatusCode::OK)
                .header(CONTENT_TYPE, "application/grpc")
                .header("grpc-status", "0")
                .body(axum::body::Body::from(GRPC_HEALTH_SERVING_FRAME))
                .unwrap_or_else(|_| tonic::Status::ok("").into_http())
        } else {
            tonic::Status::unimplemented("").into_http()
        };
    }
    // Not an OTLP export: tonic answers `Unimplemented`.
    let Some((rpc_service, signal)) = grpc_export_route(path) else {
        return next.run(request).await;
    };
    metrics::request_started();
    let _in_flight_guard = InFlightGuard;
    let start = Instant::now();
    let span = grpc_server_span(rpc_service, signal.path());
    let span_handle = span.clone();
    let request_timeout = state.config.request_timeout;
    let path = request.uri().path().to_owned();
    let admitted = async move {
        let admitted = admit_grpc_export(&state, request.headers(), signal).await;
        match admitted {
            Ok((resolved, admission)) => {
                // Held until tonic has answered: the org's in-flight slot, taken before
                // the body is read as on the HTTP path. Decode memory travels inside
                // `GrpcExportSlot` so `apply_ingest_rules` can move it into `spawn_blocking`.
                let mut in_flight = None;
                // Paused, or the public placeholder token whose upload is never
                // kept: nothing is read or decoded and the client still gets an OK reply.
                if admission != KeyAdmission::Drop && resolved.org_id != SENTINEL_ORG_ID {
                    let Some(org_permit) = state.org_inflight_limiter.try_acquire(&resolved.org_id)
                    else {
                        let limited = ApiError::too_many_requests("Per-org ingest limit exceeded");
                        return grpc_status_for_throttle(&limited).into_http();
                    };
                    match decode_grpc_export(&state, &mut request, signal).await {
                        Ok(export) => {
                            request.extensions_mut().insert(GrpcExportSlot::new(export));
                            in_flight = Some(org_permit);
                        }
                        Err(status) => return status.into_http(),
                    }
                }
                *request.body_mut() = axum::body::Body::from(EMPTY_GRPC_MESSAGE);
                request.headers_mut().remove("grpc-encoding");
                request
                    .headers_mut()
                    .remove(axum::http::header::CONTENT_LENGTH);
                request.extensions_mut().insert(resolved);
                request.extensions_mut().insert(admission);
                let response = next.run(request).await;
                drop(in_flight);
                response
            }
            Err(status) => status.into_http(),
        }
    };
    // The HTTP path's deadline, enforced here so the span records it. `Unavailable`
    // is that path's retryable 503. Zero disables it there too.
    let response = if request_timeout.is_zero() {
        admitted.instrument(span).await
    } else if let Ok(response) = tokio::time::timeout(request_timeout, admitted)
        .instrument(span)
        .await
    {
        response
    } else {
        metrics::request_timed_out(&path);
        warn!(
            path,
            timeout_secs = request_timeout.as_secs(),
            "Abandoning gRPC export that exceeded the gateway timeout"
        );
        tonic::Status::unavailable("Ingest gateway timed out while accepting this request")
            .into_http()
    };
    record_grpc_outcome(&span_handle, &response);
    let duration = start.elapsed().as_secs_f64();
    match tonic::Status::from_header_map(response.headers()) {
        None => metrics::request_completed(signal.path(), "ok", "none", duration),
        Some(status) if status.code() == tonic::Code::Ok => {
            metrics::request_completed(signal.path(), "ok", "none", duration);
        }
        Some(status) => {
            metrics::request_completed(
                signal.path(),
                "error",
                grpc_error_kind(status.code()),
                duration,
            );
        }
    }
    response
}

/// An export `grpc_admission` decoded, with its size as received and the decode
/// memory it holds.
pub(crate) struct GrpcExport {
    pub(crate) decoded: DecodedPayload,
    pub(crate) received: Received,
    pub(crate) memory: DecodeReservation,
}

/// Carries a `GrpcExport` through the request extensions, which must be `Clone`,
/// to the one service call that takes it.
#[derive(Clone)]
pub(crate) struct GrpcExportSlot(pub(crate) Arc<std::sync::Mutex<Option<GrpcExport>>>);

impl GrpcExportSlot {
    pub(crate) fn new(export: GrpcExport) -> Self {
        Self(Arc::new(std::sync::Mutex::new(Some(export))))
    }

    pub(crate) fn take(&self) -> Option<GrpcExport> {
        self.0.lock().ok()?.take()
    }
}

/// Reads an export's one gRPC message and decodes it as the HTTP path does
/// (`decode_otlp_body`), returning the decode memory it holds.
pub(crate) async fn decode_grpc_export(
    state: &AppState,
    request: &mut Request,
    signal: Signal,
) -> Result<GrpcExport, tonic::Status> {
    limit_grpc_body(request, state.config.max_request_body_bytes)?;
    let (frame, reservation) = {
        let mut stream = std::pin::pin!(std::mem::take(request.body_mut()).into_data_stream());
        let mut reservation = state.decode_memory.reservation();
        let mut chunks: Vec<Bytes> = Vec::new();
        let mut total_len: usize = 0;

        while let Some(chunk) = futures_util::StreamExt::next(&mut stream).await {
            let chunk = chunk.map_err(|error| tonic::Status::from_error(error.into_inner()))?;
            if chunk.is_empty() {
                continue;
            }
            let next_len = total_len.checked_add(chunk.len()).ok_or_else(|| {
                tonic::Status::resource_exhausted("Request body exceeds maximum size")
            })?;
            if !reservation.try_reserve_to(next_len as u64) {
                return Err(tonic::Status::unavailable(decode_busy().message));
            }
            total_len = next_len;
            chunks.push(chunk);
        }

        let bytes = match chunks.len() {
            0 => Bytes::new(),
            1 => chunks.into_iter().next().unwrap_or_default(),
            _ => {
                let mut copy_reservation = state.decode_memory.reservation();
                if !copy_reservation.try_add(total_len as u64) {
                    return Err(tonic::Status::unavailable(decode_busy().message));
                }
                let mut buf = Vec::with_capacity(total_len);
                for chunk in chunks {
                    buf.extend_from_slice(&chunk);
                }
                drop(copy_reservation);
                Bytes::from(buf)
            }
        };
        (bytes, reservation)
    };
    let truncated = || tonic::Status::internal("Unexpected end of the gRPC message");
    let Some(&[compressed, a, b, c, d]) = frame.first_chunk::<5>() else {
        return Err(truncated());
    };
    let message = frame.slice(5..);
    if usize::try_from(u32::from_be_bytes([a, b, c, d])).ok() != Some(message.len()) {
        return Err(truncated());
    }
    let gzip = match compressed {
        0 => false,
        1 => {
            match request
                .headers()
                .get("grpc-encoding")
                .and_then(|value| value.to_str().ok())
            {
                Some("gzip") => {}
                // A compressed message must name its encoding (gRPC spec: INTERNAL).
                None | Some("identity") => {
                    return Err(tonic::Status::internal(
                        "Compressed message without a grpc-encoding",
                    ))
                }
                Some(other) => {
                    let mut status = tonic::Status::unimplemented(format!(
                        "Message compression `{other}` is not supported; use gzip"
                    ));
                    status.metadata_mut().insert(
                        "grpc-accept-encoding",
                        tonic::metadata::MetadataValue::from_static("gzip"),
                    );
                    return Err(status);
                }
            }
            true
        }
        _ => return Err(tonic::Status::internal("Invalid gRPC compression flag")),
    };
    let DecodedBody {
        payload,
        decoded_bytes,
        memory,
        prometheus: _,
        // Protobuf decodes whole or not at all.
        undecodable: _,
    } = decode_otlp_body(
        state,
        message,
        reservation,
        if gzip {
            BodyEncoding::Gzip
        } else {
            BodyEncoding::Identity
        },
        Ingress::Otlp(signal),
        PayloadFormat::Protobuf,
    )
    .await
    .map_err(|DecodeRefusal { error, .. }| match error.status {
        StatusCode::PAYLOAD_TOO_LARGE => tonic::Status::resource_exhausted(error.message),
        status if status.is_server_error() => tonic::Status::unavailable(error.message),
        _ => tonic::Status::invalid_argument(error.message),
    })?;
    let decode_heap = memory.held_bytes();
    Ok(GrpcExport {
        decoded: payload,
        received: Received {
            bytes: decoded_bytes,
            decode_heap,
        },
        memory,
    })
}

/// The HTTP path's raw body cap, and one message per export (`SingleGrpcFrame`).
/// Both refusals are client errors OTLP exporters do not retry; tonic finds the
/// `Status` in the body error.
pub(crate) fn limit_grpc_body(request: &mut Request, max_bytes: usize) -> Result<(), tonic::Status> {
    use http_body_util::BodyExt as _;

    let too_large = move || {
        tonic::Status::resource_exhausted(format!("Request body exceeds {max_bytes} bytes"))
    };
    let declared = request
        .headers()
        .get(axum::http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok());
    if declared.is_some_and(|len| len > max_bytes) {
        return Err(too_large());
    }
    let body = std::mem::take(request.body_mut());
    let mut frame = SingleGrpcFrame::default();
    let limited = http_body_util::Limited::new(body, max_bytes).map_err(move |error| {
        if error.is::<http_body_util::LengthLimitError>() {
            axum::BoxError::from(too_large())
        } else {
            error
        }
    });
    let guarded = futures_util::StreamExt::map(limited.into_data_stream(), move |chunk| {
        let chunk = chunk?;
        frame.check(&chunk)?;
        Ok::<_, axum::BoxError>(chunk)
    });
    *request.body_mut() = axum::body::Body::from_stream(guarded);
    Ok(())
}

/// Tracks the gRPC framing of a unary export body. tonic's unary path decodes every
/// frame, each up to the decoded limit, but an export is one message: a byte past
/// the first frame is refused before tonic reads it.
#[derive(Default)]
pub(crate) struct SingleGrpcFrame {
    pub(crate) header: [u8; 5],
    pub(crate) header_len: usize,
    pub(crate) body_left: usize,
    pub(crate) complete: bool,
}

impl SingleGrpcFrame {
    pub(crate) fn check(&mut self, mut chunk: &[u8]) -> Result<(), tonic::Status> {
        while !chunk.is_empty() {
            if self.complete {
                return Err(tonic::Status::invalid_argument(
                    "An OTLP export carries exactly one gRPC message",
                ));
            }
            if self.header_len < self.header.len() {
                let take = (self.header.len() - self.header_len).min(chunk.len());
                self.header[self.header_len..self.header_len + take]
                    .copy_from_slice(&chunk[..take]);
                self.header_len += take;
                chunk = &chunk[take..];
                if self.header_len == self.header.len() {
                    let [_, a, b, c, d] = self.header;
                    self.body_left =
                        usize::try_from(u32::from_be_bytes([a, b, c, d])).unwrap_or(usize::MAX);
                    self.complete = self.body_left == 0;
                }
            } else {
                let take = self.body_left.min(chunk.len());
                self.body_left -= take;
                chunk = &chunk[take..];
                self.complete = self.body_left == 0;
            }
        }
        Ok(())
    }
}

pub(crate) async fn admit_grpc_export(
    state: &AppState,
    headers: &HeaderMap,
    signal: Signal,
) -> Result<(ResolvedIngestKey, KeyAdmission), tonic::Status> {
    let resolved = resolve_grpc_ingest_key(state, headers).await?;
    record_grpc_identity(&resolved);
    let admission = authorize_source(state, &resolved, &[signal.source_signal()])
        .await
        .map_err(|error| grpc_status_for_key_rejection(&error))?;
    if admission == KeyAdmission::Ingest && resolved.org_id != SENTINEL_ORG_ID {
        if let Some(error) = entitlement_rejection(state, &resolved.org_id, signal.path()).await {
            return Err(tonic::Status::resource_exhausted(error.message));
        }
    }
    Ok((resolved, admission))
}

/// gRPC code for an `authorize_source` rejection.
pub(crate) fn grpc_status_for_key_rejection(error: &ApiError) -> tonic::Status {
    let message = error.message.clone();
    match error.status {
        StatusCode::UNAUTHORIZED => tonic::Status::unauthenticated(message),
        StatusCode::FORBIDDEN => tonic::Status::permission_denied(message),
        StatusCode::TOO_MANY_REQUESTS => grpc_status_for_throttle(error),
        _ => tonic::Status::unavailable(message),
    }
}

/// The OTLP service and signal a gRPC request path exports to.
pub(crate) fn grpc_export_route(path: &str) -> Option<(&'static str, Signal)> {
    let service = path.strip_prefix('/')?.strip_suffix("/Export")?;
    [
        (GRPC_TRACE_SERVICE, Signal::Traces),
        (GRPC_LOGS_SERVICE, Signal::Logs),
        (GRPC_METRICS_SERVICE, Signal::Metrics),
    ]
    .into_iter()
    .find(|(name, _)| *name == service)
}

/// The key `grpc_admission` resolved for this request.
pub(crate) fn grpc_admitted_key<T>(
    request: &mut tonic::Request<T>,
) -> Result<(ResolvedIngestKey, KeyAdmission), tonic::Status> {
    let extensions = request.extensions_mut();
    let resolved = extensions
        .remove::<ResolvedIngestKey>()
        .ok_or_else(|| tonic::Status::internal("Internal error"))?;
    let admission = extensions
        .remove::<KeyAdmission>()
        .unwrap_or(KeyAdmission::Ingest);
    Ok((resolved, admission))
}

#[derive(Clone)]
pub(crate) struct GrpcTraceService {
    pub(crate) state: Arc<AppState>,
}

#[derive(Clone)]
pub(crate) struct GrpcLogsService {
    pub(crate) state: Arc<AppState>,
}

#[derive(Clone)]
pub(crate) struct GrpcMetricsService {
    pub(crate) state: Arc<AppState>,
}

#[tonic::async_trait]
impl opentelemetry_proto::tonic::collector::trace::v1::trace_service_server::TraceService
    for GrpcTraceService
{
    async fn export(
        &self,
        request: tonic::Request<ExportTraceServiceRequest>,
    ) -> Result<
        tonic::Response<
            opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceResponse,
        >,
        tonic::Status,
    > {
        let rejected =
            serve_grpc_export(&self.state, Signal::Traces, request, DecodedPayload::Traces).await?;
        let partial_success = rejected.partial_success(ExportKind::Traces).map(|partial| {
            ExportTracePartialSuccess {
                rejected_spans: partial.count(),
                error_message: partial.message,
            }
        });
        Ok(tonic::Response::new(
            opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceResponse {
                partial_success,
            },
        ))
    }
}

#[tonic::async_trait]
impl opentelemetry_proto::tonic::collector::logs::v1::logs_service_server::LogsService
    for GrpcLogsService
{
    async fn export(
        &self,
        request: tonic::Request<ExportLogsServiceRequest>,
    ) -> Result<
        tonic::Response<opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceResponse>,
        tonic::Status,
    > {
        let rejected =
            serve_grpc_export(&self.state, Signal::Logs, request, DecodedPayload::Logs).await?;
        let partial_success = rejected.partial_success(ExportKind::Logs).map(|partial| {
            ExportLogsPartialSuccess {
                rejected_log_records: partial.count(),
                error_message: partial.message,
            }
        });
        Ok(tonic::Response::new(
            opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceResponse {
                partial_success,
            },
        ))
    }
}

#[tonic::async_trait]
impl opentelemetry_proto::tonic::collector::metrics::v1::metrics_service_server::MetricsService
    for GrpcMetricsService
{
    async fn export(
        &self,
        request: tonic::Request<ExportMetricsServiceRequest>,
    ) -> Result<
        tonic::Response<
            opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceResponse,
        >,
        tonic::Status,
    > {
        let rejected =
            serve_grpc_export(&self.state, Signal::Metrics, request, DecodedPayload::Metrics)
                .await?;
        let partial_success = rejected.partial_success(ExportKind::Metrics).map(|partial| {
            ExportMetricsPartialSuccess {
                rejected_data_points: partial.count(),
                error_message: partial.message,
            }
        });
        Ok(tonic::Response::new(
            opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceResponse {
                partial_success,
            },
        ))
    }
}

/// Accepts an export `grpc_admission` admitted and, unless it was dropped there,
/// decoded. A dropped export reaches tonic as one empty message.
pub(crate) async fn serve_grpc_export<T>(
    state: &AppState,
    signal: Signal,
    mut request: tonic::Request<T>,
    empty: fn(T) -> DecodedPayload,
) -> Result<Rejected, tonic::Status> {
    let (resolved, admission) = grpc_admitted_key(&mut request)?;
    let export = request
        .extensions_mut()
        .remove::<GrpcExportSlot>()
        .and_then(|slot| slot.take());
    let (mut decoded, received, mut decode_memory) = match export {
        Some(export) => (export.decoded, export.received, Some(export.memory)),
        None => (empty(request.into_inner()), Received::unbudgeted(0), None),
    };
    let (admission, claims) = admit_grpc_claims(
        state,
        admission,
        &mut decoded,
        &resolved,
        decode_memory.as_mut(),
    )
    .await?;
    accept_grpc_decoded(
        state,
        signal,
        decoded,
        &resolved,
        admission,
        received,
        &claims,
        decode_memory.as_mut(),
    )
    .await
}

/// Verifies a gRPC export's source claims; a batch of only paused pull sources
/// becomes a `Drop`, so the client still gets an OK reply.
pub(crate) async fn admit_grpc_claims(
    state: &AppState,
    admission: KeyAdmission,
    decoded: &mut DecodedPayload,
    resolved: &ResolvedIngestKey,
    decode_memory: Option<&mut DecodeReservation>,
) -> Result<(KeyAdmission, ClaimOutcome), tonic::Status> {
    // A paused source's or the sentinel's export reaches here empty (see `grpc_admission`).
    if admission != KeyAdmission::Ingest || resolved.org_id == SENTINEL_ORG_ID {
        return Ok((admission, ClaimOutcome::default()));
    }
    let claims = verify_claims_and_enrich(state, decoded, resolved, decode_memory)
        .await
        .map_err(|error| tonic::Status::unavailable(error.message))?;
    let admission = if claims.all_paused {
        KeyAdmission::Drop
    } else {
        admission
    };
    Ok((admission, claims))
}

/// Accept a decoded export, already authenticated and entitlement-gated by
/// `grpc_admission`.
/// `received` is the export's size as received; only the share the claims and
/// ingest rules leave is metered.
#[expect(
    clippy::too_many_arguments,
    reason = "mirrors `process_decoded_payload` for a single decoded gRPC export"
)]
pub(crate) async fn accept_grpc_decoded(
    state: &AppState,
    signal: Signal,
    mut decoded: DecodedPayload,
    resolved: &ResolvedIngestKey,
    admission: KeyAdmission,
    received: Received,
    claims: &ClaimOutcome,
    decode_memory: Option<&mut DecodeReservation>,
) -> Result<Rejected, tonic::Status> {
    // The sentinel token is a PUBLIC constant, so anything it carries is never
    // stored. `grpc_admission` already swapped its upload for an empty message;
    // this answers it like `handle_signal_inner`'s HTTP short-circuit.
    if resolved.org_id == SENTINEL_ORG_ID {
        metrics::sentinel(signal.path());
        Span::current().record("maple.ingest.key_type", "sentinel");
        debug!("Sentinel token; skipping forward");
        return Ok(Rejected::default());
    }
    // A paused key, decided at admission so a pause ending mid-upload cannot bill it.
    if admission == KeyAdmission::Drop {
        return Ok(Rejected::default());
    }

    // The org's in-flight slot is held by `grpc_admission`.
    let item_count = decoded.item_count();
    let mut retained = claims.retained;

    let result = process_decoded_payload(
        state,
        signal,
        PayloadFormat::Protobuf,
        None,
        &mut decoded,
        resolved,
        &claims.named_sources,
        &mut retained,
        received,
        decode_memory,
    )
    .await;

    match result {
        // A collector refusal that left nothing stored is neither key use nor billed,
        // and must surface as a gRPC error rather than a silent OK.
        Ok(response)
            if !batch_was_stored(
                response.status().is_success(),
                state.config.write_mode,
                native_destination_for(resolved),
            ) =>
        {
            Err(grpc_status_for_collector_rejection(response.status()))
        }
        Ok(processed) => {
            // A collector's own answer is not the gateway's to add to.
            let unstored = match processed {
                Processed::Stored { unstored } => unstored,
                Processed::Relayed(_) => 0,
            };
            state.resolver.note_source_use(resolved, claims.kept_claim);
            state
                .resolver
                .note_claimed_source_use(&claims.claimed_sources);
            let decoded_bytes = retained.metered_bytes(received.bytes);
            if resolved.org_id != SENTINEL_ORG_ID && decoded_bytes > 0 {
                record_accepted_usage(
                    state,
                    &resolved.org_id,
                    signal.path(),
                    decoded_bytes as u64,
                    retained.metered_items(item_count) as u64,
                );
                let shares = request_stamp_shares(resolved, &claims.named_sources, &decoded);
                record_stored_bytes(state, resolved, signal.path(), &shares, decoded_bytes as u64);
            }
            Ok(Rejected {
                undecodable: 0,
                unstored,
            })
        }
        Err(error) => Err(grpc_status_for_refusal(error)),
    }
}

/// gRPC code for a `process_decoded_payload` refusal.
pub(crate) fn grpc_status_for_refusal(error: ApiError) -> tonic::Status {
    // OTLP exporters retry neither `INTERNAL` nor `INVALID_ARGUMENT`; resending would be refused
    // again. A scan-budget refusal or a permanent encode failure drops a healthy sender's
    // data, so it must read as an error.
    let kind = error.error_kind();
    if kind == INGEST_RULES_SCAN_BUDGET.error_kind || kind == INGEST_ENCODE_FAILED.error_kind {
        return tonic::Status::internal(error.message);
    }
    match error.status {
        StatusCode::TOO_MANY_REQUESTS => grpc_status_for_throttle(&error),
        StatusCode::PAYLOAD_TOO_LARGE | StatusCode::BAD_REQUEST => {
            tonic::Status::invalid_argument(error.message)
        }
        _ => tonic::Status::unavailable(error.message),
    }
}

pub(crate) async fn resolve_grpc_ingest_key(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<ResolvedIngestKey, tonic::Status> {
    let token = extract_ingest_key(headers).ok_or_else(|| {
        tonic::Status::unauthenticated(
            "Missing ingest key: pass 'x-maple-ingest-key: <key>' or 'authorization: Bearer <key>'.",
        )
    })?;

    if is_sentinel_token(&token) {
        return Ok(ResolvedIngestKey {
            org_id: SENTINEL_ORG_ID.to_owned(),
            key_type: IngestKeyType::Public,
            key_id: "sentinel".to_owned(),
            self_managed: false,
            clickhouse_ready: false,
            source: None,
            default_source: None,
            org_retention: RetentionOverrides::default(),
            retention: RetentionStamps::default(),
        });
    }

    state
        .resolver
        .resolve_ingest_key(&token)
        .await
        .map_err(|_| tonic::Status::unavailable("Ingest authentication unavailable"))?
        .ok_or_else(|| tonic::Status::unauthenticated(state.config.invalid_key_message))
}
