import { IngestRuleSpec, SPAN_KINDS, SPAN_STATUSES } from "@maple/domain/ingest-rules"
import {
	applyRules,
	compileRules,
	redactWithMatched,
	type AttrMap,
	type AttrValue,
	type CompiledRules,
	type RuleRecord,
} from "@maple/ingest-rules"
import { Number as Num, Option, Result, Schema, Array as Arr, Record as Rec, String as Str } from "effect"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import {
	traceIdHex,
	type AnyValue,
	type Exemplar,
	type KeyValue,
	type LogsRequest,
	type MetricsRequest,
	type TraceRequest,
} from "./otlp/encode"

// Local mode's ingest rules: the same drop, parse and redact rules as the gateway (docs/ingest-rules.md),
// read from a JSON file instead of Postgres. Applied to the decoded request before encoding.

/** `~/.maple/ingest-rules.json`, or `MAPLE_LOCAL_INGEST_RULES`. */
export const localIngestRulesPath = (): string =>
	// @effect-diagnostics-next-line processEnv:off -- path override for sync callers
	process.env.MAPLE_LOCAL_INGEST_RULES ?? path.join(os.homedir(), ".maple", "ingest-rules.json")

const LocalRule = Schema.Struct({
	name: Schema.optionalKey(Schema.String),
	enabled: Schema.optionalKey(Schema.Boolean),
	...IngestRuleSpec.fields,
})
const decodeRulesFile = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Array(Schema.Unknown)))
const decodeRule = Schema.decodeUnknownResult(LocalRule)

export interface LocalIngestRules {
	readonly compiled: CompiledRules
	/** Why the file or a rule in it was skipped; logged once per file version. */
	readonly problems: ReadonlyArray<string>
}

const EMPTY: LocalIngestRules = { compiled: compileRules([], "local"), problems: [] }

const ruleLabel = (
	entry: { readonly index: number; readonly rule: { readonly name?: string } } | undefined,
	fallback: number,
) => entry?.rule.name ?? String(Num.increment(entry?.index ?? fallback))

/** Parses a rules file body. Invalid rules are skipped and named, never fatal. */
export const parseLocalIngestRules = (body: string): LocalIngestRules => {
	const decoded = decodeRulesFile(body)
	if (Result.isFailure(decoded))
		return { ...EMPTY, problems: [`ingest rules file is invalid: ${decoded.failure.message}`] }
	// Each rule decodes on its own, so one malformed entry is skipped instead of disabling the file.
	const parsed = Arr.map(decoded.success, (entry, index) => ({ index, rule: decodeRule(entry) }))
	const malformed = Arr.flatMap(parsed, ({ index, rule }) =>
		Result.isFailure(rule)
			? [`ingest rule ${Num.increment(index)} skipped: ${rule.failure.message}`]
			: [],
	)
	// File positions travel with the rules, so an unnamed rule is reported by where it is in the file.
	const enabled = Arr.filter(
		Arr.flatMap(parsed, ({ index, rule }) =>
			Result.isSuccess(rule) ? [{ index, rule: rule.success }] : [],
		),
		({ rule }) => rule.enabled !== false,
	)
	const compiled = compileRules(
		Arr.map(enabled, ({ rule }) => ({
			signals: rule.signals,
			conditions: rule.conditions,
			action: rule.action,
		})),
		"local",
	)
	return {
		compiled,
		problems: [
			...malformed,
			...Arr.map(
				compiled.invalid,
				(invalid) =>
					`ingest rule ${ruleLabel(enabled[invalid.index], invalid.index)} skipped: ${Arr.join(invalid.problems, "; ")}`,
			),
		],
	}
}

const isMissingFile = (error: unknown): boolean =>
	typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT"

