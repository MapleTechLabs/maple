import { HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import { Option, Predicate, Schema, SchemaGetter, Array as Arr, String as Str } from "effect"
import { IsoDateTimeString, UserId } from "@maple/primitives"
import { SessionAuthorization } from "./current-tenant"
import { IssueSeverity } from "./errors"
import { normalizeRepoFullName } from "./vcs"

import { AiTriageResult, AiTriageSuspectCommit, SUSPECT_SHA } from "../ai-triage"
import { EndpointAccess, handlerChecks } from "./endpoint-access"
export { AiTriageEvidence, AiTriageIncidentKind, AiTriageResult, AiTriageSuspectCommit } from "../ai-triage"

/**
 * What `submit_diagnosis` accepts off the wire, as opposed to what a stored report is.
 *
 * Every field is optional here, and that is the whole point. {@link AiTriageResult} is the shape a
 * *reader* can rely on; this is the shape a language model actually produces at the end of a spent
 * budget. When a required key was missing the engine's tool-parameter decode failed inside the
 * model stream's error channel, which ends the run, so an investigation that had done all its work
 * and written most of a report was thrown away over one absent array. Prod, 2026-09-19: seven of
 * fifteen finished turns died on `Missing key at ["params"]["suggestedActions"]`,
 * `["suspectedCause"]`, `["summary"]` and `["evidence"][0]["logPatterns"]`.
 *
 * `headline`, `ruledOut`, `unchecked` and `severityAssessment` were already made optional for
 * exactly this reason, one field at a time, as each one was caught losing runs. Carrying it through
 * to the rest stops the next field from having its own incident.
 *
 * The prompt is what asks for these fields, not the schema. A schema that rejects a submission
 * teaches the model to satisfy the validator; it does not teach it to investigate. What the model
 * omitted is recorded on the span by {@link normalizeTriageSubmission} instead, so the omissions
 * stay measurable rather than fatal.
 */
export const AiTriageEvidenceSubmission = Schema.Struct({
	traceIds: Schema.optionalKey(Schema.Array(Schema.String)),
	logPatterns: Schema.optionalKey(Schema.Array(Schema.String)),
	relatedServices: Schema.optionalKey(Schema.Array(Schema.String)),
	note: Schema.optionalKey(Schema.String),
})

/** A bare string where an evidence entry belongs is that entry's note. */
const AiTriageEvidenceItem = Schema.Union([AiTriageEvidenceSubmission, Schema.String]).pipe(
	Schema.decodeTo(Schema.toType(AiTriageEvidenceSubmission), {
		decode: SchemaGetter.transform((value) => (typeof value === "string" ? { note: value } : value)),
		encode: SchemaGetter.passthroughSubtype(),
	}),
)

/**
 * A list the model may also send as one item, a bare string or a JSON-encoded list. Prod saw all
 * three on `evidence` and `suggestedActions`, and each rejection cost the turn.
 */
const lenientList = <T, E>(item: Schema.Codec<T, E>, fromText: (text: string) => E) => {
	const items = Schema.Array(item)
	const wireItems = Schema.toEncoded(items)
	const wireItem = Schema.toEncoded(item)
	const isWireList = Schema.is(wireItems)
	const parseList = Schema.decodeUnknownOption(Schema.fromJsonString(wireItems))
	const parseItem = Schema.decodeUnknownOption(Schema.fromJsonString(wireItem))
	const fromString = (text: string): ReadonlyArray<E> =>
		Option.getOrElse(parseList(text), () =>
			Option.match(parseItem(text), { onSome: (one) => [one], onNone: () => [fromText(text)] }),
		)
	return Schema.Union([wireItems, wireItem, Schema.String]).pipe(
		Schema.decodeTo(items, {
			decode: SchemaGetter.transform((value) => {
				if (isWireList(value)) return value
				return typeof value === "string" ? fromString(value) : [value]
			}),
			encode: SchemaGetter.passthroughSubtype(),
		}),
	)
}

const lenientStrings = lenientList(Schema.String, (text) => text)

export const AiTriageSubmission = Schema.Struct({
	// Decode separately. A malformed suggestion must never discard a completed diagnosis.
	probe: Schema.optionalKey(
		Schema.Unknown.annotate({
			description:
				"Optional single probe proposal {service, environment, target, parameter, span_name, root_operation, trace_id, question, if_supported, if_refuted, comparison?, reference_trace_id?}. Include the affected trace_id and, for comparisons, reference_trace_id. Use the exact SDK span_name and request root_operation. State different actions for the two outcomes. Keep question to one sentence under 320 characters without trace IDs or background. For comparisons use {kind: error} or {kind: latency, threshold_ms: integer}. Only for a missing observation and an exact bound pair from list_probe_targets. Requires human approval.",
		}),
	),
	headline: Schema.optionalKey(Schema.String),
	summary: Schema.optionalKey(Schema.String),
	suspectedCause: Schema.optionalKey(Schema.String),
	/**
	 * Unknown severity literals are dropped rather than rejected. A model that answers
	 * `"unclassified"` has told us it could not rank the incident, which is information; failing the
	 * submission over it discards the rest of the report as well.
	 */
	severityAssessment: Schema.optionalKey(Schema.Union([IssueSeverity, Schema.String])),
	affectedScope: Schema.optionalKey(Schema.String),
	evidence: Schema.optionalKey(
		lenientList(AiTriageEvidenceItem, (note) => note).annotate({
			description:
				'An ARRAY of objects, e.g. [{"traceIds": ["abc"], "logPatterns": ["CONNECT_TIMEOUT"], ' +
				'"relatedServices": ["api"], "note": "what this shows"}]. Every key is optional.',
		}),
	),
	suggestedActions: Schema.optionalKey(
		lenientStrings.annotate({
			description: 'An ARRAY of strings, one step each, e.g. ["Roll back api to v41", "Add a retry"].',
		}),
	),
	confidence: Schema.optionalKey(Schema.Union([Schema.Literals(["high", "medium", "low"]), Schema.String])),
	ruledOut: Schema.optionalKey(lenientStrings.annotate({ description: "An ARRAY of strings." })),
	unchecked: Schema.optionalKey(lenientStrings.annotate({ description: "An ARRAY of strings." })),
	// Unknown on the wire, sanitized by the normalizer: a mistyped sha or repo must not reject the report.
	suspectCommit: Schema.optionalKey(
		Schema.Unknown.annotate({
			description:
				'Only when one commit caused it: {"sha": "<full or short sha you observed>", "repo": "owner/name"}.',
		}),
	),
})
export type AiTriageSubmission = typeof AiTriageSubmission.Type

const TRIAGE_SEVERITIES: ReadonlySet<string> = new Set(["critical", "high", "medium", "low"])
const TRIAGE_CONFIDENCES: ReadonlySet<string> = new Set(["high", "medium", "low"])

const textOf = (value: unknown): string | undefined =>
	typeof value === "string" ? value : typeof value === "number" ? String(value) : undefined

/** A malformed suspect commit is dropped, never fatal to the report. */
const suspectCommitOf = (value: unknown): AiTriageSuspectCommit | undefined => {
	const raw = Predicate.isObject(value) ? value : { sha: value }
	const sha = Str.toLowerCase(
		Str.trim(textOf(Predicate.hasProperty(raw, "sha") ? raw.sha : undefined) ?? ""),
	)
	if (!SUSPECT_SHA.test(sha)) return undefined
	const repoText = textOf(Predicate.hasProperty(raw, "repo") ? raw.repo : undefined)
	const repo = repoText === undefined ? null : normalizeRepoFullName(repoText)
	return repo === null ? { sha } : { sha, repo }
}

/** Stand-in prose when the model filed a report without the field a reader needs. */
const MISSING_PROSE = "The agent did not record this."

/**
 * A wire submission as a storable report, plus the list of fields it did not supply.
 *
 * The filled list is not cosmetic: a report where `suspectedCause` was invented by this function
 * reads exactly like one the agent wrote, and only the count of omissions says which prompt or
 * which model is failing. It goes on the span as `maple.diagnosis.filled_fields`.
 *
 * `confidence` defaults to `low` rather than `medium` because a submission that omitted fields is,
 * by that fact alone, not a confident one.
 */
export const normalizeTriageSubmission = (
	submission: AiTriageSubmission,
): { readonly report: AiTriageResult; readonly filled: ReadonlyArray<string> } => {
	const filled: Array<string> = []
	const text = (value: string | undefined, field: string): string => {
		const trimmed = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(value), Str.trim))
		if (trimmed !== undefined && trimmed.length > 0) return trimmed
		filled.push(field)
		return MISSING_PROSE
	}
	const list = (value: ReadonlyArray<string> | undefined, field: string): ReadonlyArray<string> => {
		if (value !== undefined && value.length > 0) return value
		filled.push(field)
		return []
	}

	const severity =
		submission.severityAssessment !== undefined && TRIAGE_SEVERITIES.has(submission.severityAssessment)
			? (submission.severityAssessment as IssueSeverity)
			: undefined
	if (submission.severityAssessment !== undefined && severity === undefined)
		filled.push("severityAssessment")

	const confidence =
		submission.confidence !== undefined && TRIAGE_CONFIDENCES.has(submission.confidence)
			? (submission.confidence as "high" | "medium" | "low")
			: (filled.push("confidence"), "low" as const)

	// Indexed paths, because `evidence[0].logPatterns` is one of the four keys prod actually saw
	// missing. Recording the entry as present while silently completing the arrays inside it would
	// hide the omission this list exists to measure.
	const evidence = Arr.map(submission.evidence ?? [], (entry, index) => {
		const supplied = <A>(value: A | undefined, key: string, fallback: A): A => {
			if (value !== undefined) return value
			filled.push(`evidence[${index}].${key}`)
			return fallback
		}
		return {
			// A stored blank or padded id would make the whole investigation unreadable over the API.
			traceIds: Arr.filter(
				Arr.map(supplied(entry.traceIds, "traceIds", []), Str.trim),
				(id) => id !== "",
			),
			logPatterns: supplied(entry.logPatterns, "logPatterns", []),
			relatedServices: supplied(entry.relatedServices, "relatedServices", []),
			note: supplied(entry.note, "note", ""),
		}
	})
	if (submission.evidence === undefined) filled.push("evidence")

	const summary = text(submission.summary, "summary")
	const suspectCommit = suspectCommitOf(submission.suspectCommit)
	const report = new AiTriageResult({
		...Option.match(Option.fromUndefinedOr(submission.headline), {
			onNone: () => undefined,
			onSome: (headline) => ({ headline }),
		}),
		summary,
		suspectedCause: text(submission.suspectedCause, "suspectedCause"),
		...Option.match(Option.fromUndefinedOr(severity), {
			onNone: () => undefined,
			onSome: (severity) => ({ severityAssessment: severity }),
		}),
		affectedScope: text(submission.affectedScope, "affectedScope"),
		evidence,
		suggestedActions: list(submission.suggestedActions, "suggestedActions"),
		confidence,
		...Option.match(Option.fromUndefinedOr(submission.ruledOut), {
			onNone: () => undefined,
			onSome: (ruledOut) => ({ ruledOut }),
		}),
		...Option.match(Option.fromUndefinedOr(submission.unchecked), {
			onNone: () => undefined,
			onSome: (unchecked) => ({ unchecked }),
		}),
		...Option.match(Option.fromUndefinedOr(suspectCommit), {
			onNone: () => undefined,
			onSome: (suspectCommit) => ({ suspectCommit }),
		}),
	})
	return { report, filled }
}

