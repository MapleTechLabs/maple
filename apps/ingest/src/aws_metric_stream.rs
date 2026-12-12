//! CloudWatch Metric Streams (OpenTelemetry 1.0 output, delivered by Amazon
//! Data Firehose's HTTP endpoint destination) to an OTLP metrics request Maple
//! stores.
//!
//! CloudWatch sends every metric as a Summary of one period's statistics. The
//! native encoder stores a summary as cumulative totals, which these are not,
//! so each summary point is expanded here into gauges and delta sums.

use std::collections::HashMap;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, InstrumentationScope, KeyValue};
use opentelemetry_proto::tonic::metrics::v1::{
    metric, number_data_point, AggregationTemporality, Gauge, Metric, NumberDataPoint,
    ResourceMetrics, ScopeMetrics, Sum, SummaryDataPoint,
};
use opentelemetry_proto::tonic::resource::v1::Resource;
use prost::Message;
use serde::Deserialize;
use sha2::{Digest as _, Sha256};

pub const INGEST_SOURCE: &str = "aws-metric-stream";

const SCOPE_NAME: &str = "aws.cloudwatch.metric_stream";

// What a connection's `stream_last_error` holds. The customer reads it on the
// connection: one sentence of cause, one of what to do.

/// A delivery that is not a Firehose request of OpenTelemetry 1.0 records.
pub const UNREADABLE_DELIVERY: &str = "Maple could not read a metric stream delivery. Check \
    that the stream's output format is OpenTelemetry 1.0. Metrics sent meanwhile are lost.";

/// A delivery over the decoded size Maple accepts.
pub const DELIVERY_TOO_LARGE: &str = "A metric stream delivery was larger than Maple accepts. \
    Lower the Firehose stream's buffer size. Metrics sent meanwhile are lost.";

/// A delivery Maple accepted but could not hand to the pipeline.
pub const DELIVERY_NOT_STORED: &str = "Maple could not store a delivery just now. Firehose \
    retries it. Nothing to do.";

/// A delivery refused because the organization is over its plan limit.
pub const OVER_PLAN_LIMIT: &str = "This Maple organization is over its plan limit, so Maple \
    refuses new metrics. Firehose retries for a while. See Settings, Billing.";

/// The connection a delivery arrived on, stamped on every resource.
#[derive(Clone, Copy, Debug)]
pub struct Connection<'a> {
    pub id: &'a str,
    pub org_id: &'a str,
    /// The integration source's public `src_` id.
    pub source_id: Option<&'a str>,
}

/// The body Firehose's HTTP endpoint destination posts.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub request_id: Option<String>,
    records: Vec<DeliveryRecord>,
}

#[derive(Debug, Deserialize)]
struct DeliveryRecord {
    /// Base64 of one or more length-delimited `ExportMetricsServiceRequest`s.
    data: String,
}

/// Why a delivery's records could not be read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RecordError {
    Unreadable,
    /// The records decode to more than the allowed bytes or metric points.
    TooLarge,
    /// Decode memory budget is currently exhausted by concurrent requests.
    Busy,
}

/// Points one delivery may carry. Maple's stack buffers 1 MiB, a few thousand points; each
/// point expands to five metrics, so a direct sender cannot use the byte cap to amplify memory.
pub const MAX_POINTS_PER_DELIVERY: usize = 20_000;

/// Maximum distinct `(incoming_resource, cloud_platform, service_name)` resource
/// groups built for a single Firehose delivery. Bounds fan-out when a delivery
/// carries thousands of distinct service dimensions.
pub const MAX_RESOURCE_GROUPS_PER_DELIVERY: usize = 2_048;

/// Returned by [`build_metrics_request`] when a delivery would exceed the resource
/// group count or cloned resource attribute byte cap; callers must refuse the delivery
/// rather than acknowledging partial data.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BuildLimitExceeded;

/// Maximum cumulative bytes of incoming resource attributes cloned across
/// distinct resource groups in a single Firehose delivery. Prevents a single
/// delivery with large incoming resource attributes and many distinct service
/// dimensions from amplifying heap usage unboundedly.
pub const MAX_RESOURCE_ATTR_BYTES_PER_DELIVERY: usize = 4 * 1024 * 1024;

/// Metrics plus their data points: what a request costs once expanded.
fn point_count(request: &ExportMetricsServiceRequest) -> usize {
    request
        .resource_metrics
        .iter()
        .flat_map(|resource| &resource.scope_metrics)
        .flat_map(|scope| &scope.metrics)
        .map(|metric| {
            1 + match &metric.data {
                Some(metric::Data::Summary(summary)) => summary.data_points.len(),
                Some(metric::Data::Gauge(gauge)) => gauge.data_points.len(),
                Some(metric::Data::Sum(sum)) => sum.data_points.len(),
                Some(metric::Data::Histogram(histogram)) => histogram.data_points.len(),
                Some(metric::Data::ExponentialHistogram(histogram)) => histogram.data_points.len(),
                None => 0,
            }
        })
        .sum()
}

/// `None` when the body is not a Firehose request.
pub fn parse_delivery(payload: &[u8]) -> Option<Delivery> {
    serde_json::from_slice(payload).ok()
}

impl Delivery {
    /// Every request in the records, in order. Fails once the base64-decoded
    /// records add up to more than `max_decoded` bytes.
    #[cfg(test)]
    pub fn metric_requests(
        &self,
        max_decoded: usize,
    ) -> Result<Vec<ExportMetricsServiceRequest>, RecordError> {
        let memory = crate::decode_budget::DecodeMemory::new(u64::MAX);
        let mut reservation = memory.reservation();
        self.metric_requests_budgeted(max_decoded, u64::MAX, &mut reservation)
            .map(|(requests, _)| requests)
    }

    /// Heap bytes currently held by this parsed delivery envelope.
    pub fn retained_bytes(&self) -> u64 {
        let request_id = self.request_id.as_ref().map_or(0, String::capacity);
        let vec_bytes = self
            .records
            .capacity()
            .saturating_mul(size_of::<DeliveryRecord>());
        let data_bytes: usize = self.records.iter().map(|r| r.data.capacity()).sum();
        request_id
            .saturating_add(vec_bytes)
            .saturating_add(data_bytes) as u64
    }

