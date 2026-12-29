//! OTLP/JSON leniency shim.
//!
//! `opentelemetry-proto`'s serde derives are stricter than the OTLP/JSON spec
//! requires a *receiver* to be, and the gap is not academic — an exporter that
//! stays inside the spec can still be refused wholesale. Three failure modes,
//! all silent from the sender's point of view:
//!
//! * **Logs / traces reject the whole request.** `time_unix_nano` and friends
//!   deserialize with `deserialize_string_to_u64`, so a JSON *number* is a hard
//!   error even though the spec says "either numbers or strings are accepted
//!   when decoding". An empty `AnyValue` (`{}`) — which the proto explicitly
//!   documents as a valid "empty" value, and which is the natural encoding for
//!   a log with no body or an attribute with no value — errors with "no known
//!   keys found".
//! * **Metrics silently drop the data.** `Metric.data` is a `#[serde(flatten)]`
//!   oneof, so the same errors resolve to `None` instead of failing: the request
//!   is accepted, billed, and forwarded with zero data points.
//!
//! * **Protobuf field names decode as nothing.** A payload keyed `resource_spans`
//!   has no key the derives know, so it is an empty request: `snake_case_root`
//!   names it and the request is refused instead of acknowledged.
//!
//! So we normalize the parsed JSON tree before handing it to the generated
//! types. Every rewrite here maps a spec-legal (or proto-default-equivalent)
//! encoding onto the one encoding the derives accept — none of them invent data.
//!
//! Ref: <https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding> and
//! `docs/otel-spec/otlp.md` ("JSON encoding — deviations from standard protobuf
//! JSON").

use serde_json::{Map, Value};

/// Parses a JSON body, reading half an emoji as U+FFFD.
///
/// JavaScript strings may hold a lone surrogate (`"hi 😀".slice(0, 4)`), which
/// `JSON.stringify` writes as `\ud83d`. Rust strings cannot, so the parser refuses
/// the whole batch over one cut string in it.
pub fn parse(payload: &[u8]) -> serde_json::Result<Value> {
    serde_json::from_slice(payload).or_else(|error| {
        replace_lone_surrogates(payload)
            .map_or(Err(error), |repaired| serde_json::from_slice(&repaired))
    })
}

/// The body with every unpaired surrogate escape written as `\ufffd`, or `None` without one.
fn replace_lone_surrogates(payload: &[u8]) -> Option<Vec<u8>> {
    const HIGH: std::ops::RangeInclusive<u32> = 0xD800..=0xDBFF;
    const LOW: std::ops::RangeInclusive<u32> = 0xDC00..=0xDFFF;
    let unit = |at: usize| -> Option<u32> {
        let hex = payload.get(at..at + 6)?.strip_prefix(b"\\u")?;
        u32::from_str_radix(std::str::from_utf8(hex).ok()?, 16).ok()
    };
    let mut repaired: Option<Vec<u8>> = None;
    let mut at = 0;
    while let Some(offset) = payload
        .get(at..)
        .and_then(|rest| rest.iter().position(|&byte| byte == b'\\'))
    {
        at += offset;
        at += match unit(at) {
            Some(high)
                if HIGH.contains(&high) && unit(at + 6).is_some_and(|low| LOW.contains(&low)) =>
            {
                12
            }
            Some(lone) if HIGH.contains(&lone) || LOW.contains(&lone) => {
                repaired.get_or_insert_with(|| payload.to_vec())[at..at + 6]
                    .copy_from_slice(b"\\ufffd");
                6
            }
            // Any other escape is two bytes, and `\\\\` must not lend its second one to a `u`.
            _ => 2,
        };
    }
    repaired
}

/// 64-bit integer fields. The spec encodes these as decimal strings but
/// requires decoders to accept numbers too; the derives accept strings only.
const U64_STRING_FIELDS: &[&str] = &[
    "timeUnixNano",
    "observedTimeUnixNano",
    "startTimeUnixNano",
    "endTimeUnixNano",
    "count",
    "zeroCount",
    "bucketCounts",
];

/// `NumberDataPoint` / `Exemplar` `asInt`: an int64 the spec also encodes as a
/// decimal string, but whose derive has no string deserializer and wants a JSON
/// number. It sits in a flattened oneof, so a string silently becomes `None`.
const I64_NUMBER_FIELDS: &[&str] = &["asInt"];

