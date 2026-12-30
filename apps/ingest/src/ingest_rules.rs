//! Customer ingest rules: drop or redact telemetry before it is stored or billed.
//! The contract is `docs/ingest-rules.md`; the shared fixtures in
//! `packages/ingest-rules/fixtures/` hold this engine and the TS one to it.

use std::borrow::Cow;
use std::cell::Cell;
use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::hash::BuildHasher;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use hmac::{Hmac, Mac};
use opentelemetry_proto::tonic::collector::logs::v1::ExportLogsServiceRequest;
use opentelemetry_proto::tonic::collector::metrics::v1::ExportMetricsServiceRequest;
use opentelemetry_proto::tonic::collector::profiles::v1development::ExportProfilesServiceRequest;
use opentelemetry_proto::tonic::collector::trace::v1::ExportTraceServiceRequest;
use opentelemetry_proto::tonic::common::v1::{any_value, AnyValue, ArrayValue, KeyValue};
use opentelemetry_proto::tonic::logs::v1::LogRecord;
use opentelemetry_proto::tonic::metrics::v1::{
    metric, Exemplar, ExponentialHistogramDataPoint, HistogramDataPoint, NumberDataPoint,
    SummaryDataPoint,
};
use opentelemetry_proto::tonic::resource::v1::Resource;
use opentelemetry_proto::tonic::trace::v1::{span, Span};
use prost::Message;
use regex_automata::meta::{self, Regex};
use regex_automata::util::syntax;
use regex_automata::{Input, MatchKind};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use crate::ai_session;

mod parse;
pub use parse::{ParseSource, ParseStepSpec, TimestampFormat, PARSE_ERROR_KEY};

type HmacSha256 = Hmac<Sha256>;

/// Detectors and patterns read at most this many bytes of one string value.
const SCAN_BYTES: usize = 16 * 1024;
const REGEX_SIZE_LIMIT: usize = 1 << 20;
/// Compiled size of one org's rule regexes together. Past it the org's rules are refused, never
/// partly applied. The API's per-org cap (`regexBudgetPerOrg`) stays well inside it.
pub const ORG_REGEX_BYTES: usize = 16 << 20;
/// Bytes one payload's rule pass may scan with conditions, detectors and patterns, summed
/// over every rule and pass. A payload that needs more is refused, so one request cannot hold
/// the gateway for long whatever its rules.
pub const REQUEST_SCAN_BYTES: u64 = 1 << 30;
/// Wall time one payload's rule pass may take. Some regexes fall back to a slow engine on
/// non-ASCII text, so bytes alone do not bound the time.
pub const REQUEST_SCAN_TIME: Duration = Duration::from_secs(2);
const MASK: &str = "[REDACTED]";
/// Lists the attributes a **Remove** rule took off a span or log, so the record shows they were
/// there (Maple's redaction convention). Never on metrics: a point's attributes are its series.
pub const REDACTED_KEYS: &str = "maple.redacted.keys";

/// The stored rule's id (any string the caller uses to attribute stats).
pub type RuleId = String;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IngestSignal {
    Traces,
    Logs,
    Metrics,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConditionField {
    ServiceName,
    Name,
    Attribute,
    ResourceAttribute,
    Body,
    Severity,
    SpanKind,
    SpanStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConditionOp {
    Eq,
    Neq,
    In,
    NotIn,
    Prefix,
    Contains,
    Regex,
    Exists,
    NotExists,
    Lt,
    Gte,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConditionSpec {
    pub field: ConditionField,
    #[serde(default)]
    pub key: Option<String>,
    pub op: ConditionOp,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub values: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Detector {
    Email,
    CreditCard,
    Jwt,
    ApiToken,
    Ipv4,
    Ipv6,
    Phone,
    Iban,
}

impl Detector {
    fn mask(self) -> &'static str {
        match self {
            Self::Email => "[REDACTED:email]",
            Self::CreditCard => "[REDACTED:credit_card]",
            Self::Jwt => "[REDACTED:jwt]",
            Self::ApiToken => "[REDACTED:api_token]",
            Self::Ipv4 => "[REDACTED:ipv4]",
            Self::Ipv6 => "[REDACTED:ipv6]",
            Self::Phone => "[REDACTED:phone]",
            Self::Iban => "[REDACTED:iban]",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RedactScope {
    Attributes,
    Resource,
    Events,
    Body,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RedactMethod {
    Mask,
    Hash,
    Remove,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "_tag", rename_all = "snake_case")]
pub enum ActionSpec {
    Drop {
        #[serde(rename = "keepPercent")]
        keep_percent: u8,
    },
    Redact {
        keys: Vec<String>,
        detectors: Vec<Detector>,
        patterns: Vec<String>,
        scopes: Vec<RedactScope>,
        method: RedactMethod,
    },
    /// Runs after drops and redaction, which then also covers what it wrote; logs only.
    Parse { steps: Vec<ParseStepSpec> },
}

/// The evaluated part of a rule, as `packages/domain/src/ingest-rules.ts` encodes it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IngestRuleSpec {
    pub signals: Vec<IngestSignal>,
    pub conditions: Vec<ConditionSpec>,
    pub action: ActionSpec,
}

/// A rule that could not be compiled.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InvalidRule {
    pub id: RuleId,
    pub reason: String,
}

/// The org's rule regexes compile past `ORG_REGEX_BYTES` together. No partial rule set is
/// installed: the gateway refuses the org's payloads until its rules fit, which the API's save-time
/// check (`orgRegexBudgetProblem`, counting parse patterns too) keeps from happening.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RegexBudgetExceeded {
    /// Compiled bytes when compiling stopped.
    pub bytes: usize,
}

/// A payload needed more scanning than its budget allows. It is left partly redacted and must
/// not be stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScanBudgetExceeded;

/// What one payload's rule pass may still scan, and until when.
#[derive(Debug)]
struct ScanBudget {
    remaining: u64,
    deadline: Instant,
    /// Bytes charged since the clock was last read; it is read once per `SCAN_BYTES`.
    unclocked: usize,
    expired: bool,
}

impl ScanBudget {
    fn new(bytes: u64, time: Duration) -> Self {
        Self {
            remaining: bytes,
            deadline: Instant::now() + time,
            unclocked: 0,
            expired: false,
        }
    }

    fn spent(&self) -> bool {
        self.remaining == 0 || self.expired
    }

    /// Reads the clock now, for work that charges few bytes between `charge`'s own reads.
    fn check_clock(&mut self) {
        self.expired = self.expired || Instant::now() >= self.deadline;
    }

    fn charge(&mut self, bytes: usize) {
        self.remaining = self
            .remaining
            .saturating_sub(u64::try_from(bytes).unwrap_or(u64::MAX));
        self.unclocked = self.unclocked.saturating_add(bytes);
        if self.unclocked >= SCAN_BYTES {
            self.unclocked = 0;
            self.expired = Instant::now() >= self.deadline;
        }
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct RuleCounters {
    /// Records the rule's signals and conditions matched (dropped or not).
    pub matched: u64,
    /// Records this rule dropped (the first dropping rule in list order).
    pub dropped: u64,
    /// Protobuf-encoded bytes of those records.
    pub dropped_bytes: u64,
    /// Values replaced or removed, plus each detector or pattern match.
    pub redacted_values: u64,
    /// Logs a parse rule ran on where a step failed (`maple.parse.error` was set).
    pub parse_failed: u64,
}

impl RuleCounters {
    fn add(&mut self, other: &Self) {
        self.matched += other.matched;
        self.dropped += other.dropped;
        self.dropped_bytes += other.dropped_bytes;
        self.redacted_values += other.redacted_values;
        self.parse_failed += other.parse_failed;
    }
}

/// Counters indexed like `CompiledRules::rule_ids()`, plus totals.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct RuleStats {
    pub per_rule: Vec<RuleCounters>,
    pub total: RuleCounters,
    /// Net encoded bytes parse rules (and the redaction of the keys they wrote) changed kept logs
    /// by, plus the `maple.redacted.keys` notes on spans and logs and the `SampleRate` weight on
    /// sampled spans; metering takes it back out, so none of them ever moves the bill.
    pub parse_size_change: i64,
    /// Estimated heap the attributes parse rules wrote hold, plus the `SampleRate` weight on
    /// sampled spans; row admission reserves it on top of the decoded payload's.
    pub parse_heap_added: u64,
}

impl RuleStats {
    fn ensure(&mut self, len: usize) {
        if self.per_rule.len() < len {
            self.per_rule.resize(len, RuleCounters::default());
        }
    }

    fn refresh_total(&mut self) {
        let mut total = RuleCounters::default();
        for counters in &self.per_rule {
            total.add(counters);
        }
        self.total = total;
    }
}

const SIGNAL_TRACES: u8 = 1;
const SIGNAL_LOGS: u8 = 1 << 1;
const SIGNAL_METRICS: u8 = 1 << 2;
const ALL_SIGNALS: u8 = SIGNAL_TRACES | SIGNAL_LOGS | SIGNAL_METRICS;

const SCOPE_ATTRIBUTES: u8 = 1;
const SCOPE_RESOURCE: u8 = 1 << 1;
const SCOPE_EVENTS: u8 = 1 << 2;
const SCOPE_BODY: u8 = 1 << 3;

fn signal_bit(signal: IngestSignal) -> u8 {
    match signal {
        IngestSignal::Traces => SIGNAL_TRACES,
        IngestSignal::Logs => SIGNAL_LOGS,
        IngestSignal::Metrics => SIGNAL_METRICS,
    }
}

fn scope_bit(scope: RedactScope) -> u8 {
    match scope {
        RedactScope::Attributes => SCOPE_ATTRIBUTES,
        RedactScope::Resource => SCOPE_RESOURCE,
        RedactScope::Events => SCOPE_EVENTS,
        RedactScope::Body => SCOPE_BODY,
    }
}

#[derive(Debug)]
enum Operand {
    None,
    Text(String),
    List(Vec<String>),
    Pattern(Regex),
    Severity(i32),
}

#[derive(Debug)]
struct CompiledCondition {
    field: ConditionField,
    key: String,
    op: ConditionOp,
    operand: Operand,
}

/// A case-insensitive key glob: `*` matches any run of characters.
#[derive(Debug)]
struct KeyGlob {
    /// The lower-cased pattern, as `maple.redacted.keys` lists what it removed.
    pattern: String,
    /// The lower-cased pattern split on `*`; one segment means an exact key.
    segments: Vec<String>,
}

impl KeyGlob {
    fn new(pattern: &str) -> Self {
        let lower = pattern.to_lowercase();
        Self {
            segments: lower.split('*').map(str::to_owned).collect(),
            pattern: lower,
        }
    }

    fn matches(&self, key: &str) -> bool {
        let segments = &self.segments;
        let (Some(first), Some(last)) = (segments.first(), segments.last()) else {
            return false;
        };
        if segments.len() == 1 {
            return key == first;
        }
        if key.len() < first.len() + last.len()
            || !key.starts_with(first.as_str())
            || !key.ends_with(last.as_str())
        {
            return false;
        }
        let mut rest = &key[first.len()..key.len() - last.len()];
        for segment in &segments[1..segments.len() - 1] {
            if segment.is_empty() {
                continue;
            }
            match rest.find(segment.as_str()) {
                Some(at) => rest = &rest[at + segment.len()..],
                None => return false,
            }
        }
        true
    }
}

#[derive(Debug)]
struct Redaction {
    keys: Vec<KeyGlob>,
    detectors: Vec<Detector>,
    patterns: Vec<Regex>,
    scopes: u8,
    method: RedactMethod,
}

impl Redaction {
    /// The first of the rule's key globs the key matches.
    fn matching_glob(&self, key: &str) -> Option<&KeyGlob> {
        if self.keys.is_empty() {
            return None;
        }
        let lower = lowercase_key(key);
        self.keys.iter().find(|glob| glob.matches(&lower))
    }

    /// The first glob matching a key anywhere inside a value.
    fn matching_nested(&self, value: &AnyValue) -> Option<&KeyGlob> {
        match value.value.as_ref()? {
            any_value::Value::KvlistValue(list) => list.values.iter().find_map(|kv| {
                self.matching_glob(&kv.key)
                    .or_else(|| self.matching_nested(kv.value.as_ref()?))
            }),
            any_value::Value::ArrayValue(array) => {
                array.values.iter().find_map(|item| self.matching_nested(item))
            }
            _ => None,
        }
    }
}

#[derive(Debug)]
enum CompiledAction {
    Drop { keep_percent: u8 },
    Redact(Redaction),
    Parse(Vec<parse::CompiledStep>),
}

#[derive(Debug)]
struct CompiledRule {
    signals: u8,
    conditions: Vec<CompiledCondition>,
    action: CompiledAction,
}

impl CompiledRule {
    /// Heap bytes of the rule's compiled regexes.
    fn regex_bytes(&self) -> usize {
        let conditions = self.conditions.iter().filter_map(|condition| match &condition.operand {
            Operand::Pattern(regex) => Some(regex.memory_usage()),
            _ => None,
        });
        let patterns: &[Regex] = match &self.action {
            CompiledAction::Redact(redaction) => &redaction.patterns,
            CompiledAction::Drop { .. } | CompiledAction::Parse(_) => &[],
        };
        let steps: &[parse::CompiledStep] = match &self.action {
            CompiledAction::Parse(steps) => steps,
            _ => &[],
        };
        conditions
            .chain(patterns.iter().map(Regex::memory_usage))
            .chain(steps.iter().map(parse::CompiledStep::regex_bytes))
            .fold(0, usize::saturating_add)
    }
}

/// One org's rules, compiled once and applied to every request.
pub struct CompiledRules {
    ids: Vec<RuleId>,
    rules: Vec<CompiledRule>,
    /// Union of every rule's signal bits, so a signal no rule reads is skipped.
    signals: u8,
    /// Signals covered by a redact rule that failed to parse or compile; those signals fail closed.
    blocked_signals: u8,
    /// Some rule parses logs.
    parses: bool,
    hash_salt: String,
    /// One payload's pass budget; `REQUEST_SCAN_BYTES` and `REQUEST_SCAN_TIME` outside tests.
    scan_bytes: u64,
    scan_time: Duration,
    /// All parse rules' bytes per payload; `parse::PAYLOAD_SCAN_BYTES` outside tests.
    parse_payload_bytes: u64,
}

/// Hand-written so `hash_salt` is not one `{:?}` away from a log line.
impl std::fmt::Debug for CompiledRules {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CompiledRules")
            .field("ids", &self.ids)
            .field("rules", &self.rules)
            .field("signals", &self.signals)
            .field("blocked_signals", &self.blocked_signals)
            .field("parses", &self.parses)
            .field("hash_salt", &"[REDACTED]")
            .field("scan_bytes", &self.scan_bytes)
            .field("scan_time", &self.scan_time)
            .field("parse_payload_bytes", &self.parse_payload_bytes)
            .finish()
    }
}

impl Default for CompiledRules {
    fn default() -> Self {
        Self {
            ids: Vec::new(),
            rules: Vec::new(),
            signals: 0,
            blocked_signals: 0,
            parses: false,
            hash_salt: String::new(),
            scan_bytes: REQUEST_SCAN_BYTES,
            scan_time: REQUEST_SCAN_TIME,
            parse_payload_bytes: parse::PAYLOAD_SCAN_BYTES,
        }
    }
}

/// The `regex` crate's `RegexBuilder` configuration, on its engine directly. Rules never read
/// captures, which the one-pass DFA only serves; off even if a dependency enables it (up to
/// 1 MiB per regex).
fn build_regex(pattern: &str) -> Result<Regex, String> {
    meta::Builder::new()
        .configure(
            meta::Config::new()
                .match_kind(MatchKind::LeftmostFirst)
                .utf8_empty(true)
                .onepass(false)
                .nfa_size_limit(Some(REGEX_SIZE_LIMIT))
                .hybrid_cache_capacity(REGEX_SIZE_LIMIT),
        )
        .syntax(syntax::Config::new().utf8(true))
        .build(pattern)
        .map_err(|error| format!("invalid regex {pattern:?}: {error}"))
}

fn severity_level(name: &str) -> Option<i32> {
    match name {
        "trace" => Some(1),
        "debug" => Some(5),
        "info" => Some(9),
        "warn" => Some(13),
        "error" => Some(17),
        "fatal" => Some(21),
        _ => None,
    }
}

fn compile_condition(spec: ConditionSpec) -> Result<CompiledCondition, String> {
    let operand = match spec.op {
        ConditionOp::Exists | ConditionOp::NotExists => Operand::None,
        ConditionOp::In | ConditionOp::NotIn => Operand::List(
            spec.values
                .ok_or_else(|| format!("{:?} needs values", spec.op))?,
        ),
        ConditionOp::Lt | ConditionOp::Gte => {
            let name = spec.value.ok_or("severity needs a value")?;
            Operand::Severity(
                severity_level(&name).ok_or_else(|| format!("unknown severity {name:?}"))?,
            )
        }
        ConditionOp::Regex => {
            Operand::Pattern(build_regex(&spec.value.ok_or("regex needs a value")?)?)
        }
        ConditionOp::Eq | ConditionOp::Neq | ConditionOp::Prefix | ConditionOp::Contains => {
            Operand::Text(spec.value.ok_or_else(|| format!("{:?} needs a value", spec.op))?)
        }
    };
    Ok(CompiledCondition {
        field: spec.field,
        key: spec.key.unwrap_or_default(),
        op: spec.op,
        operand,
    })
}

fn compile_rule(spec: IngestRuleSpec) -> Result<CompiledRule, String> {
    let signals = spec.signals.iter().fold(0, |bits, s| bits | signal_bit(*s));
    let conditions = spec
        .conditions
        .into_iter()
        .map(compile_condition)
        .collect::<Result<Vec<_>, _>>()?;
    let action = match spec.action {
        ActionSpec::Drop { keep_percent } => CompiledAction::Drop {
            keep_percent: keep_percent.min(100),
        },
        ActionSpec::Redact {
            keys,
            detectors,
            patterns,
            scopes,
            method,
        } => CompiledAction::Redact(Redaction {
            keys: keys.iter().map(|key| KeyGlob::new(key)).collect(),
            detectors,
            patterns: patterns
                .iter()
                .map(|pattern| build_regex(pattern))
                .collect::<Result<Vec<_>, _>>()?,
            scopes: scopes.iter().fold(0, |bits, s| bits | scope_bit(*s)),
            method,
        }),
        ActionSpec::Parse { steps } => CompiledAction::Parse(parse::compile_steps(steps)?),
    };
    Ok(CompiledRule {
        signals,
        conditions,
        action,
    })
}

impl CompiledRules {
    /// Compiles rules in `position` order.
    ///
    /// Rules that fail to compile are reported in `Vec<InvalidRule>`. When a failing rule is a
    /// `redact` rule, its covered signals are marked blocked (`is_signal_blocked`) so only those
    /// signals fail closed instead of storing unredacted telemetry, while unaffected signals keep
    /// flowing. Regexes past `ORG_REGEX_BYTES` refuse the whole org with [`RegexBudgetExceeded`].
    pub fn compile(
        rules: Vec<(RuleId, IngestRuleSpec)>,
        hash_salt: String,
    ) -> Result<(Self, Vec<InvalidRule>), RegexBudgetExceeded> {
        let mut compiled = Self {
            hash_salt,
            ..Self::default()
        };
        let mut invalid = Vec::new();
        let mut regex_bytes = 0usize;
        for (id, spec) in rules {
            let is_redact = matches!(spec.action, ActionSpec::Redact { .. });
            let spec_signals = spec.signals.clone();
            match compile_rule(spec) {
                Ok(rule) => {
                    regex_bytes = regex_bytes.saturating_add(rule.regex_bytes());
                    if regex_bytes > ORG_REGEX_BYTES {
                        return Err(RegexBudgetExceeded { bytes: regex_bytes });
                    }
                    compiled.signals |= rule.signals;
                    compiled.parses |= matches!(rule.action, CompiledAction::Parse(_));
                    compiled.rules.push(rule);
                    compiled.ids.push(id);
                }
                Err(reason) => {
                    if is_redact {
                        compiled.block_signals(&spec_signals);
                    }
                    invalid.push(InvalidRule { id, reason });
                }
            }
        }
        Ok((compiled, invalid))
    }

    /// Replaces `REQUEST_SCAN_BYTES` and `REQUEST_SCAN_TIME` for these rules' passes.
    #[must_use]
    pub fn with_scan_budget(mut self, bytes: u64, time: Duration) -> Self {
        self.scan_bytes = bytes;
        self.scan_time = time;
        self
    }

    /// Replaces `parse::PAYLOAD_SCAN_BYTES`, so a test can spend the parse budget.
    #[cfg(test)]
    #[must_use]
    fn with_parse_budget(mut self, bytes: u64) -> Self {
        self.parse_payload_bytes = bytes;
        self
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    pub fn len(&self) -> usize {
        self.rules.len()
    }

    /// Ids of the compiled rules; `RuleStats::per_rule` uses the same indexes.
    pub fn rule_ids(&self) -> &[RuleId] {
        &self.ids
    }

    /// True when some rule redacts, whatever its signals: `redact_profiles` applies them all.
    pub fn redacts(&self) -> bool {
        self.rules
            .iter()
            .any(|rule| matches!(rule.action, CompiledAction::Redact(_)))
    }

    /// True when some rule reads this signal, so a caller can skip the payload otherwise.
    pub fn covers(&self, signal: IngestSignal) -> bool {
        self.reads(signal_bit(signal))
    }

    /// Marks `signals` as fail-closed (or every signal when `signals` is empty).
    pub fn block_signals(&mut self, signals: &[IngestSignal]) {
        if signals.is_empty() {
            self.blocked_signals = ALL_SIGNALS;
        } else {
            for signal in signals {
                self.blocked_signals |= signal_bit(*signal);
            }
        }
    }

    /// True when a broken redact rule covers `signal` and payloads on it must be refused.
    pub fn is_signal_blocked(&self, signal: IngestSignal) -> bool {
        self.blocked_signals & signal_bit(signal) != 0
    }

    /// True when any signal has a broken redact rule (profiles apply every redact rule).
    pub fn has_blocked_signals(&self) -> bool {
        self.blocked_signals != 0
    }

    fn reads(&self, signal: u8) -> bool {
        self.signals & signal != 0
    }
}

/// What a condition reads from one record, borrowed as received.
struct RecordView<'a> {
    resource: &'a [KeyValue],
    attributes: &'a [KeyValue],
    name: Option<&'a str>,
    body: Option<&'a AnyValue>,
    severity: Option<i32>,
    span_kind: Option<&'static str>,
    span_status: Option<&'static str>,
    trace_id: &'a [u8],
}

/// A value as a condition sees it.
enum Probe<'a> {
    Missing,
    /// Present, but bytes, an array or a kvlist: only `exists` matches it.
    Opaque,
    Text(Cow<'a, str>),
}

/// Rust's `{}` form: no exponent, `-0`, `inf`, `NaN` (the TS engine's `formatDouble` matches it).
fn format_double(value: f64) -> String {
    format!("{value}")
}

/// Printable UTF-8 text carried in a `BytesValue`, matching `telemetry::any_value_text`.
/// Binary payloads — invalid UTF-8 or any control character other than `\t`, `\n`, `\r` —
/// return `None`.
fn printable_utf8(bytes: &[u8]) -> Option<&str> {
    std::str::from_utf8(bytes)
        .ok()
        .filter(|text| !text.chars().any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r')))
}

/// Classifies `bytes` as printable UTF-8 while charging the scan to `budget`.
/// Returns `None` without scanning if `budget` is already spent.
fn printable_utf8_budgeted<'a>(bytes: &'a [u8], budget: &mut ScanBudget) -> Option<&'a str> {
    if budget.spent() {
        return None;
    }
    budget.charge(bytes.len());
    printable_utf8(bytes)
}

fn probe_value<'a>(value: Option<&'a AnyValue>, budget: &mut ScanBudget) -> Probe<'a> {
    match value.and_then(|v| v.value.as_ref()) {
        Some(any_value::Value::StringValue(text)) => Probe::Text(Cow::Borrowed(text.as_str())),
        Some(any_value::Value::IntValue(int)) => Probe::Text(Cow::Owned(int.to_string())),
        Some(any_value::Value::BoolValue(flag)) => {
            Probe::Text(Cow::Borrowed(if *flag { "true" } else { "false" }))
        }
        Some(any_value::Value::DoubleValue(double)) => Probe::Text(Cow::Owned(format_double(*double))),
        Some(any_value::Value::BytesValue(bytes)) => match printable_utf8_budgeted(bytes, budget) {
            Some(text) => Probe::Text(Cow::Borrowed(text)),
            None => Probe::Opaque,
        },
        _ => Probe::Opaque,
    }
}

