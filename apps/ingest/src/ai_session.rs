//! AI agent span classification: vendor detection + session-ID extraction.
//!
//! Runs at decode time (`enrich_trace_request`), before the write path forks,
//! so the stamps ride inside the OTLP payload itself and reach both the native
//! row encoder and the forward-to-collector path — same as the `maple_org_id`
//! resource enrichment. A span that matches a vendor (or, failing that, a
//! generic AI dialect) gets these span attributes appended:
//!
//! - `maple_ai.vendor.id` — vendor slug
//! - `maple_ai.vendor.version` — identified vendor version, currently always `"0"`
//! - `maple_ai.session.id` — the vendor's own session identifier, verbatim
//!
//! Any customer-supplied `maple_ai.*` key is stripped first, except the few
//! the gateway does not own (`PRESERVED_ATTRS`); the gateway is the authority
//! for the rest of this namespace, like it is for `maple_org_id`.
//!
//! The whole AI surface lives under `maple_ai.`, including the keys an emitter
//! writes itself. The native opt-in used to be a bare `maple.session.id`, which
//! is the browser-session/replay SDK's own key — the replay read routes
//! annotate their spans with the session they are reading, so every replay read
//! surfaced as an agent session. `maple_*` is now uniformly Maple-internal
//! (like `maple_org_id`) and `maple.*` belongs to the SDKs, so the two can
//! never collide again.
//!
//! One vendor's dialect is restated as well as stamped: Claude Code's native
//! keys become the `gen_ai.*` keys every reader keys on, and the phases of its
//! tool calls are left unstamped — see `ai_session/claude_code.rs`.
//!
//! Every stamped span also carries the facts Agent Sessions aggregates and
//! filters on, decided here once: whether it is a model call
//! (`maple_ai.llm_call`) or a tool call, whether it failed, its model, agent
//! and tool, and a model call's token usage as five disjoint
//! `maple_ai.usage.*` buckets, whatever convention its emitter reported under
//! — see `ai_session/facts.rs` and `ai_session/usage.rs`.
//!
//! One vendor's evaluations are left unstamped entirely: a Mastra scorer run
//! grades a finished agent run and is not a conversation (see
//! [`run_predicates`]).
//!
//! Detection is ordered first-match over the vendor predicates below; the
//! session ID is the first non-empty session-granularity attribute for the
//! matched vendor. Every vendor and unknown-tier bucket falls back to the OTel
//! GenAI key, `gen_ai.conversation.id`, after its own keys: the public docs
//! give any emitter that key as the way to group its traces, and for a vendor
//! with no session-level key of its own (its instrumentation only emits
//! run/user-scoped IDs, or nothing) it is the only one.
//!
//! One vendor is not a framework: `maple` matches any span carrying a
//! `maple_ai.session.id` attribute. That is the one key an emitter both writes
//! and reads back: the gateway strips it and re-stamps it verbatim. It is
//! Maple's own native convention, emitted by the chat and investigation agents
//! in `apps/ai`, and it sits first because it is the only predicate that
//! expresses deliberate intent rather than a fingerprint.
//!
//! # Performance shape
//!
//! This runs on the per-span hot path (budget: ~50ns mean per span, see
//! `benches/ai_session_bench.rs`), so the predicates never scan the attribute
//! list themselves. Scope and resource facts are computed once per
//! `ScopeSpans`/`ResourceSpans`; each span gets a single pass over its
//! attributes (first-byte dispatch) that fills a [`SpanEvidence`] struct, and
//! the overwhelmingly common no-evidence span exits before any vendor
//! predicate runs. The predicates are pure field reads over those facts.
//!
//! Detection compares string-typed attribute values only. That is exact:
//! every value a predicate tests is a non-numeric literal, so a bool/int/
//! double value could never match anyway. Session IDs do stringify scalar
//! values, since a numeric conversation ID is a real session.

use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, KeyValue};
use opentelemetry_proto::tonic::trace::v1::span::{Event, SpanKind};
use opentelemetry_proto::tonic::trace::v1::Span;

mod claude_code;
mod cloudflare_ai_gateway;
mod facts;
mod usage;
mod vercel_ai_gateway;

pub const ATTR_NAMESPACE: &str = "maple_ai.";
pub const VENDOR_ID_ATTR: &str = "maple_ai.vendor.id";
pub const VENDOR_VERSION_ATTR: &str = "maple_ai.vendor.version";
pub const SESSION_ID_ATTR: &str = "maple_ai.session.id";
pub const VENDOR_VERSION: &str = "0";
/// Maple's native session key. Since the whole AI surface moved under
/// `maple_ai.`, this *is* [`SESSION_ID_ATTR`]: an emitter writes it as the
/// deliberate opt-in, the gateway strips it with the rest of the namespace and
/// re-stamps it verbatim. Must match `MAPLE_NATIVE_SESSION_ID_ATTR` in
/// `packages/domain/src/gen-ai.ts`.
const MAPLE_SESSION_KEY: &str = SESSION_ID_ATTR;
/// Keys inside the namespace the gateway does *not* own: an emitter writes
/// them and nothing here re-stamps them, so the strip must let them through.
/// Must match `MAPLE_NATIVE_TURN_ID_ATTR`,
/// `MAPLE_GENAI_INPUT_MESSAGES_DROPPED_ATTR` and
/// `MAPLE_GENAI_MODEL_DURATION_MS_ATTR` in `packages/domain/src/gen-ai.ts`.
const PRESERVED_ATTRS: [&str; 3] = [
    "maple_ai.turn.id",
    "maple_ai.input_messages_dropped",
    "maple_ai.model_duration_ms",
];

#[derive(Debug, PartialEq)]
pub struct AiClassification {
    pub vendor: &'static str,
    pub session_id: Option<String>,
}

/// Borrowed view of one span, the unit [`classify_span`] works on.
#[derive(Debug)]
pub struct SpanView<'a> {
    pub scope_name: &'a str,
    pub span_name: &'a str,
    pub span_attrs: &'a [KeyValue],
    pub resource_attrs: &'a [KeyValue],
    pub events: &'a [Event],
    /// OTLP `Span.kind`, as the raw enum value.
    pub span_kind: i32,
}

/// Classify every span in a decoded trace request and stamp the `maple_ai.*`
/// attributes onto the matching spans. Non-AI spans are left untouched (apart
/// from the namespace strip, which only runs when a `maple_ai.*` key exists).
pub fn stamp_trace_request(request: &mut ExportTraceServiceRequest) {
    let mut tool_failures = claude_code::ToolFailures::new();
    for resource_spans in &mut request.resource_spans {
        let resource = resource_facts(
            resource_spans
                .resource
                .as_ref()
                .map_or(&[][..], |resource| resource.attributes.as_slice()),
        );
        for scope_spans in &mut resource_spans.scope_spans {
            let scope = scope_facts(
                scope_spans
                    .scope
                    .as_ref()
                    .map_or("", |scope| scope.name.as_str()),
                &resource,
            );
            let scope_forces = scope.any || resource.mastra_sdk;
            for span in &mut scope_spans.spans {
                // Phase 1: a read-only screen pass. For the overwhelmingly
                // common span this is the entire cost - no SpanEvidence init,
                // no stores, just the two-byte screen per key. Only a screen
                // hit (which can be a false positive - the screen is a
                // superset of the real patterns) pays for phase 2.
                if !scope_forces
                    && !span_name_candidate(&span.name)
                    && !screen_hits(&span.attributes, &span.events)
                {
                    continue;
                }
                let (classification, has_ai_namespace) = {
                    let mut ev = SpanEvidence::default();
                    collect_evidence(&mut ev, &span.attributes, &span.events);
                    let classification =
                        if scope_forces || ev.any || span_name_candidate(&span.name) {
                            run_predicates(
                                &scope,
                                &resource,
                                &span.name,
                                span.kind,
                                &ev,
                                &span.attributes,
                            )
                        } else {
                            None
                        };
                    (classification, ev.has_ai_namespace)
                };
                if has_ai_namespace {
                    span.attributes.retain(|attr| {
                        !attr.key.starts_with(ATTR_NAMESPACE)
                            || PRESERVED_ATTRS.contains(&attr.key.as_str())
                    });
                }
                let Some(classification) = classification else {
                    continue;
                };
                if classification.vendor == claude_code::VENDOR_ID {
                    if claude_code::is_phase(&span.name) {
                        claude_code::note_tool_failure(span, &mut tool_failures);
                        continue;
                    }
                    claude_code::normalize(span);
                }
                if classification.vendor == cloudflare_ai_gateway::VENDOR_ID {
                    cloudflare_ai_gateway::normalize(span);
                }
                if classification.vendor == vercel_ai_gateway::VENDOR_ID {
                    if !vercel_ai_gateway::is_request(span) {
                        continue;
                    }
                    vercel_ai_gateway::normalize(span);
                }
                let mut stamps = facts::stamps(span, classification.vendor);
                // One reserve, not a doubling realloc per push that each copy
                // every existing KeyValue.
                span.attributes.reserve(stamps.len() + 3);
                span.attributes
                    .push(string_attribute(VENDOR_ID_ATTR, classification.vendor));
                span.attributes
                    .push(string_attribute(VENDOR_VERSION_ATTR, VENDOR_VERSION));
                if let Some(session_id) = classification.session_id {
                    // The session String moves into the attribute instead of
                    // being copied a second time.
                    span.attributes
                        .push(owned_string_attribute(SESSION_ID_ATTR, session_id));
                }
                span.attributes.append(&mut stamps);
            }
        }
    }
    if !tool_failures.is_empty() {
        claude_code::fold_tool_failures(request, &tool_failures);
    }
}

/// The keys of a stamped span that hold a copy of a value a redact rule names by its source
/// key, each with what `matches` answered for that source. Rules run after the stamping, so
/// without this a rule on `gen_ai.tool.call.result` would leave `maple_ai.tool.error_result`.
pub(crate) fn copies_of_matched<R>(
    span_attrs: &[KeyValue],
    sender_written: &[&str],
    matches: impl Fn(&str) -> Option<R>,
) -> Vec<(&'static str, R)> {
    let vendor = span_attrs.iter().find(|attr| attr.key == VENDOR_ID_ATTR);
    let Some(vendor) = vendor.map(value_str) else {
        return Vec::new();
    };
    let restated = match vendor {
        claude_code::VENDOR_ID => claude_code::COPIES,
        cloudflare_ai_gateway::VENDOR_ID => cloudflare_ai_gateway::COPIES,
        _ => &[],
    };
    let present = |key: &str| span_attrs.iter().any(|attr| attr.key == key);
    let value = |key: &str| span_attrs.iter().find(|attr| attr.key == key)?.value.as_ref();
    let mut copies: Vec<(&'static str, R)> = facts::COPIES
        .iter()
        .chain(restated.iter().filter(|(copy, _)| !sender_written.contains(copy)))
        .filter_map(|(copy, sources)| {
            let sources: Vec<&str> = sources.iter().copied().flatten().copied().collect();
            // A copy equal to one source came from it: a rule on a source that lost changes nothing here.
            let copied = value(copy);
            let is_origin = |key: &&str| copied.is_some() && value(key) == copied;
            let exact = sources.iter().any(is_origin);
            let mut sources = sources
                .iter()
                .filter(|key| if exact { is_origin(key) } else { present(key) });
            Some((*copy, sources.find_map(|key| matches(key))?))
        })
        .collect();
    // The session key that won, not one that lost: `session.id` is often an app's own.
    if let Some(session) = session_value(span_attrs, SESSION_ID_ATTR) {
        let matched = VENDORS
            .iter()
            .chain(UNKNOWN_TIER)
            .filter(|known| known.id == vendor)
            .flat_map(|known| known.session_keys)
            .chain(CONVERSATION_ID_ONLY)
            .filter(|key| session_value(span_attrs, key).as_ref() == Some(&session))
            .find_map(|key| matches(key));
        copies.extend(matched.map(|found| (SESSION_ID_ATTR, found)));
    }
    if vendor == claude_code::VENDOR_ID {
        if present(facts::ERROR_ATTR) {
            copies.extend(
                claude_code::FAILURE_COPIES
                    .iter()
                    .filter_map(|(copy, source)| Some((*copy, matches(source)?))),
            );
        }
    }
    copies
}

/// The keys the gateway restates that hold a value the span's sender wrote: copies of nothing.
pub(crate) fn sender_written(span_attrs: &[KeyValue]) -> Vec<&'static str> {
    let vendor = span_attrs.iter().find(|attr| attr.key == VENDOR_ID_ATTR);
    if vendor.map(value_str) != Some(claude_code::VENDOR_ID) {
        return Vec::new();
    }
    claude_code::COPIES
        .iter()
        .map(|(copy, _)| *copy)
        .filter(|copy| !claude_code::is_restated(copy, span_attrs))
        .collect()
}

/// Whether the gateway stamped this span, and so may have copied values on it.
pub(crate) fn is_stamped(span_attrs: &[KeyValue]) -> bool {
    span_attrs.iter().any(|attr| attr.key == VENDOR_ID_ATTR)
}

