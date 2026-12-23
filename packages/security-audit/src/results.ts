/**
 * What each delegated agent returns, and the one way its text becomes a value.
 *
 * The skill: "Return exactly one JSON object, with no surrounding prose". An agent has read the
 * repository by the time it slips on the encoding, so `decodeAgentJson` first mends what has one
 * reading: prose around the object, raw control characters, stray backslashes, trailing commas. A
 * missing optional key reads as empty, as the skill says; a wrong type or missing required key fails.
 *
 * Maple additions, because the parent here is code rather than a model: critic `missing_units`
 * carry `canonical_refs` and `ordinary_attack_class_block`, so the parent can derive the unit's
 * `coverage_id` and assignment block map without judgment of its own. A needs_validation
 * proposal or verdict may carry `estimated_severity` beside its record, never inside it.
 */
import { Number as Num, Effect, Option, Schema, SchemaIssue, Array as Arr, String as Str } from "effect"
import { findingsErrors } from "./validators"
import {
	CanonicalRefs,
	Check,
	ConfirmedFinding,
	EstimatedSeverity,
	ExcludedBlock,
	type Finding,
	NeedsValidationFinding,
	RejectedFinding,
} from "./schema"

export class SecurityAuditResultError extends Schema.TaggedError<SecurityAuditResultError>()(
	"@maple/security-audit/ResultError",
	{
		message: Schema.String,
		role: Schema.String,
		/** The first characters of what the agent answered, for the run log. */
		rawExcerpt: Schema.String,
		/** Where the answer broke its contract, as value-free paths. Empty when it was not one object. */
		issuePaths: Schema.Array(Schema.String),
	},
) {}

/** The outermost object in `text`, or undefined when it holds none. */
const outermostObject = (text: string): string | undefined => {
	const open = Str.indexOf("{")(text)
	const close = Str.lastIndexOf("}")(text)
	return Option.isSome(open) && Option.isSome(close) && close.value > open.value
		? Str.slice(open.value, Num.increment(close.value))(text)
		: undefined
}

/** A whole string literal, or a comma with only whitespace before a closing bracket. */
const LITERAL_OR_TRAILING_COMMA = /"(?:[^"\\]|\\[\s\S])*"|,(?=\s*[}\]])/gu
/** An escape (kept when JSON knows it), or a control character JSON does not allow raw. */
// oxlint-disable-next-line no-control-regex -- raw control characters are what this mends
const ESCAPE_OR_CONTROL = /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})|\\|[\u0000-\u001f]/gu

const mendLiteral = (literal: string): string =>
	// oxlint-disable-next-line effecttsgo/prefer-effect-string -- a replacer callback, which effect/String.replace does not take
	literal.replace(ESCAPE_OR_CONTROL, (found) =>
		found.length > 1
			? found
			: found === "\\"
				? "\\\\"
				: `\\u${Str.padStart(4, "0")(Option.getOrElse(Str.codePointAt(0)(found), () => 0).toString(16))}`,
	)

/** `json` with the slips that have only one reading mended; every other byte is kept. */
export const mendJson = (json: string): string =>
	// oxlint-disable-next-line effecttsgo/prefer-effect-string -- a replacer callback, which effect/String.replace does not take
	json.replace(LITERAL_OR_TRAILING_COMMA, (found) => (found === "," ? "" : mendLiteral(found)))

const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1()

/** Each failing path, keys only (each capped), so no decoded value reaches a log. */
const issuePaths = (issue: SchemaIssue.Issue): ReadonlyArray<string> => [
	...new Set(
		Arr.map(formatIssues(issue).issues, ({ path = [] }) =>
			path.length === 0
				? "$"
				: Arr.join(
						Arr.map(path, (segment) =>
							Str.slice(0, 40)(String(typeof segment === "object" ? segment.key : segment)),
						),
						".",
					),
		),
	),
]