/// 32-bit integer fields, where the reverse also shows up in the wild: a
/// decimal *string* where the derives want a number.
const U32_NUMBER_FIELDS: &[&str] = &[
    "droppedAttributesCount",
    "droppedEventsCount",
    "droppedLinksCount",
    "flags",
];

/// Enum fields sent as their protobuf enum *name*. The OTLP/JSON profile tells
/// senders to use numbers, but standard protobuf JSON permits names and some
/// clients emit them, so decode both.
#[expect(
    clippy::match_same_arms,
    reason = "arms are grouped by protobuf field; three enums happening to share the value 0, 1 or \
              2 is not a reason to interleave them"
)]
fn enum_value(field: &str, name: &str) -> Option<i64> {
    let n = match (field, name) {
        ("severityNumber", n) => return severity_number(n),
        ("aggregationTemporality", "AGGREGATION_TEMPORALITY_UNSPECIFIED") => 0,
        ("aggregationTemporality", "AGGREGATION_TEMPORALITY_DELTA") => 1,
        ("aggregationTemporality", "AGGREGATION_TEMPORALITY_CUMULATIVE") => 2,
        ("kind", "SPAN_KIND_UNSPECIFIED") => 0,
        ("kind", "SPAN_KIND_INTERNAL") => 1,
        ("kind", "SPAN_KIND_SERVER") => 2,
        ("kind", "SPAN_KIND_CLIENT") => 3,
        ("kind", "SPAN_KIND_PRODUCER") => 4,
        ("kind", "SPAN_KIND_CONSUMER") => 5,
        ("code", "STATUS_CODE_UNSET") => 0,
        ("code", "STATUS_CODE_OK") => 1,
        ("code", "STATUS_CODE_ERROR") => 2,
        _ => return None,
    };
    Some(n)
}

/// `SEVERITY_NUMBER_TRACE`..`FATAL4` map to 1..=24 in declaration order.
fn severity_number(name: &str) -> Option<i64> {
    let rest = name.strip_prefix("SEVERITY_NUMBER_")?;
    if rest == "UNSPECIFIED" {
        return Some(0);
    }
    let (base, offset) =
        rest.split_at(rest.len() - rest.chars().rev().take_while(char::is_ascii_digit).count());
    let step = match base {
        "TRACE" => 1,
        "DEBUG" => 5,
        "INFO" => 9,
        "WARN" => 13,
        "ERROR" => 17,
        "FATAL" => 21,
        _ => return None,
    };
    let offset = if offset.is_empty() {
        0
    } else {
        offset.parse::<i64>().ok()? - 1
    };
    if !(0..=3).contains(&offset) {
        return None;
    }
    Some(step + offset)
}

/// Rewrites `value` in place so the `opentelemetry-proto` derives accept it.
/// `root_field` is the request's single top-level field (`resourceSpans` /
/// `resourceLogs` / `resourceMetrics`), which the derives require to be present.
pub fn normalize(value: &mut Value, root_field: &str) {
    normalize_value(value);
    if let Value::Object(map) = value {
        // An export request with nothing in it is a no-op, not a 400. Only fill
        // in a *missing* root (`null` having already been dropped above) — a
        // root that is present but the wrong type is a malformed request, and
        // replacing it with an empty list would discard the payload and answer
        // 200, which is the failure mode this module exists to remove.
        if !map.contains_key(root_field) {
            map.insert(root_field.to_owned(), Value::Array(Vec::new()));
        }
    }
}

/// The key a payload names its root by when it is written with the protobuf field
/// names (`resource_spans`) instead of OTLP/JSON's lowerCamelCase ones. The derives
/// ignore such keys, so it would decode as an empty request and be acknowledged.
pub fn snake_case_root(value: &Value, root_field: &str) -> Option<String> {
    let map = value.as_object()?;
    let holds_items = |key: &str| {
        let items = map.get(key).and_then(Value::as_array);
        items.is_some_and(|items| !items.is_empty())
    };
    if holds_items(root_field) {
        return None;
    }
    let mut snake = String::with_capacity(root_field.len() + 1);
    for letter in root_field.chars() {
        if letter.is_ascii_uppercase() {
            snake.push('_');
        }
        snake.push(letter.to_ascii_lowercase());
    }
    // A null or empty right root beside a snake_case one that holds data would lose that data too.
    let named = if map.contains_key(root_field) {
        holds_items(&snake)
    } else {
        map.contains_key(&snake)
    };
    named.then_some(snake)
}