/**
 * What today's budget has actually been spent on, in both units.
 *
 * Ships with the settings rather than as its own endpoint because a ceiling and
 * its consumption are unreadable apart: "1000 passes/day" answers nothing on its
 * own, and the question an operator arrives with is always whether triage is
 * running right now.
 */
export class AiTriageUsage extends Schema.Class<AiTriageUsage>("AiTriageUsage")({
	runs: Schema.Number,
	passes: Schema.Number,
}) {}

export class AiTriageSettingsDocument extends Schema.Class<AiTriageSettingsDocument>(
	"AiTriageSettingsDocument",
)({
	enabled: Schema.Boolean,
	maxRunsPerDay: Schema.Number,
	/** Model passes per day — one investigation spends `fanoutSize + 1`, so 4–7. */
	maxPassesPerDay: Schema.Number,
	/** Spent so far in the current UTC day. */
	usage: AiTriageUsage,
	/**
	 * Whether an ordinary-severity incident would be refused right now.
	 *
	 * Derived server-side from the same verdict the enqueue path uses, at the same
	 * cost a real start reserves, so the banner cannot drift from the rule that
	 * actually refuses starts.
	 */
	ordinaryPaused: Schema.Boolean,
	/**
	 * Whether a `critical` would be refused too.
	 *
	 * Separate from {@link ordinaryPaused} because the two are different outages
	 * and the honest sentence differs: with only the ordinary slice gone, urgent
	 * incidents are still being investigated from the reserve; with this set,
	 * nothing is starting at all. Collapsing them tells an operator that criticals
	 * are covered at exactly the moment they are not.
	 */
	priorityPaused: Schema.Boolean,
	/**
	 * Which ceiling refused the start, so the copy can name the right number.
	 *
	 * The `*_reserved` members mean the budget is intact and this start was not
	 * important enough for what is left; the bare ones mean the org is out. They
	 * call for opposite responses, which is why this cannot be inferred from the
	 * two booleans alone.
	 */
	pausedDimension: Schema.NullOr(Schema.Literals(["runs", "runs_reserved", "passes", "passes_reserved"])),
	/** When the budget resets — the next UTC midnight. Null when nothing is paused. */
	resumesAt: Schema.NullOr(IsoDateTimeString),
	updatedAt: Schema.NullOr(IsoDateTimeString),
	updatedBy: Schema.NullOr(UserId),
}) {}

