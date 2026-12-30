//! Claude Code's native span dialect, restated as the `gen_ai.*` keys Agent
//! Sessions reads.
//!
//! Claude Code (`com.anthropic.claude_code.tracing`) names its facts in its own
//! vocabulary — `input_tokens`, `tool_name`, `user_prompt` — and puts a tool's
//! output in a `tool.output` span event. Every reader of an agent span keys on
//! `gen_ai.*`: the gateway's own facts pass (`facts.rs`) and the detail page read
//! fixed key lists, and the read side never sees span events. So the
//! restatement happens here, once, where the span is still whole, rather than as
//! a dialect every reader (the view, the integrations layer, a BYO-ClickHouse
//! schema) has to learn — and an index row materialized without it could never
//! be corrected.
//!
//! Additive only: a key is written when the span does not already carry it, so
//! a Claude Code release that starts emitting canonical `gen_ai.*` wins, and
//! nothing the emitter wrote is removed or rewritten.
//!
//! Three spans are the agent's work: `claude_code.interaction` (one user turn),
//! `claude_code.llm_request` (one Messages API call) and `claude_code.tool` (one
//! tool call). `claude_code.tool.execution` and `claude_code.tool.blocked_on_user`
//! are PHASES of that tool call — the run and the permission wait — and carry no
//! identity of their own, so they are not stamped: stamped, each would count as
//! another tool call (every call counted three times). A failed run is the one
//! fact a phase holds that its call does not, so it is folded onto the call's
//! span in the same request ([`fold_tool_failures`]).

use std::collections::HashMap;

use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, KeyValue};
use opentelemetry_proto::tonic::trace::v1::span::Event;
use opentelemetry_proto::tonic::trace::v1::Span;

pub(super) const VENDOR_ID: &str = "claude_agent_sdk";

const INTERACTION: &str = "claude_code.interaction";
const LLM_REQUEST: &str = "claude_code.llm_request";
const TOOL: &str = "claude_code.tool";
const TOOL_EXECUTION: &str = "claude_code.tool.execution";
const TOOL_BLOCKED_ON_USER: &str = "claude_code.tool.blocked_on_user";

/// What Claude Code writes in place of a prompt unless `OTEL_LOG_USER_PROMPTS=1`.
const REDACTED: &str = "<REDACTED>";

/// The keys `normalize` writes on a span from its own attributes, and those attributes.
pub(super) const COPIES: &[(&str, &[&[&str]])] = &[
    ("gen_ai.input.messages", &[&["user_prompt"]]),
    ("gen_ai.tool.name", &[&["tool_name"]]),
    (super::facts::TOOL_NAME_ATTR, &[&["tool_name"]]),
    ("gen_ai.tool.call.arguments", &[&["full_command", "file_path"]]),
];

/// The keys `fold_tool_failures` writes on a failed call from its phase span's attributes.
pub(super) const FAILURE_COPIES: &[(&str, &str)] = &[
    ("error.type", "error_class"),
    ("gen_ai.tool.call.result", "error"),
    (super::facts::TOOL_ERROR_RESULT_ATTR, "error"),
];

/// The span event a tool's result is copied from, and the keys it is copied to.
pub(super) const OUTPUT_EVENT: &str = "tool.output";
pub(super) const OUTPUT_COPIES: &[&str] =
    &["gen_ai.tool.call.result", super::facts::TOOL_ERROR_RESULT_ATTR];

/// A phase of a tool call rather than a call: never stamped as agent work.
pub(super) fn is_phase(span_name: &str) -> bool {
    span_name == TOOL_EXECUTION || span_name == TOOL_BLOCKED_ON_USER
}

/// A tool run that failed, keyed by the `tool_use_id` of the call it belongs to.
pub(super) type ToolFailures = HashMap<String, ToolFailure>;

pub(super) struct ToolFailure {
    error_class: Option<String>,
    error: Option<String>,
}

/// The call a failed `claude_code.tool.execution` span belongs to.
pub(super) fn failed_execution_id(span: &Span) -> Option<String> {
    let failed = span.name == TOOL_EXECUTION
        && text(&span.attributes, "success").as_deref() == Some("false");
    failed.then(|| text(&span.attributes, "tool_use_id")).flatten()
}