/** Re-reads the file only when its ctime changes, so edits and permission fixes apply without a restart. */
export const makeLocalIngestRulesSource = (file: string) => {
	let cached: { readonly ctimeMs: number; readonly rules: LocalIngestRules } | null = null
	let statError: string | null = null
	/** `reloaded` is true the first time a file version is read, so its problems log once. */
	return (): { readonly rules: LocalIngestRules; readonly reloaded: boolean } => {
		const stat = Result.try(() => fs.statSync(file))
		if (Result.isFailure(stat)) {
			// No file is the normal case. Anything else (permissions, a broken link) turns the rules
			// off, so say so once per distinct error.
			const reason = String(stat.failure)
			if (isMissingFile(stat.failure) || reason === statError) return { rules: EMPTY, reloaded: false }
			statError = reason
			cached = null
			return {
				rules: { ...EMPTY, problems: [`ingest rules file ${file} could not be read: ${reason}`] },
				reloaded: true,
			}
		}
		statError = null
		if (cached !== null && cached.ctimeMs === stat.success.ctimeMs)
			return { rules: cached.rules, reloaded: false }
		const body = Result.try(() => fs.readFileSync(file, "utf8"))
		// An unreadable file runs no rules, but says so: silence here would store what a rule redacts.
		const rules = Result.isFailure(body)
			? { ...EMPTY, problems: [`ingest rules file ${file} could not be read: ${String(body.failure)}`] }
			: parseLocalIngestRules(body.success)
		cached = { ctimeMs: stat.success.ctimeMs, rules }
		return { rules, reloaded: true }
	}
}

// OTLP AnyValue <-> engine values. Unchanged values keep their original AnyValue, so an
// integral double is never rewritten as an int.

const base64ToBytes = (value: string) =>
	Uint8Array.from(atob(value), (char) => Option.getOrThrow(Str.charCodeAt(char, 0)))
const bytesToBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64")

const toValue = (value: AnyValue | undefined): AttrValue => {
	if (value === undefined) return ""
	if (value.stringValue !== undefined) return value.stringValue
	if (value.boolValue !== undefined) return value.boolValue
	if (value.intValue !== undefined) return BigInt(value.intValue)
	if (value.doubleValue !== undefined) return Number(value.doubleValue)
	if (value.bytesValue !== undefined) return base64ToBytes(value.bytesValue)
	if (value.arrayValue !== undefined) return Arr.map(value.arrayValue.values ?? [], toValue)
	if (value.kvlistValue !== undefined) return toMap(value.kvlistValue.values)
	return ""
}
const toMap = (attributes: ReadonlyArray<KeyValue> | undefined): AttrMap =>
	Rec.fromEntries(Arr.map(attributes ?? [], (kv) => [kv.key ?? "", toValue(kv.value)]))

const isAttrList = (value: AttrValue): value is ReadonlyArray<AttrValue> => Arr.isArray(value)

const fromValue = (value: AttrValue): AnyValue => {
	if (typeof value === "string") return { stringValue: value }
	if (typeof value === "boolean") return { boolValue: value }
	if (typeof value === "bigint") return { intValue: value.toString() }
	if (typeof value === "number") return { doubleValue: value }
	if (value instanceof Uint8Array) return { bytesValue: bytesToBase64(value) }
	if (isAttrList(value)) return { arrayValue: { values: Arr.map(value, fromValue) } }
	return { kvlistValue: { values: fromMap(value, undefined) } }
}
const fromMap = (map: AttrMap, original: ReadonlyArray<KeyValue> | undefined): KeyValue[] => {
	const before = new Map(Arr.map(original ?? [], (kv) => [kv.key ?? "", kv]))
	return Arr.map(Rec.toEntries(map), ([key, value]) => {
		const kept = before.get(key)
		return kept !== undefined && sameValue(kept.value, value) ? kept : { key, value: fromValue(value) }
	})
}
const sameValue = (original: AnyValue | undefined, value: AttrValue): boolean =>
	safeJson(toValue(original)) === safeJson(value)
const jsonSafe = (_key: string, value: unknown) =>
	typeof value === "bigint" ? `${value}n` : value instanceof Uint8Array ? Array.from(value) : value
// `undefined` when the value has no JSON form, as `JSON.stringify` returns.
const encodeSafeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown, { replacer: jsonSafe }))
const safeJson = (value: unknown): string | undefined => Option.getOrUndefined(encodeSafeJson(value))