export class AiTriageSettingsUpdateRequest extends Schema.Class<AiTriageSettingsUpdateRequest>(
	"AiTriageSettingsUpdateRequest",
)({
	enabled: Schema.optionalKey(Schema.Boolean),
	maxRunsPerDay: Schema.optionalKey(
		Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 500 })),
	),
	maxPassesPerDay: Schema.optionalKey(
		Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 2000 })),
	),
}) {}

export class AiTriagePersistenceError extends Schema.TaggedError<AiTriagePersistenceError>()(
	"@maple/http/ai-triage/AiTriagePersistenceError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.String),
	},
	{ httpApiStatus: 503 },
) {}

export class AiTriageForbiddenError extends Schema.TaggedError<AiTriageForbiddenError>()(
	"@maple/http/ai-triage/AiTriageForbiddenError",
	{
		message: Schema.String,
	},
	{ httpApiStatus: 403 },
) {}

export class AiTriageValidationError extends Schema.TaggedError<AiTriageValidationError>()(
	"@maple/http/ai-triage/AiTriageValidationError",
	{
		message: Schema.String,
	},
	{ httpApiStatus: 400 },
) {}

export class AiTriageApiGroup extends HttpApiGroup.make("aiTriage")
	.add(
		HttpApiEndpoint.get("getSettings", "/settings", {
			success: AiTriageSettingsDocument,
			error: AiTriagePersistenceError,
		}),
	)
	.add(
		HttpApiEndpoint.put("updateSettings", "/settings", {
			payload: AiTriageSettingsUpdateRequest,
			success: AiTriageSettingsDocument,
			error: [AiTriagePersistenceError, AiTriageForbiddenError, AiTriageValidationError],
		}),
	)
	.prefix("/internal/ai-triage")
	.middleware(SessionAuthorization)
	.annotate(EndpointAccess, handlerChecks("ai_triage:configure")) {}
