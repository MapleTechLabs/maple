import {
	INGEST_RULE_LIMITS,
	SEVERITY_LEVELS,
	compileIngestRegex,
	ingestRuleProblems,
	isProtectedKey,
	REDACTED_KEYS_KEY,
	type IngestRuleCondition,
	type IngestRuleDetector,
	type IngestRuleRedactMethod,
	type IngestRuleScope,
	type IngestRuleSignal,
	type IngestRuleSpec,
} from "@maple/domain/ingest-rules"
import {
	Number as Num,
	BigInt as Big,
	Context,
	Random,
	Option,
	Order,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { DETECTORS, findAll, type Span } from "./detectors"
import { hmacSha256, sha256, toHex, utf8 } from "./sha256"
import { codeUnitAt } from "@maple/strings"
import { comparable, printableUtf8 } from "./values"
import { compileParseSteps, runParse, type CompiledParseStep } from "./parse"

const liveRandom = Context.get(Context.empty(), Random.Random)

// The TS twin of `apps/ingest/src/ingest_rules.rs`; semantics in docs/ingest-rules.md.

export type AttrValue = string | number | bigint | boolean | Uint8Array | ReadonlyArray<AttrValue> | AttrMap
export interface AttrMap {
	readonly [key: string]: AttrValue
}

export interface RuleEvent {
	readonly name: string
	readonly attributes: AttrMap
}

/**
 * One span, log record or metric data point, with its resource. Optional fields may be
 * undefined: they are copied from telemetry where any of them can be absent, and read as absent.
 */
export interface RuleRecord {
	readonly signal: IngestRuleSignal
	readonly resource: AttrMap
	readonly attributes: AttrMap
	readonly name?: string | undefined
	readonly body?: AttrValue | undefined
	readonly severityNumber?: number | undefined
	readonly severityText?: string | undefined
	readonly traceId?: string | undefined
	/** A span's W3C tracestate; its `th:` threshold is a sampling weight the span carries. */
	readonly traceState?: string | undefined
	readonly spanKind?: string | undefined
	readonly spanStatus?: string | undefined
	/** Span status message; scanned under the `attributes` scope. */
	readonly statusMessage?: string | undefined
	readonly events?: ReadonlyArray<RuleEvent> | undefined
	/** Log timestamp; parse rules can set it. */
	readonly timeUnixNano?: bigint | undefined
}

interface CompiledCondition {
	readonly condition: IngestRuleCondition
	readonly values: ReadonlySet<string>
	readonly regex: RegExp | null
}

interface CompiledRule {
	readonly index: number
	readonly spec: IngestRuleSpec
	readonly signals: ReadonlySet<IngestRuleSignal>
	readonly conditions: ReadonlyArray<CompiledCondition>
	readonly keys: ReadonlyArray<string>
	readonly patterns: ReadonlyArray<RegExp>
	readonly parse: ReadonlyArray<CompiledParseStep>
}

export interface InvalidRule {
	readonly index: number
	readonly problems: ReadonlyArray<string>
}

export interface CompiledRules {
	readonly rules: ReadonlyArray<CompiledRule>
	readonly invalid: ReadonlyArray<InvalidRule>
	readonly salt: Uint8Array
}

export type RuleOutcome =
	| { readonly _tag: "dropped"; readonly ruleIndex: number; readonly matched: ReadonlyArray<number> }
	| {
			readonly _tag: "kept"
			readonly record: RuleRecord
			readonly matched: ReadonlyArray<number>
			/** Values replaced or removed, per rule index. */
			readonly redactions: ReadonlyMap<number, number>
			/** `<step>: <reason>` per parse rule index whose steps failed. */
			readonly parseFailures: ReadonlyMap<number, string>
	  }

const compileCondition = (condition: IngestRuleCondition): CompiledCondition => ({
	condition,
	values: new Set(condition.values ?? []),
	regex:
		condition.op === "regex" && condition.value !== undefined
			? Option.getOrNull(compileIngestRegex(condition.value, false))
			: null,
})

/** Rules keep their array index, which callers map back to rule ids. Invalid rules are skipped. */
export const compileRules = (specs: ReadonlyArray<IngestRuleSpec>, salt: string): CompiledRules => {
	const rules: Array<CompiledRule> = []
	const invalid: Array<InvalidRule> = []
	Arr.forEach(specs, (spec, index) => {
		const problems = ingestRuleProblems(spec)
		if (problems.length > 0) {
			invalid.push({ index, problems })
			return
		}
		const action = spec.action
		rules.push({
			index,
			spec,
			signals: new Set(spec.signals),
			conditions: Arr.map(spec.conditions, compileCondition),
			keys: action._tag === "redact" ? Arr.map(action.keys, (key) => Str.toLowerCase(key)) : [],
			patterns:
				action._tag === "redact"
					? Arr.flatMap(action.patterns, (pattern) => Option.toArray(compileIngestRegex(pattern)))
					: [],
			parse: action._tag === "parse" ? compileParseSteps(action.steps) : [],
		})
	})
	return { rules, invalid, salt: utf8(salt) }
}

export const isAttrList = (value: AttrValue): value is ReadonlyArray<AttrValue> => Arr.isArray(value)
const isMap = (value: AttrValue): value is AttrMap =>
	typeof value === "object" && !isAttrList(value) && !(value instanceof Uint8Array)

export { comparable, formatDouble } from "./values"

const SEVERITY_PREFIXES: ReadonlyArray<readonly [string, number]> = [
	["trace", 1],
	["debug", 5],
	["info", 9],
	["warn", 13],
	["err", 17],
	["fatal", 21],
	["crit", 21],
	["emerg", 21],
]

const SEVERITY_BY_NAME: ReadonlyMap<string, number> = new Map(Rec.toEntries(SEVERITY_LEVELS))

const severityOf = (record: RuleRecord): number | null => {
	if (record.severityNumber !== undefined && record.severityNumber > 0) return record.severityNumber
	const text = Str.toLowerCase(record.severityText ?? "")
	return Option.match(
		Arr.findFirst(SEVERITY_PREFIXES, ([prefix]) => Str.startsWith(prefix)(text)),
		{ onNone: () => null, onSome: ([, level]) => level },
	)
}

/** Own keys only: an attribute named `constructor` is not inherited from `Object.prototype`. */
export const hasAttr = (map: AttrMap, key: string): boolean =>
	// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.has would need a cast
	Object.hasOwn(map, key)

const ownValue = (map: AttrMap, key: string): AttrValue | undefined =>
	hasAttr(map, key) ? map[key] : undefined

/** `undefined` = missing, `null` = present but not comparable. */
const fieldValue = (record: RuleRecord, condition: IngestRuleCondition): string | null | undefined => {
	switch (condition.field) {
		case "service_name": {
			const service = ownValue(record.resource, "service.name")
			return service === undefined ? "" : comparable(service)
		}
		case "name":
			return record.name ?? ""
		case "attribute": {
			const value = ownValue(record.attributes, condition.key ?? "")
			return Option.getOrUndefined(Option.map(Option.fromUndefinedOr(value), comparable))
		}
		case "resource_attribute": {
			const value = ownValue(record.resource, condition.key ?? "")
			return Option.getOrUndefined(Option.map(Option.fromUndefinedOr(value), comparable))
		}
		case "body":
			return Option.getOrUndefined(Option.map(Option.fromUndefinedOr(record.body), comparable))
		case "span_kind":
			return record.spanKind
		case "span_status":
			return record.spanStatus
		case "severity":
			return undefined
	}
}

const conditionMatches = (record: RuleRecord, compiled: CompiledCondition): boolean => {
	const { condition } = compiled
	if (condition.field === "severity") {
		const severity = severityOf(record)
		const level = SEVERITY_BY_NAME.get(condition.value ?? "")
		if (severity === null || level === undefined) return false
		return condition.op === "lt" ? severity < level : severity >= level
	}
	const value = fieldValue(record, condition)
	if (condition.op === "exists") return value !== undefined
	if (condition.op === "not_exists") return value === undefined
	if (value === undefined) return condition.op === "neq" || condition.op === "not_in"
	if (value === null) return false
	const operand = condition.value ?? ""
	switch (condition.op) {
		case "eq":
			return value === operand
		case "neq":
			return value !== operand
		case "in":
			return compiled.values.has(value)
		case "not_in":
			return !compiled.values.has(value)
		case "prefix":
			return Str.startsWith(operand)(value)
		case "contains":
			return Str.includes(operand)(value)
		case "regex":
			return compiled.regex !== null && compiled.regex.test(Str.slice(0, scanCut(value))(value))
		default:
			return false
	}
}

const ruleMatches = (rule: CompiledRule, record: RuleRecord): boolean =>
	rule.signals.has(record.signal) &&
	Arr.every(rule.conditions, (condition) => conditionMatches(record, condition))

/**
 * Where the scan stops: the end of the longest prefix within `scanBytes` UTF-8 bytes that does
 * not split a code point. The gateway cuts in bytes, so UTF-16 lengths would scan further.
 */
export const scanCut = (text: string): number => {
	const cap = INGEST_RULE_LIMITS.scanBytes
	if (Num.multiply(text.length, 3) <= cap) return text.length
	let bytes = 0
	let index = 0
	while (index < text.length) {
		const unit = codeUnitAt(text, index)
		const pair =
			unit >= 0xd800 &&
			unit <= 0xdbff &&
			Num.increment(index) < text.length &&
			(codeUnitAt(text, Num.increment(index)) & 0xfc00) === 0xdc00
		const size = pair ? 4 : unit < 0x80 ? 1 : unit < 0x800 ? 2 : 3
		if (Num.sum(bytes, size) > cap) return index
		bytes = Num.sum(bytes, size)
		index = Num.sum(index, pair ? 2 : 1)
	}
	return index
}

/** Deterministic on trace id, so every span and log of one trace gets the same answer. */
export const keepBySample = (
	traceId: string | undefined,
	keepPercent: number,
	random: () => number,
): boolean => {
	if (keepPercent >= 100) return true
	if (keepPercent <= 0) return false
	if (traceId === undefined || traceId.length === 0) return Num.multiply(random(), 100) < keepPercent
	const digest = sha256(utf8(Str.toLowerCase(traceId)))
	const head = new DataView(digest.buffer).getBigUint64(0)
	return Big.remainder(head, 100n) < BigInt(keepPercent)
}

/** Case-insensitive glob where `*` matches any run of characters; `pattern` is lower-cased. */
export const globMatches = (pattern: string, key: string): boolean => {
	const text = Str.toLowerCase(key)
	let p = 0
	let t = 0
	let star = -1
	let resume = 0
	while (t < text.length) {
		if (p < pattern.length && pattern[p] !== "*" && pattern[p] === text[t]) {
			p = Num.increment(p)
			t = Num.increment(t)
		} else if (p < pattern.length && pattern[p] === "*") {
			star = p
			p = Num.increment(p)
			resume = t
		} else if (star !== -1) {
			p = Num.increment(star)
			resume = Num.increment(resume)
			t = resume
		} else {
			return false
		}
	}
	while (pattern[p] === "*") p = Num.increment(p)
	return p === pattern.length
}

const MASK = "[REDACTED]"
const REMOVED = Symbol("removed")
/**
 * Lists the attributes a **Remove** rule took off a span or log, so the record shows they were
 * there (Maple's redaction convention). Never on metrics: a point's attributes are its series.
 */
export const REDACTED_KEYS = REDACTED_KEYS_KEY

/** The keys `maple.redacted.keys` already lists: an array's strings, or a comma-separated string. */
const listedKeys = (value: AttrValue | undefined): ReadonlyArray<string> =>
	value === undefined
		? []
		: isAttrList(value)
			? Arr.filter(value, (item): item is string => typeof item === "string")
			: typeof value === "string"
				? Arr.filter(Arr.map(Str.split(value, ","), Str.trim), Str.isNonEmpty)
				: []

/**
 * For each top-level attribute one rule removed, the rule's (lower-cased) pattern that matched it,
 * never the key: a key name the sender wrote can be private (`user.a@b.co`), the pattern is the
 * customer's own text.
 */
const removedBy = (rule: CompiledRule, before: RuleRecord, after: RuleRecord): ReadonlyArray<string> => {
	const kept = new Set(Arr.map(Rec.toEntries(after.attributes), ([key]) => key))
	return Arr.getSomes(
		Arr.map(
			Arr.filter(
				Arr.map(Rec.toEntries(before.attributes), ([key]) => key),
				(key) => key !== REDACTED_KEYS && !kept.has(key),
			),
			(key) => Arr.findFirst(rule.keys, (pattern) => globMatches(pattern, key)),
		),
	)
}

/** Strings by code point, which is the gateway's byte order (`<` compares UTF-16 units instead). */
const codePointOrder: Order.Order<string> = (left, right) => {
	const a = Arr.fromIterable(left)
	const b = Arr.fromIterable(right)
	const at = Arr.findFirstIndex(a, (char, index) => char !== b[index])
	const index = Option.getOrElse(at, () => Num.ReducerMin.combine(a.length, b.length))
	const pointAt = (chars: ReadonlyArray<string>) =>
		Option.flatMap(Arr.get(chars, index), (char) => Str.codePointAt(0)(char))
	return Option.match(pointAt(a), {
		onNone: () => (Option.isNone(pointAt(b)) ? 0 : -1),
		onSome: (x) =>
			Option.match(pointAt(b), { onNone: () => 1, onSome: (y) => (x === y ? 0 : x > y ? 1 : -1) }),
	})
}

/** The record with `removed` added to its `maple.redacted.keys`, always a string array. */
const noteRemovedKeys = (record: RuleRecord, removed: ReadonlyArray<string>): RuleRecord =>
	record.signal === "metrics" || removed.length === 0
		? record
		: {
				...record,
				attributes: {
					...record.attributes,
					// The new keys sorted, as the gateway lists them, whatever order attributes arrive in.
					[REDACTED_KEYS]: Arr.dedupe([
						...listedKeys(record.attributes[REDACTED_KEYS]),
						...Arr.sort(removed, codePointOrder),
					]),
				},
			}

interface RedactContext {
	readonly rule: CompiledRule
	readonly method: IngestRuleRedactMethod
	readonly detectors: ReadonlyArray<IngestRuleDetector>
	readonly salt: Uint8Array
	count: number
}

const hashText = (salt: Uint8Array, text: string) =>
	`hash:${Str.slice(0, 16)(toHex(hmacSha256(salt, utf8(text))))}`

const replaceSpans = (
	text: string,
	spans: ReadonlyArray<Span>,
	replace: (matched: string) => string,
): string =>
	Arr.reduceRight(
		spans,
		text,
		(acc, span) =>
			`${Str.slice(0, span.start)(acc)}${replace(Str.slice(span.start, span.end)(acc))}${Str.slice(span.end)(acc)}`,
	)

const scanString = (text: string, ctx: RedactContext): string => {
	const replacement = (label: string | null) => (matched: string) =>
		ctx.method === "hash" ? hashText(ctx.salt, matched) : label === null ? MASK : `[REDACTED:${label}]`
	const cut = scanCut(text)
	const tail = Str.slice(cut)(text)
	const detectorPass = (head: string): { head: string; found: number } =>
		Arr.reduce(ctx.detectors, { head, found: 0 }, (acc, detector) => {
			const { regex, accept } = DETECTORS[detector]
			const spans = findAll(regex, acc.head, accept)
			return {
				head: replaceSpans(acc.head, spans, replacement(detector)),
				found: Num.sum(acc.found, spans.length),
			}
		})
	// A mask is a fresh boundary, so it can complete a match an earlier pass rejected: masking repeats
	// until a pass finds nothing. Masks never match a detector; a hash can, so hashing runs once.
	const detectorsToFixpoint = (head: string): string => {
		const pass = detectorPass(head)
		ctx.count = Num.sum(ctx.count, pass.found)
		return pass.found > 0 && ctx.method !== "hash" ? detectorsToFixpoint(pass.head) : pass.head
	}
	const afterDetectors = detectorsToFixpoint(Str.slice(0, cut)(text))
	const afterPatterns = Arr.reduce(ctx.rule.patterns, afterDetectors, (head, regex) => {
		const spans = findAll(regex, head, () => true)
		ctx.count = Num.sum(ctx.count, spans.length)
		return replaceSpans(head, spans, replacement(null))
	})
	return `${afterPatterns}${tail}`
}

const scanValue = (value: AttrValue, ctx: RedactContext): AttrValue => {
	if (typeof value === "string")
		return Num.sum(ctx.detectors.length, ctx.rule.patterns.length) === 0 ? value : scanString(value, ctx)
	if (value instanceof Uint8Array) {
		if (Num.sum(ctx.detectors.length, ctx.rule.patterns.length) === 0) return value
		const text = printableUtf8(value)
		if (text === null) return value
		const next = scanString(text, ctx)
		return next === text ? value : utf8(next)
	}
	if (isAttrList(value)) return Arr.map(value, (item) => scanValue(item, ctx))
	if (isMap(value)) return redactMap(value, ctx, false)
	return value
}

const keyReplacement = (value: AttrValue, ctx: RedactContext): AttrValue | typeof REMOVED => {
	ctx.count = Num.increment(ctx.count)
	if (ctx.method === "remove") return REMOVED
	if (ctx.method === "hash" && typeof value === "string") return hashText(ctx.salt, value)
	return MASK
}

// `Object.fromEntries` keeps a `__proto__` key as data; assigning it onto `{}` would not.
// Protected keys only route and bill at the top level; inside a kvlist they are customer data.
const redactMap = (
	map: AttrMap,
	ctx: RedactContext,
	topLevel = true,
	only: ReadonlySet<string> | null = null,
	/** A span or log record's own attributes, where the gateway writes the note. */
	keepsNote = false,
): AttrMap =>
	Rec.fromEntries(
		Arr.flatMap(Rec.toEntries(map), ([key, value]) => {
			if ((topLevel && isProtectedKey(key)) || (only !== null && !only.has(key))) return [[key, value]]
			// `maple.redacted.keys` is Maple's note: no key rule removes or replaces it (that would undo it
			// on a second pass), but detectors and patterns still scan its values.
			const isNote = topLevel && keepsNote && key === REDACTED_KEYS
			const next =
				!isNote && Arr.some(ctx.rule.keys, (pattern) => globMatches(pattern, key))
					? keyReplacement(value, ctx)
					: scanValue(value, ctx)
			return next === REMOVED ? [] : [[key, next]]
		}),
	)

const scopeHas = (rule: CompiledRule, scope: IngestRuleScope) =>
	rule.spec.action._tag === "redact" && rule.spec.action.scopes.includes(scope)

const redactRecord = (
	record: RuleRecord,
	rule: CompiledRule,
	salt: Uint8Array,
): { record: RuleRecord; count: number } => {
	const action = rule.spec.action
	if (action._tag !== "redact") return { record, count: 0 }
	const ctx: RedactContext = { rule, method: action.method, detectors: action.detectors, salt, count: 0 }
	const next: RuleRecord = {
		...record,
		attributes: scopeHas(rule, "attributes")
			? redactMap(record.attributes, ctx, true, null, record.signal !== "metrics")
			: record.attributes,
		resource: scopeHas(rule, "resource") ? redactMap(record.resource, ctx) : record.resource,
		events: scopeHas(rule, "events")
			? Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(record.events), (events) =>
						Arr.map(events, (event) => ({
							...event,
							attributes: redactMap(event.attributes, ctx),
						})),
					),
				)
			: record.events,
		body: scopeHas(rule, "body") && record.body !== undefined ? scanValue(record.body, ctx) : record.body,
		statusMessage:
			scopeHas(rule, "attributes") && record.statusMessage !== undefined && record.statusMessage !== ""
				? scanString(record.statusMessage, ctx)
				: record.statusMessage,
	}
	return { record: next, count: ctx.count }
}