const safeTraceId = (raw: string | undefined): string | undefined =>
	Option.getOrUndefined(Result.getSuccess(Result.try(() => traceIdHex(raw, "traceId"))))

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null
const isTraceRequest = (value: unknown): value is TraceRequest =>
	isObject(value) && "resourceSpans" in value && Arr.isArray(value.resourceSpans)
const isLogsRequest = (value: unknown): value is LogsRequest =>
	isObject(value) && "resourceLogs" in value && Arr.isArray(value.resourceLogs)
const isMetricsRequest = (value: unknown): value is MetricsRequest =>
	isObject(value) && "resourceMetrics" in value && Arr.isArray(value.resourceMetrics)

export interface LocalRuleOutcome {
	readonly dropped: number
	readonly redactedValues: number
}

/** Drops and redacts in place. Resources and scopes left empty are removed. */
export const applyLocalIngestRules = (
	signal: "traces" | "logs" | "metrics",
	request: unknown,
	compiled: CompiledRules,
): LocalRuleOutcome => {
	if (compiled.rules.length === 0) return { dropped: 0, redactedValues: 0 }
	let dropped = 0
	let redactedValues = 0
	const run: Run = (record) => {
		const outcome = applyRules(compiled, record)
		if (outcome._tag === "dropped") {
			dropped = Num.increment(dropped)
			return null
		}
		outcome.redactions.forEach((count) => {
			redactedValues = Num.sum(redactedValues, count)
		})
		return {
			// A rule that changed nothing hands back the record it was given.
			record: outcome.record,
			matched: new Set(outcome.matched),
		}
	}
	const redactRiding: RedactRiding = (attributes, matched) => {
		if (attributes === undefined || matched.size === 0) return attributes
		const redacted = redactWithMatched(compiled, Arr.fromIterable(matched), toMap(attributes))
		redactedValues = Num.sum(redactedValues, redacted.redactedValues)
		return fromMap(redacted.attributes, attributes)
	}
	if (signal === "traces" && isTraceRequest(request)) applyToTraces(request, run, redactRiding, compiled)
	if (signal === "logs" && isLogsRequest(request)) applyToLogs(request, run, redactRiding, compiled)
	if (signal === "metrics" && isMetricsRequest(request))
		applyToMetrics(request, run, redactRiding, compiled)
	return { dropped, redactedValues }
}

interface RuleOutput {
	readonly record: RuleRecord
	readonly matched: Matched
}
type Run = (record: RuleRecord) => RuleOutput | null
/** Applies the `attributes`-scoped redact rules in `matched` to attributes riding on those records. */
type RedactRiding = (attributes: KeyValue[] | undefined, matched: Matched) => KeyValue[] | undefined

const addAll = (target: Set<number>, matched: Matched) => {
	for (const index of matched) target.add(index)
}

/** A resource, an instrumentation scope or a span link. */
interface Attributed {
	attributes?: KeyValue[]
}

/** Rule indexes the kept records of one scope or resource matched. */
type Matched = ReadonlySet<number>

/**
 * Redacts the shared resource once with every rule its kept records matched, in rule order, as the
 * gateway does. The rules already matched on the records, so their conditions are not read again.
 */
const writeResource = (
	resource: Attributed | undefined,
	signal: RuleRecord["signal"],
	before: AttrMap,
	matched: Matched,
	compiled: CompiledRules,
) => {
	const rules = Arr.map(
		Arr.filter(compiled.rules, (rule) => matched.has(rule.index) && rule.spec.action._tag === "redact"),
		(rule) => ({ ...rule, conditions: [] }),
	)
	if (resource === undefined || rules.length === 0) return
	const outcome = applyRules({ ...compiled, rules }, { signal, resource: before, attributes: {} })
	if (outcome._tag === "kept") resource.attributes = fromMap(outcome.record.resource, resource.attributes)
}

const redactAttributes = (target: Attributed | undefined, matched: Matched, redactRiding: RedactRiding) => {
	const redacted = redactRiding(target?.attributes, matched)
	if (target !== undefined && redacted !== undefined) target.attributes = redacted
}