/// Where a signal's items sit in an export: `root[].scopes[].items[]`.
pub struct ItemPath {
    pub root: &'static str,
    pub scopes: &'static str,
    pub items: &'static str,
    /// Items are counted in the data points they carry, as metrics are.
    pub in_points: bool,
}

pub const SPANS: ItemPath = ItemPath::new("resourceSpans", "scopeSpans", "spans", false);
pub const LOG_RECORDS: ItemPath = ItemPath::new("resourceLogs", "scopeLogs", "logRecords", false);
pub const METRICS: ItemPath = ItemPath::new("resourceMetrics", "scopeMetrics", "metrics", true);

/// The keys a metric holds its data under.
const METRIC_DATA: &[&str] = &["gauge", "sum", "histogram", "exponentialHistogram", "summary"];

/// What `drop_undecodable` took out of an export.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Dropped {
    /// Objects taken out of the export.
    pub removed: usize,
    /// Items, or data points for metrics; a metric with no points adds none.
    pub count: usize,
}

fn entries<'a>(value: &'a Value, key: &'static str) -> impl Iterator<Item = &'a Value> {
    value.get(key).and_then(Value::as_array).into_iter().flatten()
}

fn entries_mut<'a>(value: &'a mut Value, key: &'static str) -> impl Iterator<Item = &'a mut Value> {
    let list = value.get_mut(key).and_then(Value::as_array_mut);
    list.into_iter().flatten()
}

impl ItemPath {
    const fn new(root: &'static str, scopes: &'static str, items: &'static str, in_points: bool) -> Self {
        Self { root, scopes, items, in_points }
    }

    fn item_lists<'a>(&self, value: &'a mut Value) -> impl Iterator<Item = &'a mut Vec<Value>> {
        let (scopes, items) = (self.scopes, self.items);
        entries_mut(value, self.root)
            .flat_map(move |resource| entries_mut(resource, scopes))
            .filter_map(move |scope| scope.get_mut(items)?.as_array_mut())
    }

    /// How much one item counts for: its data points, or itself.
    pub fn weight(&self, item: &Value) -> usize {
        if !self.in_points {
            return 1;
        }
        let points = |key: &&str| item.get(key)?.get("dataPoints")?.as_array().map(Vec::len);
        METRIC_DATA.iter().filter_map(points).sum()
    }

    /// The items `value` carries, in the unit a partial success counts them in.
    pub fn count(&self, value: &Value) -> usize {
        entries(value, self.root)
            .flat_map(|resource| entries(resource, self.scopes))
            .flat_map(|scope| entries(scope, self.items))
            .map(|item| self.weight(item))
            .sum()
    }

    /// Removes the items `decodes` refuses, so the rest of the export can be taken. It is given
    /// each item normalized, to decode without another copy, and what it counts for; the ones kept
    /// stay as they were sent.
    pub fn drop_undecodable(&self, value: &mut Value, decodes: impl Fn(Value, usize) -> bool) -> Dropped {
        let mut dropped = Dropped::default();
        for items in self.item_lists(value) {
            items.retain(|item| {
                let mut read = item.clone();
                normalize_value(&mut read);
                let weight = self.weight(&read);
                let keep = decodes(read, weight);
                if !keep {
                    dropped.removed += 1;
                    dropped.count += weight;
                }
                keep
            });
        }
        dropped
    }
}

fn normalize_value(value: &mut Value) {
    match value {
        Value::Object(map) => normalize_object(map),
        Value::Array(items) => {
            for item in items.iter_mut() {
                normalize_value(item);
            }
            // `ArrayValue.values` may hold empty AnyValues; the derives reject
            // those, and an empty element carries nothing, so drop them.
            items.retain(|item| !is_empty_object(item));
        }
        _ => {}
    }
}