const SAMPLE_RATE = "SampleRate"
// One way to read each digit: a long run of them that ends in junk must fail in linear time.
const FLOAT_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const WEIGHT_CAP = 1e18

const THRESHOLD = /th:([0-9a-f]+)/

/** The weight a tracestate `th:` threshold gives a span: its first 16 digits reject that share of 2^64. */
const thresholdWeight = (traceState: string): number | null => {
	const digits = THRESHOLD.exec(traceState)?.[1]
	if (digits === undefined) return null
	const threshold = BigInt(`0x${Str.padEnd(16, "0")(Str.slice(0, 16)(digits))}`)
	return Num.divideUnsafe(
		1,
		Num.ReducerMax.combine(Num.subtract(1, Num.divideUnsafe(Number(threshold), 2 ** 64)), 0.0001),
	)
}

/** The weight a span already carries: its `SampleRate` of 1 or more, else its threshold, else 1. */
const carriedWeight = (value: AttrValue | undefined, traceState: string): number => {
	// Read as the gateway stores it: printable bytes as their text, binary as hex.
	const text =
		value === undefined
			? null
			: value instanceof Uint8Array
				? (printableUtf8(value) ?? toHex(value))
				: comparable(value)
	const weight = text !== null && FLOAT_TEXT.test(text) ? Number(text) : 0
	return Number.isFinite(weight) && weight >= 1 ? weight : (thresholdWeight(traceState) ?? 1)
}