/** The one JSON object an agent answered with, or a typed failure naming where it broke. */
export const decodeAgentJson = <S extends Schema.Top>(role: string, schema: S, text: string) =>
	Effect.gen(function* () {
		const trimmed = Str.trim(text)
		const fail = (message: string, issuePaths: ReadonlyArray<string>) =>
			new SecurityAuditResultError({
				message,
				role,
				rawExcerpt: Str.slice(0, 400)(trimmed),
				issuePaths,
			})
		const decode = (json: string) =>
			Schema.decodeEffect(Schema.fromJsonString(schema))(json).pipe(
				Effect.mapError((cause) =>
					fail(
						`${role} result is not valid JSON for its contract: ${cause.message}`,
						issuePaths(cause.issue),
					),
				),
			)
		const object = outermostObject(trimmed)
		if (object === undefined) return yield* fail(`${role} answered prose, not one JSON object`, [])
		// As written first: mending is only for an answer that does not read.
		return yield* decode(object).pipe(
			Effect.catch((error) => {
				const mended = mendJson(object)
				return mended === object ? Effect.fail(error) : decode(mended)
			}),
		)
	})

/** An optional key of a result: absent reads as an empty list. */
const listOrEmpty = <S extends Schema.Top>(item: S) =>
	Schema.Array(item).pipe(Schema.withDecodingDefaultKey(Effect.succeed([])))

const { verdict: _c, ...confirmedFields } = ConfirmedFinding.fields
const { verdict: _n, ...needsValidationFields } = NeedsValidationFinding.fields

export const Candidate = Schema.Union([
	Schema.Struct({ proposed_verdict: Schema.Literal("confirmed"), ...confirmedFields }),
	Schema.Struct({
		proposed_verdict: Schema.Literal("needs_validation"),
		...needsValidationFields,
		// Read leniently: a missing or malformed estimate leaves the lead unscored, never discards it.
		estimated_severity: Schema.optionalKey(Schema.Unknown),
	}),
])
export type Candidate = typeof Candidate.Type

/** An agent's estimate if it has the contract's shape; anything else counts as none. */
const estimateOf = (value: unknown): EstimatedSeverity | null =>
	Option.getOrNull(Schema.decodeUnknownOption(EstimatedSeverity)(value))

/**
 * A candidate as the finding record it proposes, so the upstream validator can check it. The
 * estimate is Maple's, not the skill's: it never reaches the record.
 */
export const candidateRecord = (candidate: Candidate): Finding => {
	if (candidate.proposed_verdict === "confirmed") {
		const { proposed_verdict, ...rest } = candidate
		return { verdict: proposed_verdict, ...rest }
	}
	const { proposed_verdict, estimated_severity: _estimate, ...rest } = candidate
	return { verdict: proposed_verdict, ...rest }
}

/** A hunter's estimate for its needs_validation proposal; null for a proposed confirmation. */
export const candidateEstimate = (candidate: Candidate): EstimatedSeverity | null =>
	candidate.proposed_verdict === "needs_validation" ? estimateOf(candidate.estimated_severity) : null

/** Upstream contract errors for one candidate; empty means it is a well-formed record. */
export const candidateErrors = (candidate: Candidate): ReadonlyArray<string> =>
	findingsErrors([candidateRecord(candidate)])

const SurfaceProposal = {
	surface: Schema.String,
	boundary: Schema.String,
	subsystem: Schema.String,
	attack_class: Schema.String,
	starting_paths: Schema.Array(Schema.String),
	reason: Schema.String,
}

const HunterCheck = Schema.Struct({
	...Check.fields,
	artifact: Schema.NullOr(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(null))),
})

export const HunterUnitResult = Schema.Struct({
	coverage_id: Schema.String,
	disposition: Schema.Literals(["covered", "candidate", "blocked"]),
	reviewed_paths: Schema.Array(Schema.String),
	checks: Schema.Array(HunterCheck),
	candidate_fingerprints: listOrEmpty(Schema.String),
	unresolved: listOrEmpty(Schema.String),
})
export type HunterUnitResult = typeof HunterUnitResult.Type