/// Last-wins lookup, matching `telemetry::attr_map` when ClickHouse stores duplicate keys.
fn find_attribute<'a>(
    attributes: &'a [KeyValue],
    key: &str,
    budget: &mut ScanBudget,
) -> Probe<'a> {
    match attributes.iter().rev().find(|kv| kv.key == key) {
        Some(kv) => probe_value(kv.value.as_ref(), budget),
        None => Probe::Missing,
    }
}

/// The severity number a severity text names, case-insensitively and by prefix. The row encoder
/// stores it for a log that came with text and no number, so rules and queries read one value.
pub(crate) fn severity_from_text(text: &str) -> Option<i32> {
    let starts_with = |prefix: &str| {
        let head = text.as_bytes().get(..prefix.len());
        head.is_some_and(|head| head.eq_ignore_ascii_case(prefix.as_bytes()))
    };
    [
        ("trace", 1),
        ("debug", 5),
        ("info", 9),
        ("warn", 13),
        ("err", 17),
        ("fatal", 21),
        ("crit", 21),
        ("emerg", 21),
    ]
    .iter()
    .find(|(prefix, _)| starts_with(prefix))
    .map(|(_, level)| *level)
}

fn log_severity(record: &LogRecord) -> Option<i32> {
    if record.severity_number > 0 {
        Some(record.severity_number)
    } else {
        severity_from_text(&record.severity_text)
    }
}

fn span_kind_name(kind: i32) -> Option<&'static str> {
    match kind {
        0 => Some("unspecified"),
        1 => Some("internal"),
        2 => Some("server"),
        3 => Some("client"),
        4 => Some("producer"),
        5 => Some("consumer"),
        _ => None,
    }
}

fn span_status_name(span: &Span) -> Option<&'static str> {
    match span.status.as_ref().map_or(0, |status| status.code) {
        0 => Some("unset"),
        1 => Some("ok"),
        2 => Some("error"),
        _ => None,
    }
}

fn borrowed(text: Option<&str>) -> Probe<'_> {
    text.map_or(Probe::Missing, |t| Probe::Text(Cow::Borrowed(t)))
}

impl CompiledCondition {
    fn matches(&self, record: &RecordView<'_>, budget: &mut ScanBudget) -> bool {
        if matches!(self.op, ConditionOp::Exists | ConditionOp::NotExists) {
            let present = match self.field {
                ConditionField::ServiceName => true,
                ConditionField::Name => record.name.is_some(),
                ConditionField::Attribute => {
                    record.attributes.iter().any(|kv| kv.key == self.key)
                }
                ConditionField::ResourceAttribute => {
                    record.resource.iter().any(|kv| kv.key == self.key)
                }
                ConditionField::Body => {
                    record.body.as_ref().is_some_and(|body| body.value.is_some())
                }
                ConditionField::Severity => record.severity.is_some(),
                ConditionField::SpanKind => record.span_kind.is_some(),
                ConditionField::SpanStatus => record.span_status.is_some(),
            };
            return if self.op == ConditionOp::Exists {
                present
            } else {
                !present
            };
        }
        let probe = match self.field {
            ConditionField::ServiceName => {
                match find_attribute(record.resource, "service.name", budget) {
                    Probe::Missing => Probe::Text(Cow::Borrowed("")),
                    found => found,
                }
            }
            ConditionField::Name => borrowed(record.name),
            ConditionField::Attribute => find_attribute(record.attributes, &self.key, budget),
            ConditionField::ResourceAttribute => find_attribute(record.resource, &self.key, budget),
            ConditionField::Body => match record.body {
                Some(body) if body.value.is_some() => probe_value(Some(body), budget),
                _ => Probe::Missing,
            },
            ConditionField::Severity => return self.matches_severity(record.severity),
            ConditionField::SpanKind => borrowed(record.span_kind),
            ConditionField::SpanStatus => borrowed(record.span_status),
        };
        self.matches_probe(&probe, budget)
    }

    fn matches_severity(&self, severity: Option<i32>) -> bool {
        let (Some(severity), Operand::Severity(level)) = (severity, &self.operand) else {
            return false;
        };
        match self.op {
            ConditionOp::Lt => severity < *level,
            ConditionOp::Gte => severity >= *level,
            _ => false,
        }
    }

    fn matches_probe(&self, probe: &Probe<'_>, budget: &mut ScanBudget) -> bool {
        let text: &str = match probe {
            Probe::Missing => {
                return matches!(
                    self.op,
                    ConditionOp::Neq | ConditionOp::NotIn | ConditionOp::NotExists
                )
            }
            Probe::Opaque => return self.op == ConditionOp::Exists,
            Probe::Text(text) => text,
        };
        match (&self.operand, self.op) {
            (_, ConditionOp::Exists) => true,
            (Operand::Text(value), ConditionOp::Eq) => text == value.as_str(),
            (Operand::Text(value), ConditionOp::Neq) => text != value.as_str(),
            (Operand::Text(value), ConditionOp::Prefix) => text.starts_with(value.as_str()),
            (Operand::Text(value), ConditionOp::Contains) => text.contains(value.as_str()),
            (Operand::List(values), ConditionOp::In) => values.iter().any(|v| v == text),
            (Operand::List(values), ConditionOp::NotIn) => !values.iter().any(|v| v == text),
            (Operand::Pattern(pattern), ConditionOp::Regex) => {
                let window = &text[..floor_char_boundary(text, SCAN_BYTES)];
                if budget.spent() {
                    return false;
                }
                budget.charge(window.len());
                pattern.is_match(window)
            }
            _ => false,
        }
    }
}

impl CompiledRule {
    fn matches(&self, signal: u8, record: &RecordView<'_>, budget: &mut ScanBudget) -> bool {
        self.signals & signal != 0 && self.conditions.iter().all(|c| c.matches(record, budget))
    }
}

fn push_hex(out: &mut String, bytes: &[u8]) {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    for byte in bytes {
        out.push(char::from(DIGITS[usize::from(byte >> 4)]));
        out.push(char::from(DIGITS[usize::from(byte & 0x0f)]));
    }
}

thread_local! {
    static SAMPLE_STATE: Cell<u64> = Cell::new(RandomState::new().hash_one(0x9e37_79b9_u64));
}

/// splitmix64 over a randomly seeded per-thread state; sampling only, not crypto.
fn random_u64() -> u64 {
    SAMPLE_STATE.with(|state| {
        let next = state.get().wrapping_add(0x9e37_79b9_7f4a_7c15);
        state.set(next);
        let mut z = next;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    })
}

/// The record's sampling bucket in 0..100: stable per trace id, random without one.
fn sample_bucket(trace_id: &[u8]) -> u64 {
    if trace_id.is_empty() {
        return random_u64() % 100;
    }
    let mut hex = String::with_capacity(trace_id.len() * 2);
    push_hex(&mut hex, trace_id);
    let digest = Sha256::digest(hex.as_bytes());
    let mut head = [0u8; 8];
    head.copy_from_slice(&digest[..8]);
    u64::from_be_bytes(head) % 100
}

const EMAIL: &str =
    r"[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){0,8}\.[A-Za-z]{2,24}";
const CREDIT_CARD: &str = r"[0-9](?:[ -]?[0-9]){12,18}";
const JWT: &str = r"eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*";
const API_TOKEN: &str = r"(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|glpat-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{20,}|[Bb]earer [A-Za-z0-9._~+/=-]{8,}";
const IPV4: &str = r"(?:(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])";
const IPV6: &str = r"[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}";
const PHONE: &str =
    r"\+[0-9][0-9 ().-]{6,18}[0-9]|\(?[0-9]{3}\)?[ .-][0-9]{3}[ .-][0-9]{4}";
const IBAN: &str = r"[A-Z]{2}[0-9]{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?";

#[expect(
    clippy::expect_used,
    reason = "detector patterns are constants covered by the fixture tests"
)]
fn static_regex(pattern: &str) -> Regex {
    build_regex(pattern).expect("detector pattern compiles")
}

static EMAIL_RE: LazyLock<Regex> = LazyLock::new(|| static_regex(EMAIL));
static CREDIT_CARD_RE: LazyLock<Regex> = LazyLock::new(|| static_regex(CREDIT_CARD));
static JWT_RE: LazyLock<Regex> = LazyLock::new(|| static_regex(JWT));
static API_TOKEN_RE: LazyLock<Regex> = LazyLock::new(|| static_regex(API_TOKEN));
static IPV4_RE: LazyLock<Regex> = LazyLock::new(|| static_regex(IPV4));
static IPV6_RE: LazyLock<Regex> = LazyLock::new(|| static_regex(IPV6));
static PHONE_RE: LazyLock<Regex> = LazyLock::new(|| static_regex(PHONE));
static IBAN_RE: LazyLock<Regex> = LazyLock::new(|| static_regex(IBAN));

fn detector_regex(detector: Detector) -> &'static Regex {
    match detector {
        Detector::Email => &EMAIL_RE,
        Detector::CreditCard => &CREDIT_CARD_RE,
        Detector::Jwt => &JWT_RE,
        Detector::ApiToken => &API_TOKEN_RE,
        Detector::Ipv4 => &IPV4_RE,
        Detector::Ipv6 => &IPV6_RE,
        Detector::Phone => &PHONE_RE,
        Detector::Iban => &IBAN_RE,
    }
}

/// The characters right before and after the match are not ASCII letters or digits.
fn bounded(text: &[u8], start: usize, end: usize) -> bool {
    let before = start.checked_sub(1).and_then(|i| text.get(i));
    let after = text.get(end);
    !before.is_some_and(u8::is_ascii_alphanumeric) && !after.is_some_and(u8::is_ascii_alphanumeric)
}

fn digit_count(text: &str) -> usize {
    text.bytes().filter(u8::is_ascii_digit).count()
}

fn luhn(text: &str) -> bool {
    let mut sum = 0u32;
    for (index, byte) in text.bytes().rev().filter(u8::is_ascii_digit).enumerate() {
        let mut digit = u32::from(byte - b'0');
        if index % 2 == 1 {
            digit *= 2;
            if digit > 9 {
                digit -= 9;
            }
        }
        sum += digit;
    }
    sum % 10 == 0
}

fn iban_mod97(text: &str) -> bool {
    let compact: Vec<u8> = text.bytes().filter(|b| *b != b' ').collect();
    if compact.len() < 5 {
        return false;
    }
    let mut remainder = 0u32;
    for byte in compact[4..].iter().chain(&compact[..4]) {
        remainder = match byte {
            b'0'..=b'9' => (remainder * 10 + u32::from(byte - b'0')) % 97,
            b'A'..=b'Z' => (remainder * 100 + u32::from(byte - b'A') + 10) % 97,
            _ => return false,
        };
    }
    remainder == 1
}

fn ipv6_shape(candidate: &str) -> bool {
    let colons = candidate.bytes().filter(|b| *b == b':').count();
    let double = candidate.matches("::").count();
    let shape = (double == 1 && colons <= 7) || (colons == 7 && double == 0);
    shape && candidate.bytes().any(|b| b.is_ascii_hexdigit())
}

/// The post-check a detector candidate must pass to be redacted.
fn detector_accepts(detector: Detector, text: &str, start: usize, end: usize) -> bool {
    let bytes = text.as_bytes();
    let candidate = &text[start..end];
    match detector {
        Detector::Email | Detector::Jwt => true,
        Detector::CreditCard => {
            let digits = digit_count(candidate);
            bounded(bytes, start, end) && (13..=19).contains(&digits) && luhn(candidate)
        }
        Detector::ApiToken => bounded(bytes, start, end),
        Detector::Ipv4 => {
            let before_dot = start > 0 && bytes[start - 1] == b'.';
            let after_dot = bytes.get(end) == Some(&b'.')
                && bytes.get(end + 1).is_some_and(u8::is_ascii_digit);
            bounded(bytes, start, end) && !before_dot && !after_dot
        }
        Detector::Ipv6 => {
            let before_colon = start > 0 && bytes[start - 1] == b':';
            let after_colon = bytes.get(end) == Some(&b':');
            bounded(bytes, start, end) && !before_colon && !after_colon && ipv6_shape(candidate)
        }
        Detector::Phone => {
            bounded(bytes, start, end) && (10..=15).contains(&digit_count(candidate))
        }
        Detector::Iban => bounded(bytes, start, end) && iban_mod97(candidate),
    }
}

fn hash_text(salt: &[u8], text: &str) -> String {
    let mut mac = new_mac(salt);
    mac.update(text.as_bytes());
    let digest = mac.finalize().into_bytes();
    let mut out = String::with_capacity(21);
    out.push_str("hash:");
    push_hex(&mut out, &digest[..8]);
    out
}

#[expect(
    clippy::expect_used,
    reason = "HMAC accepts keys of any length, so `new_from_slice` cannot fail here"
)]
fn new_mac(salt: &[u8]) -> HmacSha256 {
    HmacSha256::new_from_slice(salt).expect("hmac accepts any key length")
}

fn floor_char_boundary(text: &str, max: usize) -> usize {
    if max >= text.len() {
        return text.len();
    }
    let mut cut = max;
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    cut
}

/// The gateway's own routing and billing stamps; dotted keys like `maple_ai.*` carry customer text.
fn is_protected_key(key: &str) -> bool {
    key == "service.name"
        || key == "org_id"
        || key.strip_prefix("maple_").is_some_and(|rest| {
            !rest.is_empty()
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
        })
}

fn string_value(text: String) -> Option<AnyValue> {
    Some(AnyValue {
        value: Some(any_value::Value::StringValue(text)),
    })
}

/// The encoded size of a record's attributes field, as it sits in the record.
fn attributes_len(attributes: &[KeyValue]) -> i64 {
    i64::try_from(prost::encoding::message::encoded_len_repeated(1, attributes)).unwrap_or(i64::MAX)
}

/// Adds `removed` to the record's `maple.redacted.keys`, always a string array: the keys an array
/// already lists (or a comma-separated string), then the new ones sorted, each once.
fn note_removed_keys(attributes: &mut Vec<KeyValue>, removed: Vec<String>) {
    let existing = attributes.iter().position(|kv| kv.key == REDACTED_KEYS);
    let mut keys: Vec<String> = match existing.and_then(|at| attributes[at].value.as_ref()?.value.as_ref()) {
        Some(any_value::Value::ArrayValue(array)) => array
            .values
            .iter()
            .filter_map(|item| match item.value.as_ref() {
                Some(any_value::Value::StringValue(key)) => Some(key.clone()),
                _ => None,
            })
            .collect(),
        Some(any_value::Value::StringValue(list)) => list
            .split(',')
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .map(str::to_owned)
            .collect(),
        _ => Vec::new(),
    };
    // Each key once, the sender's own repeats included, as the TS engine's `Arr.dedupe` does. A set,
    // not a scan: the sender picks how many attributes a record has.
    let mut seen = std::collections::HashSet::with_capacity(keys.len() + removed.len());
    let keys: Vec<String> = keys
        .drain(..)
        .chain(removed)
        .filter(|key| seen.insert(key.clone()))
        .collect();
    let value = Some(AnyValue {
        value: Some(any_value::Value::ArrayValue(ArrayValue {
            values: keys.into_iter().filter_map(string_value).collect(),
        })),
    });
    match existing {
        Some(at) => attributes[at].value = value,
        None => attributes.push(KeyValue {
            key: REDACTED_KEYS.to_owned(),
            value,
            ..Default::default()
        }),
    }
}

fn lowercase_key(key: &str) -> Cow<'_, str> {
    if key.is_ascii() && !key.bytes().any(|b| b.is_ascii_uppercase()) {
        Cow::Borrowed(key)
    } else {
        Cow::Owned(key.to_lowercase())
    }
}

/// What a rule changed under one key.
#[derive(Default)]
struct Found {
    count: u64,
    /// The text of each detector and pattern match; a hit on a key has none.
    texts: Vec<String>,
    /// The key itself was hit, so nothing of its value is left.
    whole: bool,
}

/// Past this many matches with no equal in the copy, the copy is masked rather than searched.
const MAX_WIDER_MATCHES: usize = 16;

/// Past this many different matches, the copy is masked rather than searched for each.
const MAX_SEARCHED_TEXTS: usize = 256;

/// The text as a JSON string holds it.
fn json_escaped(text: &str) -> String {
    let quoted = serde_json::Value::from(text).to_string();
    quoted[1..quoted.len() - 1].to_owned()
}

/// Whether a scanned copy can still hold one of the `texts` its source lost: a match can have hit
/// the copy's own wrapper instead.
fn may_hold(copy: &KeyValue, texts: &[String]) -> bool {
    let value = copy.value.as_ref().and_then(|value| value.value.as_ref());
    let Some(any_value::Value::StringValue(copy)) = value else {
        return true;
    };
    let texts: std::collections::HashSet<&str> = texts.iter().map(String::as_str).collect();
    texts.len() > MAX_SEARCHED_TEXTS
        || texts
            .into_iter()
            .any(|text| copy.contains(text) || copy.contains(json_escaped(text).as_str()))
}

/// Whether `matched`, what a rule matched in a copy, holds each text it `found` in the source: one
/// match each, equal to it or around it, as written or escaped for JSON.
fn covers(found: &[String], matched: &[String]) -> bool {
    let mut left: HashMap<&str, usize> = HashMap::new();
    for text in matched {
        *left.entry(text.as_str()).or_default() += 1;
    }
    let mut wider = Vec::new();
    for text in found {
        let escaped = json_escaped(text);
        let equal = [text.as_str(), escaped.as_str()]
            .into_iter()
            .find(|text| left.get(*text).is_some_and(|count| *count > 0));
        match equal.and_then(|text| left.get_mut(text)) {
            Some(count) => *count -= 1,
            None => wider.push((text, escaped)),
        }
    }
    wider.len() <= MAX_WIDER_MATCHES
        && wider.iter().all(|(text, escaped)| {
            let holder = left.iter_mut().find(|(held, count)| {
                **count > 0 && (held.contains(text.as_str()) || held.contains(escaped.as_str()))
            });
            match holder {
                Some((_, count)) => {
                    *count -= 1;
                    true
                }
                None => false,
            }
        })
}

/// One redact rule applied to the values of one record.
struct Redactor<'a> {
    redaction: &'a Redaction,
    /// The span's own keys that copy a value under a key the rule names, with that key's glob.
    copies: Vec<(&'static str, &'a KeyGlob)>,
    /// What the rule changed under each attribute key, noted while `counts_hits`.
    hits: Vec<(String, Found)>,
    /// Attribute keys whose text runs past the scanned bytes, noted while `counts_hits`.
    cut: Vec<String>,
    /// The matches since this was last taken, noted while `counts_hits`.
    texts: Vec<String>,
    counts_hits: bool,
    salt: &'a [u8],
    /// The payload's; once spent, no more text is scanned.
    budget: &'a mut ScanBudget,
    /// Values replaced or removed plus detector and pattern matches.
    count: u64,
}

impl<'a> Redactor<'a> {
    fn scans_text(&self) -> bool {
        !self.redaction.detectors.is_empty() || !self.redaction.patterns.is_empty()
    }

    fn key_matches(&self, key: &str) -> bool {
        self.matching_glob(key).is_some()
    }