/// The copies on a stamped span that are not their source's exact text (serialized, wrapped or
/// cut), with the span's keys each can come from. A text scan can miss in one what it finds in
/// the other.
pub(crate) fn restated_copies(
    span_attrs: &[KeyValue],
    sender_written: &[&str],
) -> Vec<(&'static str, Vec<&'static str>)> {
    let vendor = span_attrs.iter().find(|attr| attr.key == VENDOR_ID_ATTR);
    // Cloudflare's copies are not here: their source is rewritten without the text they took, so
    // what a scan finds in it says nothing about them.
    let restated = match vendor.map(value_str) {
        None => return Vec::new(),
        Some(claude_code::VENDOR_ID) => claude_code::COPIES,
        Some(_) => &[],
    };
    let value = |key: &str| span_attrs.iter().find(|attr| attr.key == key)?.value.as_ref();
    facts::COPIES
        .iter()
        .chain(restated.iter().filter(|(copy, _)| !sender_written.contains(copy)))
        .filter_map(|(copy, sources)| {
            let copied = value(copy)?;
            let sources = sources.iter().copied().flatten().copied();
            let sources: Vec<_> = sources.filter(|key| value(key).is_some()).collect();
            let exact = sources.iter().any(|key| value(key) == Some(copied));
            (!exact && !sources.is_empty()).then_some((*copy, sources))
        })
        .collect()
}

/// The keys of a stamped span that hold a copy of its tool output event, and that event's
/// index. `None` for a span without one. Read before a rule changes the event.
pub(crate) fn copies_of_events(
    span_attrs: &[KeyValue],
    events: &[Event],
) -> Option<(Vec<&'static str>, usize)> {
    let index = events
        .iter()
        .position(|event| event.name == claude_code::OUTPUT_EVENT)?;
    span_attrs
        .iter()
        .any(|attr| attr.key == VENDOR_ID_ATTR && value_str(attr) == claude_code::VENDOR_ID)
        .then(|| (claude_code::output_copies(span_attrs, &events[index]), index))
        .filter(|(copies, _)| !copies.is_empty())
}

/// The keys a failed tool call copies from its execution span, with the key each came from.
pub(crate) const FAILURE_COPIES: &[(&str, &str)] = claude_code::FAILURE_COPIES;

/// The `tool_use_id` of a failed execution span, whose error is copied onto its call's span.
pub(crate) fn failed_execution_id(span: &Span) -> Option<String> {
    claude_code::failed_execution_id(span)
}

/// The `tool_use_id` of a stamped tool call's span.
pub(crate) fn tool_call_id(span: &Span) -> Option<String> {
    claude_code::tool_call_id(span)
}

/// Classify a single span. Prefer [`stamp_trace_request`] on the hot path — it
/// hoists the per-scope and per-resource fact computation this recomputes.
pub fn classify_span(view: &SpanView) -> Option<AiClassification> {
    let resource = resource_facts(view.resource_attrs);
    let scope = scope_facts(view.scope_name, &resource);
    let mut ev = SpanEvidence::default();
    collect_evidence(&mut ev, view.span_attrs, view.events);
    classify_from_facts(
        &scope,
        &resource,
        view.span_name,
        view.span_kind,
        &ev,
        view.span_attrs,
    )
}

fn string_attribute(key: &str, value: &str) -> KeyValue {
    owned_string_attribute(key, value.to_owned())
}

fn owned_string_attribute(key: &str, value: String) -> KeyValue {
    KeyValue {
        key: key.to_owned(),
        key_strindex: 0,
        value: Some(AnyValue {
            value: Some(any_value::Value::StringValue(value)),
        }),
    }
}

// ---------------------------------------------------------------------------
// Facts: everything the predicates read, computed up front.
// ---------------------------------------------------------------------------

#[derive(Default)]
struct ResourceFacts<'a> {
    mastra_sdk: bool,
    effect_sdk: bool,
    vercel_ai_gateway: bool,
    service_name: &'a str,
}

fn resource_facts(attrs: &[KeyValue]) -> ResourceFacts<'_> {
    let mut facts = ResourceFacts::default();
    let mut service_namespace = "";
    for attr in attrs {
        match attr.key.as_str() {
            "telemetry.sdk.name" => match value_str(attr) {
                "@mastra/otel-exporter" => facts.mastra_sdk = true,
                "@effect/opentelemetry" => facts.effect_sdk = true,
                _ => {}
            },
            "service.name" if facts.service_name.is_empty() => {
                facts.service_name = value_str(attr);
            }
            "service.namespace" => service_namespace = value_str(attr),
            _ => {}
        }
    }
    facts.vercel_ai_gateway = facts.service_name == vercel_ai_gateway::SERVICE_NAME
        && service_namespace == vercel_ai_gateway::SERVICE_NAMESPACE;
    facts
}

/// Scope-level facts, computed once per `ScopeSpans`. `any` is true when the
/// scope alone can decide a vendor; the flags that only narrow span evidence
/// (`genkit`, `spring_boot`, `vercel_ai`, `matches_service_name`, the crewai
/// refusal)
/// deliberately don't set it, so they never force predicate evaluation on
/// evidence-free spans.
#[expect(
    clippy::struct_excessive_bools,
    reason = "this is a set of independent evidence flags, not state; an enum would be wrong"
)]
#[derive(Default)]
struct ScopeFacts {
    any: bool,
    claude: bool,
    dspy: bool,
    eve: bool,
    eve_agent: bool,
    flue: bool,
    genkit: bool,
    google_adk: bool,
    haystack: bool,
    haystack_openinference: bool,
    langchain: bool,
    litellm: bool,
    llamaindex: bool,
    mastra: bool,
    agno: bool,
    agent_framework: bool,
    openai_agents: bool,
    openinference_openai: bool,
    openrouter: bool,
    crewai: bool,
    openinference_foreign: bool,
    pydantic: bool,
    semantic_kernel: bool,
    smolagents: bool,
    strands: bool,
    spring_boot: bool,
    vercel_ai: bool,
    matches_service_name: bool,
}

/// Every scope name and scope-name prefix the match below can accept, and the
/// screen derived from it. Scopes are per-`ScopeSpans` rather than per-span,
/// but a trace carries only a handful of spans per scope, so the ~20 string
/// comparisons behind this were a real share of the per-trace cost.
const SCOPE_NAMES: &[&str] = &[
    "com.anthropic.claude_code",
    "com.anthropic.claude_code.",
    "openinference.instrumentation.",
    "eve",
    "eve.agent",
    "@flue/opentelemetry",
    "genkit-tracer",
    "gcp.vertex.agent",
    "haystack",
    "langsmith",
    "litellm",
    "llamaindex.opentelemetry.tracer",
    "@mastra/otel-exporter",
    "agent_framework",
    "Experimental.Microsoft.Agents.AI",
    "@arizeai/openinference-instrumentation-openai-agents",
    "@arizeai/openinference-instrumentation-langchain",
    "agent_runtime ",
    "openrouter",
    "crewai.telemetry",
    "pydantic-ai",
    "strands.telemetry.tracer",
    "org.springframework.boot",
    "ai",
    "gen_ai",
    "semantic_kernel.",
    "Microsoft.SemanticKernel.Diagnostics",
];

static SCOPE_SCREEN: [u64; 256] = build_screen(&[SCOPE_NAMES]);

fn scope_facts(scope_name: &str, resource: &ResourceFacts) -> ScopeFacts {
    let mut facts = ScopeFacts::default();
    if scope_name.is_empty() {
        return facts;
    }
    facts.matches_service_name = scope_name == resource.service_name;
    // Same two-byte screen as the attribute keys: `@opentelemetry/...`,
    // `express`, a bare service name and friends are rejected on the byte pair,
    // before any of the exact names below is compared.
    let [b0, b1, ..] = *scope_name.as_bytes() else {
        return facts;
    };
    if SCOPE_SCREEN[b0 as usize] & (1u64 << (b1 & 63)) == 0 {
        return facts;
    }
    match scope_name {
        "com.anthropic.claude_code" => facts.claude = true,
        "openinference.instrumentation.dspy" => facts.dspy = true,
        "eve" => facts.eve = true,
        "eve.agent" => facts.eve_agent = true,
        "@flue/opentelemetry" => facts.flue = true,
        "genkit-tracer" => facts.genkit = true,
        "gcp.vertex.agent" | "openinference.instrumentation.google_adk" => {
            facts.google_adk = true;
        }
        "haystack" => facts.haystack = true,
        "openinference.instrumentation.haystack" => facts.haystack_openinference = true,
        // The `@arizeai/` name is the TypeScript instrumentor.
        "langsmith"
        | "openinference.instrumentation.langchain"
        | "@arizeai/openinference-instrumentation-langchain" => facts.langchain = true,
        "litellm" => facts.litellm = true,
        "llamaindex.opentelemetry.tracer" | "openinference.instrumentation.llama_index" => {
            facts.llamaindex = true;
        }
        "@mastra/otel-exporter" => facts.mastra = true,
        "openinference.instrumentation.agno" => facts.agno = true,
        // The second name is the .NET build's ActivitySource.
        "agent_framework" | "Experimental.Microsoft.Agents.AI" => facts.agent_framework = true,
        // Exact equality, never starts_with: "openinference.instrumentation.
        // openai" is a string prefix of the agents scope. The `@arizeai/` name
        // is the TypeScript instrumentor of the same SDK.
        "openinference.instrumentation.openai_agents"
        | "@arizeai/openinference-instrumentation-openai-agents" => facts.openai_agents = true,
        "openinference.instrumentation.openai" => facts.openinference_openai = true,
        "openrouter" => facts.openrouter = true,
        "openinference.instrumentation.crewai" | "crewai.telemetry" => facts.crewai = true,
        "openinference.instrumentation.smolagents" => facts.smolagents = true,
        "pydantic-ai" | "openinference.instrumentation.pydantic_ai" => facts.pydantic = true,
        // The .NET build's ActivitySource; Python's are `semantic_kernel.*`.
        "Microsoft.SemanticKernel.Diagnostics" => facts.semantic_kernel = true,
        "strands.telemetry.tracer" => facts.strands = true,
        "org.springframework.boot" => facts.spring_boot = true,
        "ai" | "gen_ai" => facts.vercel_ai = true,
        _ => {
            if scope_name.starts_with("com.anthropic.claude_code.") {
                facts.claude = true;
            } else if scope_name.starts_with("openinference.instrumentation.") {
                facts.openinference_foreign = true;
            } else if scope_name.starts_with("semantic_kernel.")
                // The trailing space in "agent_runtime " is load-bearing.
                || scope_name.starts_with("agent_runtime ")
            {
                facts.semantic_kernel = true;
            }
        }
    }
    facts.any = facts.claude
        || facts.dspy
        || facts.eve
        || facts.eve_agent
        || facts.flue
        || facts.google_adk
        || facts.haystack
        || facts.haystack_openinference
        || facts.langchain
        || facts.litellm
        || facts.llamaindex
        || facts.mastra
        || facts.agno
        || facts.agent_framework
        || facts.openai_agents
        || facts.openinference_openai
        || facts.openrouter
        || facts.crewai
        || facts.pydantic
        || facts.semantic_kernel
        || facts.smolagents
        || facts.strands;
    facts
}

/// Everything the vendor predicates read from a span's own attributes,
/// collected in one pass. Value slots hold the first string value seen;
/// presence bits count any value type, matching `has_attr` semantics.
#[expect(
    clippy::struct_excessive_bools,
    reason = "this is a set of independent evidence flags, not state; an enum would be wrong"
)]
#[derive(Default)]
struct SpanEvidence<'a> {
    /// Any field below (except `has_ai_namespace`) is set.
    any: bool,
    has_ai_namespace: bool,
    /// A gateway-owned `maple_ai.vendor.id` was present on the way in, i.e.
    /// this payload has already been stamped once. Clears `maple_session` so a
    /// re-ingest re-derives its original vendor instead of collapsing to
    /// `maple` off the session id the previous pass wrote.
    has_vendor_stamp: bool,
    // Value slots.
    span_type: &'a str,
    has_span_type: bool,
    gen_ai_system: &'a str,
    gen_ai_operation_name: &'a str,
    has_gen_ai_operation_name: bool,
    gen_ai_provider_name: &'a str,
    gen_ai_finish_reason: &'a str,
    // Key-prefix bits.
    flue: bool,
    gcp_vertex_agent: bool,
    haystack: bool,
    langsmith: bool,
    llamaindex: bool,
    mastra: bool,
    /// A Mastra scorer's span: its `scorer_run`/`scorer_step`, or any span it
    /// ran (an LLM judge's agent and model calls) - see [`run_predicates`].
    mastra_scorer: bool,
    /// `mcp.method.name`: the span is one side of an MCP exchange.
    mcp_method_name: bool,
    agno: bool,
    agent_framework: bool,
    executor: bool,
    edge_group: bool,
    message: bool,
    crew: bool,
    flow_underscore: bool,
    flow_node: bool,
    pydantic_ai: bool,
    gen_ai_aggregated_usage: bool,
    smolagents: bool,
    event_loop: bool,
    spring_ai: bool,
    ai: bool,
    llm: bool,
    traceloop: bool,
    // Exact-key presence bits.
    maple_session: bool,
    task_key: bool,
    tool_result_as_answer: bool,
    tool_description_updated: bool,
    tool_cache_function: bool,
    openinference_span_kind: bool,
    coding_agent: bool,
    logfire_json_schema: bool,
    gen_ai_agent_call_id: bool,
    gen_ai_event_start_time: bool,
    operation_cost: bool,
    model_request_parameters: bool,
    sk_available_functions: bool,
    gen_ai_execute_tool_duration: bool,
    tool_choice: bool,
    concurrency: bool,
    input_value: bool,
    output_value: bool,
    // Span events.
    llamaindex_event: bool,
}