    /// Decode every length-delimited OTLP metric request in the delivery while
    /// reserving both each record's base64-decoded buffer and cumulative decoded
    /// protobuf heap against `reservation` before allocating.
    ///
    /// Admission compares each message's 1x decode cost against an effective 1x
    /// budget capped by `heap_budget` and by what an idle pool can fit alongside
    /// the caller's existing reservation, the live decoded record buffer, and at
    /// the 2x `build_metrics_request` peak, so no delivery admitted here can fail
    /// with `Busy` on an idle pool.
    /// Returns the kept requests and their cumulative 1x decoded heap estimate.
    pub fn metric_requests_budgeted(
        &self,
        max_decoded: usize,
        heap_budget: u64,
        reservation: &mut crate::decode_budget::DecodeReservation,
    ) -> Result<(Vec<ExportMetricsServiceRequest>, u64), RecordError> {
        const EMPTY_RECLAIM_SLACK: u64 = 1024;
        let base_held = reservation.held_bytes();
        let pool_usable = reservation.pool_usable_bytes();

        let mut decoded_total = 0_usize;
        let mut points = 0_usize;
        let mut decoded_1x_total = 0_u64;
        let mut requests = Vec::new();
        for record in &self.records {
            let record_decode_bound = (record.data.len() as u64).div_ceil(4).saturating_mul(3);
            let record_needed = base_held
                .saturating_add(decoded_1x_total)
                .saturating_add(record_decode_bound);
            if record_needed > pool_usable {
                return Err(RecordError::TooLarge);
            }
            if !reservation.try_reserve_to(record_needed) {
                return Err(RecordError::Busy);
            }

            let bytes = STANDARD
                .decode(record.data.as_bytes())
                .map_err(|_| RecordError::Unreadable)?;
            decoded_total = decoded_total.saturating_add(bytes.len());
            if decoded_total > max_decoded {
                return Err(RecordError::TooLarge);
            }
            let live_base = base_held.saturating_add(bytes.len() as u64);
            let effective_budget = heap_budget
                .min(pool_usable.saturating_sub(live_base))
                .min(pool_usable / 2);

            let mut buffer = bytes.as_slice();
            while !buffer.is_empty() {
                let msg_len = prost::decode_length_delimiter(&mut buffer)
                    .map_err(|_| RecordError::Unreadable)?;
                if msg_len > buffer.len() {
                    return Err(RecordError::Unreadable);
                }
                let (msg_slice, rest) = buffer.split_at(msg_len);
                buffer = rest;

                let remaining_budget = effective_budget.saturating_sub(decoded_1x_total);
                let msg_cost = crate::decode_budget::protobuf_cost(
                    crate::decode_budget::OtlpSignal::Metrics,
                    msg_slice,
                    remaining_budget,
                )
                .map_err(|crate::decode_budget::OverBudget| RecordError::TooLarge)?;
                let needed = live_base
                    .saturating_add(decoded_1x_total)
                    .saturating_add(msg_cost);
                if !reservation.try_reserve_to(needed) {
                    return Err(RecordError::Busy);
                }

                let mut request = ExportMetricsServiceRequest::decode(msg_slice)
                    .map_err(|_| RecordError::Unreadable)?;
                // Empty messages decode from a byte or two each but cost far more in memory:
                // keep only what carries a metric, which the point cap then counts.
                for resource in &mut request.resource_metrics {
                    resource
                        .scope_metrics
                        .retain(|scope| !scope.metrics.is_empty());
                }
                request
                    .resource_metrics
                    .retain(|resource| !resource.scope_metrics.is_empty());
                if request.resource_metrics.is_empty() {
                    drop(request);
                    let retained_target = live_base.saturating_add(decoded_1x_total);
                    if reservation.held_bytes()
                        > retained_target.saturating_add(EMPTY_RECLAIM_SLACK)
                    {
                        reservation.shrink_to(retained_target);
                    }
                } else {
                    points = points.saturating_add(point_count(&request));
                    if points > MAX_POINTS_PER_DELIVERY {
                        return Err(RecordError::TooLarge);
                    }
                    decoded_1x_total = decoded_1x_total.saturating_add(msg_cost);
                    requests.push(request);
                }
            }
            drop(bytes);
            reservation.shrink_to(base_held.saturating_add(decoded_1x_total));
        }
        Ok((requests, decoded_1x_total))
    }
}

/// `aws.` + namespace + `.` + metric name, each snake_cased:
/// (`AWS/ECS`, `CPUUtilization`) is `aws.ecs.cpu_utilization`.
pub fn metric_base_name(namespace: &str, metric_name: &str) -> String {
    format!(
        "aws.{}.{}",
        normalize_namespace(namespace),
        snake_case(metric_name)
    )
}

/// `AWS/ECS` is `ecs`, `ECS/ContainerInsights` is `ecs.container_insights`.
pub fn normalize_namespace(namespace: &str) -> String {
    let namespace = namespace.strip_prefix("AWS/").unwrap_or(namespace);
    namespace
        .split('/')
        .map(snake_case)
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join(".")
}

/// `CPUUtilization` is `cpu_utilization`. A digit does not start a new word, so
/// `HTTPCode_Target_5XX_Count` is `http_code_target_5xx_count`.
pub fn snake_case(name: &str) -> String {
    let chars: Vec<char> = name.chars().collect();
    let mut spaced = String::with_capacity(name.len() + 4);
    for (index, &current) in chars.iter().enumerate() {
        if current.is_ascii_uppercase() && index > 0 {
            let previous = chars[index - 1];
            let next_is_lower = chars.get(index + 1).is_some_and(char::is_ascii_lowercase);
            if previous.is_ascii_lowercase() || (previous.is_ascii_uppercase() && next_is_lower) {
                spaced.push('_');
            }
        }
        spaced.push(current.to_ascii_lowercase());
    }

    let mut snake = String::with_capacity(spaced.len());
    for current in spaced.chars() {
        let current = if current.is_ascii_lowercase() || current.is_ascii_digit() {
            current
        } else {
            '_'
        };
        if current == '_' && (snake.is_empty() || snake.ends_with('_')) {
            continue;
        }
        snake.push(current);
    }
    while snake.ends_with('_') {
        snake.pop();
    }
    snake
}

/// Dimensions naming the resource a metric is about, most specific first. The
/// first one present becomes `service.name`.
const SERVICE_DIMENSIONS: &[&str] = &[
    "ServiceName",
    "FunctionName",
    "DBInstanceIdentifier",
    "DBClusterIdentifier",
    "LoadBalancer",
    "QueueName",
    "InstanceId",
];

/// One CloudWatch metric's identity, read off a summary point.
#[derive(Debug)]
struct CloudWatchMetric {
    namespace: String,
    metric_name: String,
    dimensions: Vec<(String, String)>,
}

impl CloudWatchMetric {
    /// From the point's `Namespace`, `MetricName` and `Dimensions` attributes,
    /// falling back to the `amazonaws.com/<Namespace>/<MetricName>` metric name.
    fn of(metric: &Metric, point: &SummaryDataPoint) -> Option<Self> {
        let mut namespace = None;
        let mut metric_name = None;
        let mut dimensions = Vec::new();
        for attribute in &point.attributes {
            match (attribute.key.as_str(), any(attribute)) {
                ("Namespace", Some(any_value::Value::StringValue(value))) => {
                    namespace = Some(value.clone());
                }
                ("MetricName", Some(any_value::Value::StringValue(value))) => {
                    metric_name = Some(value.clone());
                }
                ("Dimensions", Some(any_value::Value::KvlistValue(list))) => {
                    dimensions.extend(list.values.iter().filter_map(|dimension| {
                        match any(dimension)? {
                            any_value::Value::StringValue(value) => {
                                Some((dimension.key.clone(), value.clone()))
                            }
                            _ => None,
                        }
                    }));
                }
                _ => {}
            }
        }
        let from_name = metric
            .name
            .strip_prefix("amazonaws.com/")
            .and_then(|rest| rest.rsplit_once('/'));
        let namespace = namespace.or_else(|| from_name.map(|(ns, _)| ns.to_owned()))?;
        let metric_name = metric_name.or_else(|| from_name.map(|(_, name)| name.to_owned()))?;
        if namespace.is_empty() || metric_name.is_empty() {
            return None;
        }
        Some(Self {
            namespace,
            metric_name,
            dimensions,
        })
    }