/** A weight as the gateway writes it: whole numbers plain, the rest in millionths, trimmed. */
const formatWeight = (weight: number): string => {
	if (Number.isInteger(weight)) return String(BigInt(weight))
	const millionths = BigInt(Num.round(Num.multiply(weight, 1e6), 0))
	const fraction = Str.padStart(6, "0")(String(Big.remainder(millionths, 1_000_000n)))
	return Str.replace(/\.?0+$/, "")(`${Big.divideUnsafe(millionths, 1_000_000n)}.${fraction}`)
}

/**
 * A span that sampling rules kept one in `100 / keptPercent` of, with that multiplied into the
 * weight it `carried` before redaction, so weighted counts still cover the spans the rules dropped.
 */
const weighSampledSpan = (
	record: RuleRecord,
	keptPercent: number,
	carried: AttrValue | undefined,
): RuleRecord =>
	record.signal !== "traces" || keptPercent >= 100
		? record
		: {
				...record,
				attributes: {
					...record.attributes,
					[SAMPLE_RATE]: formatWeight(
						Num.ReducerMin.combine(
							Num.multiply(
								carriedWeight(carried, record.traceState ?? ""),
								Num.divideUnsafe(100, Num.ReducerMax.combine(keptPercent, 1)),
							),
							WEIGHT_CAP,
						),
					),
				},
			}