fn value_str(attr: &KeyValue) -> &str {
    match attr.value.as_ref().and_then(|value| value.value.as_ref()) {
        Some(any_value::Value::StringValue(text)) => text.as_str(),
        _ => "",
    }
}

const SCREEN_KEYS: &[&str] = &[
    "ai.",
    "agno.",
    "agent_framework.",
    "coding_agent",
    "concurrency",
    "crew_",
    "executor.",
    "edge_group.",
    "event_loop.",
    "flue.",
    "flow_",
    "flow.node.",
    "gen_ai.",
    "gcp.vertex.agent.",
    "haystack.",
    "input.value",
    "langsmith.",
    "llamaindex.",
    "llm.",
    "logfire.json_schema",
    "mastra.",
    "mcp.method.name",
    "message.",
    "model_request_parameters",
    ATTR_NAMESPACE,
    "openinference.span.kind",
    "output.value",
    "operation.cost",
    "pydantic_ai.",
    "span.type",
    "sk.available_functions",
    "smolagents.",
    "spring.ai.",
    "task_key",
    "toolChoice",
    "tool.",
    "traceloop.",
];

const fn build_screen(groups: &[&[&str]]) -> [u64; 256] {
    let mut table = [0u64; 256];
    let mut g = 0;
    while g < groups.len() {
        let keys = groups[g];
        let mut i = 0;
        while i < keys.len() {
            let bytes = keys[i].as_bytes();
            table[bytes[0] as usize] |= 1u64 << (bytes[1] & 63);
            i += 1;
        }
        g += 1;
    }
    table
}

static KEY_SCREEN: [u64; 256] = build_screen(&[SCREEN_KEYS]);

/// Phase-1 screen: does any span attribute key (or event attribute key) pass
/// the two-byte screen? Read-only and store-free by design - this is the only
/// per-attribute work the common non-AI span performs.
fn screen_hits(span_attrs: &[KeyValue], events: &[Event]) -> bool {
    let hit = span_attrs.iter().any(|attr| {
        let [b0, b1, ..] = *attr.key.as_bytes() else {
            return false;
        };
        KEY_SCREEN[b0 as usize] & (1u64 << (b1 & 63)) != 0
    });
    hit || events.iter().any(|event| {
        event
            .attributes
            .iter()
            .any(|attr| attr.key.starts_with("tags.llamaindex."))
    })
}

/// The screen's slow path: this key's first two bytes belong to some pattern,
/// so compare it properly. Deliberately out of line — inlined into
/// [`collect_evidence`] it hoists ~25 instructions' worth of comparison
/// literals into the prologue of every single call, which every span pays and
/// only a matching key uses.
#[inline(never)]
#[expect(
    clippy::cognitive_complexity,
    clippy::too_many_lines,
    reason = "a flat first-byte dispatch table; splitting it would obscure the single-pass shape it exists for"
)]
fn absorb_key<'a>(ev: &mut SpanEvidence<'a>, attr: &'a KeyValue, b0: u8) {
    let key = attr.key.as_str();
    match b0 {
        b'a' => {
            if key.starts_with("ai.") {
                ev.ai = true;
            } else if key.starts_with("agno.") {
                ev.agno = true;
            } else if key.starts_with("agent_framework.") {
                ev.agent_framework = true;
            } else {
                return;
            }
        }
        b'c' => match key {
            "coding_agent" => ev.coding_agent = true,
            "concurrency" => ev.concurrency = true,
            _ if key.starts_with("crew_") => ev.crew = true,
            _ => return,
        },
        b'e' => {
            if key.starts_with("executor.") {
                ev.executor = true;
            } else if key.starts_with("edge_group.") {
                ev.edge_group = true;
            } else if key.starts_with("event_loop.") {
                ev.event_loop = true;
            } else {
                return;
            }
        }
        b'f' => {
            if key.starts_with("flue.") {
                ev.flue = true;
            } else if key.starts_with("flow_") {
                ev.flow_underscore = true;
            } else if key.starts_with("flow.node.") {
                ev.flow_node = true;
            } else {
                return;
            }
        }
        b'g' => {
            if let Some(rest) = key.strip_prefix("gen_ai.") {
                match rest {
                    "system" => {
                        if ev.gen_ai_system.is_empty() {
                            ev.gen_ai_system = value_str(attr);
                        }
                    }
                    "operation.name" => {
                        ev.has_gen_ai_operation_name = true;
                        if ev.gen_ai_operation_name.is_empty() {
                            ev.gen_ai_operation_name = value_str(attr);
                        }
                    }
                    "provider.name" => {
                        if ev.gen_ai_provider_name.is_empty() {
                            ev.gen_ai_provider_name = value_str(attr);
                        }
                    }
                    "response.finish_reason" => {
                        if ev.gen_ai_finish_reason.is_empty() {
                            ev.gen_ai_finish_reason = value_str(attr);
                        }
                    }
                    "agent.call.id" => ev.gen_ai_agent_call_id = true,
                    "event.start_time" => ev.gen_ai_event_start_time = true,
                    "execute_tool.duration" => ev.gen_ai_execute_tool_duration = true,
                    _ if rest.starts_with("aggregated_usage.") => {
                        ev.gen_ai_aggregated_usage = true;
                    }
                    _ => return,
                }
            } else if key.starts_with("gcp.vertex.agent.") {
                ev.gcp_vertex_agent = true;
            } else {
                return;
            }
        }
        b'h' if key.starts_with("haystack.") => ev.haystack = true,
        b'i' if key == "input.value" => ev.input_value = true,
        b'l' => {
            if key.starts_with("langsmith.") {
                ev.langsmith = true;
            } else if key.starts_with("llamaindex.") {
                ev.llamaindex = true;
            } else if key.starts_with("llm.") {
                ev.llm = true;
            } else if key == "logfire.json_schema" {
                ev.logfire_json_schema = true;
            } else {
                return;
            }
        }
        b'm' => {
            if key.starts_with("mastra.") {
                ev.mastra = true;
                // A scorer stamps the run it grades as metadata, and Mastra
                // copies a span's metadata onto every span beneath it.
                if key == "mastra.metadata.targetTraceId"
                    || (key == "mastra.span.type" && value_str(attr).starts_with("scorer_"))
                {
                    ev.mastra_scorer = true;
                }
            } else if key == "mcp.method.name" {
                // A veto, not evidence: an MCP span is AI work only on other grounds.
                ev.mcp_method_name = true;
                return;
            } else if key.starts_with("message.") {
                ev.message = true;
            } else if key == "model_request_parameters" {
                ev.model_request_parameters = true;
            } else if key == MAPLE_SESSION_KEY {
                // Also arms the strip: this key is re-stamped verbatim below,
                // and without the strip the span would carry it twice.
                ev.maple_session = true;
                ev.has_ai_namespace = true;
            } else if key.starts_with(ATTR_NAMESPACE) {
                ev.has_ai_namespace = true;
                if key == VENDOR_ID_ATTR {
                    ev.has_vendor_stamp = true;
                }
                return;
            } else {
                return;
            }
        }
        b'o' => match key {
            "openinference.span.kind" => ev.openinference_span_kind = true,
            "output.value" => ev.output_value = true,
            "operation.cost" => ev.operation_cost = true,
            _ => return,
        },
        b'p' if key.starts_with("pydantic_ai.") => ev.pydantic_ai = true,
        b's' => match key {
            "span.type" => {
                ev.has_span_type = true;
                if ev.span_type.is_empty() {
                    ev.span_type = value_str(attr);
                }
            }
            "sk.available_functions" => ev.sk_available_functions = true,
            _ if key.starts_with("smolagents.") => ev.smolagents = true,
            _ if key.starts_with("spring.ai.") => ev.spring_ai = true,
            _ => return,
        },
        b't' => match key {
            "task_key" => ev.task_key = true,
            "toolChoice" => ev.tool_choice = true,
            "tool.result_as_answer" => ev.tool_result_as_answer = true,
            "tool.description_updated" => ev.tool_description_updated = true,
            "tool.cache_function" => ev.tool_cache_function = true,
            _ if key.starts_with("traceloop.") => ev.traceloop = true,
            _ => return,
        },
        _ => return,
    }
    ev.any = true;
}

/// Fills `ev` from one span's attributes and events. Takes the evidence by
/// `&mut` rather than returning it: the struct is ~130 bytes, and returning it
/// by value makes the compiler build it on this frame and copy it out on every
/// single span.
fn collect_evidence<'a>(
    ev: &mut SpanEvidence<'a>,
    span_attrs: &'a [KeyValue],
    events: &'a [Event],
) {
    for attr in span_attrs {
        // Two-byte screen. Almost every key on real traffic is uninteresting,
        // and the screen rejects it for one table load and one not-taken
        // branch — no string comparison, and none of the literals those
        // comparisons need. Screening on the *pair* is what makes it cheap: a
        // first-byte-only test would still send `http.*` into the `haystack.`
        // probe, `server.*` into three `s` probes and `client.*` into three
        // `c` probes.
        let [b0, b1, ..] = *attr.key.as_bytes() else {
            continue;
        };
        if KEY_SCREEN[b0 as usize] & (1u64 << (b1 & 63)) == 0 {
            continue;
        }
        absorb_key(ev, attr, b0);
    }
    for event in events {
        for attr in &event.attributes {
            if attr.key.starts_with("tags.llamaindex.") {
                ev.llamaindex_event = true;
                ev.any = true;
                break;
            }
        }
        if ev.llamaindex_event {
            break;
        }
    }
    if ev.has_vendor_stamp {
        // Re-ingest: the session key on this span is the previous pass's
        // stamp, not a deliberate opt-in. Both get stripped and re-derived.
        ev.maple_session = false;
    }
}

// ---------------------------------------------------------------------------
// Span-name sets (exact membership, first-byte gated).
// ---------------------------------------------------------------------------

const HAYSTACK_SPAN_NAMES: [&str; 6] = [
    "haystack.pipeline.run",
    "haystack.component.run",
    "haystack.agent.run",
    "haystack.agent.step",
    "haystack.agent.step.llm",
    "haystack.agent.step.tool",
];

/// These span names are generic enough that they require the Effect SDK's
/// resource fingerprint; the LanguageModel./EmbeddingModel./PersistedChat.
/// names stand on their own.
const EFFECT_GUARDED_SPAN_NAMES: [&str; 6] = [
    "Chat.generateText",
    "Chat.streamText",
    "Chat.generateObject",
    "Chat.export",
    "Chat.exportJson",
    "Toolkit.handle",
];
const EFFECT_UNGUARDED_SPAN_NAMES: [&str; 7] = [
    "LanguageModel.generateText",
    "LanguageModel.streamText",
    "LanguageModel.generateObject",
    "EmbeddingModel.embed",
    "EmbeddingModel.embedMany",
    "PersistedChat.get",
    "PersistedChat.getOrCreate",
];

#[derive(PartialEq)]
enum EffectNameTier {
    Guarded,
    Unguarded,
    No,
}

fn effect_name_tier(span_name: &str) -> EffectNameTier {
    if EFFECT_GUARDED_SPAN_NAMES.contains(&span_name) {
        EffectNameTier::Guarded
    } else if EFFECT_UNGUARDED_SPAN_NAMES.contains(&span_name) {
        EffectNameTier::Unguarded
    } else {
        EffectNameTier::No
    }
}

/// Can this span name alone put the span in front of the vendor predicates?
/// Only haystack and effect_ai detect on bare span names; everything else's
/// span-name tests are gated behind scope or attribute evidence.
static NAME_SCREEN: [u64; 256] = build_screen(&[
    &HAYSTACK_SPAN_NAMES,
    &EFFECT_GUARDED_SPAN_NAMES,
    &EFFECT_UNGUARDED_SPAN_NAMES,
]);

fn span_name_candidate(span_name: &str) -> bool {
    let [b0, b1, ..] = *span_name.as_bytes() else {
        return false;
    };
    if NAME_SCREEN[b0 as usize] & (1u64 << (b1 & 63)) == 0 {
        return false;
    }
    if b0 == b'h' {
        return HAYSTACK_SPAN_NAMES.contains(&span_name);
    }
    effect_name_tier(span_name) != EffectNameTier::No
}

