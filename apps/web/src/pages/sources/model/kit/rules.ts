import { encodeJson } from "@maple/views/data/request-key"
import { SOURCE_LIMITS } from "@maple/domain/http"
import { V2Source, type V2SourceUpdateParams } from "@maple/domain/http/v2"
import { SourceAttributeMode, SourceSignal } from "@maple/primitives"
import { DateTime, Number as Num, Schema, Array as Arr, String as Str, Option } from "effect"
import { SIGNALS } from "./shared"

// The rules draft and its outcome.

export const { maxResourceAttributes: MAX_ATTRIBUTES, maxRateLimitRps: MAX_RATE_LIMIT_RPS } = SOURCE_LIMITS

// An array, not an object: numeric-looking object keys would sort ahead of "never".
export const EXPIRY_CHOICES = [
	{ value: "keep", label: "Keep current" },
	{ value: "never", label: "Never" },
	{ value: "7", label: "7 days" },
	{ value: "30", label: "30 days" },
	{ value: "90", label: "90 days" },
] as const

export const ExpiryChoice = Schema.Literals(["keep", "never", "7", "30", "90"])

export type ExpiryChoice = typeof ExpiryChoice.Type

export const isExpiryChoice = Schema.is(ExpiryChoice)

export const AttributeDraft = Schema.Struct({
	rowId: Schema.String,
	key: Schema.String,
	value: Schema.String,
	mode: SourceAttributeMode,
})

export type AttributeDraft = typeof AttributeDraft.Type

export const Model = Schema.Struct({
	/** The source being edited, or `null` on create. */
	existing: Schema.NullOr(V2Source),
	signals: Schema.Array(SourceSignal),
	rateLimitText: Schema.String,
	attributes: Schema.Array(AttributeDraft),
	expiry: ExpiryChoice,
	/** Row keys for added attributes. */
	nextRowId: Schema.Number,
})

export type Model = typeof Model.Type

export const AttributeField = Schema.Literals(["key", "value"])

export const init = (existing: V2Source | null): Model => ({
	existing,
	signals: existing?.allowed_signals ?? Arr.map(SIGNALS, (signal) => signal.value),
	rateLimitText:
		existing === null || existing.rate_limit_rps === null ? "" : String(existing.rate_limit_rps),
	attributes:
		existing === null
			? []
			: Arr.map(existing.resource_attributes, (attribute, index) => ({
					rowId: `existing-${index}`,
					...attribute,
				})),
	expiry: existing !== null && existing.expires_at !== null ? "keep" : "never",
	nextRowId: 0,
})

/** The draft differs from the source it was built from (row ids and signal order aside). */
export const isRulesDirty = (model: Model): boolean => {
	const comparable = (draft: Model) =>
		encodeJson([
			[...draft.signals].sort(),
			Str.trim(draft.rateLimitText),
			Arr.map(draft.attributes, ({ key, value, mode }) => [key, value, mode]),
			draft.expiry,
		])
	return comparable(model) !== comparable(init(model.existing))
}

const DAY_MS = 86_400_000

export const modeGroupLabel = (attribute: AttributeDraft): string =>
	`When to write ${attribute.key || "this attribute"}`

/** The expiry choices on offer: "Keep current" only while editing a source that expires. */
export const expiryChoicesOf = (model: Model) =>
	Arr.filter(
		EXPIRY_CHOICES,
		(choice) =>
			choice.value !== "keep" || (model.existing !== null && model.existing.expires_at !== null),
	)

export interface RulesOutcome {
	readonly valid: boolean
	readonly rateLimitValid: boolean
	readonly attributeProblem: string | null
	readonly payload: V2SourceUpdateParams
}

/** Validation and the wire payload derived from the draft. */
export const rulesOutcome = (model: Model): RulesOutcome => {
	const trimmedRate = Str.trim(model.rateLimitText)
	const rateLimit = trimmedRate.length === 0 ? null : Number(trimmedRate)
	const rateLimitValid =
		rateLimit === null ||
		(Number.isInteger(rateLimit) && rateLimit >= 1 && rateLimit <= MAX_RATE_LIMIT_RPS)
	const filled = Arr.filter(model.attributes, (attribute) => Str.trim(attribute.key).length > 0)
	const hasUnnamedValue = Arr.some(
		model.attributes,
		(attribute) => Str.trim(attribute.key).length === 0 && attribute.value.length > 0,
	)
	const keys = Arr.map(filled, (attribute) => Str.trim(attribute.key))
	const reserved = Arr.findFirst(keys, (key) => {
		const lower = Str.toLowerCase(key)
		return lower === "org_id" || Str.startsWith("maple_")(lower)
	})
	const missingValue = Arr.findFirst(filled, (attribute) => attribute.value.length === 0)
	const duplicate = Arr.findFirst(keys, (key, index) => keys.indexOf(key) !== index)
	const attributeProblem = Option.getOrNull(
		Option.firstSomeOf([
			Option.map(reserved, (key) => `"${key}" is reserved by Maple.`),
			Option.map(duplicate, (key) => `"${key}" is listed twice.`),
			Option.map(
				missingValue,
				(attribute) => `Give "${Str.trim(attribute.key)}" a value, or remove it.`,
			),
			hasUnnamedValue ? Option.some("Give every attribute a key, or remove it.") : Option.none(),
		]),
	)
	const valid = model.signals.length > 0 && rateLimitValid && attributeProblem === null
	const payload: V2SourceUpdateParams = {
		allowed_signals:
			model.signals.length === SIGNALS.length
				? null
				: Arr.filter(
						Arr.map(SIGNALS, (signal) => signal.value),
						(signal) => model.signals.includes(signal),
					),
		rate_limit_rps: rateLimit,
		resource_attributes: Arr.map(filled, ({ key, value, mode }) => ({ key: Str.trim(key), value, mode })),
	}
	return { valid, rateLimitValid, attributeProblem, payload }
}

/** "keep" leaves the stored expiry untouched (`undefined`); otherwise `null` or an ISO instant. */
export const expiresAtOf = (expiry: ExpiryChoice, nowMs: number): string | null | undefined =>
	expiry === "keep"
		? undefined
		: expiry === "never"
			? null
			: DateTime.formatIso(DateTime.makeUnsafe(Num.sum(nowMs, Num.multiply(Number(expiry), DAY_MS))))