/** The one random draw a record without a trace id gets, taken on first use. */
interface RecordDraw {
	value?: number
}

export const applyRules = (
	compiled: CompiledRules,
	record: RuleRecord,
	random: () => number = () => liveRandom.nextDoubleUnsafe(),
): RuleOutcome => {
	const matching = Arr.filter(
		compiled.rules,
		(rule) => rule.spec.action._tag !== "parse" && ruleMatches(rule, record),
	)
	const matched = Arr.map(matching, (rule) => rule.index)
	// One draw per record, shared by every drop rule, as the gateway does for records without a trace id.
	const draw: RecordDraw = {}
	const once = () => (draw.value ??= random())
	const dropper = Arr.findFirst(
		matching,
		(rule) =>
			rule.spec.action._tag === "drop" &&
			!keepBySample(record.traceId, rule.spec.action.keepPercent, once),
	)
	if (Option.isSome(dropper)) return { _tag: "dropped", ruleIndex: dropper.value.index, matched }
	const redactions = new Map<number, number>()
	const count = (index: number, found: number) => {
		if (found > 0) redactions.set(index, Num.sum(redactions.get(index) ?? 0, found))
	}
	const redactRules = Arr.filter(matching, (rule) => rule.spec.action._tag === "redact")
	// Redaction runs first, so a parse step only ever reads redacted text.
	const removed: Array<string> = []
	const redacted = noteRemovedKeys(
		Arr.reduce(redactRules, record, (current, rule) => {
			const { record: next, count: found } = redactRecord(current, rule, compiled.salt)
			count(rule.index, found)
			removed.push(...removedBy(rule, current, next))
			return next
		}),
		removed,
	)
	// Parse rules run in order, each seeing what the previous ones left. Their conditions read the
	// resource as received: the gateway redacts a resource once all its records were evaluated.
	const parseFailures = new Map<number, string>()
	const parsedMatched: Array<number> = []
	const written = new Set<string>()
	const parsed = Arr.reduce(
		Arr.filter(compiled.rules, (rule) => rule.spec.action._tag === "parse"),
		redacted,
		(current, rule) => {
			if (!ruleMatches(rule, { ...current, resource: record.resource })) return current
			parsedMatched.push(rule.index)
			const outcome = runParse(rule.parse, current, scanCut)
			if (outcome.failure !== null) parseFailures.set(rule.index, outcome.failure)
			for (const key of outcome.writtenKeys) written.add(key)
			return outcome.record
		},
	)
	// Then the attribute- and body-scoped rules cover the keys parsing wrote.
	const final =
		written.size === 0
			? parsed
			: Arr.reduce(
					Arr.filter(redactRules, (rule) => scopeHas(rule, "attributes") || scopeHas(rule, "body")),
					parsed,
					(current, rule) => {
						const action = rule.spec.action
						if (action._tag !== "redact") return current
						const ctx: RedactContext = {
							rule,
							method: action.method,
							detectors: action.detectors,
							salt: compiled.salt,
							count: 0,
						}
						const attributes = redactMap(current.attributes, ctx, true, written, true)
						count(rule.index, ctx.count)
						return { ...current, attributes }
					},
				)
	// Every sampling rule that matched kept the record from one draw, so the strictest decided.
	const keptPercent = Arr.reduce(matching, 100, (lowest, rule) =>
		rule.spec.action._tag === "drop"
			? Num.ReducerMin.combine(lowest, rule.spec.action.keepPercent)
			: lowest,
	)
	return {
		_tag: "kept",
		// The weight is read as received: a rule that removes or masks `SampleRate` must not reset it.
		record: weighSampledSpan(final, keptPercent, record.attributes[SAMPLE_RATE]),
		matched: Arr.sort([...matched, ...parsedMatched], Order.Number),
		redactions,
		parseFailures,
	}
}

/**
 * Applies the `attributes`-scoped redact rules a record matched to another attribute map that
 * rides on it (metric exemplars), the way the gateway does, and counts the values redacted.
 */
export const redactWithMatched = (
	compiled: CompiledRules,
	matched: ReadonlyArray<number>,
	attributes: AttrMap,
): { readonly attributes: AttrMap; readonly redactedValues: number } =>
	Arr.reduce(
		Arr.filter(compiled.rules, (rule) => matched.includes(rule.index) && scopeHas(rule, "attributes")),
		{ attributes, redactedValues: 0 },
		(current, rule) => {
			const action = rule.spec.action
			if (action._tag !== "redact") return current
			const ctx: RedactContext = {
				rule,
				method: action.method,
				detectors: action.detectors,
				salt: compiled.salt,
				count: 0,
			}
			const redacted = redactMap(current.attributes, ctx)
			return { attributes: redacted, redactedValues: Num.sum(current.redactedValues, ctx.count) }
		},
	)