// ---------------------------------------------------------------------------
// Vendor predicates: pure field reads over the precomputed facts.
// ---------------------------------------------------------------------------

struct Ctx<'a> {
    scope: &'a ScopeFacts,
    resource: &'a ResourceFacts<'a>,
    span_name: &'a str,
    ev: &'a SpanEvidence<'a>,
}

type DetectFn = fn(&Ctx) -> bool;

struct Vendor {
    id: &'static str,
    detect: DetectFn,
    /// Session-granularity span attribute keys; the first non-empty value wins.
    /// [`CONVERSATION_ID_KEY`] is tried last unless the list ranks it itself.
    session_keys: &'static [&'static str],
}

/// The OTel GenAI conversation id, which the docs tell every emitter to set.
const CONVERSATION_ID_KEY: &str = "gen_ai.conversation.id";

/// The session keys of a dialect with none of its own.
const CONVERSATION_ID_ONLY: &[&str] = &[CONVERSATION_ID_KEY];

/// `session.id` (OpenInference's, or a framework's documented trace
/// attribute) after the conversation id. The two usually carry the same value;
/// where they differ, `session.id` is often an app's own (a web-login session
/// stamped on every span, Maple's browser SDK replay session) and can span
/// several conversations.
const CONVERSATION_THEN_SESSION_ID: &[&str] = &[CONVERSATION_ID_KEY, "session.id"];

/// Ordered: first match wins. `maple` leads because its key is an explicit
/// opt-in rather than a framework fingerprint (see the module doc). Then
/// vendors with a dedicated instrumentation scope; the three detected purely
/// from span evidence (`effect_ai`, `spring_ai`, `vercel_ai_sdk`) come last.
static VENDORS: &[Vendor] = &[
    Vendor {
        id: "maple",
        detect: detect_maple,
        session_keys: &[MAPLE_SESSION_KEY],
    },
    Vendor {
        id: "claude_agent_sdk",
        detect: detect_claude_agent_sdk,
        session_keys: &["session.id"],
    },
    Vendor {
        id: "dspy",
        detect: detect_dspy,
        session_keys: CONVERSATION_THEN_SESSION_ID,
    },
    Vendor {
        id: "eve",
        detect: detect_eve,
        session_keys: &["eve.session.id"],
    },
    Vendor {
        id: "flue",
        detect: detect_flue,
        session_keys: &["gen_ai.conversation.id"],
    },
    Vendor {
        id: "genkit",
        detect: detect_genkit,
        session_keys: CONVERSATION_ID_ONLY,
    },
    Vendor {
        id: "google_adk",
        detect: detect_google_adk,
        // `session.id` is OpenInference's.
        session_keys: &[
            "gen_ai.conversation.id",
            "gcp.vertex.agent.session_id",
            "session.id",
        ],
    },
    // One vendor, two dialects with their own session keys: `session.id` is
    // the OpenInference instrumentor's, and means nothing on a native span.
    Vendor {
        id: "haystack",
        detect: detect_haystack_openinference,
        session_keys: CONVERSATION_THEN_SESSION_ID,
    },
    Vendor {
        id: "haystack",
        detect: detect_haystack,
        session_keys: CONVERSATION_ID_ONLY,
    },
    Vendor {
        id: "langchain",
        detect: detect_langchain,
        // LangSmith's thread, then OpenInference's session keys.
        session_keys: &[
            "langsmith.metadata.thread_id",
            CONVERSATION_ID_KEY,
            "session.id",
        ],
    },
    Vendor {
        id: "litellm",
        detect: detect_litellm,
        session_keys: CONVERSATION_ID_ONLY,
    },
    Vendor {
        id: cloudflare_ai_gateway::VENDOR_ID,
        detect: detect_cloudflare_ai_gateway,
        session_keys: cloudflare_ai_gateway::SESSION_KEYS,
    },
    // Ahead of `vercel_ai_sdk`: the gateway is told apart by its resource,
    // whatever scope its spans use.
    Vendor {
        id: vercel_ai_gateway::VENDOR_ID,
        detect: detect_vercel_ai_gateway,
        session_keys: CONVERSATION_ID_ONLY,
    },
    Vendor {
        id: "openrouter",
        detect: detect_openrouter,
        session_keys: &["session.id"],
    },
    Vendor {
        id: "llamaindex",
        detect: detect_llamaindex,
        // `session.id` is OpenInference's; the native package has no session key.
        session_keys: CONVERSATION_THEN_SESSION_ID,
    },
    Vendor {
        id: "mastra",
        detect: detect_mastra,
        session_keys: &["gen_ai.conversation.id"],
    },
    Vendor {
        id: "agno",
        detect: detect_agno,
        session_keys: CONVERSATION_THEN_SESSION_ID,
    },
    Vendor {
        id: "microsoft_agent_framework",
        detect: detect_microsoft_agent_framework,
        session_keys: &["gen_ai.conversation.id"],
    },
    Vendor {
        id: "openai_agents_sdk",
        detect: detect_openai_agents_sdk,
        session_keys: CONVERSATION_THEN_SESSION_ID,
    },
    Vendor {
        id: "openinference-openai",
        detect: detect_openinference_openai,
        session_keys: CONVERSATION_THEN_SESSION_ID,
    },
    Vendor {
        id: "crewai",
        detect: detect_crewai,
        session_keys: CONVERSATION_THEN_SESSION_ID,
    },
    Vendor {
        id: "pydantic_ai",
        detect: detect_pydantic_ai,
        // `session.id` is OpenInference's.
        session_keys: &["gen_ai.conversation.id", "session.id"],
    },
    Vendor {
        id: "semantic_kernel",
        detect: detect_semantic_kernel,
        session_keys: CONVERSATION_ID_ONLY,
    },
    Vendor {
        id: "smolagents",
        detect: detect_smolagents,
        session_keys: CONVERSATION_THEN_SESSION_ID,
    },
    Vendor {
        id: "strands",
        detect: detect_strands,
        session_keys: CONVERSATION_THEN_SESSION_ID,
    },
    Vendor {
        id: "effect_ai",
        detect: detect_effect_ai,
        session_keys: CONVERSATION_ID_ONLY,
    },
    Vendor {
        id: "spring_ai",
        detect: detect_spring_ai,
        session_keys: &["spring.ai.chat.client.conversation.id"],
    },
    Vendor {
        id: "vercel_ai_sdk",
        detect: detect_vercel_ai_sdk,
        // An app's `runtimeContext` lands under `ai.settings.context.<key>`;
        // its ids rank below an explicit conversation id.
        session_keys: &[
            "ai.settings.context.eve.session.id",
            "gen_ai.conversation.id",
            "ai.settings.context.sessionId",
            "ai.settings.context.conversationId",
        ],
    },
];

/// Generic AI-dialect buckets, consulted only when no vendor matched. Ordered.
static UNKNOWN_TIER: &[Vendor] = &[
    Vendor {
        id: "unknown:genai",
        detect: detect_unknown_genai,
        session_keys: CONVERSATION_ID_ONLY,
    },
    Vendor {
        id: "unknown:openinference",
        detect: detect_unknown_openinference,
        session_keys: CONVERSATION_THEN_SESSION_ID,
    },
    Vendor {
        id: "unknown:other",
        detect: detect_unknown_other,
        session_keys: CONVERSATION_ID_ONLY,
    },
];

fn classify_from_facts(
    scope: &ScopeFacts,
    resource: &ResourceFacts,
    span_name: &str,
    span_kind: i32,
    ev: &SpanEvidence,
    span_attrs: &[KeyValue],
) -> Option<AiClassification> {
    // The common case: nothing about this span can match any predicate.
    if !scope.any && !resource.mastra_sdk && !ev.any && !span_name_candidate(span_name) {
        return None;
    }
    run_predicates(scope, resource, span_name, span_kind, ev, span_attrs)
}

fn run_predicates(
    scope: &ScopeFacts,
    resource: &ResourceFacts,
    span_name: &str,
    span_kind: i32,
    ev: &SpanEvidence,
    span_attrs: &[KeyValue],
) -> Option<AiClassification> {
    // A Mastra scorer grades a finished run in a trace of its own, with no
    // conversation id: stamped, every scorer run became a `trace:` session, its
    // `scorer_*` spans counted as tool calls and an LLM judge as a second agent.
    // It is an evaluation, not a conversation, so none of it is agent work -
    // whichever instrumentation recorded the span (a judge's model call can sit
    // under LangSmith's scope, which the vendor order would name first).
    if ev.mastra_scorer {
        return None;
    }
    // An MCP server handling `tools/call` carries `gen_ai.operation.name =
    // execute_tool` by the MCP conventions, but it is the tool, not an agent
    // using one: stamped, every call to an instrumented MCP server became an
    // `unknown:genai` session. The client side stays agent work.
    if ev.mcp_method_name && span_kind == SpanKind::Server as i32 {
        return None;
    }
    let ctx = Ctx {
        scope,
        resource,
        span_name,
        ev,
    };
    let vendor = VENDORS
        .iter()
        .chain(UNKNOWN_TIER)
        .find(|vendor| (vendor.detect)(&ctx))?;
    let fallback =
        (!vendor.session_keys.contains(&CONVERSATION_ID_KEY)).then_some(CONVERSATION_ID_KEY);
    let session_id = vendor
        .session_keys
        .iter()
        .copied()
        .chain(fallback)
        .find_map(|key| session_value(span_attrs, key));
    Some(AiClassification {
        vendor: vendor.id,
        session_id,
    })
}

/// Session-key lookup, only reached on matched AI spans. Stringifies scalar
/// values; a numeric conversation ID is a real session.
fn session_value(span_attrs: &[KeyValue], key: &str) -> Option<String> {
    let value = span_attrs
        .iter()
        .find(|attr| attr.key == key)?
        .value
        .as_ref()?;
    let text = match value.value.as_ref()? {
        any_value::Value::StringValue(text) => text.clone(),
        any_value::Value::IntValue(int) => int.to_string(),
        any_value::Value::DoubleValue(double) => double.to_string(),
        any_value::Value::BoolValue(flag) => flag.to_string(),
        _ => return None,
    };
    (!text.is_empty()).then_some(text)
}

fn detect_maple(c: &Ctx) -> bool {
    c.ev.maple_session
}

fn detect_claude_agent_sdk(c: &Ctx) -> bool {
    const SPAN_TYPES: [&str; 7] = [
        "interaction",
        "llm_request",
        "tool",
        "tool.execution",
        "tool.blocked_on_user",
        "hook",
        "subagent.spawn",
    ];
    c.scope.claude
        || (c.ev.has_span_type && c.span_name.starts_with("claude_code."))
        || (SPAN_TYPES.contains(&c.ev.span_type) && c.resource.service_name == "claude-code")
}

fn detect_dspy(c: &Ctx) -> bool {
    c.scope.dspy
}

fn detect_eve(c: &Ctx) -> bool {
    // eve 0.78 traces a whole turn under its own `eve.agent` scope. eve 0.25
    // used the scope "eve", a bare English word, so there the turn span name
    // is required too.
    c.scope.eve_agent || (c.scope.eve && c.span_name == "ai.eve.turn")
}

fn detect_flue(c: &Ctx) -> bool {
    c.scope.flue || c.ev.flue
}

fn detect_genkit(c: &Ctx) -> bool {
    // Genkit's raw spans carry only its own `genkit:*` dialect, which nothing
    // here decodes; the spans an app's GenAI processor has restated name their
    // operation.
    c.scope.genkit && c.ev.has_gen_ai_operation_name
}

fn detect_google_adk(c: &Ctx) -> bool {
    c.scope.google_adk || c.ev.gcp_vertex_agent || c.ev.gen_ai_system == "gcp.vertex.agent"
}

fn detect_haystack_openinference(c: &Ctx) -> bool {
    c.scope.haystack_openinference
}

fn detect_haystack(c: &Ctx) -> bool {
    c.scope.haystack
        || c.ev.haystack
        || (c.span_name.as_bytes().first() == Some(&b'h')
            && HAYSTACK_SPAN_NAMES.contains(&c.span_name))
}

fn detect_langchain(c: &Ctx) -> bool {
    // langgraph deliberately folds in here; the LangSmith dialect is not
    // span-locally separable.
    c.scope.langchain || c.ev.langsmith || c.ev.gen_ai_system == "langchain"
}

fn detect_litellm(c: &Ctx) -> bool {
    // No `litellm.` attr-prefix clause: that would steal the host framework's
    // spans (litellm.call_id rides along inside other frameworks' spans).
    c.scope.litellm
}

fn detect_cloudflare_ai_gateway(c: &Ctx) -> bool {
    // Scope `ai` is shared with the Vercel AI SDK, so the gateway is told
    // apart by its span name, which nothing else emits.
    c.span_name == cloudflare_ai_gateway::SPAN_NAME
}