export const HunterResult = Schema.Struct({
	units: Schema.Array(HunterUnitResult),
	candidates: listOrEmpty(Candidate),
	hardening: listOrEmpty(Schema.String),
	uncovered: listOrEmpty(Schema.Struct(SurfaceProposal)),
})
export type HunterResult = typeof HunterResult.Type
export type UncoveredSurface = HunterResult["uncovered"][number]

const blockMap = {
	ordinary_attack_class_block: Schema.NullOr(Schema.String).pipe(
		Schema.withDecodingDefaultKey(Effect.succeed(null)),
	),
	selected_companion_blocks: listOrEmpty(Schema.String),
	excluded_blocks: listOrEmpty(ExcludedBlock),
}

export const MissingUnit = Schema.Struct({
	...SurfaceProposal,
	canonical_refs: CanonicalRefs,
	lifecycle: Schema.optionalKey(Schema.String),
	...blockMap,
})
export type MissingUnit = typeof MissingUnit.Type

export const CriticResult = Schema.Struct({
	/** Required even when empty: without it any JSON object would read as a clean review. */
	missing_units: Schema.Array(MissingUnit),
	reassign_ids: listOrEmpty(Schema.String),
	/** Why each of `reassign_ids` did not close, by the id the critic used. */
	reassign_reasons: Schema.Record(Schema.String, Schema.String).pipe(
		Schema.withDecodingDefaultKey(Effect.succeed({})),
	),
	resolved_prior_leads: listOrEmpty(Schema.String),
})
export type CriticResult = typeof CriticResult.Type

/** Phase 3: the record matches the branch the decision names; a needs_validation one carries an estimate. */
export const CandidateVerdict = Schema.Union([
	Schema.Struct({ decision: Schema.Literal("confirmed"), record: ConfirmedFinding }),
	Schema.Struct({
		decision: Schema.Literal("needs_validation"),
		record: NeedsValidationFinding,
		estimated_severity: Schema.optionalKey(Schema.Unknown),
	}),
	Schema.Struct({ decision: Schema.Literal("rejected"), record: RejectedFinding }),
])
export type CandidateVerdict = typeof CandidateVerdict.Type

const replace = { decision: Schema.Literal("replace"), reason: Schema.String }

/** Phase 5; a needs_validation replacement carries its estimate beside the record. */
export const RecordVerdict = Schema.Union([
	Schema.Struct({ decision: Schema.Literal("verified"), fingerprint: Schema.String }),
	Schema.Struct({ ...replace, record: ConfirmedFinding }),
	Schema.Struct({
		...replace,
		record: NeedsValidationFinding,
		estimated_severity: Schema.optionalKey(Schema.Unknown),
	}),
	Schema.Struct({ ...replace, record: RejectedFinding }),
])
export type RecordVerdict = typeof RecordVerdict.Type

/** The estimate a verdict settles on: a needs_validation decision's own, otherwise none. */
export const verdictEstimate = (
	verdict: CandidateVerdict | Extract<RecordVerdict, { readonly decision: "replace" }>,
): EstimatedSeverity | null =>
	"estimated_severity" in verdict ? estimateOf(verdict.estimated_severity) : null

/** A seeded ledger unit's semantic fields, as reconnaissance synthesis proposes them. */
export const SeedUnit = Schema.Struct({
	canonical_refs: CanonicalRefs,
	surface: Schema.String,
	boundary: Schema.String,
	subsystem: Schema.String,
	attack_class: Schema.String,
	lifecycle: Schema.optionalKey(Schema.String),
	starting_paths: Schema.Array(Schema.String),
	...blockMap,
	/** 1 is hunted first: lowest-trust surfaces, then the most valuable boundaries (skill ranking 1 and 2). */
	priority: Schema.optionalKey(Schema.Int),
})
export type SeedUnit = typeof SeedUnit.Type

/** Reconnaissance synthesis: the parent's `architecture.md` and the initial ledger's units. */
export const SynthesisResult = Schema.Struct({
	architecture_md: Schema.String,
	units: Schema.Array(SeedUnit),
})
export type SynthesisResult = typeof SynthesisResult.Type