    fn dimension(&self, name: &str) -> Option<&str> {
        self.dimensions
            .iter()
            .find(|(key, value)| key == name && !value.is_empty())
            .map(|(_, value)| value.as_str())
    }

    fn service_name(&self) -> String {
        SERVICE_DIMENSIONS
            .iter()
            .find_map(|name| self.dimension(name))
            .map_or_else(
                || format!("aws/{}", normalize_namespace(&self.namespace)),
                str::to_owned,
            )
    }

    fn cloud_platform(&self) -> Option<&'static str> {
        match self.namespace.as_str() {
            "AWS/ECS" | "ECS/ContainerInsights" => Some("aws_ecs"),
            "AWS/Lambda" => Some("aws_lambda"),
            "AWS/EC2" => Some("aws_ec2"),
            _ => None,
        }
    }

    fn point_attributes(&self) -> Vec<KeyValue> {
        let mut attributes: Vec<KeyValue> = self
            .dimensions
            .iter()
            .map(|(name, value)| attribute(&format!("aws.dimension.{}", snake_case(name)), value))
            .collect();
        attributes.push(attribute("aws.namespace", &self.namespace));
        attributes.push(attribute("aws.metric_name", &self.metric_name));
        attributes
    }
}

/// The stream's filtered resource attributes (`cloud.*`, `aws.exporter.arn`)
/// with Maple's stamped over them, sorted by key.
fn build_resource_attributes(
    filtered_incoming: &[KeyValue],
    service_name: &str,
    cloud_platform: Option<&str>,
    connection: &Connection<'_>,
) -> Vec<KeyValue> {
    let mut attributes = Vec::with_capacity(filtered_incoming.len() + 7);
    attributes.extend_from_slice(filtered_incoming);
    attributes.push(attribute("service.name", service_name));
    if let Some(platform) = cloud_platform {
        attributes.push(attribute("cloud.platform", platform));
    }
    attributes.push(attribute("maple_org_id", connection.org_id));
    attributes.push(attribute("maple_ingest_source", INGEST_SOURCE));
    attributes.push(attribute("maple_ingest_key_type", "connector"));
    attributes.push(attribute("maple_aws_connection_id", connection.id));
    if let Some(source_id) = connection.source_id {
        attributes.push(attribute("maple_source_id", source_id));
    }
    attributes.sort_by(|a, b| a.key.cmp(&b.key));
    attributes
}

/// The metrics Maple stores for a delivery's summary points: per point a
/// `<base>` average gauge (when it has samples), `<base>.min` and `<base>.max`
/// gauges, and `<base>.sum` / `<base>.count` delta sums. Other metric types
/// are not part of the format and are skipped.
pub fn build_metrics_request(
    requests: &[ExportMetricsServiceRequest],
    connection: &Connection<'_>,
) -> Result<ExportMetricsServiceRequest, BuildLimitExceeded> {
    let mut builder = RequestBuilder::default();
    for resource_metrics in requests
        .iter()
        .flat_map(|request| &request.resource_metrics)
    {
        let incoming = resource_metrics
            .resource
            .as_ref()
            .map_or(&[][..], |resource| resource.attributes.as_slice());
        let mut incoming_idx = None;
        for metric in resource_metrics
            .scope_metrics
            .iter()
            .flat_map(|scope| &scope.metrics)
        {
            let Some(metric::Data::Summary(summary)) = &metric.data else {
                continue;
            };
            for point in &summary.data_points {
                builder.add_point(incoming, &mut incoming_idx, metric, point, connection)?;
            }
        }
    }
    Ok(builder.finish())
}

struct IncomingResource {
    attributes: Vec<KeyValue>,
    encoded_bytes: usize,
}

#[derive(Hash, PartialEq, Eq)]
struct ResourceGroupKey {
    incoming_idx: usize,
    cloud_platform: Option<&'static str>,
    service_name: String,
}

#[derive(Default)]
struct RequestBuilder {
    incoming_resources: Vec<IncomingResource>,
    /// SHA-256 of canonical encoded filtered incoming attributes to `incoming_resources` index.
    by_incoming: HashMap<[u8; 32], usize>,
    resources: Vec<ResourceGroup>,
    /// `(incoming_idx, cloud_platform, service_name)` to `resources` index.
    by_resource: HashMap<ResourceGroupKey, usize>,
    cloned_resource_attr_bytes: usize,
}

struct ResourceGroup {
    attributes: Vec<KeyValue>,
    metrics: Vec<Metric>,
    by_name: HashMap<String, usize>,
}

#[derive(Clone, Copy)]
enum Kind {
    Gauge,
    DeltaSum { monotonic: bool },
}

impl RequestBuilder {
    fn register_incoming(&mut self, incoming: &[KeyValue]) -> usize {
        let mut filtered: Vec<KeyValue> = incoming
            .iter()
            .filter(|attribute| {
                !attribute.key.starts_with("maple_")
                    && !matches!(
                        attribute.key.as_str(),
                        "org_id" | "service.name" | "cloud.platform"
                    )
            })
            .cloned()
            .collect();
        filtered.sort_by(|a, b| a.key.cmp(&b.key));
        let resource = Resource {
            attributes: filtered,
            ..Default::default()
        };
        let encoded = resource.encode_to_vec();
        let encoded_bytes = encoded.len();
        let key: [u8; 32] = Sha256::digest(&encoded).into();
        drop(encoded);
        *self.by_incoming.entry(key).or_insert_with(|| {
            let idx = self.incoming_resources.len();
            self.incoming_resources.push(IncomingResource {
                attributes: resource.attributes,
                encoded_bytes,
            });
            idx
        })
    }