const applyToTraces = (
	request: TraceRequest,
	run: Run,
	redactRiding: RedactRiding,
	compiled: CompiledRules,
) => {
	request.resourceSpans = Arr.filter(request.resourceSpans ?? [], (resourceSpans) => {
		const resource = toMap(resourceSpans.resource?.attributes)
		const resourceMatched = new Set<number>()
		resourceSpans.scopeSpans = Arr.filter(resourceSpans.scopeSpans ?? [], (scopeSpans) => {
			const scopeMatched = new Set<number>()
			scopeSpans.spans = Arr.filter(scopeSpans.spans ?? [], (span) => {
				const output = run({
					signal: "traces",
					resource,
					attributes: toMap(span.attributes),
					name: span.name ?? "",
					traceId: safeTraceId(span.traceId),
					traceState: span.traceState,
					spanKind: SPAN_KINDS[span.kind ?? 0] ?? "unspecified",
					spanStatus: SPAN_STATUSES[span.status?.code ?? 0] ?? "unset",
					statusMessage: span.status?.message,
					events: Arr.map(span.events ?? [], (event) => ({
						name: event.name ?? "",
						attributes: toMap(event.attributes),
					})),
				})
				if (output === null) return false
				const { record } = output
				addAll(scopeMatched, output.matched)
				span.attributes = fromMap(record.attributes, span.attributes)
				Arr.forEach(span.links ?? [], (link) => redactAttributes(link, output.matched, redactRiding))
				if (span.status !== undefined && record.statusMessage !== span.status.message) {
					if (record.statusMessage === undefined) delete span.status.message
					else span.status.message = record.statusMessage
				}
				Arr.forEach(record.events ?? [], (event, index) => {
					const original = span.events?.[index]
					if (original !== undefined)
						original.attributes = fromMap(event.attributes, original.attributes)
				})
				return true
			})
			redactAttributes(scopeSpans.scope, scopeMatched, redactRiding)
			addAll(resourceMatched, scopeMatched)
			return scopeSpans.spans.length > 0
		})
		writeResource(resourceSpans.resource, "traces", resource, resourceMatched, compiled)
		return resourceSpans.scopeSpans.length > 0
	})
}

/** The rules read a log record's `eventName` as its `event.name` attribute (an own attribute wins). */
const withEventName = (attributes: AttrMap, eventName: string | undefined): AttrMap | null =>
	eventName === undefined || eventName === "" || attributes["event.name"] !== undefined
		? null
		: { ...attributes, "event.name": eventName }

/**
 * Writes the rules' result back. The event name returns to `eventName` as the rules left it, so the
 * encoder and the eventing projection read the same value; a rule that removed `event.name` (lifted
 * or the record's own) clears `eventName` too, so the encoder cannot restore it.
 */
const writeLog = (
	log: { attributes?: KeyValue[]; eventName?: string },
	attributes: AttrMap,
	lifted: boolean,
	sentName: AttrMap[string] | undefined,
) => {
	const { "event.name": ruledName, ...rest } = attributes
	// A rule that changed the record's own `event.name` redacts `eventName` too, so eventing never
	// keeps the raw name; untouched, `eventName` stays as sent.
	const isRuled = lifted || ruledName !== sentName
	if (ruledName === undefined) delete log.eventName
	else if (isRuled && typeof ruledName === "string") log.eventName = ruledName
	log.attributes = fromMap(lifted ? rest : attributes, log.attributes)
}