    /// The first of the rule's key globs the key matches.
    fn matching_glob(&self, key: &str) -> Option<&'a KeyGlob> {
        self.redaction.matching_glob(key)
    }

    fn copy_glob(&self, key: &str) -> Option<&'a KeyGlob> {
        self.copies.iter().find(|(copy, _)| *copy == key).map(|(_, glob)| *glob)
    }

    fn replacement(&self, label: &'static str, matched: &str) -> Cow<'static, str> {
        match self.redaction.method {
            RedactMethod::Hash => Cow::Owned(hash_text(self.salt, matched)),
            RedactMethod::Mask | RedactMethod::Remove => Cow::Borrowed(label),
        }
    }

    /// Redacts a record's, resource's, event's or exemplar's attributes in place.
    fn redact_attributes(&mut self, attributes: &mut Vec<KeyValue>) {
        attributes.retain_mut(|kv| self.redact_entry(kv, true, false));
    }

    /// `redact_entry` on a record's own attribute, noting what it changed.
    fn redact_own(&mut self, kv: &mut KeyValue) -> bool {
        self.note_hits(kv, true)
    }

    /// `redact_own` for a rule whose scopes leave the attribute's own key out.
    fn scan_own(&mut self, kv: &mut KeyValue) {
        self.note_hits(kv, false);
    }

    fn note_hits(&mut self, kv: &mut KeyValue, by_key: bool) -> bool {
        let before = self.count;
        self.texts.clear();
        let text = kv.value.as_ref().and_then(|value| value.value.as_ref());
        let is_cut =
            matches!(text, Some(any_value::Value::StringValue(text)) if text.len() > SCAN_BYTES);
        if self.counts_hits && is_cut {
            self.cut.push(kv.key.clone());
        }
        let keep = if by_key {
            self.redact_entry(kv, true, true)
        } else {
            if let Some(value) = kv.value.as_mut() {
                self.redact_value(value);
            }
            true
        };
        if self.counts_hits && self.count > before {
            let found = Found {
                count: self.count - before,
                texts: std::mem::take(&mut self.texts),
                whole: by_key && (self.key_matches(&kv.key) || self.copy_glob(&kv.key).is_some()),
            };
            self.hits.push((kv.key.clone(), found));
        }
        keep
    }

    /// What the rule changed under any of the `keys`.
    fn found_under(&self, keys: &[&str]) -> Found {
        let mut all = Found::default();
        for (_, found) in self.hits.iter().filter(|(hit, _)| keys.contains(&hit.as_str())) {
            all.count += found.count;
            all.texts.extend_from_slice(&found.texts);
            all.whole |= found.whole;
        }
        all
    }

    /// Masks a copy whole unless its own scan took out every text `found` in its source and reached
    /// its end: what is left can be split by an escape, wrapped past an anchor or cut off.
    fn mask_missed(&mut self, attributes: &mut [KeyValue], copy: &str, found: &Found) {
        if self.copy_glob(copy).is_some() || found.count == 0 {
            return;
        }
        let own = self.found_under(&[copy]);
        // A hit without a text was on a key, whose value the copy's matches say nothing about.
        let has_texts = u64::try_from(found.texts.len()).is_ok_and(|texts| texts == found.count);
        let is_cut = self.cut.iter().any(|key| key == copy);
        let is_clean = has_texts
            && !is_cut
            && covers(&found.texts, &own.texts)
            && !attributes.iter().any(|kv| kv.key == copy && may_hold(kv, &found.texts));
        if own.whole || is_clean {
            return;
        }
        for kv in attributes.iter_mut().filter(|kv| kv.key == copy) {
            self.count += 1;
            kv.value = string_value(MASK.to_owned());
        }
    }

    /// As `redact_attributes`, adding to `removed` (sorted and deduped later) the rule's pattern that
    /// removed each attribute, never the key itself: a key name the sender wrote can be private
    /// (`user.a@b.co`), while the pattern is text the customer wrote in the rule.
    fn redact_attributes_noting(&mut self, attributes: &mut Vec<KeyValue>, removed: &mut Vec<String>) {
        attributes.retain_mut(|kv| self.redact_own_noting(kv, removed));
    }

    fn redact_own_noting(&mut self, kv: &mut KeyValue, removed: &mut Vec<String>) -> bool {
        let pattern = self
            .matching_glob(&kv.key)
            .or_else(|| self.copy_glob(&kv.key))
            .map(|glob| glob.pattern.clone());
        let keep = self.redact_own(kv);
        if let (false, Some(pattern)) = (keep, pattern) {
            removed.push(pattern);
        }
        keep
    }

    /// Returns false when the entry is to be removed. Protected keys only route and bill at the
    /// top level; inside a kvlist they are customer data.
    /// `keeps_note`: a span or log record's own attributes, where the gateway writes the note.
    fn redact_entry(&mut self, kv: &mut KeyValue, top_level: bool, keeps_note: bool) -> bool {
        if top_level && is_protected_key(&kv.key) {
            return true;
        }
        // `maple.redacted.keys` is Maple's note: no key rule removes or replaces it (that would undo
        // it on a second pass), but detectors and patterns still scan what a sender put in it.
        let is_note = top_level && keeps_note && kv.key == REDACTED_KEYS;
        let copied = top_level && self.copy_glob(&kv.key).is_some();
        if !is_note && (copied || self.key_matches(&kv.key)) {
            self.count += 1;
            // One mask on every span would join all sessions into one: without the stamp each
            // trace is its own.
            if copied
                && self.redaction.method == RedactMethod::Mask
                && kv.key == ai_session::SESSION_ID_ATTR
                && !self.key_matches(&kv.key)
            {
                return false;
            }
            match self.redaction.method {
                RedactMethod::Remove => return false,
                RedactMethod::Mask => kv.value = string_value(MASK.to_owned()),
                RedactMethod::Hash => {
                    let hashed = match kv.value.as_ref().and_then(|v| v.value.as_ref()) {
                        Some(any_value::Value::StringValue(text)) => hash_text(self.salt, text),
                        _ => MASK.to_owned(),
                    };
                    kv.value = string_value(hashed);
                }
            }
            return true;
        }
        if let Some(value) = kv.value.as_mut() {
            self.redact_value(value);
        }
        true
    }

    /// Searches a value recursively; only kvlist entries have keys.
    fn redact_value(&mut self, value: &mut AnyValue) {
        match value.value.as_mut() {
            Some(any_value::Value::StringValue(text)) => self.scan_string(text),
            Some(any_value::Value::BytesValue(bytes)) => {
                if !self.scans_text() || bytes.is_empty() {
                    return;
                }
                let Some(full_text) = printable_utf8_budgeted(bytes, self.budget) else {
                    return;
                };
                let cut = floor_char_boundary(full_text, SCAN_BYTES);
                if let Some(rewritten) = self.scan_head(&full_text[..cut]) {
                    bytes.splice(..cut, rewritten.into_bytes());
                }
            }
            Some(any_value::Value::ArrayValue(array)) => {
                for item in &mut array.values {
                    self.redact_value(item);
                }
            }
            Some(any_value::Value::KvlistValue(list)) => {
                list.values.retain_mut(|kv| self.redact_entry(kv, false, false));
            }
            _ => {}
        }
    }

    /// Runs detectors then patterns over the first `SCAN_BYTES` of the string.
    fn scan_string(&mut self, text: &mut String) {
        if !self.scans_text() {
            return;
        }
        let cut = floor_char_boundary(text, SCAN_BYTES);
        if let Some(mut head) = self.scan_head(&text[..cut]) {
            head.push_str(&text[cut..]);
            *text = head;
        }
    }

    /// Runs detectors then patterns over a bounded UTF-8 prefix (`head.len() <= SCAN_BYTES`).
    /// Returns `Some(rewritten)` only when at least one match modified `head`.
    fn scan_head(&mut self, slice: &str) -> Option<String> {
        let redaction = self.redaction;
        let mut head: Cow<'_, str> = Cow::Borrowed(slice);
        // A mask is a fresh boundary, so it can complete a match an earlier pass rejected:
        // masking repeats until a pass finds nothing. Masks never match a detector; a hash
        // can, so hashing runs once.
        loop {
            let mut found = false;
            for detector in &redaction.detectors {
                if let Some(next) = self.replace_detector(*detector, &head) {
                    head = Cow::Owned(next);
                    found = true;
                }
            }
            if !found || matches!(redaction.method, RedactMethod::Hash) {
                break;
            }
        }
        for pattern in &redaction.patterns {
            if let Some(next) = self.replace_pattern(pattern, &head) {
                head = Cow::Owned(next);
            }
        }
        match head {
            Cow::Owned(head) => Some(head),
            Cow::Borrowed(_) => None,
        }
    }

    fn note_match(&mut self, text: &str) {
        self.count += 1;
        if self.counts_hits {
            self.texts.push(text.to_owned());
        }
    }

    /// Replaces accepted detector candidates; a rejected one resumes the search one byte later.
    fn replace_detector(&mut self, detector: Detector, text: &str) -> Option<String> {
        let regex = detector_regex(detector);
        let mut out: Option<String> = None;
        let mut copied = 0;
        let mut position = 0;
        // A rejected candidate rescans from one byte later, so each search is charged.
        while position <= text.len() && !self.budget.spent() {
            let Some(found) = regex.find(Input::new(text).span(position..text.len())) else {
                self.budget.charge(text.len() - position);
                break;
            };
            let (start, end) = (found.start(), found.end());
            self.budget.charge(end - position);
            if start < end && detector_accepts(detector, text, start, end) {
                let buffer = out.get_or_insert_with(|| String::with_capacity(text.len()));
                buffer.push_str(&text[copied..start]);
                buffer.push_str(&self.replacement(detector.mask(), &text[start..end]));
                self.note_match(&text[start..end]);
                copied = end;
                position = end;
            } else {
                position = start + 1;
                while position < text.len() && !text.is_char_boundary(position) {
                    position += 1;
                }
            }
        }
        out.map(|mut buffer| {
            buffer.push_str(&text[copied..]);
            buffer
        })
    }

    /// Plain leftmost-first, non-overlapping replacement; empty matches are ignored.
    fn replace_pattern(&mut self, pattern: &Regex, text: &str) -> Option<String> {
        if self.budget.spent() {
            return None;
        }
        // Searches that read ahead past their match (`a(?:.*Z)?`) cost more than the bytes; the
        // deadline bounds them.
        self.budget.charge(text.len());
        let mut out: Option<String> = None;
        let mut copied = 0;
        for found in pattern.find_iter(text) {
            if found.start() == found.end() {
                continue;
            }
            let buffer = out.get_or_insert_with(|| String::with_capacity(text.len()));
            buffer.push_str(&text[copied..found.start()]);
            buffer.push_str(&self.replacement(MASK, &text[found.range()]));
            self.note_match(&text[found.range()]);
            copied = found.end();
        }
        out.map(|mut buffer| {
            buffer.push_str(&text[copied..]);
            buffer
        })
    }
}

/// The parts of a surviving record redact rules may change.
struct RecordTargets<'a> {
    attributes: &'a mut Vec<KeyValue>,
    events: &'a mut [span::Event],
    /// Span links; their `attributes` fall under the `attributes` scope.
    links: &'a mut [span::Link],
    /// Metric exemplars; their `filtered_attributes` fall under the `attributes` scope.
    exemplars: &'a mut [Exemplar],
    body: Option<&'a mut AnyValue>,
    /// Span status message, scanned under the `attributes` scope.
    status_message: Option<&'a mut String>,
    /// Spans and logs list the attributes a rule removes in `maple.redacted.keys`.
    notes_removed: bool,
}

/// What the rules decided for one record.
struct Verdict {
    keep: bool,
    /// Whether any redact rule matched.
    redact: bool,
    /// The lowest `keepPercent` of the drop rules that matched and kept it; 100 when none sampled.
    kept_percent: u8,
}

/// The span's last `SampleRate`: the last one wins, as it does when the row's attribute map is built.
fn sample_rate_at(span: &Span) -> Option<usize> {
    span.attributes
        .iter()
        .rposition(|kv| kv.key == crate::telemetry::SAMPLE_RATE_ATTR)
}

/// The `SampleRate` text a span carries, as the row would store it.
fn carried_sample_rate(span: &Span) -> Option<String> {
    let value = span.attributes[sample_rate_at(span)?].value.as_ref()?;
    Some(crate::telemetry::any_value_string(value))
}

/// A span with its length prefix, as it sits in the payload.
fn framed_span_len(span: &Span) -> i64 {
    let len = span.encoded_len();
    i64::try_from(len + prost::length_delimiter_len(len)).unwrap_or(i64::MAX)
}

/// Multiplies a sampling rule's 100/`kept_percent` into the weight the span `carried` before
/// redaction, so the counts the warehouse sums still cover the spans the rule dropped. Returns
/// the encoded bytes the weight added and the heap it holds.
fn weigh_sampled_span(span: &mut Span, kept_percent: u8, carried: Option<&str>) -> (i64, u64) {
    let before = framed_span_len(span);
    let factor = 100.0 / f64::from(kept_percent.max(1));
    let weight = crate::telemetry::scaled_sample_rate(carried, &span.trace_state, factor);
    let heap = match sample_rate_at(span) {
        // Counted whole though it replaces the sender's text: a few bytes over is harmless.
        Some(at) => {
            let heap = u64::try_from(weight.len()).unwrap_or(u64::MAX);
            span.attributes[at].value = string_value(weight);
            heap
        }
        None => {
            let written = KeyValue {
                key: crate::telemetry::SAMPLE_RATE_ATTR.to_owned(),
                value: string_value(weight),
                ..Default::default()
            };
            let heap = parse::attribute_heap(&written);
            span.attributes.push(written);
            heap
        }
    };
    (framed_span_len(span) - before, heap)
}

/// One `apply_*` call: scratch space reused across records plus the stats sink.
struct Pass<'a> {
    rules: &'a CompiledRules,
    signal: u8,
    stats: &'a mut RuleStats,
    /// Rules the current record matched, as received.
    matched: Vec<bool>,
    /// Resource-scoped redact rules a surviving record of the current resource matched.
    resource_hits: Vec<bool>,
    /// Scope-attribute redact rules a surviving record of the current scope matched.
    scope_hits: Vec<bool>,
    budget: ScanBudget,
    /// Per parse rule, started on first use; past it the rule stops parsing this payload.
    parse_budgets: Vec<Option<ScanBudget>>,
    /// What all parse rules may spend on this payload together.
    parse_total: Option<ScanBudget>,
    /// Attribute keys the current record's parse rules wrote.
    written_keys: Vec<String>,
    /// Encoded bytes the sampling weights added inside the current scope, then resource.
    scope_weight: i64,
    resource_weight: i64,
    /// By `tool_use_id`, the failed execution spans a redact rule matched: the error is copied
    /// onto the call's span, which the rule itself may not match.
    failures: HashMap<String, FailedExecution>,
}

/// What rules may redact of a failed execution span, as received.
struct FailedExecution {
    rules: Vec<usize>,
    attributes: Vec<KeyValue>,
    /// By rule, what it finds in each `FAILURE_COPIES` source: scanned once, however many calls
    /// share the id.
    found: HashMap<usize, Vec<Found>>,
}

/// The bytes `added` inside a container of `len` encoded bytes put on its own length prefix.
/// Signed like `added`: a weight shorter than the text it replaced can take a prefix byte away.
fn prefix_growth(len: usize, added: i64) -> i64 {
    let without = usize::try_from(i64::try_from(len).unwrap_or(i64::MAX) - added).unwrap_or(0);
    let width = |len: usize| i64::try_from(prost::length_delimiter_len(len)).unwrap_or(0);
    width(len) - width(without)
}

fn span_view<'a>(resource: &'a [KeyValue], span: &'a Span) -> RecordView<'a> {
    RecordView {
        resource,
        attributes: &span.attributes,
        name: Some(&span.name),
        body: None,
        severity: None,
        span_kind: span_kind_name(span.kind),
        span_status: span_status_name(span),
        trace_id: &span.trace_id,
    }
}

impl<'a> Pass<'a> {
    fn new(rules: &'a CompiledRules, signal: u8, stats: &'a mut RuleStats) -> Self {
        stats.ensure(rules.len());
        Self {
            rules,
            signal,
            stats,
            matched: vec![false; rules.len()],
            resource_hits: vec![false; rules.len()],
            scope_hits: vec![false; rules.len()],
            budget: ScanBudget::new(rules.scan_bytes, rules.scan_time),
            parse_budgets: Vec::new(),
            parse_total: None,
            written_keys: Vec::new(),
            scope_weight: 0,
            resource_weight: 0,
            failures: HashMap::new(),
        }
    }

    /// Notes a failed execution span's matched redact rules, before any span is changed.
    fn note_failure(&mut self, resource: &[KeyValue], span: &Span) {
        let Some(id) = ai_session::failed_execution_id(span) else {
            return;
        };
        let view = span_view(resource, span);
        let mut matched = Vec::new();
        for (index, rule) in self.rules.rules.iter().enumerate() {
            let redacts = matches!(&rule.action, CompiledAction::Redact(redaction)
                if redaction.scopes & SCOPE_ATTRIBUTES != 0);
            if redacts && rule.matches(self.signal, &view, &mut self.budget) {
                matched.push(index);
            }
        }
        if matched.is_empty() {
            return;
        }
        let copied = |kv: &&KeyValue| {
            ai_session::FAILURE_COPIES.iter().any(|(_, source)| *source == kv.key)
        };
        let attributes: Vec<KeyValue> = span.attributes.iter().filter(copied).cloned().collect();
        // Two runs under one id: either may be the one that was copied, so both count.
        let failure = self.failures.entry(id).or_insert_with(|| FailedExecution {
            rules: Vec::new(),
            attributes: Vec::new(),
            found: HashMap::new(),
        });
        failure.rules.extend(matched);
        failure.rules.sort_unstable();
        failure.rules.dedup();
        failure.attributes.extend(attributes);
    }

    /// Applies the rules a call's failed execution span matched to the error copied from it.
    fn redact_failure_copies(&mut self, id: &str, attributes: &mut Vec<KeyValue>) {
        let rules = self.rules;
        let Some(failure) = self.failures.get_mut(id) else {
            return;
        };
        let mut removed = Vec::new();
        for &index in &failure.rules {
            let CompiledAction::Redact(redaction) = &rules.rules[index].action else {
                continue;
            };
            let mut redactor = Redactor {
                redaction,
                copies: ai_session::FAILURE_COPIES
                    .iter()
                    .filter_map(|(copy, source)| Some((*copy, redaction.matching_glob(source)?)))
                    .collect(),
                hits: Vec::new(),
                cut: Vec::new(),
                texts: Vec::new(),
                counts_hits: true,
                salt: rules.hash_salt.as_bytes(),
                budget: &mut self.budget,
                count: 0,
            };
            // What the rule finds in the sources, to compare with what it finds in the copies.
            let found = failure.found.entry(index).or_insert_with(|| {
                let mut sources = failure.attributes.clone();
                sources.retain_mut(|kv| redactor.redact_own(kv));
                let found = ai_session::FAILURE_COPIES
                    .iter()
                    .map(|(_, source)| redactor.found_under(&[*source]))
                    .collect();
                redactor.hits.clear();
                redactor.cut.clear();
                redactor.count = 0;
                found
            });
            attributes.retain_mut(|kv| {
                !ai_session::FAILURE_COPIES.iter().any(|(copy, _)| *copy == kv.key)
                    || redactor.redact_own_noting(kv, &mut removed)
            });
            for ((copy, _), found) in ai_session::FAILURE_COPIES.iter().zip(found.iter()) {
                redactor.mask_missed(attributes, copy, found);
            }
            self.stats.per_rule[index].redacted_values += redactor.count;
        }
        self.note_removed(attributes, removed);
    }

    /// Lists the patterns that `removed` a record's attributes in its `maple.redacted.keys`.
    fn note_removed(&mut self, attributes: &mut Vec<KeyValue>, mut removed: Vec<String>) {
        if removed.is_empty() {
            return;
        }
        // Sorted, so the list never depends on the order attributes arrive in.
        removed.sort_unstable();
        removed.dedup();
        let before = attributes_len(attributes);
        note_removed_keys(attributes, removed);
        // The note is Maple's, not the sender's: metering takes its bytes back out.
        let added = attributes_len(attributes) - before;
        self.stats.parse_size_change = self.stats.parse_size_change.saturating_add(added);
    }

    /// Takes the weights' share of a kept scope's length prefix back out of the bill, like the
    /// weights themselves. `len` is only walked when a span of the scope was weighed.
    fn settle_scope_weight(&mut self, len: impl FnOnce() -> usize) {
        let added = std::mem::take(&mut self.scope_weight);
        if added != 0 {
            let grown = prefix_growth(len(), added);
            self.stats.parse_size_change = self.stats.parse_size_change.saturating_add(grown);
            self.resource_weight += added + grown;
        }
    }

    /// The same for the resource the scopes sit in.
    fn settle_resource_weight(&mut self, len: impl FnOnce() -> usize) {
        let added = std::mem::take(&mut self.resource_weight);
        if added != 0 {
            let grown = prefix_growth(len(), added);
            self.stats.parse_size_change = self.stats.parse_size_change.saturating_add(grown);
        }
    }

    /// Runs the parse rules in order on a kept log, each matched against the log as the
    /// previous ones left it. A rule or payload past its parse budget records a failure.
    fn parse_record(&mut self, resource: &[KeyValue], record: &mut LogRecord) {
        self.written_keys.clear();
        let rules = self.rules;
        if !rules.parses {
            return;
        }

        for (index, rule) in rules.rules.iter().enumerate() {
            let CompiledAction::Parse(steps) = &rule.action else {
                continue;
            };
            let view = RecordView {
                resource,
                attributes: &record.attributes,
                name: None,
                body: record.body.as_ref(),
                severity: log_severity(record),
                span_kind: None,
                span_status: None,
                trace_id: &record.trace_id,
            };
            if self.parse_budgets.len() < rules.len() {
                self.parse_budgets.resize_with(rules.len(), || None);
            }
            let total = self
                .parse_total
                .get_or_insert_with(|| ScanBudget::new(self.rules.parse_payload_bytes, parse::PAYLOAD_SCAN_TIME));
            let budget = self.parse_budgets[index]
                .get_or_insert_with(|| ScanBudget::new(parse::RULE_SCAN_BYTES, parse::RULE_SCAN_TIME));
            // The payload's deadline caps the rule's, so the clock read before each step honours both.
            budget.deadline = budget.deadline.min(total.deadline);
            total.check_clock();
            budget.check_clock();
            // A rule may spend no more than the payload has left.
            budget.remaining = if total.spent() { 0 } else { budget.remaining.min(total.remaining) };
            let before = budget.remaining;
            // Conditions and steps both spend the parse budgets, never the one that refuses the
            // payload; their time is kept off the redaction deadline at once, so a later rule's
            // conditions are not judged against a clock parsing used up. A spent budget cannot run
            // a regex condition, so the rule matches only on conditions that need no scan.
            let started = Instant::now();
            let matched = rule.matches(self.signal, &view, budget);
            let failed = matched && parse::run_steps(steps, record, budget, &mut self.written_keys).is_some();
            self.budget.deadline += started.elapsed();
            total.charge(usize::try_from(before - budget.remaining).unwrap_or(usize::MAX));
            if !matched {
                continue;
            }
            let counters = &mut self.stats.per_rule[index];
            counters.matched += 1;
            if failed {
                counters.parse_failed += 1;
            }
        }
    }

