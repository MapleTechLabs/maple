/** The org's error grouping rules as the form edits them, and what the API takes back. */
import { GroupingRuleKind, GroupingConfig, OrgGroupingRule } from "@maple/domain/tinybird/grouping-rules"
import { Number as Num, Array as Arr, Option, Record as Rec, Result, Schema, String as Str } from "effect"

export const RULE_FIELDS = ["service", "exceptionType", "message", "frame", "title"] as const
export const RuleField = Schema.Literals(RULE_FIELDS)
export type RuleField = typeof RuleField.Type

/** One rule as the form edits it: every pattern a string, empty meaning "not set". */
export const RuleDraft = Schema.Struct({
	id: Schema.String,
	kind: GroupingRuleKind,
	service: Schema.String,
	exceptionType: Schema.String,
	message: Schema.String,
	frame: Schema.String,
	title: Schema.String,
})
export type RuleDraft = typeof RuleDraft.Type

/** A save the server refused: its message, and each problem with the rule it names (or none). */
export const SaveRefusal = Schema.Struct({
	message: Schema.String,
	problems: Schema.Array(Schema.Struct({ ruleId: Schema.NullOr(Schema.String), text: Schema.String })),
})
export type SaveRefusal = typeof SaveRefusal.Type

/** `details` reads `<rule id>: <problem>`; a line naming no rule in the list stays org-wide. */
export const problemsOf = (
	details: ReadonlyArray<string>,
	ruleIds: ReadonlyArray<string>,
): SaveRefusal["problems"] =>
	Arr.map(details, (detail) => {
		const at = Option.getOrNull(Str.indexOf(": ")(detail))
		const ruleId = at === null ? null : Str.slice(0, at)(detail)
		return at !== null && ruleId !== null && ruleIds.includes(ruleId)
			? { ruleId, text: Str.slice(Num.sum(at, 2))(detail) }
			: { ruleId: null, text: detail }
	})

export const draftOf = (rule: OrgGroupingRule): RuleDraft => ({
	id: rule.id,
	kind: rule.kind,
	service: rule.service ?? "",
	exceptionType: rule.exceptionType ?? "",
	message: rule.message ?? "",
	frame: rule.frame ?? "",
	title: rule.title ?? "",
})

/** The fields a kind reads: a frame rule reads service, type and message filters and a frame; no title. */
export const fieldsOf = (kind: RuleDraft["kind"]): ReadonlyArray<RuleField> =>
	kind === "merge" ? RULE_FIELDS : ["service", "exceptionType", "message", "frame"]

const set = (value: string) => {
	const trimmed = Str.trim(value)
	return trimmed === "" ? undefined : trimmed
}

/** The draft as the API takes it: empty patterns dropped, fields the kind ignores left out. */
export const configOf = (draft: ReadonlyArray<RuleDraft>): GroupingConfig =>
	new GroupingConfig({
		rules: Arr.map(draft, (rule) => {
			const reads = fieldsOf(rule.kind)
			// Only the fields the kind reads and the user filled in go to the API.
			const patterns = Rec.fromEntries(
				Arr.filterMap(reads, (name) =>
					Option.match(Option.fromNullishOr(set(rule[name])), {
						onNone: () => Result.failVoid,
						onSome: (value) => Result.succeed([name, value] as const),
					}),
				),
			)
			return new OrgGroupingRule({ id: rule.id, kind: rule.kind, ...patterns })
		}),
	})

/** A short id no other rule holds; it never changes once the rule exists, so its issues keep their key. */
/**
 * A new rule's id. An org rule's grouping key is its id, so an id a deleted rule held would
 * put new errors on that rule's issue: ids are prefixed by the saved rules they start from,
 * and every save moves that on, so no earlier save's id comes back.
 */
export const nextRuleId = (draft: ReadonlyArray<RuleDraft>, baseUpdatedAt: string | null): string => {
	const prefix = `rule-${baseUpdatedAt === null ? "0" : Str.replace(/[^0-9]/g, "")(baseUpdatedAt)}`
	const taken = new Set(Arr.map(draft, (rule) => rule.id))
	const free = Arr.findFirst(Arr.range(1, Num.increment(draft.length)), (n) => !taken.has(`${prefix}-${n}`))
	return `${prefix}-${Option.getOrElse(free, () => Num.increment(draft.length))}`
}