fn detect_vercel_ai_gateway(c: &Ctx) -> bool {
    // Every span of the gateway's own trace; `stamp_trace_request` keeps
    // only the request span, so its provider attempts never count twice.
    c.resource.vercel_ai_gateway
}

fn detect_openrouter(c: &Ctx) -> bool {
    // OpenRouter's own OTLP export (scope and service.name are both
    // "openrouter"). Its `session.id` span attribute echoes the caller-supplied
    // session tag, so calls tagged by a framework the gateway also stamps join
    // that framework's session. Every generation, attempt and moderation span
    // names its operation; the dashboard's "Test Connection" span is bare.
    c.scope.openrouter && c.ev.has_gen_ai_operation_name
}

fn detect_llamaindex(c: &Ctx) -> bool {
    c.scope.llamaindex || c.ev.llamaindex || c.ev.llamaindex_event
}

fn detect_mastra(c: &Ctx) -> bool {
    c.resource.mastra_sdk || c.scope.mastra || c.ev.mastra
}

fn detect_agno(c: &Ctx) -> bool {
    c.scope.agno || c.ev.agno
}

fn detect_microsoft_agent_framework(c: &Ctx) -> bool {
    c.scope.agent_framework
        || c.ev
            .gen_ai_provider_name
            .starts_with("microsoft.agent_framework")
        || c.ev.agent_framework
        || ((c.ev.executor || c.ev.edge_group) && c.ev.message)
}

fn detect_openai_agents_sdk(c: &Ctx) -> bool {
    c.scope.openai_agents
}

fn detect_openinference_openai(c: &Ctx) -> bool {
    c.scope.openinference_openai
}

#[expect(
    clippy::case_sensitive_file_extension_comparisons,
    reason = "span-name suffixes like ._execute_core, not file extensions"
)]
fn detect_crewai(c: &Ctx) -> bool {
    if c.scope.crewai {
        return true;
    }
    // A different OpenInference instrumentor owns this span.
    if c.scope.openinference_foreign {
        return false;
    }
    let evidence = c.ev.crew
        || c.ev.task_key
        || c.ev.tool_result_as_answer
        || c.ev.tool_description_updated
        || c.ev.tool_cache_function
        || c.ev.flow_underscore
        || c.ev.flow_node;
    if !evidence {
        return false;
    }
    if c.ev.openinference_span_kind || c.ev.coding_agent {
        return true;
    }
    c.span_name.ends_with("._execute_core")
        || c.span_name.ends_with(".kickoff")
        || c.span_name.ends_with(".run")
}

fn detect_pydantic_ai(c: &Ctx) -> bool {
    c.scope.pydantic
        || c.ev.pydantic_ai
        || c.ev.gen_ai_aggregated_usage
        || (c.ev.logfire_json_schema
            && c.ev.has_gen_ai_operation_name
            && (c.ev.gen_ai_agent_call_id || c.ev.operation_cost || c.ev.model_request_parameters))
}

fn detect_semantic_kernel(c: &Ctx) -> bool {
    c.scope.semantic_kernel
        || c.ev.sk_available_functions
        || c.ev.gen_ai_operation_name == "chat.streaming_completions"
        || (c.ev.gen_ai_operation_name == "chat.completions"
            && c.ev.gen_ai_finish_reason.starts_with("FinishReason."))
}

fn detect_smolagents(c: &Ctx) -> bool {
    c.scope.smolagents || c.ev.smolagents
}

fn detect_strands(c: &Ctx) -> bool {
    c.scope.strands
        || c.ev.gen_ai_system == "strands-agents"
        || c.ev.gen_ai_provider_name == "strands-agents"
        || (c.ev.event_loop && c.ev.has_gen_ai_operation_name)
        // The TypeScript SDK names its tracer and its provider after the
        // service, so a custom `service.name` replaces "strands-agents". Its
        // non-semconv `gen_ai.event.start_time` tells it from an app that
        // names its own tracer and provider the same way.
        || (c.ev.gen_ai_event_start_time
            && c.scope.matches_service_name
            && (c.ev.gen_ai_provider_name == c.resource.service_name
                || c.ev.gen_ai_system == c.resource.service_name))
}

fn detect_effect_ai(c: &Ctx) -> bool {
    match effect_name_tier(c.span_name) {
        EffectNameTier::Guarded => c.resource.effect_sdk,
        EffectNameTier::Unguarded => true,
        EffectNameTier::No => {
            c.ev.tool_choice
                && c.ev.concurrency
                && (c.resource.effect_sdk || c.scope.matches_service_name)
        }
    }
}

fn detect_spring_ai(c: &Ctx) -> bool {
    // A model starter's chat span carries only `gen_ai.*`, with its own
    // provider as `gen_ai.system`; the Boot scope is shared with the HTTP
    // spans, which have no operation name.
    c.ev.spring_ai
        || c.ev.gen_ai_system == "spring_ai"
        || (c.scope.spring_boot && c.ev.has_gen_ai_operation_name)
}

fn detect_vercel_ai_sdk(c: &Ctx) -> bool {
    // The v7 tracer ("gen_ai") writes `ai.*` keys only when the app opts into
    // them, so an operation name inside its scope is enough. Its `agent_step`
    // op is no evidence elsewhere: other emitters use it for their own steps.
    (c.scope.vercel_ai && (c.ev.ai || c.ev.has_gen_ai_operation_name))
        || c.ev.gen_ai_execute_tool_duration
}

fn detect_unknown_genai(c: &Ctx) -> bool {
    // An OpenInference span that also dual-writes the GenAI operation (every
    // provider-client instrumentor does) belongs to the bucket that decodes
    // its dialect.
    c.ev.has_gen_ai_operation_name && !c.ev.openinference_span_kind
}

fn detect_unknown_openinference(c: &Ctx) -> bool {
    c.ev.openinference_span_kind || ((c.ev.input_value || c.ev.output_value) && c.ev.llm)
}

fn detect_unknown_other(c: &Ctx) -> bool {
    c.ev.llm || c.ev.traceloop || c.ev.ai
}