    /// Totals the stats; a spent budget means some record went unscanned, so the payload is refused.
    fn finish(self) -> Result<(), ScanBudgetExceeded> {
        self.stats.refresh_total();
        if self.budget.spent() {
            Err(ScanBudgetExceeded)
        } else {
            Ok(())
        }
    }

    /// Records which rules match and decides the drop.
    fn evaluate(&mut self, view: &RecordView<'_>, encoded_len: impl FnOnce() -> usize) -> Verdict {
        let mut any_redact = false;
        let mut dropped_by = None;
        let mut bucket = None;
        let mut kept_percent = 100;
        for (index, rule) in self.rules.rules.iter().enumerate() {
            if matches!(rule.action, CompiledAction::Parse(_)) {
                self.matched[index] = false;
                continue;
            }
            let hit = rule.matches(self.signal, view, &mut self.budget);
            self.matched[index] = hit;
            if !hit {
                continue;
            }
            self.stats.per_rule[index].matched += 1;
            match rule.action {
                CompiledAction::Redact(_) => any_redact = true,
                CompiledAction::Drop { keep_percent } if dropped_by.is_none() => {
                    let keep_percent = if self.signal == SIGNAL_METRICS { 0 } else { keep_percent };
                    let keeps = keep_percent >= 100
                        || (keep_percent > 0
                            && *bucket.get_or_insert_with(|| sample_bucket(view.trace_id))
                                < u64::from(keep_percent));
                    if !keeps {
                        dropped_by = Some(index);
                    }
                    // Every sampling rule draws from one bucket, so the strictest decides.
                    kept_percent = kept_percent.min(keep_percent);
                }
                CompiledAction::Drop { .. } | CompiledAction::Parse(_) => {}
            }
        }
        if let Some(index) = dropped_by {
            let counters = &mut self.stats.per_rule[index];
            counters.dropped += 1;
            counters.dropped_bytes += u64::try_from(encoded_len()).unwrap_or(u64::MAX);
            return Verdict { keep: false, redact: false, kept_percent: 100 };
        }
        Verdict { keep: true, redact: any_redact, kept_percent }
    }

    /// Applies the matched redact rules in order to a surviving record.
    fn redact_record(&mut self, mut targets: RecordTargets<'_>) {
        let rules = self.rules;
        let mut removed = Vec::new();
        let redacts = |(rule, matched): (&CompiledRule, &bool)| {
            *matched && matches!(rule.action, CompiledAction::Redact(_))
        };
        // What copies what is read off the record as stamped: an earlier rule may take the
        // vendor or a source away, and a later one still has to reach their copies.
        let stamped = (rules.rules.iter().zip(&self.matched).filter(|pair| redacts(*pair)).count() > 1
            && ai_session::is_stamped(targets.attributes))
        .then(|| targets.attributes.clone());
        // Compared with their sources once, before a rule changes either.
        let sender_written = ai_session::sender_written(targets.attributes);
        let (event_copies, output_event) =
            ai_session::copies_of_events(targets.attributes, targets.events)
                .map_or((Vec::new(), None), |(copies, index)| (copies, Some(index)));
        let event_copies = event_copies.as_slice();
        for (index, rule) in rules.rules.iter().enumerate() {
            let CompiledAction::Redact(redaction) = &rule.action else {
                continue;
            };
            if !self.matched[index] {
                continue;
            }
            let mut redactor = Redactor {
                redaction,
                copies: Vec::new(),
                hits: Vec::new(),
                cut: Vec::new(),
                texts: Vec::new(),
                counts_hits: false,
                salt: rules.hash_salt.as_bytes(),
                budget: &mut self.budget,
                count: 0,
            };
            let restated = if redactor.scans_text() {
                let sources = stamped.as_ref().unwrap_or(targets.attributes);
                ai_session::restated_copies(sources, &sender_written)
            } else {
                Vec::new()
            };
            redactor.counts_hits =
                redactor.scans_text() && (!restated.is_empty() || output_event.is_some());
            if redaction.scopes & SCOPE_EVENTS != 0 {
                let glob = output_event.and_then(|index| {
                    let mut attributes = targets.events[index].attributes.iter();
                    attributes.find_map(|kv| redaction.matching_glob(&kv.key))
                });
                redactor.copies.extend(
                    glob.into_iter()
                        .flat_map(|glob| event_copies.iter().map(move |copy| (*copy, glob))),
                );
                if redaction.scopes & SCOPE_ATTRIBUTES == 0 {
                    // The attribute's own key is out of this rule's scope: only the event's counts.
                    targets.attributes.retain_mut(|kv| {
                        if !event_copies.contains(&kv.key.as_str()) {
                            return true;
                        }
                        if redactor.copy_glob(&kv.key).is_some() {
                            return redactor.redact_own_noting(kv, &mut removed);
                        }
                        redactor.scan_own(kv);
                        true
                    });
                }
            }
            if redaction.scopes & SCOPE_ATTRIBUTES != 0 {
                if !redaction.keys.is_empty() {
                    // A copy holds its source's nested values too, serialized.
                    let sources = stamped.as_ref().unwrap_or(targets.attributes);
                    redactor.copies.extend(ai_session::copies_of_matched(sources, &sender_written, |key| {
                        redaction.matching_glob(key).or_else(|| {
                            let mut sources = sources.iter().filter(|kv| kv.key == key);
                            sources.find_map(|kv| redaction.matching_nested(kv.value.as_ref()?))
                        })
                    }));
                }
                if targets.notes_removed {
                    redactor.redact_attributes_noting(targets.attributes, &mut removed);
                } else {
                    redactor.redact_attributes(targets.attributes);
                }
                for (copy, sources) in &restated {
                    let found = redactor.found_under(sources);
                    redactor.mask_missed(targets.attributes, copy, &found);
                }
                // Links and exemplars hold no copy: the same key there is the sender's own value.
                let copies = std::mem::take(&mut redactor.copies);
                targets
                    .links
                    .iter_mut()
                    .for_each(|link| redactor.redact_attributes(&mut link.attributes));
                targets
                    .exemplars
                    .iter_mut()
                    .for_each(|exemplar| redactor.redact_attributes(&mut exemplar.filtered_attributes));
                redactor.copies = copies;
                if let Some(message) = targets.status_message.as_deref_mut() {
                    redactor.scan_string(message);
                }
            }
            if redaction.scopes & SCOPE_EVENTS != 0 {
                let copies = std::mem::take(&mut redactor.copies);
                let mut found = Found::default();
                for (index, event) in targets.events.iter_mut().enumerate() {
                    let before = redactor.count;
                    redactor.texts.clear();
                    redactor.redact_attributes(&mut event.attributes);
                    if output_event == Some(index) {
                        found.count = redactor.count - before;
                        found.texts = std::mem::take(&mut redactor.texts);
                    }
                }
                redactor.copies = copies;
                if redactor.counts_hits {
                    for copy in event_copies {
                        redactor.mask_missed(targets.attributes, copy, &found);
                    }
                }
            }
            redactor.copies.clear();
            if redaction.scopes & SCOPE_BODY != 0 {
                if let Some(body) = targets.body.as_deref_mut() {
                    redactor.redact_value(body);
                }
            }
            if redaction.scopes & SCOPE_ATTRIBUTES != 0 {
                self.scope_hits[index] = true;
            }
            if redaction.scopes & SCOPE_RESOURCE != 0 {
                self.resource_hits[index] = true;
            }
            self.stats.per_rule[index].redacted_values += redactor.count;
        }
        self.note_removed(targets.attributes, removed);
    }

    /// Whether a matched redact rule covers attributes or the body, and so the keys parsing writes.
    fn redacts_written(&self) -> bool {
        self.rules.rules.iter().zip(&self.matched).any(|(rule, matched)| {
            *matched
                && matches!(&rule.action, CompiledAction::Redact(redaction)
                    if redaction.scopes & (SCOPE_ATTRIBUTES | SCOPE_BODY) != 0)
        })
    }

    /// Applies the matched `attributes`- and `body`-scoped redact rules to the attributes parse
    /// rules wrote. It spends the payload's parse budget, never the one that refuses the payload,
    /// and returns false when that budget ran out before every written key was scanned.
    fn redact_written(&mut self, attributes: &mut Vec<KeyValue>) -> bool {
        let rules = self.rules;
        let written = std::mem::take(&mut self.written_keys);
        let total = self
            .parse_total
            .get_or_insert_with(|| ScanBudget::new(self.rules.parse_payload_bytes, parse::PAYLOAD_SCAN_TIME));
        let started = Instant::now();
        let mut counts = Vec::new();
        for (index, rule) in rules.rules.iter().enumerate() {
            let CompiledAction::Redact(redaction) = &rule.action else {
                continue;
            };
            if !self.matched[index] || redaction.scopes & (SCOPE_ATTRIBUTES | SCOPE_BODY) == 0 {
                continue;
            }
            let mut redactor = Redactor {
                redaction,
                copies: Vec::new(),
                hits: Vec::new(),
                cut: Vec::new(),
                texts: Vec::new(),
                counts_hits: false,
                salt: rules.hash_salt.as_bytes(),
                budget: total,
                count: 0,
            };
            attributes.retain_mut(|kv| !written.contains(&kv.key) || redactor.redact_entry(kv, true, true));
            counts.push((index, redactor.count));
        }
        self.budget.deadline += started.elapsed();
        self.written_keys = written;
        let complete = !total.spent();
        if complete {
            for (index, count) in counts {
                self.stats.per_rule[index].redacted_values += count;
            }
        }
        complete
    }

    /// Redacts the instrumentation scope's attributes once all its records were evaluated.
    fn finish_scope(&mut self, mut scope: Option<&mut Vec<KeyValue>>) {
        let rules = self.rules;
        for (index, rule) in rules.rules.iter().enumerate() {
            if !std::mem::take(&mut self.scope_hits[index]) {
                continue;
            }
            let (CompiledAction::Redact(redaction), Some(attributes)) =
                (&rule.action, scope.as_deref_mut())
            else {
                continue;
            };
            let mut redactor = Redactor {
                redaction,
                copies: Vec::new(),
                hits: Vec::new(),
                cut: Vec::new(),
                texts: Vec::new(),
                counts_hits: false,
                salt: rules.hash_salt.as_bytes(),
                budget: &mut self.budget,
                count: 0,
            };
            redactor.redact_attributes(attributes);
            self.stats.per_rule[index].redacted_values += redactor.count;
        }
    }

    /// Redacts the resource once all its records were evaluated, so conditions saw it as received.
    fn finish_resource(&mut self, mut resource: Option<&mut Vec<KeyValue>>) {
        let rules = self.rules;
        for (index, rule) in rules.rules.iter().enumerate() {
            if !std::mem::take(&mut self.resource_hits[index]) {
                continue;
            }
            let (CompiledAction::Redact(redaction), Some(attributes)) =
                (&rule.action, resource.as_deref_mut())
            else {
                continue;
            };
            let mut redactor = Redactor {
                redaction,
                copies: Vec::new(),
                hits: Vec::new(),
                cut: Vec::new(),
                texts: Vec::new(),
                counts_hits: false,
                salt: rules.hash_salt.as_bytes(),
                budget: &mut self.budget,
                count: 0,
            };
            redactor.redact_attributes(attributes);
            self.stats.per_rule[index].redacted_values += redactor.count;
        }
    }
}

/// The metric data point kinds: attributes on all, exemplars on all but summaries.
trait DataPoint: Message {
    fn attributes(&self) -> &[KeyValue];
    /// The point's attributes and its exemplars (whose `filtered_attributes` may carry PII).
    fn parts_mut(&mut self) -> (&mut Vec<KeyValue>, &mut [Exemplar]);
}

macro_rules! impl_data_point {
    ($($point:ty),*) => {
        $(impl DataPoint for $point {
            fn attributes(&self) -> &[KeyValue] {
                &self.attributes
            }
            fn parts_mut(&mut self) -> (&mut Vec<KeyValue>, &mut [Exemplar]) {
                (&mut self.attributes, self.exemplars.as_mut_slice())
            }
        })*
    };
}

impl_data_point!(
    NumberDataPoint,
    HistogramDataPoint,
    ExponentialHistogramDataPoint
);

impl DataPoint for SummaryDataPoint {
    fn attributes(&self) -> &[KeyValue] {
        &self.attributes
    }
    fn parts_mut(&mut self) -> (&mut Vec<KeyValue>, &mut [Exemplar]) {
        (&mut self.attributes, &mut [])
    }
}

impl Pass<'_> {
    /// Returns false when the span is dropped.
    fn span(&mut self, resource: &[KeyValue], span: &mut Span) -> bool {
        if self.budget.spent() {
            return true;
        }
        // Read before redaction, which may change the id.
        let failed_call = (!self.failures.is_empty())
            .then(|| ai_session::tool_call_id(span))
            .flatten();
        let view = span_view(resource, span);
        let Verdict { keep, redact, kept_percent } = self.evaluate(&view, || span.encoded_len());
        let sampled = keep && kept_percent < 100;
        // Read before redaction: a rule that removes or masks `SampleRate` must not reset the
        // weight the span arrived with.
        let carried = if sampled { carried_sample_rate(span) } else { None };
        if redact {
            self.redact_record(RecordTargets {
                attributes: &mut span.attributes,
                events: &mut span.events,
                links: &mut span.links,
                exemplars: &mut [],
                body: None,
                status_message: span.status.as_mut().map(|status| &mut status.message),
                notes_removed: true,
            });
        }
        if let (true, Some(id)) = (keep, failed_call) {
            self.redact_failure_copies(&id, &mut span.attributes);
        }
        // Written after redaction, so no rule can mask the weight the gateway writes.
        if sampled {
            let (added, heap) = weigh_sampled_span(span, kept_percent, carried.as_deref());
            // The weight is Maple's, not the sender's: metering takes its bytes back out, the
            // span's own length prefix included. The scope and resource settle theirs.
            self.stats.parse_size_change = self.stats.parse_size_change.saturating_add(added);
            self.scope_weight += added;
            self.stats.parse_heap_added = self.stats.parse_heap_added.saturating_add(heap);
        }
        keep
    }

    /// Returns false when the log record is dropped.
    fn log(&mut self, resource: &[KeyValue], record: &mut LogRecord) -> bool {
        // The row stores the event name as `event.name` (`telemetry::log_attributes`); moving it
        // into the attributes first lets a rule on `event.name` match and redact it.
        crate::telemetry::lift_log_event_name(record);
        if self.budget.spent() {
            return true;
        }
        let view = RecordView {
            resource,
            attributes: &record.attributes,
            name: None,
            body: record.body.as_ref(),
            severity: log_severity(record),
            span_kind: None,
            span_status: None,
            trace_id: &record.trace_id,
        };
        let Verdict { keep, redact, .. } = self.evaluate(&view, || record.encoded_len());
        // Redaction runs before parsing, so a parse step only ever reads redacted text; then the
        // same rules cover the keys parsing wrote, so key and detector rules reach them too.
        if redact {
            self.redact_record(RecordTargets {
                attributes: &mut record.attributes,
                events: &mut [],
                links: &mut [],
                exemplars: &mut [],
                body: record.body.as_mut(),
                status_message: None,
                notes_removed: true,
            });
        }
        if keep && self.rules.parses {
            // With its length prefix, as the record sits in the payload. The scope's and resource's
            // own prefixes can still move by a byte or two per container.
            let framed = |record: &LogRecord| {
                let len = record.encoded_len();
                i64::try_from(len + prost::length_delimiter_len(len)).unwrap_or(i64::MAX)
            };
            // Parse-only work stays off the redaction deadline, like parsing itself.
            let started = Instant::now();
            // Kept so a record whose parsed keys could not all be redacted is stored unparsed.
            let unparsed = (redact && self.redacts_written()).then(|| record.clone());
            let before = framed(record);
            self.budget.deadline += started.elapsed();
            self.parse_record(resource, record);
            let restored = match unparsed {
                Some(unparsed) if !self.written_keys.is_empty() && !self.redact_written(&mut record.attributes) => {
                    *record = unparsed;
                    true
                }
                _ => false,
            };
            let started = Instant::now();
            if !restored {
                let heap = record
                    .attributes
                    .iter()
                    .filter(|kv| self.written_keys.contains(&kv.key))
                    .map(parse::attribute_heap)
                    .fold(0, u64::saturating_add);
                self.stats.parse_heap_added = self.stats.parse_heap_added.saturating_add(heap);
            }
            // Signed and measured after the parsed keys' redaction: an overwrite that shortens a
            // value or a parsed key redaction removes moves the billed size neither way.
            let change = framed(record) - before;
            self.stats.parse_size_change = self.stats.parse_size_change.saturating_add(change);
            self.budget.deadline += started.elapsed();
        }
        keep
    }

    /// Returns false when the data point is dropped.
    fn point<P: DataPoint>(&mut self, resource: &[KeyValue], name: &str, point: &mut P) -> bool {
        if self.budget.spent() {
            return true;
        }
        let view = RecordView {
            resource,
            attributes: point.attributes(),
            name: Some(name),
            body: None,
            severity: None,
            span_kind: None,
            span_status: None,
            trace_id: &[],
        };
        let Verdict { keep, redact, .. } = self.evaluate(&view, || point.encoded_len());
        if redact {
            let (attributes, exemplars) = point.parts_mut();
            self.redact_record(RecordTargets {
                attributes,
                events: &mut [],
                links: &mut [],
                exemplars,
                body: None,
                status_message: None,
                notes_removed: false,
            });
        }
        keep
    }

    /// Filters one metric's data points; false when a non-empty metric was emptied.
    fn points<P: DataPoint>(&mut self, resource: &[KeyValue], name: &str, points: &mut Vec<P>) -> bool {
        let before = points.len();
        points.retain_mut(|point| self.point(resource, name, point));
        before == 0 || !points.is_empty()
    }
}

/// Keeps a container unless this pass emptied it.
fn still_populated(before: usize, after: usize) -> bool {
    before == 0 || after > 0
}

fn resource_attributes(resource: Option<&Resource>) -> &[KeyValue] {
    match resource {
        Some(resource) => &resource.attributes,
        None => &[],
    }
}

/// Drops and redacts spans in place, then removes emptied scopes and resources.
#[hotpath::measure]
pub fn apply_traces(
    rules: &CompiledRules,
    request: &mut ExportTraceServiceRequest,
    stats: &mut RuleStats,
) -> Result<(), ScanBudgetExceeded> {
    if !rules.reads(SIGNAL_TRACES) {
        return Ok(());
    }
    let mut pass = Pass::new(rules, SIGNAL_TRACES, stats);
    for resource_spans in &request.resource_spans {
        let resource = resource_attributes(resource_spans.resource.as_ref());
        for span in resource_spans.scope_spans.iter().flat_map(|scope| &scope.spans) {
            pass.note_failure(resource, span);
        }
    }
    request.resource_spans.retain_mut(|resource_spans| {
        let resource = resource_attributes(resource_spans.resource.as_ref());
        let scopes_before = resource_spans.scope_spans.len();
        resource_spans.scope_spans.retain_mut(|scope_spans| {
            let before = scope_spans.spans.len();
            scope_spans.spans.retain_mut(|span| pass.span(resource, span));
            let keep = still_populated(before, scope_spans.spans.len());
            pass.finish_scope(
                keep.then(|| scope_spans.scope.as_mut().map(|s| &mut s.attributes))
                    .flatten(),
            );
            pass.settle_scope_weight(|| scope_spans.encoded_len());
            keep
        });
        pass.finish_resource(resource_spans.resource.as_mut().map(|r| &mut r.attributes));
        pass.settle_resource_weight(|| resource_spans.encoded_len());
        still_populated(scopes_before, resource_spans.scope_spans.len())
    });
    pass.finish()
}

/// Drops and redacts log records in place, then removes emptied scopes and resources.
#[hotpath::measure]
pub fn apply_logs(
    rules: &CompiledRules,
    request: &mut ExportLogsServiceRequest,
    stats: &mut RuleStats,
) -> Result<(), ScanBudgetExceeded> {
    if !rules.reads(SIGNAL_LOGS) {
        return Ok(());
    }
    let mut pass = Pass::new(rules, SIGNAL_LOGS, stats);
    request.resource_logs.retain_mut(|resource_logs| {
        let resource = resource_attributes(resource_logs.resource.as_ref());
        let scopes_before = resource_logs.scope_logs.len();
        resource_logs.scope_logs.retain_mut(|scope_logs| {
            let before = scope_logs.log_records.len();
            scope_logs.log_records.retain_mut(|record| pass.log(resource, record));
            let keep = still_populated(before, scope_logs.log_records.len());
            pass.finish_scope(
                keep.then(|| scope_logs.scope.as_mut().map(|s| &mut s.attributes))
                    .flatten(),
            );
            keep
        });
        pass.finish_resource(resource_logs.resource.as_mut().map(|r| &mut r.attributes));
        still_populated(scopes_before, resource_logs.scope_logs.len())
    });
    pass.finish()
}

/// Drops and redacts metric data points in place, then removes emptied metrics, scopes and resources.
#[hotpath::measure]
pub fn apply_metrics(
    rules: &CompiledRules,
    request: &mut ExportMetricsServiceRequest,
    stats: &mut RuleStats,
) -> Result<(), ScanBudgetExceeded> {
    if !rules.reads(SIGNAL_METRICS) {
        return Ok(());
    }
    let mut pass = Pass::new(rules, SIGNAL_METRICS, stats);
    request.resource_metrics.retain_mut(|resource_metrics| {
        let resource = resource_attributes(resource_metrics.resource.as_ref());
        let scopes_before = resource_metrics.scope_metrics.len();
        resource_metrics.scope_metrics.retain_mut(|scope_metrics| {
            let before = scope_metrics.metrics.len();
            scope_metrics.metrics.retain_mut(|metric| {
                let name = metric.name.as_str();
                match metric.data.as_mut() {
                    Some(metric::Data::Gauge(gauge)) => pass.points(resource, name, &mut gauge.data_points),
                    Some(metric::Data::Sum(sum)) => pass.points(resource, name, &mut sum.data_points),
                    Some(metric::Data::Histogram(histogram)) => {
                        pass.points(resource, name, &mut histogram.data_points)
                    }
                    Some(metric::Data::ExponentialHistogram(histogram)) => {
                        pass.points(resource, name, &mut histogram.data_points)
                    }
                    Some(metric::Data::Summary(summary)) => pass.points(resource, name, &mut summary.data_points),
                    None => true,
                }
            });
            let keep = still_populated(before, scope_metrics.metrics.len());
            pass.finish_scope(
                keep.then(|| scope_metrics.scope.as_mut().map(|s| &mut s.attributes))
                    .flatten(),
            );
            keep
        });
        pass.finish_resource(resource_metrics.resource.as_mut().map(|r| &mut r.attributes));
        still_populated(scopes_before, resource_metrics.scope_metrics.len())
    });
    pass.finish()
}