fn normalize_object(map: &mut Map<String, Value>) {
    // `{"arrayValue": {}}` / `{"kvlistValue": {}}` are empty-but-present
    // containers. Give them their (defaulted) `values` list so the branch
    // survives the pass below instead of collapsing to an empty AnyValue.
    for key in ["arrayValue", "kvlistValue"] {
        if let Some(Value::Object(inner)) = map.get_mut(key) {
            inner
                .entry("values")
                .or_insert_with(|| Value::Array(Vec::new()));
        }
    }

    for (key, child) in map.iter_mut() {
        let key = key.as_str();

        if U64_STRING_FIELDS.contains(&key) {
            stringify_u64(child);
        } else if I64_NUMBER_FIELDS.contains(&key) {
            numberify_i64(child);
        } else if U32_NUMBER_FIELDS.contains(&key) {
            numberify_u32(child);
        } else if let Some(name) = child.as_str() {
            if let Some(n) = enum_value(key, name) {
                *child = Value::from(n);
            }
        }

        normalize_value(child);
        fill_metric_defaults(key, child);
    }

    // proto3 JSON reads `null` as "field absent / default value", but the
    // derives run their custom deserializers on it and fail (`"traceId": null`,
    // `"severityNumber": null`). Dropping the key gives the default.
    //
    // An empty object is either an empty `AnyValue` — invalid to the derives,
    // valid per the proto — or a message with every field defaulted, which is
    // what the receiver reconstructs anyway. Dropping is equivalent in both
    // cases, and the enrichment step re-inserts `resource` when it is missing.
    map.retain(|_, child| !child.is_null() && !is_empty_object(child));
}

/// Unlike the other metric messages, these have no `serde(default)`: one omitted field, which
/// proto3 JSON leaves out at its default value, loses every point of the metric.
fn fill_metric_defaults(key: &str, value: &mut Value) {
    fn fill(item: &mut Value, fields: &[&str], default: &Value) {
        if let Value::Object(map) = item {
            for field in fields {
                map.entry(*field).or_insert_with(|| default.clone());
            }
        }
    }
    let (zero, zero_nanos, none) = (Value::from(0), Value::from("0"), Value::Array(Vec::new()));
    match key {
        "exponentialHistogram" => {
            for point in entries_mut(value, "dataPoints") {
                let nanos = ["startTimeUnixNano", "timeUnixNano", "count", "zeroCount"];
                fill(point, &nanos, &zero_nanos);
                fill(point, &["scale", "flags", "zeroThreshold"], &zero);
                fill(point, &["attributes", "exemplars"], &none);
                for side in ["positive", "negative"] {
                    if let Some(buckets) = point.get_mut(side) {
                        fill(buckets, &["offset"], &zero);
                        fill(buckets, &["bucketCounts"], &none);
                    }
                }
            }
        }
        "quantileValues" => {
            for quantile in value.as_array_mut().into_iter().flatten() {
                fill(quantile, &["quantile", "value"], &zero);
            }
        }
        "exemplars" => {
            for exemplar in value.as_array_mut().into_iter().flatten() {
                fill(exemplar, &["timeUnixNano"], &zero_nanos);
                fill(exemplar, &["spanId", "traceId"], &Value::from(""));
                fill(exemplar, &["filteredAttributes"], &none);
                // The value sits on the exemplar itself; the derive looks for it under `value`.
                if let Value::Object(map) = exemplar {
                    for field in ["asDouble", "asInt"] {
                        if let Some(number) = map.remove(field) {
                            let nested = Map::from_iter([(field.to_owned(), number)]);
                            map.insert("value".to_owned(), Value::Object(nested));
                        }
                    }
                }
            }
        }
        _ => {}
    }
}

fn is_empty_object(value: &Value) -> bool {
    matches!(value, Value::Object(map) if map.is_empty())
}

fn stringify_u64(value: &mut Value) {
    match value {
        Value::Number(n) => *value = Value::String(n.to_string()),
        Value::Array(items) => {
            for item in items.iter_mut() {
                stringify_u64(item);
            }
        }
        _ => {}
    }
}

fn numberify_i64(value: &mut Value) {
    if let Some(parsed) = value.as_str().and_then(|s| s.parse::<i64>().ok()) {
        *value = Value::from(parsed);
    }
}