#[cfg(test)]
mod tests {
    use super::*;
    use opentelemetry_proto::tonic::common::v1::InstrumentationScope;
    use opentelemetry_proto::tonic::resource::v1::Resource;
    use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Span};

    fn attrs(pairs: &[(&str, &str)]) -> Vec<KeyValue> {
        pairs
            .iter()
            .map(|(key, value)| string_attribute(key, value))
            .collect()
    }

    fn classify(
        scope_name: &str,
        span_name: &str,
        span: &[(&str, &str)],
        resource: &[(&str, &str)],
    ) -> Option<AiClassification> {
        let span_attrs = attrs(span);
        let resource_attrs = attrs(resource);
        classify_span(&SpanView {
            scope_name,
            span_name,
            span_attrs: &span_attrs,
            resource_attrs: &resource_attrs,
            events: &[],
            span_kind: 0,
        })
    }

    fn classified(
        scope_name: &str,
        span_name: &str,
        span: &[(&str, &str)],
        resource: &[(&str, &str)],
        vendor: &str,
        session_id: Option<&str>,
    ) {
        let result = classify(scope_name, span_name, span, resource)
            .unwrap_or_else(|| panic!("expected {vendor}, span was not classified"));
        assert_eq!(result.vendor, vendor);
        assert_eq!(result.session_id.as_deref(), session_id);
    }

    /// (scope, span name, span attrs, expected vendor, expected session id)
    type VendorCase<'a> = (&'a str, &'a str, &'a [(&'a str, &'a str)], &'a str, &'a str);

    #[test]
    #[expect(clippy::too_many_lines, reason = "one table entry per vendor")]
    fn scope_detected_vendors_with_session_ids() {
        let cases: &[VendorCase] = &[
            (
                "com.anthropic.claude_code",
                "claude_code.interaction",
                &[("session.id", "cc-1")],
                "claude_agent_sdk",
                "cc-1",
            ),
            (
                "openinference.instrumentation.dspy",
                "predict",
                &[("session.id", "d-1")],
                "dspy",
                "d-1",
            ),
            (
                "eve",
                "ai.eve.turn",
                &[("eve.session.id", "e-1")],
                "eve",
                "e-1",
            ),
            (
                "@flue/opentelemetry",
                "prompt",
                &[("gen_ai.conversation.id", "f-1")],
                "flue",
                "f-1",
            ),
            (
                "gcp.vertex.agent",
                "invoke_agent",
                &[("gcp.vertex.agent.session_id", "g-1")],
                "google_adk",
                "g-1",
            ),
            (
                "langsmith",
                "chain",
                &[("langsmith.metadata.thread_id", "l-1")],
                "langchain",
                "l-1",
            ),
            (
                "openinference.instrumentation.agno",
                "agent.run",
                &[("session.id", "a-1")],
                "agno",
                "a-1",
            ),
            (
                "agent_framework",
                "invoke_agent",
                &[("gen_ai.conversation.id", "m-1")],
                "microsoft_agent_framework",
                "m-1",
            ),
            (
                "openinference.instrumentation.openai_agents",
                "agent",
                &[("gen_ai.conversation.id", "o-1")],
                "openai_agents_sdk",
                "o-1",
            ),
            (
                "openinference.instrumentation.openai",
                "chat",
                &[("session.id", "oo-1")],
                "openinference-openai",
                "oo-1",
            ),
            (
                "openrouter",
                "LLM Generation",
                &[("session.id", "or-1"), ("gen_ai.operation.name", "chat")],
                "openrouter",
                "or-1",
            ),
            (
                "crewai.telemetry",
                "Crew.kickoff",
                &[("session.id", "c-1")],
                "crewai",
                "c-1",
            ),
            (
                "pydantic-ai",
                "agent run",
                &[("gen_ai.conversation.id", "p-1")],
                "pydantic_ai",
                "p-1",
            ),
            (
                "openinference.instrumentation.smolagents",
                "step",
                &[("session.id", "s-1")],
                "smolagents",
                "s-1",
            ),
            (
                "strands.telemetry.tracer",
                "invoke",
                &[("session.id", "st-1")],
                "strands",
                "st-1",
            ),
        ];
        for (scope_name, span_name, span_attrs, vendor, session_id) in cases {
            classified(
                scope_name,
                span_name,
                span_attrs,
                &[],
                vendor,
                Some(session_id),
            );
        }
    }
    #[test]
    fn vendors_without_session_ids() {
        for (scope, span_name) in [
            ("haystack", "haystack.pipeline.run"),
            ("litellm", "completion"),
            ("llamaindex.opentelemetry.tracer", "query"),
        ] {
            // Run/user-scoped IDs are deliberately not session IDs.
            classified(
                scope,
                span_name,
                &[
                    ("llamaindex.run_id", "r-1"),
                    ("metadata.user_api_key_user_id", "u-1"),
                ],
                &[],
                match scope {
                    "haystack" => "haystack",
                    "litellm" => "litellm",
                    _ => "llamaindex",
                },
                None,
            );
        }
        classified(
            "semantic_kernel.functions",
            "chat.completions",
            &[],
            &[],
            "semantic_kernel",
            None,
        );
        classified(
            "",
            "LanguageModel.generateText",
            &[],
            &[],
            "effect_ai",
            None,
        );
    }

    #[test]
    fn sessionless_vendors_fall_back_to_the_conversation_id() {
        for (scope, span_name, vendor) in [
            ("haystack", "haystack.pipeline.run", "haystack"),
            ("litellm", "completion", "litellm"),
            ("llamaindex.opentelemetry.tracer", "query", "llamaindex"),
            (
                "semantic_kernel.functions",
                "chat.completions",
                "semantic_kernel",
            ),
            ("", "LanguageModel.generateText", "effect_ai"),
        ] {
            classified(
                scope,
                span_name,
                &[("gen_ai.conversation.id", "conv-7")],
                &[],
                vendor,
                Some("conv-7"),
            );
        }
        classified(
            "ai",
            "ai.generateText",
            &[
                ("ai.model.id", "gpt-5"),
                ("gen_ai.conversation.id", "conv-7"),
            ],
            &[],
            "vercel_ai_sdk",
            Some("conv-7"),
        );
        // An eve turn keeps its own session key ahead of the fallback.
        classified(
            "ai",
            "ai.generateText",
            &[
                ("ai.model.id", "gpt-5"),
                ("gen_ai.conversation.id", "conv-7"),
                ("ai.settings.context.eve.session.id", "e-1"),
            ],
            &[],
            "vercel_ai_sdk",
            Some("e-1"),
        );
    }

    #[test]
    fn openinference_session_id_ranks_below_the_conversation_id() {
        let both = [
            ("session.id", "login-1"),
            ("gen_ai.conversation.id", "conv-8"),
        ];
        for (scope, span_name, vendor) in [
            ("openinference.instrumentation.dspy", "predict", "dspy"),
            (
                "openinference.instrumentation.haystack",
                "OpenAIChatGenerator.run",
                "haystack",
            ),
            (
                "openinference.instrumentation.langchain",
                "ChatOpenAI",
                "langchain",
            ),
            (
                "openinference.instrumentation.llama_index",
                "FunctionAgent.run",
                "llamaindex",
            ),
            ("openinference.instrumentation.agno", "agent.run", "agno"),
            (
                "openinference.instrumentation.openai_agents",
                "agent",
                "openai_agents_sdk",
            ),
            (
                "openinference.instrumentation.openai",
                "chat",
                "openinference-openai",
            ),
            ("crewai.telemetry", "Crew.kickoff", "crewai"),
            (
                "openinference.instrumentation.smolagents",
                "step",
                "smolagents",
            ),
            ("strands.telemetry.tracer", "invoke_agent", "strands"),
        ] {
            classified(scope, span_name, &both, &[], vendor, Some("conv-8"));
            classified(
                scope,
                span_name,
                &[("session.id", "own-1")],
                &[],
                vendor,
                Some("own-1"),
            );
        }
        // Their `session.id` is their own session, not OpenInference's.
        classified(
            "com.anthropic.claude_code",
            "claude_code.interaction",
            &both,
            &[],
            "claude_agent_sdk",
            Some("login-1"),
        );
        classified(
            "openrouter",
            "LLM Generation",
            &[("gen_ai.operation.name", "chat"), both[0], both[1]],
            &[],
            "openrouter",
            Some("login-1"),
        );
    }

    #[test]
    fn vendor_matched_but_session_key_absent_or_empty() {
        classified(
            "openinference.instrumentation.dspy",
            "predict",
            &[],
            &[],
            "dspy",
            None,
        );
        classified(
            "openinference.instrumentation.dspy",
            "predict",
            &[("session.id", "")],
            &[],
            "dspy",
            None,
        );
    }

    #[test]
    fn session_key_order_takes_first_non_empty() {
        classified(
            "gcp.vertex.agent",
            "invoke_agent",
            &[
                ("gcp.vertex.agent.session_id", "fallback"),
                ("gen_ai.conversation.id", "primary"),
            ],
            &[],
            "google_adk",
            Some("primary"),
        );
        classified(
            "gcp.vertex.agent",
            "invoke_agent",
            &[
                ("gen_ai.conversation.id", ""),
                ("gcp.vertex.agent.session_id", "fallback"),
            ],
            &[],
            "google_adk",
            Some("fallback"),
        );
    }

    #[test]
    fn integer_session_ids_are_stringified() {
        let span_attrs = vec![KeyValue {
            key: "session.id".to_owned(),
            key_strindex: 0,
            value: Some(AnyValue {
                value: Some(any_value::Value::IntValue(4211)),
            }),
        }];
        let resource_attrs = Vec::new();
        let result = classify_span(&SpanView {
            scope_name: "openinference.instrumentation.dspy",
            span_name: "predict",
            span_attrs: &span_attrs,
            resource_attrs: &resource_attrs,
            events: &[],
            span_kind: 0,
        })
        .unwrap();
        assert_eq!(result.session_id.as_deref(), Some("4211"));
    }

    #[test]
    fn claude_agent_sdk_attribute_tiers() {
        classified(
            "",
            "claude_code.tool",
            &[("span.type", "tool")],
            &[],
            "claude_agent_sdk",
            None,
        );
        classified(
            "",
            "anything",
            &[("span.type", "llm_request"), ("session.id", "cc-2")],
            &[("service.name", "claude-code")],
            "claude_agent_sdk",
            Some("cc-2"),
        );
        // span.type alone, without the claude-code service, is not enough.
        assert!(classify("", "anything", &[("span.type", "llm_request")], &[]).is_none());
    }

    fn claude_request(spans: Vec<Span>) -> ExportTraceServiceRequest {
        ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: attrs(&[("service.name", "claude-code")]),
                    ..Default::default()
                }),
                scope_spans: vec![ScopeSpans {
                    scope: Some(InstrumentationScope {
                        name: "com.anthropic.claude_code.tracing".to_owned(),
                        ..Default::default()
                    }),
                    spans,
                    ..Default::default()
                }],
                ..Default::default()
            }],
        }
    }

    fn claude_span(name: &str, pairs: &[(&str, &str)]) -> Span {
        Span {
            name: name.to_owned(),
            attributes: attrs(pairs),
            ..Default::default()
        }
    }

    #[test]
    fn claude_code_spans_are_restated_as_gen_ai() {
        let mut tool = claude_span(
            "claude_code.tool",
            &[
                ("session.id", "cc-9"),
                ("tool_name", "Bash"),
                ("tool_use_id", "toolu_1"),
                ("full_command", "ls -la"),
            ],
        );
        tool.events.push(Event {
            name: "tool.output".to_owned(),
            attributes: attrs(&[("output", "a\nb"), ("bash_command", "ls -la")]),
            ..Default::default()
        });
        let mut request = claude_request(vec![
            claude_span(
                "claude_code.interaction",
                &[("session.id", "cc-9"), ("user_prompt", "fix the bug")],
            ),
            claude_span(
                "claude_code.llm_request",
                &[
                    ("session.id", "cc-9"),
                    ("gen_ai.system", "anthropic"),
                    ("input_tokens", "2"),
                    ("output_tokens", "782"),
                    ("cache_read_tokens", "114514"),
                    ("cache_creation_tokens", "3549"),
                    ("ttft_ms", "934"),
                    ("success", "true"),
                ],
            ),
            tool,
        ]);
        request.resource_spans[0].scope_spans[0].spans[1]
            .attributes
            .push(KeyValue {
                key: "gen_ai.usage.output_tokens".to_owned(),
                key_strindex: 0,
                value: Some(AnyValue {
                    value: Some(any_value::Value::StringValue("900".to_owned())),
                }),
            });

        stamp_trace_request(&mut request);
        let spans = &request.resource_spans[0].scope_spans[0].spans;

        let interaction = &spans[0].attributes;
        assert_eq!(
            attr_value(interaction, "gen_ai.operation.name").as_deref(),
            Some("invoke_agent")
        );
        assert_eq!(
            attr_value(interaction, "gen_ai.input.messages").as_deref(),
            Some(r#"[{"parts":[{"content":"fix the bug","type":"text"}],"role":"user"}]"#)
        );

        let llm = &spans[1].attributes;
        for (key, value) in [
            ("gen_ai.operation.name", "chat"),
            ("gen_ai.usage.input_tokens", "2"),
            ("gen_ai.usage.cache_read.input_tokens", "114514"),
            ("gen_ai.usage.cache_write.input_tokens", "3549"),
            ("gen_ai.response.time_to_first_chunk", "0.934"),
        ] {
            assert_eq!(attr_value(llm, key).as_deref(), Some(value), "{key}");
        }
        // The emitter's own key wins, and is never written twice.
        assert_eq!(
            llm.iter()
                .filter(|kv| kv.key == "gen_ai.usage.output_tokens")
                .count(),
            1
        );
        assert_eq!(
            attr_value(llm, "gen_ai.usage.output_tokens").as_deref(),
            Some("900")
        );
        assert!(attr_value(llm, "gen_ai.response.status").is_none());

        let tool = &spans[2].attributes;
        assert_eq!(
            attr_value(tool, "gen_ai.operation.name").as_deref(),
            Some("execute_tool")
        );
        assert_eq!(
            attr_value(tool, "gen_ai.tool.name").as_deref(),
            Some("Bash")
        );
        assert_eq!(
            attr_value(tool, "gen_ai.tool.call.arguments").as_deref(),
            Some(r#"{"command":"ls -la"}"#)
        );
        assert_eq!(
            attr_value(tool, "gen_ai.tool.call.result").as_deref(),
            Some(r#"{"bash_command":"ls -la","output":"a\nb"}"#)
        );
    }

    #[test]
    fn claude_code_redacted_prompt_and_failed_request() {
        let mut request = claude_request(vec![
            claude_span("claude_code.interaction", &[("user_prompt", "<REDACTED>")]),
            claude_span(
                "claude_code.llm_request",
                &[("success", "false"), ("error", "overloaded")],
            ),
        ]);
        stamp_trace_request(&mut request);
        let spans = &request.resource_spans[0].scope_spans[0].spans;
        assert!(attr_value(&spans[0].attributes, "gen_ai.input.messages").is_none());
        assert_eq!(
            attr_value(&spans[1].attributes, "gen_ai.response.status").as_deref(),
            Some("failed")
        );
    }

    #[test]
    fn claude_code_tool_phases_are_unstamped_and_fold_their_failure() {
        let mut request = claude_request(vec![
            claude_span(
                "claude_code.tool",
                &[
                    ("session.id", "cc-9"),
                    ("tool_name", "mcp__x"),
                    ("tool_use_id", "toolu_2"),
                ],
            ),
            claude_span(
                "claude_code.tool.execution",
                &[
                    ("session.id", "cc-9"),
                    ("gen_ai.tool.call.id", "toolu_2"),
                    ("tool_use_id", "toolu_2"),
                    ("success", "false"),
                    ("error", "Syntax error"),
                    ("error_class", "McpToolCallError"),
                ],
            ),
            claude_span(
                "claude_code.tool.blocked_on_user",
                &[("session.id", "cc-9"), ("decision", "accept")],
            ),
        ]);
        stamp_trace_request(&mut request);
        let spans = &request.resource_spans[0].scope_spans[0].spans;

        for phase in &spans[1..] {
            assert!(
                !phase
                    .attributes
                    .iter()
                    .any(|kv| kv.key.starts_with(ATTR_NAMESPACE)),
                "{} must not be stamped as agent work",
                phase.name
            );
            assert!(attr_value(&phase.attributes, "gen_ai.operation.name").is_none());
        }
        let tool = &spans[0].attributes;
        assert_eq!(
            attr_value(tool, VENDOR_ID_ATTR).as_deref(),
            Some("claude_agent_sdk")
        );
        assert_eq!(
            attr_value(tool, "error.type").as_deref(),
            Some("McpToolCallError")
        );
        assert_eq!(
            attr_value(tool, "gen_ai.tool.call.result").as_deref(),
            Some(r#"{"error":"Syntax error"}"#)
        );
        // The folded failure reaches the stamps, though the call was stamped
        // before its phase was seen.
        assert_eq!(attr_value(tool, "maple_ai.error").as_deref(), Some("1"));
        assert_eq!(
            attr_value(tool, "maple_ai.tool.error_result").as_deref(),
            Some(r#"{"error":"Syntax error"}"#)
        );
    }

    #[test]
    fn openrouter_connection_test_span_is_not_ai() {
        // capture `openrouter`: one attribute-less span per "Test Connection"
        // click, all on trace id 0...01, which became a junk session.
        assert!(classify(
            "openrouter",
            "openrouter-connection-test",
            &[],
            &[("service.name", "openrouter")]
        )
        .is_none());
        classified(
            "openrouter",
            "provider attempt 1: OpenAI",
            &[("gen_ai.operation.name", "chat")],
            &[("service.name", "openrouter")],
            "openrouter",
            None,
        );
    }

    #[test]
    fn eve_requires_scope_and_turn_span_name() {
        assert!(classify("eve", "other", &[], &[]).is_none());
        assert!(classify("other", "ai.eve.turn", &[], &[]).is_none());
    }

    #[test]
    fn eve_agent_scope_is_eve_for_every_span_of_a_turn() {
        // eve_user / eve_agents (eve 0.78): the turn, its steps, model calls,
        // tools and approvals share one scope, and the session is the
        // conversation id. The tool span's `gen_ai.execute_tool.duration` used
        // to send it to the Vercel AI SDK and the rest to `unknown:genai`.
        let session = ("gen_ai.conversation.id", "wrun_1");
        let cases: &[(&str, &[(&str, &str)])] = &[
            (
                "invoke_agent support-agent",
                &[("gen_ai.operation.name", "invoke_agent"), session],
            ),
            (
                "agent.step",
                &[("gen_ai.operation.name", "workflow"), session],
            ),
            (
                "chat openai/gpt-4o-mini",
                &[
                    ("gen_ai.operation.name", "chat"),
                    ("ai.response.finish_reason", "stop"),
                    session,
                ],
            ),
            (
                "execute_tool get_weather",
                &[
                    ("gen_ai.operation.name", "execute_tool"),
                    ("gen_ai.execute_tool.duration", "0.002"),
                    session,
                ],
            ),
            (
                "agent.approval",
                &[("gen_ai.operation.name", "workflow"), session],
            ),
        ];
        for (span_name, attrs) in cases {
            classified("eve.agent", span_name, attrs, &[], "eve", Some("wrun_1"));
        }
    }

    #[test]
    fn eve_agent_tool_span_outside_the_scope_stays_vercel() {
        classified(
            "gen_ai",
            "execute_tool get_weather",
            &[
                ("gen_ai.operation.name", "execute_tool"),
                ("gen_ai.execute_tool.duration", "0.002"),
            ],
            &[],
            "vercel_ai_sdk",
            None,
        );
    }

    #[test]
    fn eve_model_spans_classify_as_vercel_and_share_the_session() {
        classified(
            "ai",
            "ai.generateText",
            &[
                ("ai.model.id", "claude-opus-5"),
                ("ai.settings.context.eve.session.id", "e-1"),
            ],
            &[],
            "vercel_ai_sdk",
            Some("e-1"),
        );
    }

    #[test]
    fn plain_vercel_span_has_no_session() {
        classified(
            "ai",
            "ai.generateText",
            &[("ai.model.id", "gpt-5")],
            &[],
            "vercel_ai_sdk",
            None,
        );
    }

    #[test]
    fn vercel_v7_spans_without_ai_keys_and_runtime_context_sessions() {
        // docs_vercel-ai-sdk_a: without `usage: true` the v7 tracer's chat,
        // invoke_agent and execute_tool spans carry no `ai.*` key at all.
        for (span_name, op) in [
            ("chat openai/gpt-4o-mini", "chat"),
            ("invoke_agent openai/gpt-4o-mini", "invoke_agent"),
            ("execute_tool get_weather", "execute_tool"),
        ] {
            classified(
                "gen_ai",
                span_name,
                &[("gen_ai.operation.name", op)],
                &[],
                "vercel_ai_sdk",
                None,
            );
        }
        classified(
            "gen_ai",
            "invoke_agent openai/gpt-4o-mini",
            &[
                ("gen_ai.operation.name", "invoke_agent"),
                ("ai.settings.context.sessionId", "v-1"),
            ],
            &[],
            "vercel_ai_sdk",
            Some("v-1"),
        );
        classified(
            "gen_ai",
            "step 1",
            &[
                ("gen_ai.operation.name", "agent_step"),
                ("ai.settings.context.conversationId", "v-2"),
            ],
            &[],
            "vercel_ai_sdk",
            Some("v-2"),
        );
        // An explicit conversation id outranks the runtime context.
        classified(
            "gen_ai",
            "invoke_agent openai/gpt-4o-mini",
            &[
                ("gen_ai.operation.name", "invoke_agent"),
                ("ai.settings.context.sessionId", "v-1"),
                ("gen_ai.conversation.id", "conv-1"),
            ],
            &[],
            "vercel_ai_sdk",
            Some("conv-1"),
        );
        // Another tracer's generic span is still unidentified.
        classified(
            "my-service",
            "chat gpt-5",
            &[("gen_ai.operation.name", "chat")],
            &[],
            "unknown:genai",
            None,
        );
    }

    #[test]
    fn agent_step_outside_the_vercel_scope_is_not_vercel() {
        // A LangGraph node a processor stamped as a step; it used to claim
        // the whole span for the Vercel AI SDK.
        classified(
            "my-service",
            "tools",
            &[("gen_ai.operation.name", "agent_step")],
            &[],
            "unknown:genai",
            None,
        );
    }

    #[test]
    fn openai_agents_scope_is_not_claimed_by_openinference_openai() {
        // Exact-equality trap: one scope is a string prefix of the other.
        classified(
            "openinference.instrumentation.openai_agents",
            "agent",
            &[("session.id", "o-2")],
            &[],
            "openai_agents_sdk",
            Some("o-2"),
        );
    }

    #[test]
    fn crewai_refuses_foreign_openinference_scopes() {
        assert_eq!(
            classify(
                "openinference.instrumentation.bedrock",
                "Crew.kickoff",
                &[("crew_key", "x"), ("openinference.span.kind", "AGENT")],
                &[],
            )
            .map(|c| c.vendor),
            // Falls through to the generic OpenInference bucket, not crewai.
            Some("unknown:openinference"),
        );
        classified(
            "",
            "Crew.kickoff",
            &[("crew_key", "x"), ("session.id", "c-2")],
            &[],
            "crewai",
            Some("c-2"),
        );
    }

    #[test]
    fn instrumentor_scopes_name_their_framework() {
        // Scope, span name and keys as the docs_langchain_a, docs_llamaindex_a,
        // docs_microsoft-agent-framework_net and docs_openai-agents_ts captures
        // send them; each used to land in an `unknown:*` bucket.
        let cases: &[VendorCase] = &[
            (
                "openinference.instrumentation.langchain",
                "ChatOpenAI",
                &[
                    ("openinference.span.kind", "LLM"),
                    ("gen_ai.operation.name", "chat"),
                    ("session.id", "lc-1"),
                ],
                "langchain",
                "lc-1",
            ),
            (
                "openinference.instrumentation.langchain",
                "model",
                &[
                    ("openinference.span.kind", "CHAIN"),
                    ("gen_ai.conversation.id", "lc-2"),
                ],
                "langchain",
                "lc-2",
            ),
            (
                "openinference.instrumentation.llama_index",
                "FunctionAgent.run",
                &[("openinference.span.kind", "CHAIN"), ("session.id", "li-1")],
                "llamaindex",
                "li-1",
            ),
            (
                "Experimental.Microsoft.Agents.AI",
                "invoke_agent support_agent(a769803e5c1e4bf48bdc12453718304b)",
                &[
                    ("gen_ai.operation.name", "invoke_agent"),
                    ("gen_ai.conversation.id", "maf-1"),
                ],
                "microsoft_agent_framework",
                "maf-1",
            ),
            (
                "@arizeai/openinference-instrumentation-openai-agents",
                "Agent workflow",
                &[
                    ("openinference.span.kind", "CHAIN"),
                    ("gen_ai.conversation.id", "oa-1"),
                ],
                "openai_agents_sdk",
                "oa-1",
            ),
            (
                "@arizeai/openinference-instrumentation-langchain",
                "ChatOpenAI",
                &[
                    ("openinference.span.kind", "LLM"),
                    ("gen_ai.operation.name", "chat"),
                    ("session.id", "lc-3"),
                ],
                "langchain",
                "lc-3",
            ),
            (
                "openinference.instrumentation.haystack",
                "OpenAIChatGenerator.run",
                &[("openinference.span.kind", "LLM"), ("session.id", "h-1")],
                "haystack",
                "h-1",
            ),
            (
                "openinference.instrumentation.google_adk",
                "invoke_agent weather_agent",
                &[("openinference.span.kind", "AGENT"), ("session.id", "g-2")],
                "google_adk",
                "g-2",
            ),
            (
                "openinference.instrumentation.pydantic_ai",
                "agent run",
                &[("openinference.span.kind", "AGENT"), ("session.id", "p-2")],
                "pydantic_ai",
                "p-2",
            ),
            (
                "Microsoft.SemanticKernel.Diagnostics",
                "chat.completions gpt-4o",
                &[
                    ("gen_ai.operation.name", "chat"),
                    ("gen_ai.conversation.id", "sk-1"),
                ],
                "semantic_kernel",
                "sk-1",
            ),
            (
                "Microsoft.SemanticKernel.Diagnostics",
                "invoke_agent WeatherAgent",
                &[
                    ("gen_ai.operation.name", "invoke_agent"),
                    ("gen_ai.conversation.id", "sk-2"),
                ],
                "semantic_kernel",
                "sk-2",
            ),
            (
                "genkit-tracer",
                "generate",
                &[
                    ("genkit:type", "action"),
                    ("gen_ai.operation.name", "chat"),
                    ("gen_ai.conversation.id", "gk-1"),
                ],
                "genkit",
                "gk-1",
            ),
        ];
        for (scope_name, span_name, span_attrs, vendor, session_id) in cases {
            classified(
                scope_name,
                span_name,
                span_attrs,
                &[],
                vendor,
                Some(session_id),
            );
        }
    }

    #[test]
    fn session_key_order_follows_the_emitting_dialect() {
        // Every span carries both keys.
        let both = &[
            ("gen_ai.conversation.id", "conv-1"),
            ("session.id", "app-1"),
        ];
        for (scope, span_name, vendor, session_id) in [
            // A native span's `session.id` is not the vendor's: the
            // conversation id wins.
            ("haystack", "haystack.pipeline.run", "haystack", "conv-1"),
            // google_adk and pydantic_ai rank `session.id` after their own keys
            // on both scopes.
            (
                "openinference.instrumentation.google_adk",
                "invoke_agent weather_agent",
                "google_adk",
                "conv-1",
            ),
            ("gcp.vertex.agent", "invoke_agent", "google_adk", "conv-1"),
            (
                "openinference.instrumentation.pydantic_ai",
                "agent run",
                "pydantic_ai",
                "conv-1",
            ),
            ("pydantic-ai", "agent run", "pydantic_ai", "conv-1"),
        ] {
            classified(scope, span_name, both, &[], vendor, Some(session_id));
        }
    }

    #[test]
    fn genkit_spans_without_a_gen_ai_operation_are_not_ai() {
        assert_eq!(
            classify(
                "genkit-tracer",
                "generate",
                &[("genkit:type", "action"), ("genkit:name", "generate")],
                &[],
            ),
            None,
        );
    }

    #[test]
    fn openinference_provider_clients_land_in_the_openinference_bucket() {
        // The provider-client instrumentors dual-write the GenAI operation, which
        // used to file them under `unknown:genai`, whose read path skips the
        // OpenInference decoding.
        for scope_name in [
            "openinference.instrumentation.anthropic",
            "openinference.instrumentation.google_genai",
            "@arizeai/openinference-instrumentation-anthropic",
        ] {
            classified(
                scope_name,
                "Messages",
                &[
                    ("openinference.span.kind", "LLM"),
                    ("gen_ai.operation.name", "chat"),
                    ("gen_ai.conversation.id", "conv-4"),
                ],
                &[],
                "unknown:openinference",
                Some("conv-4"),
            );
        }
    }

    #[test]
    fn strands_typescript_is_detected_under_a_custom_service_name() {
        // docs_strands_ts: tracer and provider are both named after the
        // service, and every span carries `gen_ai.event.start_time`.
        let resource = [("service.name", "docs-verify-strands-ts")];
        let start = ("gen_ai.event.start_time", "2026-09-28T10:00:00Z");
        classified(
            "docs-verify-strands-ts",
            "invoke_agent support_agent",
            &[
                ("gen_ai.operation.name", "invoke_agent"),
                ("gen_ai.provider.name", "docs-verify-strands-ts"),
                ("session.id", "st-ts"),
                start,
            ],
            &resource,
            "strands",
            Some("st-ts"),
        );
        // Older semconv: the same value on `gen_ai.system`.
        classified(
            "docs-verify-strands-ts",
            "chat",
            &[
                ("gen_ai.operation.name", "chat"),
                ("gen_ai.system", "docs-verify-strands-ts"),
                start,
            ],
            &resource,
            "strands",
            None,
        );
        // A real provider name under the service's own tracer is not Strands.
        classified(
            "docs-verify-strands-ts",
            "chat",
            &[
                ("gen_ai.operation.name", "chat"),
                ("gen_ai.provider.name", "openai"),
                start,
            ],
            &resource,
            "unknown:genai",
            None,
        );
        // Nor is an app that names tracer and provider after its service but
        // lacks the Strands key.
        classified(
            "my-agent",
            "chat",
            &[
                ("gen_ai.operation.name", "chat"),
                ("gen_ai.provider.name", "my-agent"),
            ],
            &[("service.name", "my-agent")],
            "unknown:genai",
            None,
        );
    }

    #[test]
    fn mastra_detected_from_resource_sdk() {
        classified(
            "",
            "agent.generate",
            &[("gen_ai.conversation.id", "ma-1")],
            &[("telemetry.sdk.name", "@mastra/otel-exporter")],
            "mastra",
            Some("ma-1"),
        );
    }

    #[test]
    fn mastra_scorer_runs_are_not_agent_work() {
        // capture `blind-ts-mastra` (EU, 2026-09-29): a live scorer grades the
        // agent's run in a root trace of its own. Every span of it carries the
        // graded run as `mastra.metadata.target*`, including the LLM judge's
        // agent and model call beneath a `scorer_step`.
        const SCOPE: &str = "@mastra/otel-exporter";
        const TARGET: (&str, &str) = (
            "mastra.metadata.targetTraceId",
            "7df8c67d7b9310062270dae3ddc6e010",
        );
        let spans: &[(&str, &[(&str, &str)])] = &[
            (
                "scorer_run code-tool-call-accuracy-scorer",
                &[
                    ("gen_ai.operation.name", "scorer_run"),
                    ("mastra.span.type", "scorer_run"),
                    TARGET,
                ],
            ),
            (
                "scorer_step translation-quality-scorer",
                &[
                    ("gen_ai.operation.name", "scorer_step"),
                    ("mastra.span.type", "scorer_step"),
                    TARGET,
                ],
            ),
            (
                "invoke_agent judge",
                &[
                    ("gen_ai.operation.name", "invoke_agent"),
                    ("gen_ai.agent.name", "judge"),
                    ("mastra.span.type", "agent_run"),
                    TARGET,
                ],
            ),
            (
                "chat openai/gpt-5-mini",
                &[
                    ("gen_ai.operation.name", "chat"),
                    ("gen_ai.request.model", "openai/gpt-5-mini"),
                    ("gen_ai.usage.input_tokens", "352"),
                    ("mastra.span.type", "model_inference"),
                    TARGET,
                ],
            ),
            // A scorer run with no graded trace still names its own type.
            (
                "scorer_run code-tool-call-accuracy-scorer",
                &[("mastra.span.type", "scorer_run")],
            ),
        ];
        for (name, span) in spans {
            assert!(
                classify(SCOPE, name, span, &[]).is_none(),
                "{name} was stamped"
            );
        }
        // A judge's model call recorded by another instrumentation still
        // carries the graded run, and is not stamped under that vendor either.
        assert!(classify(
            "langsmith",
            "chat openai/gpt-5-mini",
            &[("gen_ai.operation.name", "chat"), TARGET],
            &[],
        )
        .is_none());
        // The run it graded is still the agent's.
        classified(
            SCOPE,
            "invoke_agent translator",
            &[
                ("gen_ai.operation.name", "invoke_agent"),
                ("gen_ai.conversation.id", "maple-demo-conversation-1"),
                ("mastra.span.type", "agent_run"),
            ],
            &[],
            "mastra",
            Some("maple-demo-conversation-1"),
        );
    }

    #[test]
    fn effect_guarded_span_names_require_the_effect_sdk_resource() {
        classified(
            "my-service",
            "Chat.generateText",
            &[],
            &[("telemetry.sdk.name", "@effect/opentelemetry")],
            "effect_ai",
            None,
        );
        assert!(classify("my-service", "Chat.generateText", &[], &[]).is_none());
    }

    #[test]
    fn llamaindex_detected_from_event_attributes() {
        let events = vec![Event {
            attributes: vec![string_attribute("tags.llamaindex.run_id", "r-1")],
            ..Default::default()
        }];
        let result = classify_span(&SpanView {
            scope_name: "",
            span_name: "query",
            span_attrs: &[],
            resource_attrs: &[],
            events: &events,
            span_kind: 0,
        })
        .unwrap();
        assert_eq!(result.vendor, "llamaindex");
        assert_eq!(result.session_id, None);
    }

    #[test]
    fn spring_ai_chat_spans_of_any_model_starter() {
        // docs_spring-ai_a: a chat call without tools has no `spring.ai.*`
        // key. The Anthropic starter writes `gen_ai.system=anthropic`.
        for system in ["openai", "anthropic"] {
            classified(
                "org.springframework.boot",
                "chat claude-haiku-4.5",
                &[("gen_ai.operation.name", "chat"), ("gen_ai.system", system)],
                &[],
                "spring_ai",
                None,
            );
        }
        assert!(classify(
            "org.springframework.boot",
            "POST",
            &[("http.request.method", "POST")],
            &[]
        )
        .is_none());
    }

    #[test]
    fn spring_ai_chat_client_carries_the_conversation_id() {
        classified(
            "org.springframework.boot",
            "chat",
            &[
                ("gen_ai.system", "openai"),
                ("spring.ai.kind", "chat_client"),
                ("spring.ai.chat.client.conversation.id", "sp-1"),
            ],
            &[],
            "spring_ai",
            Some("sp-1"),
        );
    }

    #[test]
    fn maple_detected_from_its_session_key_alone() {
        classified(
            "",
            "invoke_agent default",
            &[("maple_ai.session.id", "org_1:tab-1")],
            &[],
            "maple",
            Some("org_1:tab-1"),
        );
    }

    #[test]
    fn maple_session_key_lifts_a_generic_genai_span_out_of_the_unknown_tier() {
        // Without the key this exact span is `unknown:genai` under its
        // conversation id (see `unknown_tier_groups_by_the_conversation_id`);
        // the key claims it for `maple`, and its value wins.
        classified(
            "",
            "chat openai/gpt-5.6-luna",
            &[
                ("gen_ai.operation.name", "chat"),
                ("gen_ai.usage.input_tokens", "123"),
                ("gen_ai.conversation.id", "thread-1"),
                ("maple_ai.session.id", "org_1:inv-abc"),
            ],
            &[],
            "maple",
            Some("org_1:inv-abc"),
        );
    }

    #[test]
    fn a_gateway_vendor_stamp_disarms_the_maple_session_key() {
        // Re-ingest: a payload that already carries our stamps must re-derive
        // its original vendor, not collapse to `maple` off the session id the
        // previous pass wrote. The forged vendor id is stripped either way.
        classified(
            "@mastra/otel-exporter",
            "agent.generate",
            &[
                ("gen_ai.conversation.id", "conv-42"),
                ("maple_ai.vendor.id", "mastra"),
                ("maple_ai.session.id", "conv-42"),
            ],
            &[],
            "mastra",
            Some("conv-42"),
        );
    }

    #[test]
    fn unknown_tier_buckets() {
        classified(
            "",
            "chat gpt-5",
            &[("gen_ai.operation.name", "chat")],
            &[],
            "unknown:genai",
            None,
        );
        classified(
            "",
            "llm",
            &[("openinference.span.kind", "LLM")],
            &[],
            "unknown:openinference",
            None,
        );
        classified(
            "",
            "llm",
            &[("input.value", "hi"), ("llm.model_name", "gpt-5")],
            &[],
            "unknown:openinference",
            None,
        );
        classified(
            "",
            "llm",
            &[("llm.model_name", "gpt-5")],
            &[],
            "unknown:other",
            None,
        );
        classified(
            "",
            "task",
            &[("traceloop.workflow.name", "w")],
            &[],
            "unknown:other",
            None,
        );
        classified(
            "",
            "gen",
            &[("ai.model.id", "m")],
            &[],
            "unknown:other",
            None,
        );
    }

    #[test]
    fn unknown_tier_groups_by_the_conversation_id() {
        // The generic path the docs describe: no framework predicate matches,
        // and the OTel GenAI key still files the span under a session.
        classified(
            "",
            "chat gpt-5",
            &[
                ("gen_ai.operation.name", "chat"),
                ("gen_ai.conversation.id", "conv-9"),
            ],
            &[],
            "unknown:genai",
            Some("conv-9"),
        );
        classified(
            "",
            "llm",
            &[
                ("openinference.span.kind", "LLM"),
                ("gen_ai.conversation.id", "conv-9"),
            ],
            &[],
            "unknown:openinference",
            Some("conv-9"),
        );
        // OpenInference's `session.id` fills in only without a conversation id:
        // a browser replay session under that key must not merge conversations.
        classified(
            "",
            "llm",
            &[
                ("openinference.span.kind", "LLM"),
                ("gen_ai.conversation.id", "conv-9"),
                ("session.id", "browser-1"),
            ],
            &[],
            "unknown:openinference",
            Some("conv-9"),
        );
        classified(
            "",
            "llm",
            &[("openinference.span.kind", "LLM"), ("session.id", "oi-1")],
            &[],
            "unknown:openinference",
            Some("oi-1"),
        );
        classified(
            "",
            "task",
            &[
                ("traceloop.workflow.name", "w"),
                ("gen_ai.conversation.id", "conv-9"),
            ],
            &[],
            "unknown:other",
            Some("conv-9"),
        );
        classified(
            "",
            "chat gpt-5",
            &[
                ("gen_ai.operation.name", "chat"),
                ("gen_ai.conversation.id", ""),
            ],
            &[],
            "unknown:genai",
            None,
        );
    }

    #[test]
    fn non_ai_spans_are_untouched() {
        assert!(classify(
            "@opentelemetry/instrumentation-http",
            "POST /checkout",
            &[("http.route", "/checkout"), ("http.method", "POST")],
            &[("service.name", "checkout")],
        )
        .is_none());
        assert!(classify("", "SELECT users", &[("db.system", "postgres")], &[]).is_none());
    }

    fn attr_value(attrs: &[KeyValue], key: &str) -> Option<String> {
        attrs.iter().find(|kv| kv.key == key).map(|kv| {
            match kv.value.as_ref().and_then(|v| v.value.as_ref()) {
                Some(any_value::Value::StringValue(text)) => text.clone(),
                other => panic!("expected string value for {key}, got {other:?}"),
            }
        })
    }

    #[test]
    fn the_strip_preserves_the_keys_the_gateway_does_not_own() {
        let mut request = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource::default()),
                scope_spans: vec![ScopeSpans {
                    scope: Some(InstrumentationScope::default()),
                    spans: vec![Span {
                        name: "invoke_agent default".to_owned(),
                        attributes: attrs(&[
                            ("maple_ai.session.id", "org_1:tab-1"),
                            ("maple_ai.turn.id", "msg_1"),
                            ("maple_ai.input_messages_dropped", "2"),
                        ]),
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };

        stamp_trace_request(&mut request);

        let span = &request.resource_spans[0].scope_spans[0].spans[0];
        assert_eq!(
            attr_value(&span.attributes, VENDOR_ID_ATTR).as_deref(),
            Some("maple")
        );
        // Stripped and re-stamped verbatim - once, not twice.
        assert_eq!(
            span.attributes
                .iter()
                .filter(|kv| kv.key == SESSION_ID_ATTR)
                .count(),
            1
        );
        assert_eq!(
            attr_value(&span.attributes, SESSION_ID_ATTR).as_deref(),
            Some("org_1:tab-1")
        );
        // Emitter-owned: never stripped, never re-stamped.
        assert_eq!(
            attr_value(&span.attributes, "maple_ai.turn.id").as_deref(),
            Some("msg_1")
        );
        assert_eq!(
            attr_value(&span.attributes, "maple_ai.input_messages_dropped").as_deref(),
            Some("2")
        );
    }

    #[test]
    fn mcp_server_tool_calls_are_not_agent_work() {
        // The MCP conventions put `gen_ai.operation.name = execute_tool` on both
        // sides of a `tools/call`. The client is an agent using a tool; the
        // server is the tool, and must not become an `unknown:genai` session.
        let tool_call = |kind: SpanKind| Span {
            name: "tools/call run_sql".to_owned(),
            kind: kind as i32,
            attributes: attrs(&[
                ("mcp.method.name", "tools/call"),
                ("gen_ai.operation.name", "execute_tool"),
                ("gen_ai.tool.name", "run_sql"),
            ]),
            ..Default::default()
        };
        let mut request = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: attrs(&[("service.name", "mcp-server")]),
                    ..Default::default()
                }),
                scope_spans: vec![ScopeSpans {
                    spans: vec![tool_call(SpanKind::Server), tool_call(SpanKind::Client)],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };

        stamp_trace_request(&mut request);

        let spans = &request.resource_spans[0].scope_spans[0].spans;
        assert_eq!(attr_value(&spans[0].attributes, VENDOR_ID_ATTR), None);
        assert_eq!(
            attr_value(&spans[1].attributes, VENDOR_ID_ATTR).as_deref(),
            Some("unknown:genai")
        );
    }

    #[test]
    fn stamp_trace_request_stamps_ai_spans_and_skips_the_rest() {
        let mut request = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: Some(Resource {
                    attributes: attrs(&[("service.name", "agent-app")]),
                    ..Default::default()
                }),
                scope_spans: vec![
                    ScopeSpans {
                        scope: Some(InstrumentationScope {
                            name: "@mastra/otel-exporter".to_owned(),
                            ..Default::default()
                        }),
                        spans: vec![Span {
                            name: "agent.generate".to_owned(),
                            attributes: attrs(&[
                                ("gen_ai.conversation.id", "conv-42"),
                                // Customer-supplied stamps are stripped; the
                                // gateway owns this namespace.
                                ("maple_ai.vendor.id", "spoofed"),
                                ("maple_ai.session.id", "spoofed"),
                            ]),
                            ..Default::default()
                        }],
                        ..Default::default()
                    },
                    ScopeSpans {
                        scope: Some(InstrumentationScope {
                            name: "@opentelemetry/instrumentation-http".to_owned(),
                            ..Default::default()
                        }),
                        spans: vec![Span {
                            name: "POST /checkout".to_owned(),
                            attributes: attrs(&[("http.route", "/checkout")]),
                            ..Default::default()
                        }],
                        ..Default::default()
                    },
                ],
                ..Default::default()
            }],
        };

        stamp_trace_request(&mut request);

        let ai_span = &request.resource_spans[0].scope_spans[0].spans[0];
        assert_eq!(
            attr_value(&ai_span.attributes, VENDOR_ID_ATTR).as_deref(),
            Some("mastra")
        );
        assert_eq!(
            attr_value(&ai_span.attributes, VENDOR_VERSION_ATTR).as_deref(),
            Some("0")
        );
        assert_eq!(
            attr_value(&ai_span.attributes, SESSION_ID_ATTR).as_deref(),
            Some("conv-42")
        );
        assert_eq!(
            ai_span
                .attributes
                .iter()
                .filter(|kv| kv.key.starts_with(ATTR_NAMESPACE))
                .count(),
            // Vendor, version, session, and the llm-call marker.
            4,
            "spoofed stamps must be stripped, not duplicated"
        );

        let http_span = &request.resource_spans[0].scope_spans[1].spans[0];
        assert!(!http_span
            .attributes
            .iter()
            .any(|kv| kv.key.starts_with(ATTR_NAMESPACE)));
    }
}