/// Runs one shared-fixture case through the engine. Used by the fixture tests and by the
/// `ingest_rules_oracle` example, which the TS differential fuzzer drives.
#[cfg(any(test, feature = "conformance"))]
#[expect(
    clippy::missing_panics_doc,
    clippy::must_use_candidate,
    reason = "test harness; a malformed case is a bug in the caller"
)]
pub mod conformance {
    use super::*;
    use opentelemetry_proto::tonic::common::v1::{ArrayValue, InstrumentationScope, KeyValueList};
    use opentelemetry_proto::tonic::logs::v1::{ResourceLogs, ScopeLogs};
    use opentelemetry_proto::tonic::metrics::v1::{
        number_data_point, Gauge, Metric, ResourceMetrics, ScopeMetrics,
    };
    use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans, Status};
    use serde::Deserialize;
    use serde_json::{json, Map, Value};

    pub const SPAN_KINDS: [&str; 6] = ["unspecified", "internal", "server", "client", "producer", "consumer"];
    pub const SPAN_STATUSES: [&str; 3] = ["unset", "ok", "error"];

    #[derive(Debug, Deserialize)]
    pub struct Case {
        #[serde(default)]
        pub name: String,
        pub salt: String,
        pub rules: Vec<IngestRuleSpec>,
        pub input: Input,
        #[serde(default)]
        pub expected: Value,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Input {
        pub signal: IngestSignal,
        pub resource: Map<String, Value>,
        pub attributes: Map<String, Value>,
        #[serde(default)]
        pub body: Option<Value>,
        #[serde(default)]
        pub severity_number: Option<i32>,
        #[serde(default)]
        pub severity_text: Option<String>,
        #[serde(default)]
        pub trace_id: Option<String>,
        #[serde(default)]
        pub trace_state: Option<String>,
        #[serde(default)]
        pub name: Option<String>,
        #[serde(default)]
        pub span_kind: Option<String>,
        #[serde(default)]
        pub span_status: Option<String>,
        #[serde(default)]
        pub events: Option<Vec<EventInput>>,
        #[serde(default)]
        pub status_message: Option<String>,
        /// Decimal nanoseconds since the epoch.
        #[serde(default)]
        pub time_unix_nano: Option<String>,
    }

    #[derive(Debug, Deserialize)]
    pub struct EventInput {
        pub name: String,
        pub attributes: Map<String, Value>,
    }

    pub fn decode_hex(text: &str) -> Vec<u8> {
        (0..text.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&text[i..i + 2], 16).expect("hex byte"))
            .collect()
    }

    pub fn to_any(value: &Value) -> AnyValue {
        let inner = match value {
            Value::Null => None,
            Value::Bool(flag) => Some(any_value::Value::BoolValue(*flag)),
            Value::Number(number) if number.is_f64() => Some(any_value::Value::DoubleValue(
                number.as_f64().expect("double"),
            )),
            Value::Number(number) => Some(any_value::Value::IntValue(number.as_i64().expect("int"))),
            Value::String(text) => Some(any_value::Value::StringValue(text.clone())),
            Value::Array(items) => Some(any_value::Value::ArrayValue(ArrayValue {
                values: items.iter().map(to_any).collect(),
            })),
            Value::Object(map) => match map.get("$bytes") {
                Some(Value::String(hex)) if map.len() == 1 => {
                    Some(any_value::Value::BytesValue(decode_hex(hex)))
                }
                _ => Some(any_value::Value::KvlistValue(KeyValueList {
                    values: to_kvs(map),
                })),
            },
        };
        AnyValue { value: inner }
    }

    pub fn to_kvs(map: &Map<String, Value>) -> Vec<KeyValue> {
        map.iter()
            .map(|(key, value)| KeyValue {
                key: key.clone(),
                value: Some(to_any(value)),
                ..Default::default()
            })
            .collect()
    }

    pub fn from_any(value: &AnyValue) -> Value {
        match &value.value {
            None => Value::Null,
            Some(any_value::Value::StringValue(text)) => json!(text),
            Some(any_value::Value::BoolValue(flag)) => json!(flag),
            Some(any_value::Value::IntValue(int)) => json!(int),
            Some(any_value::Value::DoubleValue(double)) => json!(double),
            Some(any_value::Value::ArrayValue(array)) => {
                Value::Array(array.values.iter().map(from_any).collect())
            }
            Some(any_value::Value::KvlistValue(list)) => Value::Object(from_kvs(&list.values)),
            Some(any_value::Value::BytesValue(bytes)) => {
                let mut hex = String::new();
                push_hex(&mut hex, bytes);
                json!({ "$bytes": hex })
            }
            Some(any_value::Value::StringValueStrindex(index)) => json!({ "$strindex": index }),
        }
    }

    pub fn from_kvs(attributes: &[KeyValue]) -> Map<String, Value> {
        attributes
            .iter()
            .map(|kv| (kv.key.clone(), kv.value.as_ref().map_or(Value::Null, from_any)))
            .collect()
    }

    pub fn position(names: &[&str], name: Option<&str>) -> i32 {
        name.and_then(|name| names.iter().position(|candidate| *candidate == name))
            .map_or(0, |index| i32::try_from(index).expect("small enum"))
    }

    pub fn resource_of(input: &Input) -> Option<Resource> {
        Some(Resource {
            attributes: to_kvs(&input.resource),
            ..Default::default()
        })
    }

    pub fn kept(resource: &[KeyValue], attributes: &[KeyValue]) -> Value {
        json!({
            "dropped": false,
            "resource": from_kvs(resource),
            "attributes": from_kvs(attributes),
        })
    }

    pub fn run_traces(rules: &CompiledRules, input: &Input) -> Value {
        let span = Span {
            name: input.name.clone().unwrap_or_default(),
            kind: position(&SPAN_KINDS, input.span_kind.as_deref()),
            status: Some(Status {
                code: position(&SPAN_STATUSES, input.span_status.as_deref()),
                message: input.status_message.clone().unwrap_or_default(),
            }),
            trace_id: input.trace_id.as_deref().map(decode_hex).unwrap_or_default(),
            trace_state: input.trace_state.clone().unwrap_or_default(),
            attributes: to_kvs(&input.attributes),
            events: input
                .events
                .iter()
                .flatten()
                .map(|event| span::Event {
                    name: event.name.clone(),
                    attributes: to_kvs(&event.attributes),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        };
        let mut request = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                resource: resource_of(input),
                scope_spans: vec![ScopeSpans {
                    scope: Some(InstrumentationScope::default()),
                    spans: vec![span],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        if let Err(refused) = apply_traces(rules, &mut request, &mut RuleStats::default()) {
            return json!({ "refused": format!("{refused:?}") });
        }
        let Some(resource_spans) = request.resource_spans.first() else {
            return json!({ "dropped": true });
        };
        let span = &resource_spans.scope_spans[0].spans[0];
        let resource = resource_attributes(resource_spans.resource.as_ref());
        let mut out = kept(resource, &span.attributes);
        if input.events.is_some() {
            out["events"] = span
                .events
                .iter()
                .map(|event| json!({ "name": event.name, "attributes": from_kvs(&event.attributes) }))
                .collect();
        }
        if input.status_message.is_some() {
            out["statusMessage"] = json!(span.status.as_ref().map(|status| status.message.clone()));
        }
        out
    }

    pub fn run_logs(rules: &CompiledRules, input: &Input) -> Value {
        let record = LogRecord {
            severity_number: input.severity_number.unwrap_or(0),
            severity_text: input.severity_text.clone().unwrap_or_default(),
            body: input.body.as_ref().map(to_any),
            attributes: to_kvs(&input.attributes),
            trace_id: input.trace_id.as_deref().map(decode_hex).unwrap_or_default(),
            time_unix_nano: input
                .time_unix_nano
                .as_deref()
                .map_or(0, |nanos| nanos.parse().expect("decimal nanoseconds")),
            ..Default::default()
        };
        let (severity_number, time_unix_nano) = (record.severity_number, record.time_unix_nano);
        let severity_text = record.severity_text.clone();
        let mut request = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                resource: resource_of(input),
                scope_logs: vec![ScopeLogs {
                    scope: Some(InstrumentationScope::default()),
                    log_records: vec![record],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        if let Err(refused) = apply_logs(rules, &mut request, &mut RuleStats::default()) {
            return json!({ "refused": format!("{refused:?}") });
        }
        let Some(resource_logs) = request.resource_logs.first() else {
            return json!({ "dropped": true });
        };
        let record = &resource_logs.scope_logs[0].log_records[0];
        let resource = resource_attributes(resource_logs.resource.as_ref());
        let mut out = kept(resource, &record.attributes);
        if input.body.is_some() {
            out["body"] = record.body.as_ref().map_or(Value::Null, from_any);
        }
        // Severity and time are listed only when a parse rule changed them.
        if record.severity_number != severity_number {
            out["severityNumber"] = json!(record.severity_number);
        }
        if record.severity_text != severity_text {
            out["severityText"] = json!(record.severity_text);
        }
        if record.time_unix_nano != time_unix_nano {
            out["timeUnixNano"] = json!(record.time_unix_nano.to_string());
        }
        out
    }

    pub fn number_point(attributes: Vec<KeyValue>) -> NumberDataPoint {
        NumberDataPoint {
            attributes,
            value: Some(number_data_point::Value::AsInt(1)),
            ..Default::default()
        }
    }

    pub fn gauge(name: &str, points: Vec<NumberDataPoint>) -> Metric {
        Metric {
            name: name.to_owned(),
            data: Some(metric::Data::Gauge(Gauge { data_points: points })),
            ..Default::default()
        }
    }

    pub fn metrics_request(resource: Option<Resource>, metrics: Vec<Metric>) -> ExportMetricsServiceRequest {
        ExportMetricsServiceRequest {
            resource_metrics: vec![ResourceMetrics {
                resource,
                scope_metrics: vec![ScopeMetrics {
                    scope: Some(InstrumentationScope::default()),
                    metrics,
                    ..Default::default()
                }],
                ..Default::default()
            }],
        }
    }

    pub fn run_metrics(rules: &CompiledRules, input: &Input) -> Value {
        let metric = gauge(
            input.name.as_deref().unwrap_or_default(),
            vec![number_point(to_kvs(&input.attributes))],
        );
        let mut request = metrics_request(resource_of(input), vec![metric]);
        if let Err(refused) = apply_metrics(rules, &mut request, &mut RuleStats::default()) {
            return json!({ "refused": format!("{refused:?}") });
        }
        let Some(resource_metrics) = request.resource_metrics.first() else {
            return json!({ "dropped": true });
        };
        let Some(metric::Data::Gauge(data)) = &resource_metrics.scope_metrics[0].metrics[0].data
        else {
            panic!("the gauge changed kind");
        };
        let resource = resource_attributes(resource_metrics.resource.as_ref());
        kept(resource, &data.data_points[0].attributes)
    }

    /// The case's outcome in the fixture `expected` form, or `{"invalid": ...}` when a rule does not compile.
    pub fn run_case(case: &Case) -> Value {
        let rules = case
            .rules
            .iter()
            .enumerate()
            .map(|(index, rule)| (format!("r{index}"), rule.clone()))
            .collect();
        let (compiled, invalid) = match CompiledRules::compile(rules, case.salt.clone()) {
            Ok(compiled) => compiled,
            Err(error) => return json!({ "invalid": format!("{error:?}") }),
        };
        if !invalid.is_empty() {
            return json!({ "invalid": format!("{invalid:?}") });
        }
        match case.input.signal {
            IngestSignal::Traces => run_traces(&compiled, &case.input),
            IngestSignal::Logs => run_logs(&compiled, &case.input),
            IngestSignal::Metrics => run_metrics(&compiled, &case.input),
        }
    }
}

/// Redacts a profiles export in place with every redact rule, whatever signals it names and
/// ignoring its conditions: those describe spans, logs and metrics, which a profile has none of,
/// so a profile gets the most redaction any rule asks for rather than none. `resource` scope covers
/// each resource's attributes, `attributes` scope the dictionary's attribute table (profile and
/// sample attributes). Keys and string values held as string-table indexes are inlined first so
/// key rules and detectors see them; a removed table entry keeps its index with an empty key,
/// which the flatten skips. Every inlined copy is first charged to `charge`, and a refusal stops
/// the pass with `OverMemoryBudget`.
#[hotpath::measure]
pub fn redact_profiles(
    rules: &CompiledRules,
    request: &mut ExportProfilesServiceRequest,
    stats: &mut RuleStats,
    charge: impl FnMut(u64) -> bool,
) -> Result<(), ProfileRedactError> {
    stats.ensure(rules.len());
    let mut budget = ScanBudget::new(rules.scan_bytes, rules.scan_time);
    let mut dictionary = request.dictionary.take().unwrap_or_default();
    let mut inliner = Inliner {
        strings: &dictionary.string_table,
        charge,
    };
    let mut resources: Vec<&mut Vec<KeyValue>> = request
        .resource_profiles
        .iter_mut()
        .filter_map(|resource_profiles| resource_profiles.resource.as_mut())
        .map(|resource| &mut resource.attributes)
        .collect();
    for attributes in &mut resources {
        for kv in attributes.iter_mut() {
            inliner.key_value(kv)?;
        }
    }
    // The table as plain pairs, index for index, so a removal is visible after the pass.
    let shells = dictionary.attribute_table.len() * size_of::<Option<KeyValue>>();
    inliner.charge(shells)?;
    let mut table: Vec<Option<KeyValue>> = Vec::with_capacity(dictionary.attribute_table.len());
    for entry in &mut dictionary.attribute_table {
        let mut kv = KeyValue {
            key: inliner.text(entry.key_strindex)?,
            value: entry.value.take(),
            ..KeyValue::default()
        };
        if let Some(value) = kv.value.as_mut() {
            inliner.value(value)?;
        }
        table.push(Some(kv));
    }
    for (index, rule) in rules.rules.iter().enumerate() {
        let CompiledAction::Redact(redaction) = &rule.action else {
            continue;
        };
        let mut redactor = Redactor {
            redaction,
            copies: Vec::new(),
            hits: Vec::new(),
            cut: Vec::new(),
            texts: Vec::new(),
            counts_hits: false,
            salt: rules.hash_salt.as_bytes(),
            budget: &mut budget,
            count: 0,
        };
        if redaction.scopes & SCOPE_RESOURCE != 0 {
            for attributes in &mut resources {
                redactor.redact_attributes(attributes);
            }
        }
        if redaction.scopes & SCOPE_ATTRIBUTES != 0 {
            for slot in &mut table {
                if let Some(kv) = slot.as_mut() {
                    if !redactor.redact_entry(kv, true, false) {
                        *slot = None;
                    }
                }
            }
        }
        stats.per_rule[index].redacted_values += redactor.count;
    }
    drop(resources);
    for (entry, slot) in dictionary.attribute_table.iter_mut().zip(table) {
        match slot {
            Some(kv) => entry.value = kv.value,
            None => {
                entry.key_strindex = 0;
                entry.value = None;
            }
        }
    }
    request.dictionary = Some(dictionary);
    stats.refresh_total();
    if budget.spent() {
        Err(ProfileRedactError::ScanBudgetExceeded)
    } else {
        Ok(())
    }
}

/// Why `redact_profiles` refused an export.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProfileRedactError {
    /// The rules needed more scanning than one payload may use.
    ScanBudgetExceeded,
    /// `charge` refused the memory the inlined string-table text needs.
    OverMemoryBudget,
}

/// Inlines string-table text into keys and values, charging each copy before it is made: one
/// shared string may be named by every entry of the export, so the copies are the sender's size
/// many times over.
struct Inliner<'a, C> {
    strings: &'a [String],
    charge: C,
}

impl<C: FnMut(u64) -> bool> Inliner<'_, C> {
    fn charge(&mut self, bytes: usize) -> Result<(), ProfileRedactError> {
        if (self.charge)(u64::try_from(bytes).unwrap_or(u64::MAX)) {
            Ok(())
        } else {
            Err(ProfileRedactError::OverMemoryBudget)
        }
    }

    /// The text at `index` as an owned string; empty when it is out of range, and at index 0,
    /// which the spec keeps empty and the flatten reads as empty.
    fn text(&mut self, index: i32) -> Result<String, ProfileRedactError> {
        let text = usize::try_from(index)
            .ok()
            .filter(|index| *index != 0)
            .and_then(|index| self.strings.get(index))
            .map_or("", String::as_str);
        if text.is_empty() {
            return Ok(String::new());
        }
        self.charge(text.len())?;
        Ok(text.to_owned())
    }

    /// Moves a key named by string-table index into `key`, and string values held that way
    /// into inline strings, nested kvlist entries and array items too.
    fn key_value(&mut self, kv: &mut KeyValue) -> Result<(), ProfileRedactError> {
        if kv.key.is_empty() && kv.key_strindex != 0 {
            kv.key = self.text(kv.key_strindex)?;
            kv.key_strindex = 0;
        }
        match kv.value.as_mut() {
            Some(value) => self.value(value),
            None => Ok(()),
        }
    }

    fn value(&mut self, value: &mut AnyValue) -> Result<(), ProfileRedactError> {
        match value.value.as_mut() {
            Some(any_value::Value::ArrayValue(array)) => {
                for item in &mut array.values {
                    self.value(item)?;
                }
            }
            Some(any_value::Value::KvlistValue(list)) => {
                for kv in &mut list.values {
                    self.key_value(kv)?;
                }
            }
            // Inline, so detectors and patterns scan the text the flatten would store.
            Some(any_value::Value::StringValueStrindex(index)) => {
                let index = *index;
                value.value = Some(any_value::Value::StringValue(self.text(index)?));
            }
            _ => {}
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::conformance::*;
    use opentelemetry_proto::tonic::logs::v1::{ResourceLogs, ScopeLogs};
    use opentelemetry_proto::tonic::metrics::v1::{Metric, Sum};
    use opentelemetry_proto::tonic::trace::v1::{ResourceSpans, ScopeSpans};
    use serde_json::{json, Value};
    use std::collections::BTreeMap;

    const DROP_FIXTURES: &str = include_str!("../../../packages/ingest-rules/fixtures/drop.json");
    const REDACT_FIXTURES: &str =
        include_str!("../../../packages/ingest-rules/fixtures/redact.json");
    const PARSE_FIXTURES: &str = include_str!("../../../packages/ingest-rules/fixtures/parse.json");

    fn run_fixtures(source: &str) {
        let cases: Vec<Case> = serde_json::from_str(source).expect("fixtures parse");
        assert!(!cases.is_empty(), "no fixture cases");
        let failures: Vec<String> = cases
            .iter()
            .filter_map(|case| {
                let actual = run_case(case);
                (actual != case.expected).then(|| {
                    format!(
                        "{}\n  expected {}\n  actual   {actual}",
                        case.name, case.expected
                    )
                })
            })
            .collect();
        assert!(
            failures.is_empty(),
            "{} of {} fixture cases failed:\n{}",
            failures.len(),
            cases.len(),
            failures.join("\n")
        );
    }

    /// One span stamped as the gateway stamps it, then run through one redact rule.
    fn redact_stamped(
        name: &str,
        attributes: &[(&str, &str)],
        output: Option<(&str, &str)>,
        action: Value,
    ) -> BTreeMap<String, String> {
        let kv = |key: &str, value: &str| KeyValue {
            key: key.to_owned(),
            value: string_value(value.to_owned()),
            ..Default::default()
        };
        let mut request = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                scope_spans: vec![ScopeSpans {
                    scope: name.starts_with("claude_code").then(|| {
                        opentelemetry_proto::tonic::common::v1::InstrumentationScope {
                            name: "com.anthropic.claude_code.tracing".to_owned(),
                            ..Default::default()
                        }
                    }),
                    spans: vec![Span {
                        name: name.to_owned(),
                        attributes: attributes.iter().map(|(key, value)| kv(key, value)).collect(),
                        events: output
                            .map(|(key, value)| span::Event {
                                name: "tool.output".to_owned(),
                                attributes: vec![kv(key, value)],
                                ..Default::default()
                            })
                            .into_iter()
                            .collect(),
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        ai_session::stamp_trace_request(&mut request);
        let (rules, invalid) = compile(vec![(
            "r".to_owned(),
            // The stamps are on the span when conditions run.
            spec(json!({
                "signals": ["traces"],
                "conditions": [{"field": "attribute", "key": "maple_ai.vendor.id", "op": "exists"}],
                "action": action,
            })),
        )]);
        assert!(invalid.is_empty(), "{invalid:?}");
        apply_traces(&rules, &mut request, &mut RuleStats::default()).expect("within budget");
        request.resource_spans[0].scope_spans[0].spans[0]
            .attributes
            .iter()
            .map(|kv| (kv.key.clone(), crate::telemetry::any_value_string(kv.value.as_ref().unwrap())))
            .collect()
    }

    fn redact(keys: &[&str], scopes: &[&str], method: &str) -> Value {
        json!({
            "_tag": "redact", "keys": keys, "detectors": [], "patterns": [],
            "scopes": scopes, "method": method,
        })
    }

    const FAILED_TOOL: &[(&str, &str)] = &[
        ("gen_ai.operation.name", "execute_tool"),
        ("gen_ai.tool.name", "lookup"),
        ("gen_ai.tool.call.result", "no user jane"),
        ("gen_ai.tool.description", "finds a user"),
        ("gen_ai.conversation.id", "conv-1"),
        ("session.id", "web-1"),
        ("error.type", "NotFound"),
    ];

    #[test]
    fn a_rule_on_a_key_reaches_the_stamps_copied_from_it() {
        let span = redact_stamped("t", FAILED_TOOL, None, redact(&["gen_ai.tool.call.result"], &["attributes"], "mask"));
        assert_eq!(span["gen_ai.tool.call.result"], MASK);
        assert_eq!(span["maple_ai.tool.error_result"], MASK);
        // What the rule does not name keeps its copy, and the span its verdicts.
        assert_eq!(span["maple_ai.tool.name"], "lookup");
        assert_eq!(span["maple_ai.tool.description"], "finds a user");
        assert_eq!(span["maple_ai.error"], "1");
        assert_eq!(span["maple_ai.session.id"], "conv-1");

        let span = redact_stamped("t", FAILED_TOOL, None, redact(&["*.result", "gen_ai.tool.description"], &["attributes"], "remove"));
        assert!(!span.contains_key("maple_ai.tool.error_result"), "{span:?}");
        assert!(!span.contains_key("maple_ai.tool.description"), "{span:?}");
    }

    #[test]
    fn a_rule_on_the_session_key_reaches_the_session_stamp() {
        let with = |key: &str, method: &str| {
            redact_stamped("t", FAILED_TOOL, None, redact(&[key], &["attributes"], method))
        };
        let hashed = with("gen_ai.conversation.id", "hash");
        assert_eq!(hashed["maple_ai.session.id"], hashed["gen_ai.conversation.id"]);
        assert_ne!(hashed["maple_ai.session.id"], "conv-1");
        // One mask on every span would make all sessions one.
        assert!(!with("gen_ai.conversation.id", "mask").contains_key("maple_ai.session.id"));
        // Not the key the session was read from.
        assert_eq!(with("session.id", "mask")["maple_ai.session.id"], "conv-1");
    }

    #[test]
    fn a_rule_on_a_native_claude_code_key_reaches_what_it_is_restated_as() {
        let prompt = redact_stamped(
            "claude_code.interaction",
            &[("user_prompt", "call jane")],
            None,
            redact(&["user_prompt"], &["attributes"], "mask"),
        );
        assert_eq!(prompt["gen_ai.input.messages"], MASK);

        let tool = |action| {
            redact_stamped(
                "claude_code.tool",
                &[("tool_name", "Bash"), ("full_command", "cat jane.txt")],
                Some(("stdout", "jane@example.com")),
                action,
            )
        };
        let command = tool(redact(&["full_command"], &["attributes"], "mask"));
        assert_eq!(command["gen_ai.tool.call.arguments"], MASK);
        assert!(command["gen_ai.tool.call.result"].contains("jane"));
        let output = tool(redact(&["stdout"], &["events"], "mask"));
        assert_eq!(output["gen_ai.tool.call.result"], MASK);
        assert!(output["gen_ai.tool.call.arguments"].contains("jane"));
        let mut emails = redact(&[], &["events"], "mask");
        emails["detectors"] = json!(["email"]);
        assert!(!tool(emails)["gen_ai.tool.call.result"].contains("jane"));
    }

    /// Stamps a request given as OTLP/JSON resource spans, then runs one rule over it.
    fn stamp_and_redact(resource_spans: Value, rule: Value) -> ExportTraceServiceRequest {
        let mut request: ExportTraceServiceRequest =
            serde_json::from_value(json!({ "resourceSpans": resource_spans })).unwrap();
        ai_session::stamp_trace_request(&mut request);
        let (rules, invalid) = compile(vec![("r".to_owned(), spec(rule))]);
        assert!(invalid.is_empty(), "{invalid:?}");
        apply_traces(&rules, &mut request, &mut RuleStats::default()).expect("within budget");
        request
    }

    fn otlp_span(name: &str, attributes: &[(&str, Value)]) -> Value {
        let attributes: Vec<Value> = attributes
            .iter()
            .map(|(key, value)| json!({ "key": key, "value": value }))
            .collect();
        json!({
            "traceId": "0af7651916cd43dd8448eb211c80319c", "spanId": "b7ad6b7169203331",
            "name": name, "attributes": attributes,
        })
    }

    fn text(value: &str) -> Value {
        json!({ "stringValue": value })
    }

    fn span_text(span: &Span, key: &str) -> Option<String> {
        let kv = span.attributes.iter().find(|kv| kv.key == key)?;
        Some(crate::telemetry::any_value_string(kv.value.as_ref()?))
    }

    #[test]
    fn a_rule_on_a_nested_key_reaches_the_serialized_copy() {
        let nested = json!({ "kvlistValue": { "values": [
            { "key": "logins", "value": { "arrayValue": { "values": [
                { "kvlistValue": { "values": [{ "key": "password", "value": text("hunter2") }] } },
            ] } } },
        ] } });
        let span = otlp_span("t", &[
            ("gen_ai.operation.name", text("execute_tool")),
            ("gen_ai.tool.name", text("lookup")),
            ("gen_ai.tool.call.result", nested),
            ("error.type", text("Denied")),
        ]);
        for method in ["mask", "hash", "remove"] {
            let request = stamp_and_redact(
                json!([{ "scopeSpans": [{ "spans": [span.clone()] }] }]),
                json!({
                    "signals": ["traces"], "conditions": [],
                    "action": redact(&["password"], &["attributes"], method),
                }),
            );
            let span = &request.resource_spans[0].scope_spans[0].spans[0];
            assert_eq!(span_text(span, "maple_ai.error").as_deref(), Some("1"));
            assert!(!format!("{:?}", span.attributes).contains("hunter2"), "{method}: {span:?}");
        }
    }

    #[test]
    fn a_rule_that_matches_only_the_execution_span_reaches_the_calls_copy() {
        let call = otlp_span("claude_code.tool", &[
            ("tool_name", text("Bash")),
            ("tool_use_id", text("toolu_1")),
        ]);
        let run = otlp_span("claude_code.tool.execution", &[
            ("tool_use_id", text("toolu_1")),
            ("success", text("false")),
            ("error_class", text("ShellError")),
            ("error", text("no user jane@example.com")),
        ]);
        let rule = |action: Value| {
            json!({
                "signals": ["traces"],
                "conditions": [
                    { "field": "name", "op": "eq", "value": "claude_code.tool.execution" },
                ],
                "action": action,
            })
        };
        let mut emails = redact(&[], &["attributes"], "mask");
        emails["detectors"] = json!(["email"]);
        for spans in [[call.clone(), run.clone()], [run, call]] {
            let apply = |action: Value| {
                let request = stamp_and_redact(
                    json!([{ "scopeSpans": [{
                        "scope": { "name": "com.anthropic.claude_code.tracing" }, "spans": spans,
                    }] }]),
                    rule(action),
                );
                let spans = &request.resource_spans[0].scope_spans[0].spans;
                assert!(!format!("{spans:?}").contains("jane"), "{spans:?}");
                spans.iter().find(|span| span.name == "claude_code.tool").unwrap().clone()
            };
            let masked = apply(redact(&["error"], &["attributes"], "mask"));
            assert_eq!(span_text(&masked, "gen_ai.tool.call.result").as_deref(), Some(MASK));
            assert_eq!(span_text(&masked, "maple_ai.tool.error_result").as_deref(), Some(MASK));
            // What the rule does not name stays.
            assert_eq!(span_text(&masked, "error.type").as_deref(), Some("ShellError"));
            assert_eq!(span_text(&masked, "gen_ai.tool.name").as_deref(), Some("Bash"));
            let removed = apply(redact(&["error"], &["attributes"], "remove"));
            assert_eq!(span_text(&removed, "maple_ai.tool.error_result"), None);
            assert_eq!(span_text(&removed, REDACTED_KEYS).as_deref(), Some(r#"["error"]"#));
            let scanned = apply(emails.clone());
            let result = span_text(&scanned, "maple_ai.tool.error_result").unwrap();
            assert!(result.contains("no user"), "only the email goes: {result}");
        }
    }

    #[test]
    fn a_copy_stays_only_when_every_text_its_source_lost_is_out_of_it() {
        let scan = |prompt: &str, pattern: &str| {
            let mut action = redact(&[], &["attributes"], "mask");
            action["patterns"] = json!([pattern]);
            let span = redact_stamped("claude_code.interaction", &[("user_prompt", prompt)], None, action);
            span["gen_ai.input.messages"].clone()
        };
        // As many matches as in the source, but on the wrapper's own text.
        assert_eq!(scan("SECRET", "^SECRET$|role"), MASK);
        assert_eq!(scan("SECRET", "^SECRET$"), MASK);
        // Escaped, the prompt's own word no longer starts at a boundary; the wrapper's still does.
        assert_eq!(scan("\nrole", r"\brole\b"), MASK);
        let kept = scan("mail SECRET and SECRET", "SECRET");
        assert!(kept.contains("mail") && !kept.contains("SECRET"), "{kept}");
        let escaped = scan("say \"hi\" twice", r#"\\?"hi\\?""#);
        assert!(escaped.contains("twice") && !escaped.contains("hi"), "{escaped}");
    }

    #[test]
    fn a_rule_on_the_prompt_leaves_messages_the_sender_wrote() {
        let own = r#"[{"role":"user","parts":[]}]"#;
        let span = redact_stamped(
            "claude_code.interaction",
            &[("user_prompt", "my prompt"), ("gen_ai.input.messages", own)],
            None,
            redact(&["user_prompt"], &["attributes"], "mask"),
        );
        assert_eq!(span["user_prompt"], MASK);
        assert_eq!(span["gen_ai.input.messages"], own);
    }

    #[test]
    fn an_events_rule_leaves_a_result_the_sender_wrote() {
        let span = redact_stamped(
            "claude_code.tool",
            &[("tool_name", "Bash"), ("gen_ai.tool.call.result", "public result")],
            Some(("stdout", "private output")),
            redact(&["stdout"], &["events"], "remove"),
        );
        assert_eq!(span["gen_ai.tool.call.result"], "public result");
    }

    #[test]
    fn an_events_rule_reaches_the_output_copy_by_the_events_key_only() {
        let apply = |key: &str| {
            redact_stamped(
                "claude_code.tool",
                &[("tool_name", "Bash")],
                Some(("output", "hello")),
                redact(&[key], &["events"], "remove"),
            )
        };
        let own = apply("gen_ai.tool.call.result");
        assert_eq!(own["gen_ai.tool.call.result"], r#"{"output":"hello"}"#);
        assert!(!own.contains_key(REDACTED_KEYS));
        let named = apply("output");
        assert!(!named.contains_key("gen_ai.tool.call.result"));
        assert_eq!(named[REDACTED_KEYS], r#"["output"]"#);
    }

    #[test]
    fn a_rule_reaches_a_copy_whose_vendor_an_earlier_rule_took_away() {
        let span = otlp_span("claude_code.interaction", &[("user_prompt", text("my prompt"))]);
        let spans = json!([{ "scopeSpans": [{
            "scope": { "name": "com.anthropic.claude_code.tracing" }, "spans": [span],
        }] }]);
        let rule = |key: &str, method: &str| {
            spec(json!({
                "signals": ["traces"], "conditions": [],
                "action": redact(&[key], &["attributes"], method),
            }))
        };
        for method in ["mask", "remove"] {
            for keys in [["*.id", "user_prompt"], ["user_prompt", "*.id"]] {
                let mut request: ExportTraceServiceRequest =
                    serde_json::from_value(json!({ "resourceSpans": spans.clone() })).unwrap();
                ai_session::stamp_trace_request(&mut request);
                assert!(format!("{request:?}").matches("my prompt").count() > 1, "{request:?}");
                let named = keys.map(|key| (key.to_owned(), rule(key, method)));
                let (rules, invalid) = compile(named.into());
                assert!(invalid.is_empty(), "{invalid:?}");
                apply_traces(&rules, &mut request, &mut RuleStats::default()).expect("within budget");
                assert!(!format!("{request:?}").contains("my prompt"), "{method} {keys:?}");
            }
        }
    }

    #[test]
    fn a_rule_on_the_model_asked_for_keeps_the_one_that_answered() {
        for (key, kept) in [("gen_ai.request.model", true), ("gen_ai.response.model", false)] {
            let request = stamp_and_redact(
                json!([{ "scopeSpans": [{ "scope": { "name": "openrouter" }, "spans": [otlp_span(
                    "chat",
                    &[
                        ("gen_ai.operation.name", text("chat")),
                        ("gen_ai.request.model", text("openrouter/auto")),
                        ("gen_ai.response.model", text("anthropic/claude-sonnet-4.5")),
                    ],
                )] }] }]),
                json!({
                    "signals": ["traces"], "conditions": [],
                    "action": redact(&[key], &["attributes"], "remove"),
                }),
            );
            let attributes = &request.resource_spans[0].scope_spans[0].spans[0].attributes;
            assert!(attributes.iter().any(|attr| attr.key == "maple_ai.vendor.id"), "{attributes:?}");
            assert_eq!(attributes.iter().any(|attr| attr.key == "maple_ai.model"), kept, "{key}");
        }
    }

    #[test]
    fn a_secret_the_scan_cuts_in_two_leaves_nothing_in_the_copy() {
        let token = format!("Bearer {}sensitiveSuffix", "a".repeat(12));
        let mut span = otlp_span("claude_code.tool", &[("tool_name", text("Bash"))]);
        span["events"] = json!([{
            "name": "tool.output",
            "attributes": [
                { "key": "stderr", "value": text(&"x".repeat(SCAN_BYTES - 42)) },
                { "key": "stdout", "value": text(&token) },
            ],
        }]);
        let mut action = redact(&[], &["attributes", "events"], "mask");
        action["detectors"] = json!(["api_token"]);
        let request = stamp_and_redact(
            json!([{ "scopeSpans": [{
                "scope": { "name": "com.anthropic.claude_code.tracing" }, "spans": [span],
            }] }]),
            json!({ "signals": ["traces"], "conditions": [], "action": action }),
        );
        assert!(!format!("{request:?}").contains("sensitiveSuffix"));
    }

    #[test]
    fn a_copy_whose_secret_the_scan_cannot_reach_is_masked_whole() {
        // Past the scanned bytes in the copy, at the start of its own value in the source.
        let output = json!({
            "name": "tool.output",
            "attributes": [
                { "key": "stderr", "value": text(&"x".repeat(SCAN_BYTES)) },
                { "key": "stdout", "value": text("jane@example.com") },
            ],
        });
        let mut span = otlp_span("claude_code.tool", &[("tool_name", text("Bash"))]);
        span["events"] = json!([output]);
        for scopes in [&["events"][..], &["attributes", "events"]] {
            let mut action = redact(&[], scopes, "mask");
            action["detectors"] = json!(["email"]);
            let request = stamp_and_redact(
                json!([{ "scopeSpans": [{
                    "scope": { "name": "com.anthropic.claude_code.tracing" }, "spans": [span.clone()],
                }] }]),
                json!({ "signals": ["traces"], "conditions": [], "action": action }),
            );
            let span = &request.resource_spans[0].scope_spans[0].spans[0];
            assert_eq!(span_text(span, "gen_ai.tool.call.result").as_deref(), Some(MASK));
        }
    }

    #[test]
    fn doubles_format_like_the_ts_engine() {
        let cases = [
            (f64::INFINITY, "inf"),
            (f64::NEG_INFINITY, "-inf"),
            (f64::NAN, "NaN"),
            (-0.0, "-0"),
            (1e21, "1000000000000000000000"),
            (1.5e-7, "0.00000015"),
            (2.0, "2"),
        ];
        for (value, expected) in cases {
            assert_eq!(format_double(value), expected, "formatting {value}");
        }
    }

    mod properties {
        use super::*;
        use opentelemetry_proto::tonic::common::v1::{ArrayValue, KeyValueList};
        use proptest::prelude::*;

        const KEYS: [&str; 8] = [
            "service.name", "org_id", "maple_org_id", "user.email", "password", "maple_ai.prompt", "a", "",
        ];

        fn text() -> impl Strategy<Value = String> {
            prop_oneof![
                any::<String>(),
                "[a-z@. 0-9é日😀\n-]{0,40}",
                Just("jane.doe+x@example.co.uk 4111 1111 1111 1111".to_owned()),
                (0usize..64).prop_map(|extra| format!("{}a@b.co", "é".repeat(SCAN_BYTES / 2 - 32 + extra))),
            ]
        }

        fn value() -> impl Strategy<Value = AnyValue> {
            let leaf = prop_oneof![
                text().prop_map(|text| any_value::Value::StringValue(text)),
                any::<i64>().prop_map(any_value::Value::IntValue),
                any::<f64>().prop_map(any_value::Value::DoubleValue),
                any::<bool>().prop_map(any_value::Value::BoolValue),
                proptest::collection::vec(any::<u8>(), 0..8).prop_map(any_value::Value::BytesValue),
            ]
            .prop_map(|inner| AnyValue { value: Some(inner) });
            leaf.prop_recursive(3, 24, 4, |inner| {
                prop_oneof![
                    proptest::collection::vec(inner.clone(), 0..4).prop_map(|values| AnyValue {
                        value: Some(any_value::Value::ArrayValue(ArrayValue { values })),
                    }),
                    proptest::collection::vec((proptest::sample::select(&KEYS[..]), inner), 0..4).prop_map(
                        |entries| AnyValue {
                            value: Some(any_value::Value::KvlistValue(KeyValueList {
                                values: entries
                                    .into_iter()
                                    .map(|(key, value)| KeyValue { key: key.to_owned(), value: Some(value), ..Default::default() })
                                    .collect(),
                            })),
                        }
                    ),
                ]
            })
        }

        fn attributes() -> impl Strategy<Value = Vec<KeyValue>> {
            proptest::collection::vec((proptest::sample::select(&KEYS[..]), value()), 0..6).prop_map(|entries| {
                entries
                    .into_iter()
                    .map(|(key, value)| KeyValue { key: key.to_owned(), value: Some(value), ..Default::default() })
                    .collect()
            })
        }

        proptest! {
            #![proptest_config(ProptestConfig::with_cases(256))]

            /// Rules come from Postgres; a row the API never validated must be skipped, not crash the gateway.
            #[test]
            fn compiling_any_rule_never_panics(
                pattern in any::<String>(),
                key in any::<String>(),
                value in any::<String>(),
                op in proptest::sample::select(&["eq", "regex", "in", "lt", "gte", "exists", "prefix"][..]),
                field in proptest::sample::select(&["attribute", "body", "severity", "span_kind", "name"][..]),
            ) {
                let rule = json!({
                    "signals": ["logs", "traces"],
                    "conditions": [{ "field": field, "key": key, "op": op, "value": value, "values": [value] }],
                    "action": { "_tag": "redact", "keys": [key], "detectors": ["email"], "patterns": [pattern], "scopes": ["attributes", "body"], "method": "hash" },
                });
                if let Ok(spec) = serde_json::from_value::<IngestRuleSpec>(rule) {
                    drop(CompiledRules::compile(vec![("r".to_owned(), spec)], "salt".to_owned()));
                }
            }

            /// Redaction walks arbitrary nesting without panicking and never touches a top-level protected key.
            #[test]
            fn redaction_keeps_top_level_protected_keys(
                attributes in attributes(),
                method in proptest::sample::select(&["mask", "hash", "remove"][..]),
            ) {
                let rule = spec(json!({
                    "signals": ["logs"],
                    "conditions": [],
                    "action": { "_tag": "redact", "keys": ["*"], "detectors": ["email", "credit_card", "jwt", "api_token", "ipv4", "ipv6", "phone", "iban"], "patterns": ["[a-z]+"], "scopes": ["attributes", "resource", "body"], "method": method },
                }));
                let (rules, invalid) = compile(vec![("r".to_owned(), rule)]);
                prop_assert!(invalid.is_empty());
                let protected = |kvs: &[KeyValue]| -> Vec<KeyValue> {
                    kvs.iter().filter(|kv| is_protected_key(&kv.key)).cloned().collect()
                };
                let before = protected(&attributes);
                let mut request = ExportLogsServiceRequest {
                    resource_logs: vec![ResourceLogs {
                        resource: Some(Resource { attributes: attributes.clone(), ..Default::default() }),
                        scope_logs: vec![ScopeLogs {
                            log_records: vec![LogRecord {
                                attributes,
                                body: Some(AnyValue { value: Some(any_value::Value::StringValue("a@b.co".to_owned())) }),
                                ..Default::default()
                            }],
                            ..Default::default()
                        }],
                        ..Default::default()
                    }],
                };
                apply_logs(&rules, &mut request, &mut RuleStats::default()).expect("within budget");
                let resource_logs = &request.resource_logs[0];
                prop_assert_eq!(protected(&resource_logs.scope_logs[0].log_records[0].attributes), before.clone());
                prop_assert_eq!(protected(resource_attributes(resource_logs.resource.as_ref())), before);
            }
        }
    }

    #[test]
    fn drop_fixtures_conform() {
        run_fixtures(DROP_FIXTURES);
    }

    #[test]
    fn parse_fixtures_conform() {
        run_fixtures(PARSE_FIXTURES);
    }

    #[test]
    fn redact_fixtures_conform() {
        run_fixtures(REDACT_FIXTURES);
    }

    fn spec(value: Value) -> IngestRuleSpec {
        serde_json::from_value(value).expect("rule spec")
    }

    fn compile(rules: Vec<(RuleId, IngestRuleSpec)>) -> (CompiledRules, Vec<InvalidRule>) {
        CompiledRules::compile(rules, "salt".to_owned()).expect("within the regex budget")
    }

    /// Every copy of string-table text a profiles pass inlines is charged first, so a refusal
    /// stops the pass before the copies outgrow what the caller allows.
    #[test]
    fn redacting_profiles_charges_each_inlined_copy_first() {
        use opentelemetry_proto::tonic::profiles::v1development::{KeyValueAndUnit, ProfilesDictionary};
        const TEXT: usize = 64 * 1024;
        const LIMIT: u64 = 1024 * 1024;
        let (rules, _) = compile(vec![(
            "mask".to_owned(),
            spec(serde_json::json!({
                "signals": ["logs"], "conditions": [],
                "action": { "_tag": "redact", "keys": [], "detectors": ["email"], "patterns": [],
                    "scopes": ["attributes"], "method": "mask" }
            })),
        )]);
        let shared = KeyValueAndUnit {
            key_strindex: 1,
            value: Some(AnyValue {
                value: Some(any_value::Value::StringValueStrindex(2)),
            }),
            ..KeyValueAndUnit::default()
        };
        let mut request = ExportProfilesServiceRequest {
            dictionary: Some(ProfilesDictionary {
                string_table: vec![String::new(), "k".to_owned(), "x".repeat(TEXT)],
                attribute_table: vec![shared; 1_000],
                ..ProfilesDictionary::default()
            }),
            ..ExportProfilesServiceRequest::default()
        };
        let mut charged = 0u64;
        let outcome = redact_profiles(&rules, &mut request, &mut RuleStats::default(), |bytes| {
            charged += bytes;
            charged <= LIMIT
        });
        assert_eq!(outcome, Err(ProfileRedactError::OverMemoryBudget));
        // Stopped at the first copy past the limit: never the whole 64 MiB.
        assert!(charged > LIMIT && charged <= LIMIT + TEXT as u64, "{charged}");
    }

    fn string_kv(key: &str, value: &str) -> KeyValue {
        KeyValue {
            key: key.to_owned(),
            value: string_value(value.to_owned()),
            ..Default::default()
        }
    }

    fn named_span(name: &str) -> Span {
        Span {
            name: name.to_owned(),
            trace_id: vec![1; 16],
            attributes: vec![string_kv("k", "v")],
            ..Default::default()
        }
    }

    fn traces_request(resources: Vec<(&str, Vec<Span>)>) -> ExportTraceServiceRequest {
        ExportTraceServiceRequest {
            resource_spans: resources
                .into_iter()
                .map(|(service, spans)| ResourceSpans {
                    resource: Some(Resource {
                        attributes: vec![string_kv("service.name", service)],
                        ..Default::default()
                    }),
                    scope_spans: vec![ScopeSpans {
                        spans,
                        ..Default::default()
                    }],
                    ..Default::default()
                })
                .collect(),
        }
    }

    fn drop_spans_named(name: &str) -> IngestRuleSpec {
        spec(json!({
            "signals": ["traces"],
            "conditions": [{ "field": "name", "op": "eq", "value": name }],
            "action": { "_tag": "drop", "keepPercent": 0 }
        }))
    }

    fn sample_spans(keep_percent: u8) -> IngestRuleSpec {
        spec(json!({
            "signals": ["traces", "logs"],
            "conditions": [],
            "action": { "_tag": "drop", "keepPercent": keep_percent }
        }))
    }

    /// A span of a trace the shared fixtures show a 10% rule keeps.
    fn kept_span() -> Span {
        Span {
            trace_id: decode_hex("a3ce929d0e0e47364bf92f3577b34da6"),
            ..named_span("kept")
        }
    }

    fn sample_rate(span: &Span) -> Option<String> {
        let found = span.attributes.iter().rev().find(|kv| kv.key == "SampleRate")?;
        found.value.as_ref().map(crate::telemetry::any_value_string)
    }

    fn sampled(rules: Vec<IngestRuleSpec>, span: Span) -> Option<String> {
        let specs = rules.into_iter().enumerate();
        let (rules, _) = compile(specs.map(|(index, rule)| (format!("r{index}"), rule)).collect());
        let mut request = traces_request(vec![("api", vec![span])]);
        apply_traces(&rules, &mut request, &mut RuleStats::default()).expect("within budget");
        let span = &request.resource_spans[0].scope_spans[0].spans[0];
        sample_rate(span)
    }

    #[test]
    fn a_sampling_rule_weighs_the_spans_it_keeps_so_counts_stay_whole() {
        const SENT: u32 = 2_000;
        let spans = (0..SENT).map(|index| Span {
            trace_id: [index.to_be_bytes(), [7; 4], [7; 4], [7; 4]].concat(),
            ..named_span("op")
        });
        let (rules, _) = compile(vec![("sample".to_owned(), sample_spans(25))]);
        let mut request = traces_request(vec![("api", spans.collect())]);
        let mut stats = RuleStats::default();
        apply_traces(&rules, &mut request, &mut stats).expect("within budget");

        let kept = &request.resource_spans[0].scope_spans[0].spans;
        assert!(kept.len() < 600, "a quarter is kept, not {}", kept.len());
        for span in kept {
            assert_eq!(sample_rate(span).as_deref(), Some("4"));
        }
        // What the read side sums: within a tenth of the spans that were sent.
        let estimated = 4 * u32::try_from(kept.len()).expect("few spans");
        assert!(estimated.abs_diff(SENT) < SENT / 10, "{estimated} of {SENT}");

        // The weight is Maple's, not the sender's: metering takes its bytes back out.
        let mut unweighted = request.clone();
        for span in &mut unweighted.resource_spans[0].scope_spans[0].spans {
            span.attributes.retain(|kv| kv.key != "SampleRate");
        }
        let billed = i64::try_from(request.encoded_len()).expect("small") - stats.parse_size_change;
        assert_eq!(billed, i64::try_from(unweighted.encoded_len()).expect("small"));
    }

    #[test]
    fn a_sampling_weight_that_tips_the_spans_length_prefix_is_metered_out_whole() {
        // One byte short of a two-byte length prefix, so the weight's attribute tips it.
        let mut span = kept_span();
        while span.encoded_len() < 127 {
            span.name.push('x');
        }
        assert_eq!(span.encoded_len(), 127);
        let (rules, _) = compile(vec![("sample".to_owned(), sample_spans(50))]);
        let mut request = traces_request(vec![("api", vec![span])]);
        let sent = i64::try_from(request.encoded_len()).expect("small");
        let mut stats = RuleStats::default();
        apply_traces(&rules, &mut request, &mut stats).expect("within budget");

        let kept = &request.resource_spans[0].scope_spans[0].spans[0];
        assert_eq!(sample_rate(kept).as_deref(), Some("2"));
        assert!(kept.encoded_len() > 127);
        assert_eq!(i64::try_from(request.encoded_len()).expect("small") - stats.parse_size_change, sent);
        // Row admission reserves the attribute the gateway wrote: its key, its text and its slot.
        let written = "SampleRate".len() + "2".len() + size_of::<KeyValue>();
        assert!(stats.parse_heap_added >= written as u64, "{}", stats.parse_heap_added);
    }

    #[test]
    fn a_sampling_weight_that_tips_an_enclosing_length_prefix_is_metered_out_whole() {
        fn scope_len(request: &ExportTraceServiceRequest) -> usize {
            request.resource_spans[0].scope_spans[0].encoded_len()
        }
        fn resource_len(request: &ExportTraceServiceRequest) -> usize {
            request.resource_spans[0].encoded_len()
        }
        let rules = vec![("sample".to_owned(), sample_spans(50)), ("drop".to_owned(), drop_spans_named("gone"))];
        let (rules, _) = compile(rules);
        for container_len in [scope_len, resource_len] {
            // Alone, the kept span leaves its container one byte short of a two-byte prefix.
            let mut kept = kept_span();
            while container_len(&traces_request(vec![("api", vec![kept.clone()])])) < 127 {
                kept.name.push('x');
            }
            let mut request = traces_request(vec![("api", vec![named_span("gone"), kept])]);
            let mut stats = RuleStats::default();
            apply_traces(&rules, &mut request, &mut stats).expect("within budget");
            assert_eq!(stats.total.dropped, 1);
            assert!(container_len(&request) > 127);

            let mut unweighted = request.clone();
            for span in &mut unweighted.resource_spans[0].scope_spans[0].spans {
                span.attributes.retain(|kv| kv.key != "SampleRate");
            }
            assert_eq!(container_len(&unweighted), 127);
            let billed = i64::try_from(request.encoded_len()).expect("small") - stats.parse_size_change;
            assert_eq!(billed, i64::try_from(unweighted.encoded_len()).expect("small"));
        }
    }

    #[test]
    fn a_sampling_weight_shorter_than_the_text_it_replaces_gives_back_a_prefix_byte() {
        // The carried weight reads as 1, so the rule writes "2" over 22 characters.
        let carried = Span {
            attributes: vec![string_kv("SampleRate", "1.00000000000000000000")],
            ..kept_span()
        };
        let rules = vec![("sample".to_owned(), sample_spans(50)), ("drop".to_owned(), drop_spans_named("gone"))];
        let (rules, _) = compile(rules);
        // Alone, the span puts its scope on the first length that needs a two-byte prefix.
        let mut kept = carried;
        let scope_len = |request: &ExportTraceServiceRequest| request.resource_spans[0].scope_spans[0].encoded_len();
        while scope_len(&traces_request(vec![("api", vec![kept.clone()])])) < 128 {
            kept.name.push('x');
        }
        let sent = traces_request(vec![("api", vec![kept.clone()])]);
        let mut request = traces_request(vec![("api", vec![named_span("gone"), kept])]);
        let mut stats = RuleStats::default();
        apply_traces(&rules, &mut request, &mut stats).expect("within budget");

        assert_eq!(stats.total.dropped, 1);
        assert!(scope_len(&request) < 128);
        assert!(stats.parse_size_change < 0, "{}", stats.parse_size_change);
        // What is billed for the kept span is what it was sent as, the lost prefix byte included.
        let billed = i64::try_from(request.encoded_len()).expect("small") - stats.parse_size_change;
        assert_eq!(billed, i64::try_from(sent.encoded_len()).expect("small"));
    }

    #[test]
    fn a_sampling_rule_multiplies_into_the_weight_a_span_already_carries() {
        let own = Span {
            attributes: vec![string_kv("SampleRate", "10")],
            ..kept_span()
        };
        assert_eq!(sampled(vec![sample_spans(50)], own).as_deref(), Some("20"));
        // A head sampler's threshold of one half, read as the warehouse reads it.
        let head_sampled = Span {
            trace_state: "ot=th:8".to_owned(),
            ..kept_span()
        };
        assert_eq!(sampled(vec![sample_spans(50)], head_sampled).as_deref(), Some("4"));
        // Every matching rule drew from one bucket, so the strictest decided.
        let rules = vec![sample_spans(50), sample_spans(10)];
        assert_eq!(sampled(rules, kept_span()).as_deref(), Some("10"));
        assert_eq!(sampled(vec![sample_spans(100)], kept_span()), None);
    }

    #[test]
    fn empty_rules_leave_the_request_untouched() {
        let (rules, invalid) = compile(Vec::new());
        assert!(rules.is_empty());
        assert!(invalid.is_empty());
        let mut request = traces_request(vec![("api", vec![named_span("a")])]);
        let before = request.clone();
        let mut stats = RuleStats::default();
        apply_traces(&rules, &mut request, &mut stats).expect("within budget");
        assert_eq!(request, before);
        assert_eq!(stats, RuleStats::default());
    }

    #[test]
    fn invalid_non_redact_rules_are_skipped_while_invalid_redact_rules_fail_closed() {
        let bad_pattern = spec(json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "redact", "keys": [], "detectors": [], "patterns": ["(unclosed"],
                "scopes": ["attributes"], "method": "mask" }
        }));
        let bad_redact_condition = spec(json!({
            "signals": ["logs"],
            "conditions": [{ "field": "body", "op": "regex", "value": "[a-" }],
            "action": { "_tag": "redact", "keys": ["secret"], "detectors": [], "patterns": [],
                "scopes": ["attributes"], "method": "mask" }
        }));
        let bad_drop_condition = spec(json!({
            "signals": ["logs"],
            "conditions": [{ "field": "body", "op": "regex", "value": "[a-" }],
            "action": { "_tag": "drop", "keepPercent": 0 }
        }));

        // A failing non-redact rule is reported and skipped so other rules still compile.
        let (compiled, invalid) = compile(vec![
            ("bad-condition".to_owned(), bad_drop_condition),
            ("good".to_owned(), drop_spans_named("x")),
        ]);
        assert_eq!(compiled.rule_ids(), ["good".to_owned()]);
        let ids: Vec<&str> = invalid.iter().map(|rule| rule.id.as_str()).collect();
        assert_eq!(ids, ["bad-condition"]);

        // A failing redact rule (pattern OR condition) blocks ONLY its covered signals.
        let (compiled_pattern, invalid_pattern) = compile(vec![
            ("bad-pattern".to_owned(), bad_pattern),
            ("good".to_owned(), drop_spans_named("x")),
        ]);
        assert_eq!(compiled_pattern.rule_ids(), ["good".to_owned()]);
        assert_eq!(invalid_pattern.len(), 1);
        assert_eq!(invalid_pattern[0].id, "bad-pattern");
        assert!(compiled_pattern.is_signal_blocked(IngestSignal::Logs));
        assert!(!compiled_pattern.is_signal_blocked(IngestSignal::Traces));
        assert!(!compiled_pattern.is_signal_blocked(IngestSignal::Metrics));
        assert!(compiled_pattern.has_blocked_signals());

        let (compiled_cond, invalid_cond) =
            compile(vec![("bad-redact-cond".to_owned(), bad_redact_condition)]);
        assert_eq!(invalid_cond.len(), 1);
        assert_eq!(invalid_cond[0].id, "bad-redact-cond");
        assert!(compiled_cond.is_signal_blocked(IngestSignal::Logs));
        assert!(!compiled_cond.is_signal_blocked(IngestSignal::Traces));
    }

    #[test]
    fn drops_are_counted_on_the_first_dropping_rule() {
        let rules = vec![
            ("first".to_owned(), drop_spans_named("health")),
            ("second".to_owned(), drop_spans_named("health")),
        ];
        let (compiled, _) = compile(rules);
        let dropped = named_span("health");
        let dropped_bytes = u64::try_from(dropped.encoded_len()).expect("small span");
        let mut request = traces_request(vec![("api", vec![dropped, named_span("checkout")])]);
        let mut stats = RuleStats::default();
        apply_traces(&compiled, &mut request, &mut stats).expect("within budget");

        let names: Vec<&str> = request.resource_spans[0].scope_spans[0]
            .spans
            .iter()
            .map(|span| span.name.as_str())
            .collect();
        assert_eq!(names, ["checkout"]);
        let first = RuleCounters {
            matched: 1,
            dropped: 1,
            dropped_bytes,
            redacted_values: 0,
            parse_failed: 0,
        };
        assert_eq!(stats.per_rule, [first, RuleCounters { matched: 1, ..RuleCounters::default() }]);
        assert_eq!(stats.total.dropped_bytes, dropped_bytes);
    }

    #[test]
    fn emptied_scopes_and_resources_are_removed() {
        let rules = vec![("health".to_owned(), drop_spans_named("health"))];
        let (compiled, _) = compile(rules);
        let mut request = traces_request(vec![
            ("api", vec![named_span("health")]),
            ("web", vec![named_span("render")]),
        ]);
        apply_traces(&compiled, &mut request, &mut RuleStats::default()).expect("within budget");
        let services: Vec<Option<Value>> = request
            .resource_spans
            .iter()
            .map(|rs| from_kvs(resource_attributes(rs.resource.as_ref())).get("service.name").cloned())
            .collect();
        assert_eq!(services, [Some(json!("web"))]);
    }

    #[test]
    fn metric_drops_ignore_keep_percent_and_remove_emptied_metrics() {
        let rule = spec(json!({
            "signals": ["metrics"],
            "conditions": [{ "field": "name", "op": "prefix", "value": "process." }],
            "action": { "_tag": "drop", "keepPercent": 50 }
        }));
        let (compiled, _) = compile(vec![("process".to_owned(), rule)]);
        let sum = Metric {
            name: "process.cpu".to_owned(),
            data: Some(metric::Data::Sum(Sum {
                data_points: vec![number_point(Vec::new()), number_point(Vec::new())],
                ..Default::default()
            })),
            ..Default::default()
        };
        let duration = gauge("http.server.duration", vec![number_point(Vec::new())]);
        let mut request = metrics_request(None, vec![sum, duration]);
        let mut stats = RuleStats::default();
        apply_metrics(&compiled, &mut request, &mut stats).expect("within budget");

        let names: Vec<&str> = request.resource_metrics[0].scope_metrics[0]
            .metrics
            .iter()
            .map(|metric| metric.name.as_str())
            .collect();
        assert_eq!(names, ["http.server.duration"]);
        assert_eq!(stats.total.dropped, 2);
    }

    #[test]
    fn attribute_scope_redacts_metric_exemplars() {
        let rule = spec(json!({
            "signals": ["metrics"],
            "conditions": [],
            "action": { "_tag": "redact", "keys": [], "detectors": ["email"], "patterns": [],
                "scopes": ["attributes"], "method": "mask" }
        }));
        let (compiled, _) = compile(vec![("email".to_owned(), rule)]);
        let mut point = number_point(vec![string_kv("user", "a@b.co")]);
        point.exemplars = vec![Exemplar {
            filtered_attributes: vec![string_kv("enduser.email", "c@d.io")],
            ..Default::default()
        }];
        let mut request = metrics_request(None, vec![gauge("http.server.duration", vec![point])]);
        apply_metrics(&compiled, &mut request, &mut RuleStats::default()).expect("within budget");

        let Some(metric::Data::Gauge(data)) = &request.resource_metrics[0].scope_metrics[0].metrics[0].data
        else {
            panic!("the gauge changed kind");
        };
        let point = &data.data_points[0];
        assert_eq!(
            Value::Object(from_kvs(&point.attributes)),
            json!({ "user": "[REDACTED:email]" })
        );
        assert_eq!(
            Value::Object(from_kvs(&point.exemplars[0].filtered_attributes)),
            json!({ "enduser.email": "[REDACTED:email]" })
        );
    }

    #[test]
    fn resource_redaction_waits_until_every_record_was_evaluated() {
        let mask_host = spec(json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "redact", "keys": ["host.name"], "detectors": [], "patterns": [],
                "scopes": ["resource"], "method": "mask" }
        }));
        let mask_k_on_h1 = spec(json!({
            "signals": ["logs"],
            "conditions": [{ "field": "resource_attribute", "key": "host.name", "op": "eq", "value": "h1" }],
            "action": { "_tag": "redact", "keys": ["k"], "detectors": [], "patterns": [],
                "scopes": ["attributes"], "method": "mask" }
        }));
        let rules = vec![("host".to_owned(), mask_host), ("k".to_owned(), mask_k_on_h1)];
        let (compiled, _) = compile(rules);
        let record = LogRecord {
            attributes: vec![string_kv("k", "secret")],
            ..Default::default()
        };
        let mut request = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                resource: Some(Resource {
                    attributes: vec![string_kv("service.name", "api"), string_kv("host.name", "h1")],
                    ..Default::default()
                }),
                scope_logs: vec![ScopeLogs {
                    log_records: vec![record.clone(), record],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let mut stats = RuleStats::default();
        apply_logs(&compiled, &mut request, &mut stats).expect("within budget");

        let resource_logs = &request.resource_logs[0];
        assert_eq!(
            Value::Object(from_kvs(resource_attributes(resource_logs.resource.as_ref()))),
            json!({ "service.name": "api", "host.name": "[REDACTED]" })
        );
        let records: Vec<Value> = resource_logs.scope_logs[0]
            .log_records
            .iter()
            .map(|record| Value::Object(from_kvs(&record.attributes)))
            .collect();
        assert_eq!(records, [json!({ "k": "[REDACTED]" }), json!({ "k": "[REDACTED]" })]);
        assert_eq!(stats.per_rule[0].redacted_values, 1);
        assert_eq!(stats.per_rule[1].redacted_values, 2);
    }

    /// A rule that masks one custom pattern in every log attribute and body.
    fn mask_pattern(pattern: &str) -> IngestRuleSpec {
        spec(json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "redact", "keys": [], "detectors": [], "patterns": [pattern],
                "scopes": ["attributes", "body"], "method": "mask" }
        }))
    }

    /// One log record with `values` attributes of `bytes` bytes each.
    fn logs_with_values(values: usize, bytes: usize) -> ExportLogsServiceRequest {
        let attributes = (0..values)
            .map(|index| string_kv(&format!("v{index}"), &format!("{}a@b.co", "x".repeat(bytes - 6))))
            .collect();
        ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs {
                    log_records: vec![LogRecord { attributes, ..Default::default() }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        }
    }

    fn log_with_body(body: &str) -> LogRecord {
        LogRecord {
            body: Some(AnyValue { value: Some(any_value::Value::StringValue(body.to_owned())) }),
            ..Default::default()
        }
    }

    #[test]
    fn parse_rules_count_the_logs_they_ran_on_and_their_failures() {
        let (rules, invalid) = compile(vec![
            (
                "json".to_owned(),
                spec(json!({
                    "signals": ["logs"],
                    "conditions": [],
                    "action": {"_tag": "parse", "steps": [{"_tag": "json", "source": "body"}]}
                })),
            ),
            (
                "drop".to_owned(),
                spec(json!({
                    "signals": ["logs"],
                    "conditions": [{"field": "body", "op": "contains", "value": "noise"}],
                    "action": {"_tag": "drop", "keepPercent": 0}
                })),
            ),
        ]);
        assert!(invalid.is_empty(), "{invalid:?}");
        let mut request = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs {
                    log_records: vec![
                        log_with_body(r#"{"a":1}"#),
                        log_with_body("plain text"),
                        log_with_body("noise, dropped before parsing"),
                    ],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let mut stats = RuleStats::default();
        apply_logs(&rules, &mut request, &mut stats).expect("within budget");
        let records = &request.resource_logs[0].scope_logs[0].log_records;
        assert_eq!(records.len(), 2);
        assert_eq!(from_kvs(&records[0].attributes), json!({"a": 1}).as_object().cloned().unwrap_or_default());
        assert_eq!(
            from_kvs(&records[1].attributes),
            json!({PARSE_ERROR_KEY: "json: not valid JSON"}).as_object().cloned().unwrap_or_default()
        );
        assert_eq!(
            stats.per_rule[0],
            RuleCounters { matched: 2, parse_failed: 1, ..RuleCounters::default() },
            "the dropped log is never parsed"
        );
        assert_eq!(stats.per_rule[1].dropped, 1);
    }

    #[test]
    fn parsing_never_changes_what_a_batch_is_metered_on() {
        let drop_noise = json!({
            "signals": ["logs"],
            "conditions": [{"field": "body", "op": "contains", "value": "noise"}],
            "action": {"_tag": "drop", "keepPercent": 0}
        });
        let parse_json = json!({
            "signals": ["logs"],
            "conditions": [],
            "action": {"_tag": "parse", "steps": [{"_tag": "json", "source": "body"}]}
        });
        let batch = || ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs {
                    log_records: vec![
                        log_with_body(r#"{"order":{"id":"ord_1","total":42.5},"user":"u_1"}"#),
                        log_with_body("noise, dropped"),
                    ],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let metered = |rules: Vec<Value>| {
            let specs = rules
                .into_iter()
                .enumerate()
                .map(|(index, rule)| (format!("r{index}"), spec(rule)))
                .collect();
            let (rules, _) = compile(specs);
            let mut request = batch();
            let mut stats = RuleStats::default();
            apply_logs(&rules, &mut request, &mut stats).expect("within budget");
            (request.encoded_len() as i64 - stats.parse_size_change, stats.total.dropped_bytes)
        };
        let without = metered(vec![drop_noise.clone()]);
        let with = metered(vec![drop_noise, parse_json]);
        assert_eq!(with, without, "(kept bytes as sent, dropped bytes) must not depend on parsing");
    }

    #[test]
    fn removed_keys_note_never_raises_the_bill() {
        let remove_id = json!({
            "signals": ["logs"],
            "conditions": [],
            "action": {"_tag": "redact", "keys": ["id"], "detectors": [], "patterns": [],
                       "scopes": ["attributes"], "method": "remove"}
        });
        let mut record = log_with_body("hello");
        record.attributes.push(string_kv("id", "1"));
        let mut request = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs { log_records: vec![record], ..Default::default() }],
                ..Default::default()
            }],
        };
        let sent = request.encoded_len() as i64;
        let (rules, _) = compile(vec![("remove".to_owned(), spec(remove_id))]);
        let mut stats = RuleStats::default();
        apply_logs(&rules, &mut request, &mut stats).expect("within budget");
        let attributes = &request.resource_logs[0].scope_logs[0].log_records[0].attributes;
        // A one-byte value is shorter than its note, so the record grew, but not the metered size.
        assert!(attributes.iter().any(|kv| kv.key == REDACTED_KEYS), "{attributes:?}");
        assert!(request.encoded_len() as i64 > sent);
        assert!(request.encoded_len() as i64 - stats.parse_size_change <= sent);
    }

    #[test]
    fn parse_overwrites_and_redacted_parsed_keys_never_lower_the_bill() {
        let remove_secret = json!({
            "signals": ["logs"],
            "conditions": [],
            "action": {"_tag": "redact", "keys": ["secret"], "detectors": [], "patterns": [],
                       "scopes": ["attributes"], "method": "remove"}
        });
        let parse_json = json!({
            "signals": ["logs"],
            "conditions": [],
            "action": {"_tag": "parse", "steps": [{"_tag": "json", "source": "body"}]}
        });
        // `note` is overwritten with a shorter value; `secret` is parsed, then removed.
        // The body keeps the record and its containers over 128 bytes, so no length prefix shrinks.
        let body = format!(r#"{{"note":"x","secret":"s3cr3t-value","pad":"{}"}}"#, "p".repeat(200));
        let mut record = log_with_body(&body);
        record.attributes.push(string_kv("note", &"long".repeat(64)));
        let mut request = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs { log_records: vec![record], ..Default::default() }],
                ..Default::default()
            }],
        };
        let sent = request.encoded_len() as i64;
        let (rules, _) = compile(vec![
            ("redact".to_owned(), spec(remove_secret)),
            ("parse".to_owned(), spec(parse_json)),
        ]);
        let mut stats = RuleStats::default();
        apply_logs(&rules, &mut request, &mut stats).expect("within budget");
        let attributes = &request.resource_logs[0].scope_logs[0].log_records[0].attributes;
        // Parsing ran: `note` holds the parsed "x", and the rule wrote `secret` before it was removed.
        assert!(attributes.iter().any(|kv| kv.key == "note" && kv.value == string_value("x".to_owned())), "{attributes:?}");
        assert!(!attributes.iter().any(|kv| kv.key == "secret"), "{attributes:?}");
        assert_eq!(stats.per_rule[0].redacted_values, 1);
        assert!(stats.parse_size_change < 0, "{}", stats.parse_size_change);
        assert_eq!(request.encoded_len() as i64 - stats.parse_size_change, sent);
    }

    /// One log whose body is `body`, as a logs request.
    fn logs_request(body: &str) -> ExportLogsServiceRequest {
        ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs { log_records: vec![log_with_body(body)], ..Default::default() }],
                ..Default::default()
            }],
        }
    }

    #[test]
    fn parsed_keys_redaction_cannot_finish_keeps_the_log_unparsed() {
        let parse = spec(json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "parse", "steps": [{ "_tag": "json", "source": "body" }] }
        }));
        let body = format!(r#"{{"msg":"{}"}}"#, "a".repeat(4096));
        // Enough to parse the body, not also to scan the 4 KiB `msg` it wrote.
        let rules = compile(vec![("mask".to_owned(), mask_pattern("zzz")), ("parse".to_owned(), parse)])
            .0
            .with_parse_budget(4096 + 2048);
        let mut request = logs_request(&body);
        let mut stats = RuleStats::default();
        apply_logs(&rules, &mut request, &mut stats).expect("never refused");
        let record = &request.resource_logs[0].scope_logs[0].log_records[0];
        assert!(record.attributes.is_empty(), "{:?}", record.attributes);
        assert_eq!((stats.parse_size_change, stats.parse_heap_added), (0, 0));
    }

    #[test]
    fn a_resource_only_redact_rule_never_rolls_parsing_back() {
        let parse = spec(json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "parse", "steps": [{ "_tag": "severity", "source": "body" }] }
        }));
        let resource_only = spec(json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "redact", "keys": [], "detectors": [], "patterns": ["zzz"],
                "scopes": ["resource"], "method": "mask" }
        }));
        let rules = compile(vec![("resource".to_owned(), resource_only), ("parse".to_owned(), parse)])
            .0
            .with_parse_budget(0);
        let mut request = logs_request("warn");
        apply_logs(&rules, &mut request, &mut RuleStats::default()).expect("never refused");
        let record = &request.resource_logs[0].scope_logs[0].log_records[0];
        // The spent budget's marker stays: no matched rule needed to scan it.
        assert!(record.attributes.iter().any(|kv| kv.key == PARSE_ERROR_KEY), "{:?}", record.attributes);
    }

    #[test]
    fn parsed_attributes_report_their_heap() {
        let parse = spec(json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "parse", "steps": [{ "_tag": "json", "source": "body" }] }
        }));
        let rules = compile(vec![("parse".to_owned(), parse)]).0;
        let mut request = logs_request(&format!(r#"{{"msg":"{}"}}"#, "a".repeat(1000)));
        let mut stats = RuleStats::default();
        apply_logs(&rules, &mut request, &mut stats).expect("within budget");
        // At least the key and value text, plus the structs that carry them.
        assert!(stats.parse_heap_added > 1003, "{}", stats.parse_heap_added);
    }

    #[test]
    fn parse_conditions_never_refuse_a_payload() {
        let rule = spec(json!({
            "signals": ["logs"],
            "conditions": [{ "field": "body", "op": "regex", "value": "x" }],
            "action": { "_tag": "parse", "steps": [{ "_tag": "severity", "source": "body" }] }
        }));
        let rules = compile(vec![("parse".to_owned(), rule)]).0.with_scan_budget(10_000, REQUEST_SCAN_TIME);
        let record = log_with_body(&"x".repeat(4096));
        let mut request = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs { log_records: vec![record; 3], ..Default::default() }],
                ..Default::default()
            }],
        };
        // 12 KiB of conditions would spend a 10,000-byte refusal budget; they spend the parse budget.
        apply_logs(&rules, &mut request, &mut RuleStats::default()).expect("parse conditions never refuse");
    }

    #[test]
    fn redacting_parsed_keys_never_refuses_a_payload() {
        let parse = spec(json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "parse", "steps": [{ "_tag": "json", "source": "body" }] }
        }));
        let rules = compile(vec![("mask".to_owned(), mask_pattern("zzz")), ("parse".to_owned(), parse)])
            .0
            .with_scan_budget(6_000, REQUEST_SCAN_TIME);
        let body = format!(r#"{{"msg":"{}"}}"#, "a".repeat(4096));
        let mut request = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs { log_records: vec![log_with_body(&body)], ..Default::default() }],
                ..Default::default()
            }],
        };
        // The body's redaction fits 6,000 bytes; scanning the 4 KiB parsed `msg` as well would not.
        apply_logs(&rules, &mut request, &mut RuleStats::default()).expect("parsed keys spend the parse budget");
        let record = &request.resource_logs[0].scope_logs[0].log_records[0];
        assert!(record.attributes.iter().any(|kv| kv.key == "msg"), "{:?}", record.attributes);
    }

    #[test]
    fn regexes_past_the_org_budget_refuse_every_rule() {
        // `\w{17}` compiles to just under the 1 MiB per-regex limit.
        let heavy = |count: usize| -> Vec<(RuleId, IngestRuleSpec)> {
            (0..count).map(|index| (format!("r{index}"), mask_pattern(r"\w{17}"))).collect()
        };
        let (compiled, invalid) = compile(heavy(8));
        assert_eq!((compiled.len(), invalid.len()), (8, 0));

        let refused = CompiledRules::compile(heavy(24), "salt".to_owned())
            .expect_err("24 near-limit regexes exceed the org budget");
        assert!(refused.bytes > ORG_REGEX_BYTES, "{refused:?}");
    }

    #[test]
    fn a_payload_past_the_scan_budget_is_refused() {
        // Four 4 KiB values: one masking rule scans 16 KiB, four rules scan 64 KiB.
        let budget = 32 * 1024;
        let one_rule = compile(vec![("a".to_owned(), mask_pattern("a@b"))]).0.with_scan_budget(budget, REQUEST_SCAN_TIME);
        let mut request = logs_with_values(4, 4096);
        apply_logs(&one_rule, &mut request, &mut RuleStats::default()).expect("16 KiB fits 32 KiB");
        let record = &request.resource_logs[0].scope_logs[0].log_records[0];
        assert!(record.attributes.iter().all(|kv| matches!(
            kv.value.as_ref().and_then(|v| v.value.as_ref()),
            Some(any_value::Value::StringValue(text)) if text.ends_with("[REDACTED].co")
        )));

        let rules = (0..4).map(|index| (format!("r{index}"), mask_pattern("a@b"))).collect();
        let four_rules = compile(rules).0.with_scan_budget(budget, REQUEST_SCAN_TIME);
        let mut request = logs_with_values(4, 4096);
        assert_eq!(
            apply_logs(&four_rules, &mut request, &mut RuleStats::default()),
            Err(ScanBudgetExceeded),
            "the budget is summed over rules"
        );
    }

    #[test]
    fn regex_conditions_spend_the_scan_budget() {
        let rule = spec(json!({
            "signals": ["logs"],
            "conditions": [{ "field": "attribute", "key": "v0", "op": "regex", "value": "never" }],
            "action": { "_tag": "drop", "keepPercent": 0 }
        }));
        let rules = compile(vec![("drop".to_owned(), rule)]).0.with_scan_budget(10_000, REQUEST_SCAN_TIME);
        let mut request = logs_with_values(1, 4096);
        // Two records of 4 KiB fit a 10,000-byte budget; four do not.
        let record = request.resource_logs[0].scope_logs[0].log_records[0].clone();
        request.resource_logs[0].scope_logs[0].log_records = vec![record.clone(), record.clone()];
        apply_logs(&rules, &mut request.clone(), &mut RuleStats::default()).expect("8 KiB fits");
        request.resource_logs[0].scope_logs[0].log_records.extend([record.clone(), record]);
        assert_eq!(apply_logs(&rules, &mut request, &mut RuleStats::default()), Err(ScanBudgetExceeded));
    }

    #[test]
    fn dense_matches_are_charged_once_per_scan() {
        // 1,000 matches in one 16 KiB value cost one 16 KiB scan, not one per match.
        let rules = compile(vec![("ord".to_owned(), mask_pattern("ORD-[0-9]+"))])
            .0
            .with_scan_budget(20 * 1024, REQUEST_SCAN_TIME);
        let mut request = logs_with_values(1, 4096);
        let dense = "ORD-1234567, ".repeat(1260);
        request.resource_logs[0].scope_logs[0].log_records[0].attributes = vec![string_kv("v", &dense)];
        apply_logs(&rules, &mut request, &mut RuleStats::default()).expect("one scan fits 20 KiB");
    }

    #[test]
    fn a_pass_past_its_deadline_is_refused() {
        let rules = compile(vec![("a".to_owned(), mask_pattern("a@b"))])
            .0
            .with_scan_budget(REQUEST_SCAN_BYTES, Duration::ZERO);
        // The clock is read once 16 KiB were scanned: the second 16 KiB value is never reached.
        let mut request = logs_with_values(2, SCAN_BYTES);
        assert_eq!(apply_logs(&rules, &mut request, &mut RuleStats::default()), Err(ScanBudgetExceeded));
        let mut small = logs_with_values(1, 4096);
        apply_logs(&rules, &mut small, &mut RuleStats::default()).expect("under 16 KiB the clock is not read");
    }

    #[test]
    fn printable_utf8_bytes_values_are_matched_and_redacted_while_binary_stays_opaque() {
        let drop_by_bytes = spec(json!({
            "signals": ["logs"],
            "conditions": [{ "field": "attribute", "key": "payload", "op": "contains", "value": "dropme" }],
            "action": { "_tag": "drop", "keepPercent": 0 }
        }));
        let mask_email = spec(json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "redact", "keys": [], "detectors": ["email"], "patterns": [],
                "scopes": ["attributes", "body"], "method": "mask" }
        }));
        let (rules, invalid) = compile(vec![("drop".to_owned(), drop_by_bytes), ("email".to_owned(), mask_email)]);
        assert!(invalid.is_empty());

        let bytes_val = |b: &[u8]| Some(AnyValue { value: Some(any_value::Value::BytesValue(b.to_vec())) });
        let bytes_kv = |k: &str, b: &[u8]| KeyValue { key: k.to_owned(), value: bytes_val(b), ..Default::default() };

        let dropped = LogRecord {
            attributes: vec![bytes_kv("payload", b"please\tdropme\nnow")],
            ..Default::default()
        };
        let mut binary_with_printable_prefix = b"alice@example.org ".to_vec();
        binary_with_printable_prefix.resize(SCAN_BYTES + 64, b'a');
        binary_with_printable_prefix.push(0);
        let kept = LogRecord {
            body: bytes_val(b"contact jane@example.com today"),
            attributes: vec![
                bytes_kv("prompt", b"email: alice@example.org"),
                bytes_kv("binary_nul", b"alice@example.org\x00"),
                bytes_kv("binary_bad_utf8", &[0xff, b'a', b'@', b'b', b'.', b'c', b'o']),
                bytes_kv("binary_late_nul", &binary_with_printable_prefix),
            ],
            ..Default::default()
        };
        let mut request = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs { log_records: vec![dropped, kept], ..Default::default() }],
                ..Default::default()
            }],
        };
        let mut stats = RuleStats::default();
        apply_logs(&rules, &mut request, &mut stats).expect("within budget");

        let records = &request.resource_logs[0].scope_logs[0].log_records;
        assert_eq!(records.len(), 1, "printable UTF-8 bytes condition must match and drop");
        assert_eq!(
            records[0].body.as_ref().and_then(|v| v.value.as_ref()),
            Some(&any_value::Value::BytesValue(b"contact [REDACTED:email] today".to_vec()))
        );
        assert_eq!(
            records[0].attributes[0].value.as_ref().and_then(|v| v.value.as_ref()),
            Some(&any_value::Value::BytesValue(b"email: [REDACTED:email]".to_vec()))
        );
        // Binary bytes with NUL or invalid UTF-8 remain untouched.
        assert_eq!(
            records[0].attributes[1].value.as_ref().and_then(|v| v.value.as_ref()),
            Some(&any_value::Value::BytesValue(b"alice@example.org\x00".to_vec()))
        );
        assert_eq!(
            records[0].attributes[2].value.as_ref().and_then(|v| v.value.as_ref()),
            Some(&any_value::Value::BytesValue(vec![0xff, b'a', b'@', b'b', b'.', b'c', b'o']))
        );
        // Binary bytes whose NUL sits past SCAN_BYTES are still binary and remain untouched.
        assert_eq!(
            records[0].attributes[3].value.as_ref().and_then(|v| v.value.as_ref()),
            Some(&any_value::Value::BytesValue(binary_with_printable_prefix))
        );
        assert_eq!(stats.per_rule[0].dropped, 1);
        assert_eq!(stats.per_rule[1].redacted_values, 2);
    }

    #[test]
    fn duplicate_attribute_keys_use_last_wins_matching() {
        let drop_health = spec(json!({
            "signals": ["traces"],
            "conditions": [{ "field": "attribute", "key": "http.route", "op": "eq", "value": "/health" }],
            "action": { "_tag": "drop", "keepPercent": 0 }
        }));
        let (rules, _) = compile(vec![("drop-health".to_owned(), drop_health)]);

        let mut spoofed = named_span("GET");
        spoofed.attributes = vec![string_kv("http.route", "/ok"), string_kv("http.route", "/health")];
        let mut overwritten = named_span("GET");
        overwritten.attributes = vec![string_kv("http.route", "/health"), string_kv("http.route", "/users")];

        let mut request = traces_request(vec![("api", vec![spoofed, overwritten])]);
        apply_traces(&rules, &mut request, &mut RuleStats::default()).expect("within budget");
        let spans = &request.resource_spans[0].scope_spans[0].spans;
        assert_eq!(spans.len(), 1);
        assert_eq!(
            spans[0].attributes.last().and_then(|kv| kv.value.as_ref()),
            string_value("/users".to_owned()).as_ref()
        );
    }

    #[test]
    fn scope_attributes_and_span_link_attributes_are_redacted_across_signals() {
        use opentelemetry_proto::tonic::common::v1::InstrumentationScope;

        let mask_email = spec(json!({
            "signals": ["traces", "logs", "metrics"],
            "conditions": [],
            "action": { "_tag": "redact", "keys": ["secret"], "detectors": ["email"], "patterns": [],
                "scopes": ["attributes"], "method": "mask" }
        }));
        let (rules, _) = compile(vec![("mask".to_owned(), mask_email)]);

        // Traces: scope.attributes and span.links[].attributes
        let mut span = named_span("checkout");
        span.links = vec![span::Link {
            attributes: vec![string_kv("user", "link@example.com"), string_kv("secret", "s1")],
            ..Default::default()
        }];
        let mut traces = ExportTraceServiceRequest {
            resource_spans: vec![ResourceSpans {
                scope_spans: vec![ScopeSpans {
                    scope: Some(InstrumentationScope {
                        name: "svc".to_owned(),
                        attributes: vec![string_kv("owner", "scope-trace@example.com")],
                        ..Default::default()
                    }),
                    spans: vec![span],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        apply_traces(&rules, &mut traces, &mut RuleStats::default()).expect("within budget");
        let scope_attrs = &traces.resource_spans[0].scope_spans[0].scope.as_ref().unwrap().attributes;
        assert_eq!(Value::Object(from_kvs(scope_attrs)), json!({ "owner": "[REDACTED:email]" }));
        let link_attrs = &traces.resource_spans[0].scope_spans[0].spans[0].links[0].attributes;
        assert_eq!(
            Value::Object(from_kvs(link_attrs)),
            json!({ "user": "[REDACTED:email]", "secret": "[REDACTED]" })
        );

        // Logs: scope.attributes
        let mut logs = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs {
                    scope: Some(InstrumentationScope {
                        name: "logger".to_owned(),
                        attributes: vec![string_kv("owner", "scope-log@example.com")],
                        ..Default::default()
                    }),
                    log_records: vec![log_with_body("ok")],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        apply_logs(&rules, &mut logs, &mut RuleStats::default()).expect("within budget");
        let log_scope_attrs = &logs.resource_logs[0].scope_logs[0].scope.as_ref().unwrap().attributes;
        assert_eq!(Value::Object(from_kvs(log_scope_attrs)), json!({ "owner": "[REDACTED:email]" }));

        // Metrics: scope.attributes
        let mut metrics = ExportMetricsServiceRequest {
            resource_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ResourceMetrics {
                scope_metrics: vec![opentelemetry_proto::tonic::metrics::v1::ScopeMetrics {
                    scope: Some(InstrumentationScope {
                        name: "meter".to_owned(),
                        attributes: vec![string_kv("owner", "scope-metric@example.com")],
                        ..Default::default()
                    }),
                    metrics: vec![gauge("cpu", vec![number_point(Vec::new())])],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        apply_metrics(&rules, &mut metrics, &mut RuleStats::default()).expect("within budget");
        let metric_scope_attrs = &metrics.resource_metrics[0].scope_metrics[0]
            .scope
            .as_ref()
            .unwrap()
            .attributes;
        assert_eq!(
            Value::Object(from_kvs(metric_scope_attrs)),
            json!({ "owner": "[REDACTED:email]" })
        );

        // A `resource`-only redact rule must NOT touch `scope.attributes`.
        let resource_only = spec(json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "redact", "keys": [], "detectors": ["email"], "patterns": [],
                "scopes": ["resource"], "method": "mask" }
        }));
        let (resource_rules, _) = compile(vec![("res-only".to_owned(), resource_only)]);
        let mut logs_res_only = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                resource: Some(Resource {
                    attributes: vec![string_kv("owner", "res@example.com")],
                    ..Default::default()
                }),
                scope_logs: vec![ScopeLogs {
                    scope: Some(InstrumentationScope {
                        name: "logger".to_owned(),
                        attributes: vec![string_kv("owner", "scope@example.com")],
                        ..Default::default()
                    }),
                    log_records: vec![log_with_body("ok")],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        apply_logs(&resource_rules, &mut logs_res_only, &mut RuleStats::default()).expect("ok");
        assert_eq!(
            Value::Object(from_kvs(
                &logs_res_only.resource_logs[0].resource.as_ref().unwrap().attributes
            )),
            json!({ "owner": "[REDACTED:email]" })
        );
        assert_eq!(
            Value::Object(from_kvs(
                &logs_res_only.resource_logs[0].scope_logs[0]
                    .scope
                    .as_ref()
                    .unwrap()
                    .attributes
            )),
            json!({ "owner": "scope@example.com" })
        );
    }

    #[test]
    fn bytes_value_redaction_scans_only_the_scan_bytes_prefix() {
        let mask_email = spec(json!({
            "signals": ["logs"],
            "conditions": [],
            "action": { "_tag": "redact", "keys": [], "detectors": ["email"], "patterns": [],
                "scopes": ["body"], "method": "mask" }
        }));
        let (rules, _) = compile(vec![("mask".to_owned(), mask_email)]);
        let mut large = b"contact jane@example.com ".to_vec();
        large.extend(std::iter::repeat_n(b'x', SCAN_BYTES + 4096));
        let mut request = ExportLogsServiceRequest {
            resource_logs: vec![ResourceLogs {
                scope_logs: vec![ScopeLogs {
                    log_records: vec![LogRecord {
                        body: Some(AnyValue {
                            value: Some(any_value::Value::BytesValue(large)),
                        }),
                        ..Default::default()
                    }],
                    ..Default::default()
                }],
                ..Default::default()
            }],
        };
        let mut stats = RuleStats::default();
        apply_logs(&rules, &mut request, &mut stats).expect("within budget");
        let Some(any_value::Value::BytesValue(out)) = request.resource_logs[0].scope_logs[0]
            .log_records[0]
            .body
            .as_ref()
            .and_then(|v| v.value.as_ref())
        else {
            panic!("expected bytes body");
        };
        assert!(out.starts_with(b"contact [REDACTED:email] "));
        assert!(out.len() > SCAN_BYTES);
        assert_eq!(stats.per_rule[0].redacted_values, 1);
    }
}