fn numberify_u32(value: &mut Value) {
    if let Some(parsed) = value.as_str().and_then(|s| s.parse::<u64>().ok()) {
        *value = Value::from(parsed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn norm(json: &str) -> Value {
        let mut value: Value = serde_json::from_str(json).expect("valid json");
        normalize(&mut value, "resourceLogs");
        value
    }

    #[test]
    fn half_an_emoji_is_read_as_the_replacement_character() {
        let read = |json: &str| parse(json.as_bytes()).map(|value| value["a"].clone());
        assert_eq!(read(r#"{"a":"hi \ud83d"}"#).unwrap(), "hi \u{fffd}");
        assert_eq!(read(r#"{"a":"\uDE00 hi"}"#).unwrap(), "\u{fffd} hi");
        assert_eq!(read(r#"{"a":"\ud83d\ud83d\ude00"}"#).unwrap(), "\u{fffd}😀");
        // A pair, and an escaped backslash before the letter u, are left alone.
        assert_eq!(read(r#"{"a":"\ud83d\ude00 \\ud83d \ud83d"}"#).unwrap(), "😀 \\ud83d \u{fffd}");
        assert!(read(r#"{"a":"\ud83d"#).is_err());
        assert!(read("{\"a\":\"\\").is_err());
    }

    #[test]
    fn numeric_nanos_become_strings() {
        let v = norm(
            r#"{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"timeUnixNano":1753660000000000000}]}]}]}"#,
        );
        assert_eq!(
            v["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0]["timeUnixNano"],
            Value::from("1753660000000000000")
        );
    }

    #[test]
    fn string_nanos_are_left_alone() {
        let v =
            norm(r#"{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"timeUnixNano":"17"}]}]}]}"#);
        assert_eq!(
            v["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0]["timeUnixNano"],
            Value::from("17")
        );
    }

    #[test]
    fn bucket_counts_are_stringified_elementwise() {
        let mut v: Value = serde_json::from_str(r#"{"bucketCounts":[1,"2",3]}"#).unwrap();
        normalize_value(&mut v);
        assert_eq!(v["bucketCounts"], serde_json::json!(["1", "2", "3"]));
    }

    #[test]
    fn empty_any_value_is_dropped() {
        let v = norm(
            r#"{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"body":{},"attributes":[{"key":"a","value":{}}]}]}]}]}"#,
        );
        let record = &v["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0];
        assert!(record.get("body").is_none());
        assert_eq!(record["attributes"][0]["key"], Value::from("a"));
        assert!(record["attributes"][0].get("value").is_none());
    }

    #[test]
    fn empty_containers_keep_their_values_list() {
        let mut v: Value = serde_json::from_str(r#"{"body":{"arrayValue":{}}}"#).unwrap();
        normalize_value(&mut v);
        assert_eq!(v["body"]["arrayValue"]["values"], serde_json::json!([]));
    }

    #[test]
    fn nulls_are_dropped() {
        let mut v: Value =
            serde_json::from_str(r#"{"traceId":null,"severityNumber":null,"body":null}"#).unwrap();
        normalize_value(&mut v);
        assert_eq!(v, serde_json::json!({}));
    }

    #[test]
    fn enum_names_become_numbers() {
        let mut v: Value = serde_json::from_str(
            r#"{"severityNumber":"SEVERITY_NUMBER_INFO","kind":"SPAN_KIND_SERVER","code":"STATUS_CODE_ERROR","aggregationTemporality":"AGGREGATION_TEMPORALITY_DELTA"}"#,
        )
        .unwrap();
        normalize_value(&mut v);
        assert_eq!(v["severityNumber"], Value::from(9));
        assert_eq!(v["kind"], Value::from(2));
        assert_eq!(v["code"], Value::from(2));
        assert_eq!(v["aggregationTemporality"], Value::from(1));
    }

    #[test]
    fn severity_name_covers_the_whole_range() {
        assert_eq!(severity_number("SEVERITY_NUMBER_TRACE"), Some(1));
        assert_eq!(severity_number("SEVERITY_NUMBER_TRACE2"), Some(2));
        assert_eq!(severity_number("SEVERITY_NUMBER_INFO"), Some(9));
        assert_eq!(severity_number("SEVERITY_NUMBER_INFO4"), Some(12));
        assert_eq!(severity_number("SEVERITY_NUMBER_FATAL4"), Some(24));
        assert_eq!(severity_number("SEVERITY_NUMBER_UNSPECIFIED"), Some(0));
        assert_eq!(severity_number("SEVERITY_NUMBER_INFO9"), None);
        assert_eq!(severity_number("NONSENSE"), None);
    }

    #[test]
    fn severity_text_is_not_mistaken_for_an_enum_name() {
        let mut v: Value =
            serde_json::from_str(r#"{"severityText":"SEVERITY_NUMBER_INFO"}"#).unwrap();
        normalize_value(&mut v);
        assert_eq!(v["severityText"], Value::from("SEVERITY_NUMBER_INFO"));
    }

    #[test]
    fn unknown_enum_names_are_left_for_the_deserializer_to_reject() {
        let mut v: Value = serde_json::from_str(r#"{"severityNumber":"LOUD"}"#).unwrap();
        normalize_value(&mut v);
        assert_eq!(v["severityNumber"], Value::from("LOUD"));
    }

    #[test]
    fn counts_sent_as_strings_become_numbers() {
        let mut v: Value =
            serde_json::from_str(r#"{"droppedAttributesCount":"3","flags":"1"}"#).unwrap();
        normalize_value(&mut v);
        assert_eq!(v["droppedAttributesCount"], Value::from(3));
        assert_eq!(v["flags"], Value::from(1));
    }

    /// `asInt` is the inverse of the nanos: a string must become a number, and
    /// a number must stay one, or the point decodes with no value.
    #[test]
    fn as_int_is_kept_or_made_numeric() {
        let mut v: Value = serde_json::from_str(
            r#"{"dataPoints":[{"asInt":42},{"asInt":"43"},{"asInt":"-7"},{"asInt":"x"}]}"#,
        )
        .unwrap();
        normalize_value(&mut v);
        assert_eq!(
            v["dataPoints"],
            serde_json::json!([{"asInt": 42}, {"asInt": 43}, {"asInt": -7}, {"asInt": "x"}])
        );
    }

    #[test]
    fn empty_request_gets_its_root_list() {
        assert_eq!(norm(r"{}"), serde_json::json!({"resourceLogs": []}));
        assert_eq!(
            norm(r#"{"resourceLogs":null}"#),
            serde_json::json!({"resourceLogs": []})
        );
    }

    /// A wrong-typed root must reach the deserializer and be rejected. Replacing
    /// it with an empty list would turn a malformed request into a silent 200.
    #[test]
    fn a_malformed_root_is_left_intact_for_rejection() {
        assert_eq!(
            norm(r#"{"resourceLogs":"nope"}"#),
            serde_json::json!({"resourceLogs": "nope"})
        );
        assert_eq!(
            norm(r#"{"resourceLogs":{"a":1}}"#),
            serde_json::json!({"resourceLogs": {"a": 1}})
        );
    }

    #[test]
    fn a_snake_case_root_is_named() {
        let parse = |json: &str| serde_json::from_str::<Value>(json).unwrap();
        assert_eq!(
            snake_case_root(&parse(r#"{"resource_spans":[]}"#), "resourceSpans").as_deref(),
            Some("resource_spans")
        );
        assert_eq!(
            snake_case_root(&parse(r#"{"resource_metrics":[]}"#), "resourceMetrics").as_deref(),
            Some("resource_metrics")
        );
        // The right root wins, and an empty or unrelated object is not a snake_case one.
        let both = parse(r#"{"resourceLogs":[],"resource_logs":[]}"#);
        assert_eq!(snake_case_root(&both, "resourceLogs"), None);
        assert_eq!(snake_case_root(&parse(r"{}"), "resourceLogs"), None);
        assert_eq!(snake_case_root(&parse(r#"{"other":1}"#), "resourceLogs"), None);
        assert_eq!(snake_case_root(&parse(r"[]"), "resourceLogs"), None);
        // A null or empty right root does not hide records sent under the snake_case one.
        for right in ["null", "[]"] {
            let mixed = parse(&format!(r#"{{"resourceLogs":{right},"resource_logs":[{{}}]}}"#));
            assert_eq!(snake_case_root(&mixed, "resourceLogs").as_deref(), Some("resource_logs"));
        }
        let stored = parse(r#"{"resourceLogs":[{}],"resource_logs":[{}]}"#);
        assert_eq!(snake_case_root(&stored, "resourceLogs"), None);
    }

    #[test]
    fn refused_items_are_dropped_and_counted_in_their_unit() {
        let mut logs: Value = serde_json::from_str(
            r#"{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"a":1},{"bad":true},{"a":2}]}]}]}"#,
        )
        .unwrap();
        assert_eq!(LOG_RECORDS.count(&logs), 3);
        let dropped = LOG_RECORDS.drop_undecodable(&mut logs, |item, _| item.get("bad").is_none());
        assert_eq!((dropped.removed, dropped.count), (1, 1));
        assert_eq!(LOG_RECORDS.count(&logs), 2);

        // A metric counts for its data points; one with none is removed but adds no count.
        let mut metrics: Value = serde_json::from_str(
            r#"{"resourceMetrics":[{"scopeMetrics":[{"metrics":[
                {"sum":{"dataPoints":[{"asInt":1},{"asInt":2},{"asInt":3}]}},{"gauge":{"dataPoints":[{"asInt":1}]}},{"name":"empty"}
            ]}]}]}"#,
        )
        .unwrap();
        assert_eq!(METRICS.count(&metrics), 4);
        let dropped = METRICS.drop_undecodable(&mut metrics, |item, _| item.get("gauge").is_some());
        assert_eq!((dropped.removed, dropped.count), (2, 3));
        assert_eq!(METRICS.count(&metrics), 1);
    }

    #[test]
    fn metric_points_decode_with_their_default_fields_left_out() {
        use opentelemetry_proto::tonic::metrics::v1::{exemplar, metric::Data, Metric};

        let read = |json: &str| {
            let mut value: Value = serde_json::from_str(json).expect("valid json");
            normalize_value(&mut value);
            serde_json::from_value::<Metric>(value).expect("a metric").data
        };

        // What the JavaScript SDK sends: no flags, exemplars or zeroThreshold.
        let Some(Data::ExponentialHistogram(histogram)) = read(
            r#"{"name":"h","exponentialHistogram":{"aggregationTemporality":1,"dataPoints":[{
                "startTimeUnixNano":"1","timeUnixNano":"2","count":3,"sum":4.5,"scale":2,
                "positive":{"offset":1,"bucketCounts":[1,2]},"negative":{"offset":3}}]}}"#,
        ) else {
            panic!("the points were lost");
        };
        let point = &histogram.data_points[0];
        assert_eq!((point.count, point.scale, point.zero_count), (3, 2, 0));
        assert_eq!(point.positive.as_ref().unwrap().bucket_counts, [1, 2]);
        assert_eq!(point.negative.as_ref().unwrap().offset, 3);

        // An exemplar outside a trace, with its value on the exemplar as the spec has it.
        let Some(Data::Sum(sum)) = read(
            r#"{"name":"s","sum":{"aggregationTemporality":2,"dataPoints":[{"asInt":"7",
                "timeUnixNano":"2","exemplars":[{"timeUnixNano":"1","asDouble":2.5},{"asInt":"9"},
                {"timeUnixNano":"1","value":{"asDouble":1.5}}]}]}}"#,
        ) else {
            panic!("the points were lost");
        };
        let values: Vec<_> = sum.data_points[0].exemplars.iter().map(|one| one.value).collect();
        assert_eq!(
            values,
            [
                Some(exemplar::Value::AsDouble(2.5)),
                Some(exemplar::Value::AsInt(9)),
                Some(exemplar::Value::AsDouble(1.5)),
            ]
        );

        let Some(Data::Summary(summary)) = read(
            r#"{"name":"q","summary":{"dataPoints":[{"timeUnixNano":"2","count":"1","sum":1,
                "quantileValues":[{"value":3},{"quantile":1}]}]}}"#,
        ) else {
            panic!("the points were lost");
        };
        assert_eq!(summary.data_points[0].quantile_values.len(), 2);
    }

    #[test]
    fn well_formed_payloads_are_untouched() {
        let original = r#"{"resourceLogs":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"svc"}}]},"scopeLogs":[{"scope":{"name":"s","version":"1"},"logRecords":[{"timeUnixNano":"1","observedTimeUnixNano":"1","severityNumber":9,"severityText":"INFO","body":{"stringValue":"hello"},"attributes":[{"key":"n","value":{"intValue":"5"}}],"traceId":"5b8efff798038103d269b633813fc60c","spanId":"eee19b7ec3c1b174","flags":1}]}]}]}"#;
        let parsed: Value = serde_json::from_str(original).unwrap();
        assert_eq!(norm(original), parsed);
    }
}