pub(super) fn tool_call_id(span: &Span) -> Option<String> {
    (span.name == TOOL).then(|| text(&span.attributes, "tool_use_id")).flatten()
}

/// Record the failure a `claude_code.tool.execution` span holds, if it holds one.
pub(super) fn note_tool_failure(span: &Span, failures: &mut ToolFailures) {
    let Some(id) = failed_execution_id(span) else {
        return;
    };
    failures.insert(
        id,
        ToolFailure {
            error_class: text(&span.attributes, "error_class"),
            error: text(&span.attributes, "error"),
        },
    );
}

/// Restate one stamped Claude Code span's native keys as `gen_ai.*`.
pub(super) fn normalize(span: &mut Span) {
    let mut added = Vec::new();
    {
        let attrs = &span.attributes;
        let mut add = |key: &'static str, value: Option<String>| {
            if let Some(value) = value {
                if !has(attrs, key) {
                    added.push(owned(key, value));
                }
            }
        };
        match span.name.as_str() {
            INTERACTION => {
                add("gen_ai.operation.name", Some("invoke_agent".to_owned()));
                add("gen_ai.input.messages", prompt_messages(attrs));
            }
            LLM_REQUEST => {
                add("gen_ai.operation.name", Some("chat".to_owned()));
                // Anthropic's convention: `input_tokens` excludes both cache
                // buckets. `usage.rs` knows this vendor reports that way.
                add("gen_ai.usage.input_tokens", text(attrs, "input_tokens"));
                add("gen_ai.usage.output_tokens", text(attrs, "output_tokens"));
                add(
                    "gen_ai.usage.cache_read.input_tokens",
                    text(attrs, "cache_read_tokens"),
                );
                add(
                    "gen_ai.usage.cache_write.input_tokens",
                    text(attrs, "cache_creation_tokens"),
                );
                add(
                    "gen_ai.response.time_to_first_chunk",
                    text(attrs, "ttft_ms")
                        .and_then(|ms| ms.parse::<f64>().ok())
                        .map(|ms| (ms / 1000.0).to_string()),
                );
                // A failed request stays `Unset` and says so in `success`.
                if text(attrs, "success").as_deref() == Some("false") {
                    add("gen_ai.response.status", Some("failed".to_owned()));
                }
            }
            TOOL => {
                add("gen_ai.operation.name", Some("execute_tool".to_owned()));
                add("gen_ai.tool.name", text(attrs, "tool_name"));
                add("gen_ai.tool.call.arguments", tool_arguments(attrs));
                add(
                    "gen_ai.tool.call.result",
                    span.events
                        .iter()
                        .find(|event| event.name == OUTPUT_EVENT)
                        .and_then(|event| json_object(&event.attributes, &[])),
                );
            }
            _ => {}
        }
    }
    span.attributes.extend(added);
}

/// The user's prompt as a `gen_ai.input.messages` list.
fn prompt_messages(attrs: &[KeyValue]) -> Option<String> {
    let prompt = text(attrs, "user_prompt").filter(|prompt| prompt != REDACTED)?;
    let messages = serde_json::json!([{
        "role": "user",
        "parts": [{ "type": "text", "content": prompt }],
    }]);
    Some(messages.to_string())
}

/// The `OUTPUT_COPIES` keys whose value came from the output `event`: its whole text, or the start
/// of it that a failed call keeps.
pub(super) fn output_copies(attrs: &[KeyValue], event: &Event) -> Vec<&'static str> {
    let Some(output) = json_object(&event.attributes, &[]) else {
        return Vec::new();
    };
    let is_copy = |key: &str| {
        text(attrs, key).is_some_and(|value| {
            value == output
                || (key == super::facts::TOOL_ERROR_RESULT_ATTR && output.starts_with(&value))
        })
    };
    OUTPUT_COPIES.iter().copied().filter(|key| is_copy(key)).collect()
}