const applyToLogs = (request: LogsRequest, run: Run, redactRiding: RedactRiding, compiled: CompiledRules) => {
	request.resourceLogs = Arr.filter(request.resourceLogs ?? [], (resourceLogs) => {
		const resource = toMap(resourceLogs.resource?.attributes)
		const resourceMatched = new Set<number>()
		resourceLogs.scopeLogs = Arr.filter(resourceLogs.scopeLogs ?? [], (scopeLogs) => {
			const scopeMatched = new Set<number>()
			scopeLogs.logRecords = Arr.filter(scopeLogs.logRecords ?? [], (log) => {
				const body = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(log.body), toValue))
				const attributes = toMap(log.attributes)
				const named = withEventName(attributes, log.eventName)
				const output = run({
					signal: "logs",
					resource,
					attributes: named ?? attributes,
					body,
					severityNumber: log.severityNumber,
					severityText: log.severityText,
					traceId: safeTraceId(log.traceId),
				})
				if (output === null) return false
				const { record } = output
				addAll(scopeMatched, output.matched)
				writeLog(log, record.attributes, named !== null, attributes["event.name"])
				if (record.body !== undefined && record.body !== body) log.body = fromValue(record.body)
				// Parse rules can set severity and time.
				if (record.severityNumber !== log.severityNumber) {
					if (record.severityNumber === undefined) delete log.severityNumber
					else log.severityNumber = record.severityNumber
				}
				if (record.severityText !== log.severityText) {
					if (record.severityText === undefined) delete log.severityText
					else log.severityText = record.severityText
				}
				if (record.timeUnixNano !== undefined) log.timeUnixNano = String(record.timeUnixNano)
				return true
			})
			redactAttributes(scopeLogs.scope, scopeMatched, redactRiding)
			addAll(resourceMatched, scopeMatched)
			return scopeLogs.logRecords.length > 0
		})
		writeResource(resourceLogs.resource, "logs", resource, resourceMatched, compiled)
		return resourceLogs.scopeLogs.length > 0
	})
}

interface DataPoint {
	attributes?: KeyValue[]
	exemplars?: Exemplar[]
}

const applyToMetrics = (
	request: MetricsRequest,
	run: Run,
	redactRiding: RedactRiding,
	compiled: CompiledRules,
) => {
	request.resourceMetrics = Arr.filter(request.resourceMetrics ?? [], (resourceMetrics) => {
		const resource = toMap(resourceMetrics.resource?.attributes)
		const resourceMatched = new Set<number>()
		const keepPoints = <P extends DataPoint>(
			name: string,
			points: ReadonlyArray<P> | undefined,
			scopeMatched: Set<number>,
		): P[] =>
			Arr.filter(points ?? [], (point) => {
				const output = run({ signal: "metrics", resource, attributes: toMap(point.attributes), name })
				if (output === null) return false
				addAll(scopeMatched, output.matched)
				point.attributes = fromMap(output.record.attributes, point.attributes)
				Arr.forEach(point.exemplars ?? [], (exemplar) => {
					const redacted = redactRiding(exemplar.filteredAttributes, output.matched)
					if (redacted !== undefined) exemplar.filteredAttributes = redacted
				})
				return true
			})
		resourceMetrics.scopeMetrics = Arr.filter(resourceMetrics.scopeMetrics ?? [], (scopeMetrics) => {
			const scopeMatched = new Set<number>()
			scopeMetrics.metrics = Arr.filter(scopeMetrics.metrics ?? [], (metric) => {
				const name = metric.name ?? ""
				if (metric.gauge !== undefined)
					metric.gauge.dataPoints = keepPoints(name, metric.gauge.dataPoints, scopeMatched)
				if (metric.sum !== undefined)
					metric.sum.dataPoints = keepPoints(name, metric.sum.dataPoints, scopeMatched)
				if (metric.histogram !== undefined)
					metric.histogram.dataPoints = keepPoints(name, metric.histogram.dataPoints, scopeMatched)
				if (metric.exponentialHistogram !== undefined)
					metric.exponentialHistogram.dataPoints = keepPoints(
						name,
						metric.exponentialHistogram.dataPoints,
						scopeMatched,
					)
				const remaining = Num.sum(
					Num.sum(
						Num.sum(metric.gauge?.dataPoints?.length ?? 0, metric.sum?.dataPoints?.length ?? 0),
						metric.histogram?.dataPoints?.length ?? 0,
					),
					metric.exponentialHistogram?.dataPoints?.length ?? 0,
				)
				// Summaries are not stored locally, so they pass through untouched.
				return remaining > 0 || metric.summary !== undefined
			})
			redactAttributes(scopeMetrics.scope, scopeMatched, redactRiding)
			addAll(resourceMatched, scopeMatched)
			return scopeMetrics.metrics.length > 0
		})
		writeResource(resourceMetrics.resource, "metrics", resource, resourceMatched, compiled)
		return resourceMetrics.scopeMetrics.length > 0
	})
}