    fn add_point(
        &mut self,
        incoming: &[KeyValue],
        incoming_idx: &mut Option<usize>,
        metric: &Metric,
        point: &SummaryDataPoint,
        connection: &Connection<'_>,
    ) -> Result<(), BuildLimitExceeded> {
        let Some(cloudwatch) = CloudWatchMetric::of(metric, point) else {
            return Ok(());
        };
        let incoming_idx = *incoming_idx.get_or_insert_with(|| self.register_incoming(incoming));
        let service_name = cloudwatch.service_name();
        let cloud_platform = cloudwatch.cloud_platform();
        let group = self
            .group(incoming_idx, cloud_platform, service_name, connection)
            .ok_or(BuildLimitExceeded)?;
        let base = metric_base_name(&cloudwatch.namespace, &cloudwatch.metric_name);
        let attributes = cloudwatch.point_attributes();
        let number = |value: number_data_point::Value| NumberDataPoint {
            attributes: attributes.clone(),
            start_time_unix_nano: point.start_time_unix_nano,
            time_unix_nano: point.time_unix_nano,
            value: Some(value),
            exemplars: Vec::new(),
            flags: point.flags,
        };
        let double = |value: f64| number(number_data_point::Value::AsDouble(value));
        let unit = metric.unit.as_str();

        if point.count > 0 {
            #[expect(
                clippy::cast_precision_loss,
                reason = "a sample count past 2^53 averages the same within f64 precision"
            )]
            let average = point.sum / point.count as f64;
            group.push(base.clone(), unit, Kind::Gauge, double(average));
        }
        if let Some(min) = quantile(point, 0.0) {
            group.push(format!("{base}.min"), unit, Kind::Gauge, double(min));
        }
        if let Some(max) = quantile(point, 1.0) {
            group.push(format!("{base}.max"), unit, Kind::Gauge, double(max));
        }
        group.push(
            format!("{base}.sum"),
            unit,
            Kind::DeltaSum { monotonic: false },
            double(point.sum),
        );
        // A count of samples, whatever the metric measures.
        let count = i64::try_from(point.count).unwrap_or(i64::MAX);
        group.push(
            format!("{base}.count"),
            "1",
            Kind::DeltaSum { monotonic: true },
            number(number_data_point::Value::AsInt(count)),
        );
        Ok(())
    }

    fn group(
        &mut self,
        incoming_idx: usize,
        cloud_platform: Option<&'static str>,
        service_name: String,
        connection: &Connection<'_>,
    ) -> Option<&mut ResourceGroup> {
        let key = ResourceGroupKey {
            incoming_idx,
            cloud_platform,
            service_name,
        };
        let index = if let Some(&index) = self.by_resource.get(&key) {
            index
        } else {
            let incoming = &self.incoming_resources[incoming_idx];
            let next_bytes = self
                .cloned_resource_attr_bytes
                .saturating_add(incoming.encoded_bytes);
            if self.resources.len() >= MAX_RESOURCE_GROUPS_PER_DELIVERY
                || (!self.resources.is_empty()
                    && next_bytes > MAX_RESOURCE_ATTR_BYTES_PER_DELIVERY)
            {
                return None;
            }
            self.cloned_resource_attr_bytes = next_bytes;
            let attributes = build_resource_attributes(
                &incoming.attributes,
                &key.service_name,
                cloud_platform,
                connection,
            );
            let index = self.resources.len();
            self.resources.push(ResourceGroup {
                attributes,
                metrics: Vec::new(),
                by_name: HashMap::new(),
            });
            self.by_resource.insert(key, index);
            index
        };
        Some(&mut self.resources[index])
    }

    fn finish(self) -> ExportMetricsServiceRequest {
        ExportMetricsServiceRequest {
            resource_metrics: self
                .resources
                .into_iter()
                .map(|group| ResourceMetrics {
                    resource: Some(Resource {
                        attributes: group.attributes,
                        ..Default::default()
                    }),
                    scope_metrics: vec![ScopeMetrics {
                        scope: Some(InstrumentationScope {
                            name: SCOPE_NAME.to_owned(),
                            ..Default::default()
                        }),
                        metrics: group.metrics,
                        schema_url: String::new(),
                    }],
                    schema_url: String::new(),
                })
                .collect(),
        }
    }
}

impl ResourceGroup {
    fn push(&mut self, name: String, unit: &str, kind: Kind, point: NumberDataPoint) {
        if let Some(&index) = self.by_name.get(&name) {
            match &mut self.metrics[index].data {
                Some(metric::Data::Gauge(gauge)) => gauge.data_points.push(point),
                Some(metric::Data::Sum(sum)) => sum.data_points.push(point),
                _ => {}
            }
            return;
        }
        let data = match kind {
            Kind::Gauge => metric::Data::Gauge(Gauge {
                data_points: vec![point],
            }),
            Kind::DeltaSum { monotonic } => metric::Data::Sum(Sum {
                data_points: vec![point],
                aggregation_temporality: AggregationTemporality::Delta as i32,
                is_monotonic: monotonic,
            }),
        };
        self.by_name.insert(name.clone(), self.metrics.len());
        self.metrics.push(Metric {
            name,
            unit: unit.to_owned(),
            data: Some(data),
            ..Default::default()
        });
    }
}

fn quantile(point: &SummaryDataPoint, quantile: f64) -> Option<f64> {
    point
        .quantile_values
        .iter()
        .find(|value| (value.quantile - quantile).abs() < f64::EPSILON)
        .map(|value| value.value)
}

fn any(attribute: &KeyValue) -> Option<&any_value::Value> {
    attribute.value.as_ref()?.value.as_ref()
}