/// Whether `normalize` wrote the value under `copy`: a sender that set the key itself keeps its own.
pub(super) fn is_restated(copy: &str, attrs: &[KeyValue]) -> bool {
    let restate: fn(&[KeyValue]) -> Option<String> = match copy {
        "gen_ai.input.messages" => prompt_messages,
        "gen_ai.tool.call.arguments" => tool_arguments,
        "gen_ai.tool.name" => |attrs| text(attrs, "tool_name"),
        _ => return true,
    };
    text(attrs, copy).is_some_and(|value| restate(attrs) == Some(value))
}

/// The call's input as far as the span records it: the Bash command and the
/// file a file tool touched. The full input is only on the `tool_result` log
/// event, which is not this span's to read.
fn tool_arguments(attrs: &[KeyValue]) -> Option<String> {
    json_object(
        attrs,
        &[("full_command", "command"), ("file_path", "file_path")],
    )
}

/// Mark every `claude_code.tool` span whose run failed, from the failures the
/// request's own phase spans recorded. A phase exported in a different request
/// from its call is missed; the batch processor ends both within milliseconds,
/// so that is a batch boundary, not the common case.
pub(super) fn fold_tool_failures(request: &mut ExportTraceServiceRequest, failures: &ToolFailures) {
    let spans = request
        .resource_spans
        .iter_mut()
        .flat_map(|resource| resource.scope_spans.iter_mut())
        .flat_map(|scope| scope.spans.iter_mut())
        .filter(|span| span.name == TOOL);
    for span in spans {
        let Some(id) = text(&span.attributes, "tool_use_id") else {
            continue;
        };
        let Some(failure) = failures.get(&id) else {
            continue;
        };
        if !has(&span.attributes, "error.type") {
            // `_OTHER` is semconv's fallback for a failure with no class.
            let class = failure
                .error_class
                .clone()
                .unwrap_or_else(|| "_OTHER".to_owned());
            span.attributes.push(owned("error.type", class));
        }
        if let Some(error) = &failure.error {
            if !has(&span.attributes, "gen_ai.tool.call.result") {
                let result = serde_json::json!({ "error": error }).to_string();
                span.attributes
                    .push(owned("gen_ai.tool.call.result", result));
            }
        }
        super::facts::mark_tool_failed(span);
    }
}

/// A JSON object of the listed keys (renamed), or of every key when `keys` is
/// empty; `None` when none of them is present.
fn json_object(attrs: &[KeyValue], keys: &[(&str, &str)]) -> Option<String> {
    let mut object = serde_json::Map::new();
    for attr in attrs {
        let name = if keys.is_empty() {
            Some(attr.key.as_str())
        } else {
            keys.iter()
                .find(|(from, _)| *from == attr.key)
                .map(|(_, to)| *to)
        };
        if let (Some(name), Some(value)) = (name, scalar(attr)) {
            object.insert(name.to_owned(), serde_json::Value::String(value));
        }
    }
    (!object.is_empty()).then(|| serde_json::Value::Object(object).to_string())
}

fn has(attrs: &[KeyValue], key: &str) -> bool {
    attrs.iter().any(|attr| attr.key == key)
}

/// The first non-empty scalar value under `key`, as text: token counts arrive
/// as ints, and the warehouse Map stores every value as a string anyway.
fn text(attrs: &[KeyValue], key: &str) -> Option<String> {
    attrs.iter().filter(|attr| attr.key == key).find_map(scalar)
}

fn scalar(attr: &KeyValue) -> Option<String> {
    let text = match attr.value.as_ref()?.value.as_ref()? {
        any_value::Value::StringValue(text) => text.clone(),
        any_value::Value::IntValue(int) => int.to_string(),
        any_value::Value::DoubleValue(double) => double.to_string(),
        any_value::Value::BoolValue(flag) => flag.to_string(),
        _ => return None,
    };
    (!text.is_empty()).then_some(text)
}

fn owned(key: &str, value: String) -> KeyValue {
    KeyValue {
        key: key.to_owned(),
        key_strindex: 0,
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(value)),
        }),
    }
}