fn attribute(key: &str, value: &str) -> KeyValue {
    KeyValue {
        key: key.to_owned(),
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(value.to_owned())),
        }),
        ..Default::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use opentelemetry_proto::tonic::common::v1::KeyValueList;
    use opentelemetry_proto::tonic::metrics::v1::summary_data_point::ValueAtQuantile;
    use opentelemetry_proto::tonic::metrics::v1::Summary;

    const CONNECTION: Connection<'static> = Connection {
        id: "6f1c2b9e-1d3a-4c5b-9e8f-0a1b2c3d4e5f",
        org_id: "org_1",
        source_id: Some("src_aws"),
    };
    const START: u64 = 1_800_000_000_000_000_000;
    const END: u64 = 1_800_000_060_000_000_000;

    fn string(value: &str) -> AnyValue {
        AnyValue {
            value: Some(any_value::Value::StringValue(value.to_owned())),
        }
    }

    fn kv(key: &str, value: &str) -> KeyValue {
        KeyValue {
            key: key.to_owned(),
            value: Some(string(value)),
            ..Default::default()
        }
    }

    /// A point as CloudWatch writes it: count, sum, min at 0.0 and max at 1.0.
    fn point(
        dimensions: &[(&str, &str)],
        count: u64,
        sum: f64,
        min: f64,
        max: f64,
    ) -> SummaryDataPoint {
        point_in(
            "AWS/ECS",
            "CPUUtilization",
            dimensions,
            count,
            sum,
            min,
            max,
        )
    }

    fn point_in(
        namespace: &str,
        metric_name: &str,
        dimensions: &[(&str, &str)],
        count: u64,
        sum: f64,
        min: f64,
        max: f64,
    ) -> SummaryDataPoint {
        SummaryDataPoint {
            attributes: vec![
                kv("Namespace", namespace),
                kv("MetricName", metric_name),
                KeyValue {
                    key: "Dimensions".to_owned(),
                    value: Some(AnyValue {
                        value: Some(any_value::Value::KvlistValue(KeyValueList {
                            values: dimensions.iter().map(|(k, v)| kv(k, v)).collect(),
                        })),
                    }),
                    ..Default::default()
                },
            ],
            start_time_unix_nano: START,
            time_unix_nano: END,
            count,
            sum,
            quantile_values: vec![
                ValueAtQuantile {
                    quantile: 0.0,
                    value: min,
                },
                ValueAtQuantile {
                    quantile: 0.99,
                    value: max,
                },
                ValueAtQuantile {
                    quantile: 1.0,
                    value: max,
                },
            ],
            flags: 0,
        }
    }

    fn stream_request(
        metrics: Vec<(&str, &str, Vec<SummaryDataPoint>)>,
    ) -> ExportMetricsServiceRequest {
        ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                resource: Some(Resource {
                    attributes: vec![
                        kv("cloud.provider", "aws"),
                        kv("cloud.account.id", "123456789012"),
                        kv("cloud.region", "us-east-1"),
                        kv(
                            "aws.exporter.arn",
                            "arn:aws:cloudwatch:us-east-1:123456789012:metric-stream/maple",
                        ),
                        kv("maple_org_id", "org_forged"),
                        kv("org_id", "org_forged"),
                    ],
                    ..Default::default()
                }),
                scope_metrics: vec![ScopeMetrics {
                    scope: None,
                    metrics: metrics
                        .into_iter()
                        .map(|(name, unit, points)| Metric {
                            name: name.to_owned(),
                            unit: unit.to_owned(),
                            data: Some(metric::Data::Summary(Summary {
                                data_points: points,
                            })),
                            ..Default::default()
                        })
                        .collect(),
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        }
    }

    fn string_attr<'a>(attributes: &'a [KeyValue], key: &str) -> Option<&'a str> {
        attributes
            .iter()
            .find(|attribute| attribute.key == key)
            .and_then(|attribute| match any(attribute)? {
                any_value::Value::StringValue(value) => Some(value.as_str()),
                _ => None,
            })
    }

    fn resource_attrs(resource: &ResourceMetrics) -> &[KeyValue] {
        &resource.resource.as_ref().unwrap().attributes
    }

    fn metrics(resource: &ResourceMetrics) -> &[Metric] {
        &resource.scope_metrics[0].metrics
    }

    fn find<'a>(resource: &'a ResourceMetrics, name: &str) -> &'a Metric {
        metrics(resource)
            .iter()
            .find(|metric| metric.name == name)
            .unwrap_or_else(|| panic!("no metric {name}"))
    }

    fn value(point: &NumberDataPoint) -> f64 {
        match point.value {
            Some(number_data_point::Value::AsDouble(value)) => value,
            #[expect(clippy::cast_precision_loss, reason = "small test counts")]
            Some(number_data_point::Value::AsInt(value)) => value as f64,
            None => f64::NAN,
        }
    }

    fn gauge_value(metric: &Metric) -> f64 {
        match &metric.data {
            Some(metric::Data::Gauge(gauge)) => value(&gauge.data_points[0]),
            other => panic!("{} is not a gauge: {other:?}", metric.name),
        }
    }

    #[test]
    fn snake_cases_cloudwatch_metric_names() {
        for (name, expected) in [
            ("CPUUtilization", "cpu_utilization"),
            ("HTTPCode_Target_5XX_Count", "http_code_target_5xx_count"),
            ("RequestCount", "request_count"),
            (
                "ApproximateAgeOfOldestMessage",
                "approximate_age_of_oldest_message",
            ),
            ("MemoryUtilized", "memory_utilized"),
            ("4XXError", "4xx_error"),
            ("Already_snake__case_", "already_snake_case"),
        ] {
            assert_eq!(snake_case(name), expected, "{name}");
        }
    }

    #[test]
    fn normalizes_namespaces() {
        for (namespace, expected) in [
            ("AWS/ECS", "ecs"),
            ("ECS/ContainerInsights", "ecs.container_insights"),
            ("AWS/ApplicationELB", "application_elb"),
            ("AWS/Lambda", "lambda"),
            ("Custom/MyApp", "custom.my_app"),
        ] {
            assert_eq!(normalize_namespace(namespace), expected, "{namespace}");
        }
        assert_eq!(
            metric_base_name("AWS/ApplicationELB", "HTTPCode_Target_5XX_Count"),
            "aws.application_elb.http_code_target_5xx_count"
        );
    }

    #[test]
    fn expands_a_summary_point_into_gauges_and_delta_sums() {
        let request = stream_request(vec![(
            "amazonaws.com/AWS/ECS/CPUUtilization",
            "Percent",
            vec![point(
                &[("ClusterName", "prod"), ("ServiceName", "checkout")],
                4,
                100.0,
                10.0,
                40.0,
            )],
        )]);
        let built = build_metrics_request(&[request], &CONNECTION).unwrap();
        assert_eq!(built.resource_metrics.len(), 1);
        let resource = &built.resource_metrics[0];
        let names: Vec<&str> = metrics(resource).iter().map(|m| m.name.as_str()).collect();
        assert_eq!(
            names,
            [
                "aws.ecs.cpu_utilization",
                "aws.ecs.cpu_utilization.min",
                "aws.ecs.cpu_utilization.max",
                "aws.ecs.cpu_utilization.sum",
                "aws.ecs.cpu_utilization.count",
            ]
        );
        assert!((gauge_value(find(resource, "aws.ecs.cpu_utilization")) - 25.0).abs() < 1e-9);
        assert!((gauge_value(find(resource, "aws.ecs.cpu_utilization.min")) - 10.0).abs() < 1e-9);
        assert!((gauge_value(find(resource, "aws.ecs.cpu_utilization.max")) - 40.0).abs() < 1e-9);

        for (name, expected, monotonic) in [
            ("aws.ecs.cpu_utilization.sum", 100.0, false),
            ("aws.ecs.cpu_utilization.count", 4.0, true),
        ] {
            let Some(metric::Data::Sum(sum)) = &find(resource, name).data else {
                panic!("{name} is not a sum");
            };
            assert_eq!(
                sum.aggregation_temporality,
                AggregationTemporality::Delta as i32,
                "{name}"
            );
            assert_eq!(sum.is_monotonic, monotonic, "{name}");
            assert!(
                (value(&sum.data_points[0]) - expected).abs() < 1e-9,
                "{name}"
            );
            assert_eq!(sum.data_points[0].start_time_unix_nano, START);
            assert_eq!(sum.data_points[0].time_unix_nano, END);
        }
        assert_eq!(find(resource, "aws.ecs.cpu_utilization").unit, "Percent");
        assert_eq!(
            find(resource, "aws.ecs.cpu_utilization.sum").unit,
            "Percent"
        );
    }

    #[test]
    fn a_point_without_samples_has_no_average() {
        let request = stream_request(vec![(
            "amazonaws.com/AWS/SQS/NumberOfMessagesSent",
            "Count",
            vec![point_in(
                "AWS/SQS",
                "NumberOfMessagesSent",
                &[("QueueName", "jobs")],
                0,
                0.0,
                0.0,
                0.0,
            )],
        )]);
        let built = build_metrics_request(&[request], &CONNECTION).unwrap();
        let resource = &built.resource_metrics[0];
        assert!(metrics(resource)
            .iter()
            .all(|metric| metric.name != "aws.sqs.number_of_messages_sent"));
        assert_eq!(metrics(resource).len(), 4);
    }

    #[test]
    fn stamps_dimensions_on_points_and_maple_attributes_on_the_resource() {
        let request = stream_request(vec![(
            "amazonaws.com/AWS/ECS/CPUUtilization",
            "Percent",
            vec![point(
                &[("ClusterName", "prod"), ("ServiceName", "checkout")],
                1,
                5.0,
                5.0,
                5.0,
            )],
        )]);
        let built = build_metrics_request(&[request], &CONNECTION).unwrap();
        let resource = &built.resource_metrics[0];
        let Some(metric::Data::Gauge(gauge)) = &find(resource, "aws.ecs.cpu_utilization").data
        else {
            panic!("not a gauge");
        };
        let point_attrs = &gauge.data_points[0].attributes;
        assert_eq!(
            string_attr(point_attrs, "aws.dimension.cluster_name"),
            Some("prod")
        );
        assert_eq!(
            string_attr(point_attrs, "aws.dimension.service_name"),
            Some("checkout")
        );
        assert_eq!(string_attr(point_attrs, "aws.namespace"), Some("AWS/ECS"));
        assert_eq!(
            string_attr(point_attrs, "aws.metric_name"),
            Some("CPUUtilization")
        );

        let attrs = resource_attrs(resource);
        assert_eq!(string_attr(attrs, "service.name"), Some("checkout"));
        assert_eq!(string_attr(attrs, "cloud.platform"), Some("aws_ecs"));
        assert_eq!(string_attr(attrs, "cloud.provider"), Some("aws"));
        assert_eq!(string_attr(attrs, "cloud.account.id"), Some("123456789012"));
        assert_eq!(string_attr(attrs, "cloud.region"), Some("us-east-1"));
        assert!(string_attr(attrs, "aws.exporter.arn").is_some());
        assert_eq!(string_attr(attrs, "maple_org_id"), Some("org_1"));
        assert_eq!(
            string_attr(attrs, "maple_ingest_source"),
            Some(INGEST_SOURCE)
        );
        assert_eq!(
            string_attr(attrs, "maple_ingest_key_type"),
            Some("connector")
        );
        assert_eq!(
            string_attr(attrs, "maple_aws_connection_id"),
            Some(CONNECTION.id)
        );
        assert_eq!(string_attr(attrs, "maple_source_id"), Some("src_aws"));
        assert!(string_attr(attrs, "org_id").is_none());
        assert_eq!(
            attrs.iter().filter(|kv| kv.key == "maple_org_id").count(),
            1
        );
    }

    #[test]
    fn derives_service_name_and_platform_from_dimensions() {
        for (namespace, dimensions, service, platform) in [
            (
                "AWS/Lambda",
                vec![("FunctionName", "resize")],
                "resize",
                Some("aws_lambda"),
            ),
            (
                "AWS/RDS",
                vec![
                    ("DBInstanceIdentifier", "db-1"),
                    ("DBClusterIdentifier", "c"),
                ],
                "db-1",
                None,
            ),
            (
                "AWS/RDS",
                vec![("DBClusterIdentifier", "cluster-1")],
                "cluster-1",
                None,
            ),
            (
                "AWS/ApplicationELB",
                vec![("LoadBalancer", "app/web/50dc")],
                "app/web/50dc",
                None,
            ),
            ("AWS/SQS", vec![("QueueName", "jobs")], "jobs", None),
            (
                "AWS/EC2",
                vec![("InstanceId", "i-0abc")],
                "i-0abc",
                Some("aws_ec2"),
            ),
            (
                "ECS/ContainerInsights",
                vec![("ClusterName", "prod")],
                "aws/ecs.container_insights",
                Some("aws_ecs"),
            ),
            ("AWS/EBS", vec![("VolumeId", "vol-1")], "aws/ebs", None),
        ] {
            let request = stream_request(vec![(
                "ignored",
                "None",
                vec![point_in(namespace, "Metric", &dimensions, 1, 1.0, 1.0, 1.0)],
            )]);
            let built = build_metrics_request(&[request], &CONNECTION).unwrap();
            let attrs = resource_attrs(&built.resource_metrics[0]);
            assert_eq!(
                string_attr(attrs, "service.name"),
                Some(service),
                "{namespace}"
            );
            assert_eq!(
                string_attr(attrs, "cloud.platform"),
                platform,
                "{namespace}"
            );
        }
    }

    #[test]
    fn groups_points_into_one_resource_per_service() {
        let first = stream_request(vec![(
            "amazonaws.com/AWS/ECS/CPUUtilization",
            "Percent",
            vec![
                point(&[("ServiceName", "checkout")], 1, 1.0, 1.0, 1.0),
                point(&[("ServiceName", "search")], 1, 2.0, 2.0, 2.0),
            ],
        )]);
        let second = stream_request(vec![(
            "amazonaws.com/AWS/ECS/MemoryUtilization",
            "Percent",
            vec![point_in(
                "AWS/ECS",
                "MemoryUtilization",
                &[("ServiceName", "checkout")],
                1,
                3.0,
                3.0,
                3.0,
            )],
        )]);
        let built = build_metrics_request(&[first, second], &CONNECTION).unwrap();
        let services: Vec<Option<&str>> = built
            .resource_metrics
            .iter()
            .map(|resource| string_attr(resource_attrs(resource), "service.name"))
            .collect();
        assert_eq!(services, [Some("checkout"), Some("search")]);
        let checkout = &built.resource_metrics[0];
        assert!(metrics(checkout)
            .iter()
            .any(|m| m.name == "aws.ecs.cpu_utilization"));
        assert!(metrics(checkout)
            .iter()
            .any(|m| m.name == "aws.ecs.memory_utilization"));
        assert_eq!(metrics(&built.resource_metrics[1]).len(), 5);
    }

    #[test]
    fn falls_back_to_the_metric_name_for_namespace_and_name() {
        let mut bare = point(&[], 1, 1.0, 1.0, 1.0);
        bare.attributes
            .retain(|attribute| attribute.key == "Dimensions");
        let request = stream_request(vec![(
            "amazonaws.com/ECS/ContainerInsights/CpuUtilized",
            "None",
            vec![bare],
        )]);
        let built = build_metrics_request(&[request], &CONNECTION).unwrap();
        let resource = &built.resource_metrics[0];
        assert!(metrics(resource)
            .iter()
            .any(|m| m.name == "aws.ecs.container_insights.cpu_utilized"));
    }

    fn delivery_json(records: &[Vec<u8>]) -> Vec<u8> {
        let records: Vec<serde_json::Value> = records
            .iter()
            .map(|data| serde_json::json!({ "data": STANDARD.encode(data) }))
            .collect();
        serde_json::json!({ "requestId": "req-1", "timestamp": 1_800_000_000_000_i64, "records": records })
            .to_string()
            .into_bytes()
    }

    fn length_delimited(requests: &[ExportMetricsServiceRequest]) -> Vec<u8> {
        requests
            .iter()
            .flat_map(Message::encode_length_delimited_to_vec)
            .collect()
    }

    #[test]
    fn reads_every_length_delimited_request_in_every_record() {
        let one = stream_request(vec![(
            "amazonaws.com/AWS/ECS/A",
            "None",
            vec![point(&[], 1, 1.0, 1.0, 1.0)],
        )]);
        let two = stream_request(vec![(
            "amazonaws.com/AWS/ECS/B",
            "None",
            vec![point(&[], 2, 2.0, 1.0, 1.0)],
        )]);
        let body = delivery_json(&[
            length_delimited(&[one.clone(), two.clone()]),
            length_delimited(std::slice::from_ref(&one)),
        ]);

        let delivery = parse_delivery(&body).expect("a Firehose request");
        assert_eq!(delivery.request_id.as_deref(), Some("req-1"));
        let requests = delivery
            .metric_requests(1024 * 1024)
            .expect("readable records");
        assert_eq!(requests, [one.clone(), two, one]);
    }

    #[test]
    fn refuses_unreadable_or_oversized_records() {
        assert!(parse_delivery(b"not json").is_none());
        assert!(parse_delivery(br#"{"requestId":"r"}"#).is_none());

        let bad_base64 =
            parse_delivery(br#"{"requestId":"r","records":[{"data":"!!!"}]}"#).unwrap();
        assert_eq!(
            bad_base64.metric_requests(1024).unwrap_err(),
            RecordError::Unreadable
        );

        let truncated = {
            let mut bytes = length_delimited(&[stream_request(vec![])]);
            bytes.push(0x7f);
            bytes
        };
        let delivery = parse_delivery(&delivery_json(&[truncated])).unwrap();
        assert_eq!(
            delivery.metric_requests(1024).unwrap_err(),
            RecordError::Unreadable
        );

        let big = length_delimited(&[stream_request(vec![(
            "amazonaws.com/AWS/ECS/A",
            "None",
            vec![point(&[], 1, 1.0, 1.0, 1.0)],
        )])]);
        let delivery = parse_delivery(&delivery_json(&[big.clone(), big.clone()])).unwrap();
        assert_eq!(
            delivery.metric_requests(big.len() + 1).unwrap_err(),
            RecordError::TooLarge
        );
        assert_eq!(delivery.metric_requests(big.len() * 2).unwrap().len(), 2);
    }

    #[test]
    fn refuses_a_delivery_with_more_points_than_a_stream_sends() {
        let points = (0..=MAX_POINTS_PER_DELIVERY)
            .map(|_| point(&[], 1, 1.0, 1.0, 1.0))
            .collect();
        let request = stream_request(vec![("amazonaws.com/AWS/ECS/A", "None", points)]);
        let delivery = parse_delivery(&delivery_json(&[length_delimited(&[request])])).unwrap();
        assert_eq!(
            delivery.metric_requests(64 * 1024 * 1024).unwrap_err(),
            RecordError::TooLarge
        );
    }

    #[test]
    fn keeps_nothing_for_empty_requests_or_resources() {
        let one = stream_request(vec![(
            "amazonaws.com/AWS/ECS/A",
            "None",
            vec![point(&[], 1, 1.0, 1.0, 1.0)],
        )]);
        let mut padded = one.clone();
        padded.resource_metrics.push(ResourceMetrics::default());
        padded.resource_metrics.push(ResourceMetrics {
            scope_metrics: vec![ScopeMetrics::default(); 3],
            ..ResourceMetrics::default()
        });
        padded.resource_metrics[0]
            .scope_metrics
            .push(ScopeMetrics::default());
        // Zero bytes are empty requests, one per byte.
        let mut record = vec![0_u8; 4096];
        record.extend(length_delimited(&[padded]));
        let delivery = parse_delivery(&delivery_json(&[record])).unwrap();
        assert_eq!(delivery.metric_requests(1024 * 1024).unwrap(), [one]);
    }

    #[test]
    fn budgeted_admission_uses_1x_units_not_2x() {
        let msg = stream_request(vec![(
            "amazonaws.com/AWS/ECS/CPUUtilization",
            "Percent",
            vec![point(&[("ServiceName", "api")], 1, 50.0, 50.0, 50.0)],
        )]);
        let encoded = msg.encode_to_vec();
        let one_cost = crate::decode_budget::protobuf_cost(
            crate::decode_budget::OtlpSignal::Metrics,
            &encoded,
            u64::MAX,
        )
        .expect("cost of one message");
        // Set heap_budget so each message is ~40% of heap_budget (two = ~80% <= 100%,
        // which failed when 2x cost was subtracted from the 1x budget).
        let heap_budget = (one_cost * 5) / 2;
        assert!(one_cost * 2 <= heap_budget);

        let record = length_delimited(&[msg.clone(), msg.clone()]);
        let delivery = parse_delivery(&delivery_json(&[record])).unwrap();
        let memory = crate::decode_budget::DecodeMemory::new(heap_budget * 4 + 4096);
        let mut reservation = memory.reservation();
        let (requests, decoded_1x) = delivery
            .metric_requests_budgeted(1024 * 1024, heap_budget, &mut reservation)
            .expect("two 0.4x messages must fit a 1x heap budget");
        assert_eq!(requests, [msg.clone(), msg.clone()]);
        assert_eq!(decoded_1x, one_cost * 2);

        // A single message within 1x heap_budget must also be accepted.
        let single = parse_delivery(&delivery_json(&[length_delimited(std::slice::from_ref(
            &msg,
        ))]))
        .unwrap();
        let mut single_res = memory.reservation();
        let (single_reqs, single_cost) = single
            .metric_requests_budgeted(1024 * 1024, one_cost, &mut single_res)
            .expect("single message within 1x heap budget");
        assert_eq!(single_reqs, [msg]);
        assert_eq!(single_cost, one_cost);
    }

    #[test]
    fn budgeted_rejects_unfit_delivery_as_too_large_not_busy() {
        let msg = stream_request(vec![(
            "amazonaws.com/AWS/ECS/CPUUtilization",
            "Percent",
            vec![point(
                &[("ServiceName", &"x".repeat(4096))],
                1,
                50.0,
                50.0,
                50.0,
            )],
        )]);
        let encoded = msg.encode_to_vec();
        let one_cost = crate::decode_budget::protobuf_cost(
            crate::decode_budget::OtlpSignal::Metrics,
            &encoded,
            u64::MAX,
        )
        .expect("cost of one message");
        let delivery = parse_delivery(&delivery_json(&[length_delimited(std::slice::from_ref(
            &msg,
        ))]))
        .unwrap();

        // Idle pool smaller than 2x one_cost, even though heap_budget > one_cost
        // (mirrors default 1 GiB pool with 768 MiB heap_budget): must fail TooLarge,
        // never a retryable Busy that cannot clear on retry.
        let small_pool = ((one_cost + 2048) / 1024) * 1024;
        assert!(small_pool < one_cost * 2);
        let memory = crate::decode_budget::DecodeMemory::new(small_pool);
        let mut reservation = memory.reservation();
        assert_eq!(
            delivery
                .metric_requests_budgeted(1024 * 1024, one_cost * 2, &mut reservation)
                .unwrap_err(),
            RecordError::TooLarge
        );

        // When the idle pool CAN fit 2x one_cost, an idle pool accepts it and
        // concurrent contention returns Busy.
        let fit_pool = ((one_cost * 2 + 2048) / 1024) * 1024;
        let fit_memory = crate::decode_budget::DecodeMemory::new(fit_pool);
        let mut res = fit_memory.reservation();
        let (requests, decoded_1x) = delivery
            .metric_requests_budgeted(1024 * 1024, one_cost * 2, &mut res)
            .expect("idle pool that fits 2x must admit");
        assert_eq!(requests.len(), 1);
        assert_eq!(decoded_1x, one_cost);
        assert!(res.try_reserve_to(decoded_1x * 2));
        drop(res);

        let mut blocker = fit_memory.reservation();
        assert!(blocker.try_add(fit_pool));
        let mut contended = fit_memory.reservation();
        assert_eq!(
            delivery
                .metric_requests_budgeted(1024 * 1024, one_cost * 2, &mut contended)
                .unwrap_err(),
            RecordError::Busy
        );
    }

    #[test]
    fn budgeted_reclaims_empty_messages_and_charges_cumulatively() {
        let one = stream_request(vec![(
            "amazonaws.com/AWS/ECS/A",
            "None",
            vec![point(&[], 1, 1.0, 1.0, 1.0)],
        )]);
        let one_cost = crate::decode_budget::protobuf_cost(
            crate::decode_budget::OtlpSignal::Metrics,
            &one.encode_to_vec(),
            u64::MAX,
        )
        .expect("cost of one message");
        // 16,384 empty length-delimited messages followed by one real metric:
        // per-message KiB rounding would have required 16 MiB and returned Busy on
        // this small pool; only the live decoded record buffer (~16 KiB) + one_cost is needed.
        let mut record = vec![0_u8; 16_384];
        record.extend(length_delimited(std::slice::from_ref(&one)));
        let record_len = record.len() as u64;
        let delivery = parse_delivery(&delivery_json(&[record])).unwrap();

        let pool = ((record_len + one_cost * 2 + 4096) / 1024) * 1024;
        let memory = crate::decode_budget::DecodeMemory::new(pool);
        let mut reservation = memory.reservation();
        let (requests, decoded_1x) = delivery
            .metric_requests_budgeted(1024 * 1024, one_cost * 2, &mut reservation)
            .expect("empty messages must not exhaust decode pool");
        assert_eq!(requests, [one]);
        assert_eq!(decoded_1x, one_cost);
        assert_eq!(reservation.held_bytes(), one_cost.div_ceil(1024) * 1024);

        // An all-empty delivery releases its decoded record buffer once the record ends.
        let empty_only = parse_delivery(&delivery_json(&[vec![0_u8; 16_384]])).unwrap();
        let mut empty_res = memory.reservation();
        let (empty_reqs, empty_cost) = empty_only
            .metric_requests_budgeted(1024 * 1024, one_cost * 2, &mut empty_res)
            .expect("all-empty delivery succeeds");
        assert!(empty_reqs.is_empty());
        assert_eq!(empty_cost, 0);
        assert_eq!(empty_res.held_bytes(), 0);
    }

    #[test]
    fn budgeted_charges_record_decode_buffer_before_decoding() {
        let delivery = parse_delivery(&delivery_json(&[vec![0_u8; 16_384]])).unwrap();

        // Pool smaller than the decoded record buffer must reject with TooLarge, not Busy.
        let tiny_pool = crate::decode_budget::DecodeMemory::new(8 * 1024);
        let mut tiny_res = tiny_pool.reservation();
        assert_eq!(
            delivery
                .metric_requests_budgeted(1024 * 1024, 64 * 1024, &mut tiny_res)
                .unwrap_err(),
            RecordError::TooLarge
        );

        // Pool large enough when idle returns Busy when concurrent usage blocks the record buffer.
        let fit_pool = crate::decode_budget::DecodeMemory::new(32 * 1024);
        let mut blocker = fit_pool.reservation();
        assert!(blocker.try_add(24 * 1024));
        let mut contended = fit_pool.reservation();
        assert_eq!(
            delivery
                .metric_requests_budgeted(1024 * 1024, 64 * 1024, &mut contended)
                .unwrap_err(),
            RecordError::Busy
        );
        drop(blocker);

        let mut idle = fit_pool.reservation();
        let (reqs, cost) = delivery
            .metric_requests_budgeted(1024 * 1024, 64 * 1024, &mut idle)
            .expect("idle pool admits record buffer and reclaims it on drop");
        assert!(reqs.is_empty());
        assert_eq!(cost, 0);
        assert_eq!(idle.held_bytes(), 0);
    }

    #[test]
    fn build_metrics_request_refuses_deliveries_past_resource_group_cap() {
        let points: Vec<SummaryDataPoint> = (0..=MAX_RESOURCE_GROUPS_PER_DELIVERY)
            .map(|i| {
                let svc = format!("svc-{i}");
                point(&[("ServiceName", &svc)], 1, 1.0, 1.0, 1.0)
            })
            .collect();

        let request = stream_request(vec![(
            "amazonaws.com/AWS/ECS/CPUUtilization",
            "Percent",
            points,
        )]);
        assert_eq!(
            build_metrics_request(&[request], &CONNECTION),
            Err(BuildLimitExceeded)
        );

        // At the cap with repeated points for existing groups still succeeds.
        let mut at_cap: Vec<SummaryDataPoint> = (0..MAX_RESOURCE_GROUPS_PER_DELIVERY)
            .map(|i| {
                let svc = format!("svc-{i}");
                point(&[("ServiceName", &svc)], 1, 1.0, 1.0, 1.0)
            })
            .collect();
        at_cap.push(point(&[("ServiceName", "svc-0")], 1, 2.0, 2.0, 2.0));
        let ok_request = stream_request(vec![(
            "amazonaws.com/AWS/ECS/CPUUtilization",
            "Percent",
            at_cap,
        )]);
        let built = build_metrics_request(&[ok_request], &CONNECTION).unwrap();
        assert_eq!(built.resource_metrics.len(), MAX_RESOURCE_GROUPS_PER_DELIVERY);
        let svc_0 = &built.resource_metrics[0];
        assert_eq!(string_attr(resource_attrs(svc_0), "service.name"), Some("svc-0"));
        let Some(metric::Data::Gauge(gauge)) = &find(svc_0, "aws.ecs.cpu_utilization").data else {
            panic!("expected gauge");
        };
        assert_eq!(gauge.data_points.len(), 2);
    }

    #[test]
    fn build_metrics_request_refuses_deliveries_past_cloned_resource_attribute_bytes_cap() {
        // One incoming resource with ~1 MiB of attributes and 32 distinct services:
        // cloning past MAX_RESOURCE_ATTR_BYTES_PER_DELIVERY must fail explicitly instead of dropping.
        let big_value = "v".repeat(256 * 1024);
        let incoming_attrs = vec![
            kv("cloud.provider", "aws"),
            kv("big.0", &big_value),
            kv("big.1", &big_value),
            kv("big.2", &big_value),
            kv("big.3", &big_value),
        ];
        let points: Vec<SummaryDataPoint> = (0..32)
            .map(|i| {
                let svc = format!("svc-{i}");
                point(&[("ServiceName", &svc)], 1, 1.0, 1.0, 1.0)
            })
            .collect();
        let request = ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                resource: Some(Resource {
                    attributes: incoming_attrs.clone(),
                    ..Default::default()
                }),
                scope_metrics: vec![ScopeMetrics {
                    scope: None,
                    metrics: vec![Metric {
                        name: "amazonaws.com/AWS/ECS/CPUUtilization".to_owned(),
                        unit: "Percent".to_owned(),
                        data: Some(metric::Data::Summary(Summary {
                            data_points: points,
                        })),
                        ..Default::default()
                    }],
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        };
        assert_eq!(
            build_metrics_request(&[request], &CONNECTION),
            Err(BuildLimitExceeded)
        );

        // Many points sharing ONE service still only clone the large incoming resource once.
        let same_service_points: Vec<SummaryDataPoint> = (0..50)
            .map(|_| point(&[("ServiceName", "checkout")], 1, 1.0, 1.0, 1.0))
            .collect();
        let same_service_request = ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                resource: Some(Resource {
                    attributes: incoming_attrs,
                    ..Default::default()
                }),
                scope_metrics: vec![ScopeMetrics {
                    scope: None,
                    metrics: vec![Metric {
                        name: "amazonaws.com/AWS/ECS/CPUUtilization".to_owned(),
                        unit: "Percent".to_owned(),
                        data: Some(metric::Data::Summary(Summary {
                            data_points: same_service_points,
                        })),
                        ..Default::default()
                    }],
                    schema_url: String::new(),
                }],
                schema_url: String::new(),
            }],
        };
        let same_built = build_metrics_request(&[same_service_request], &CONNECTION).unwrap();
        assert_eq!(same_built.resource_metrics.len(), 1);
        let Some(metric::Data::Gauge(gauge)) =
            &find(&same_built.resource_metrics[0], "aws.ecs.cpu_utilization").data
        else {
            panic!("expected gauge");
        };
        assert_eq!(gauge.data_points.len(), 50);
    }
}
