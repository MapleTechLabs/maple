import type {
	IngestRuleAction,
	IngestRuleCondition,
	IngestRuleDetector,
	IngestRuleSignal,
} from "@maple/domain/ingest-rules"
import { FIELD_LABELS, isKeyed, OP_LABELS, STEP_LABELS } from "./form"
import { Number as Num, Array as Arr, String as Str } from "effect"

// A rule as one plain sentence; `code` parts render as inline code (keys and values).

export type SummaryPart =
	| { readonly _tag: "text"; readonly text: string }
	| { readonly _tag: "code"; readonly text: string }

const text = (value: string): SummaryPart => ({ _tag: "text", text: value })
const code = (value: string): SummaryPart => ({ _tag: "code", text: value })

export const DETECTOR_LABELS = {
	email: "Email addresses",
	credit_card: "Card numbers",
	jwt: "JWTs",
	api_token: "API tokens",
	ipv4: "IPv4 addresses",
	ipv6: "IPv6 addresses",
	phone: "Phone numbers",
	iban: "IBANs",
} satisfies Record<IngestRuleDetector, string>

export const SIGNAL_LABELS = {
	traces: "Traces",
	logs: "Logs",
	metrics: "Metrics",
} satisfies Record<IngestRuleSignal, string>

const joined = (
	parts: ReadonlyArray<ReadonlyArray<SummaryPart>>,
	last = " and ",
): ReadonlyArray<SummaryPart> =>
	Arr.flatMap(parts, (part, index) =>
		index === 0 ? part : [text(index === Num.decrement(parts.length) ? last : ", "), ...part],
	)

const conditionParts = (condition: IngestRuleCondition): ReadonlyArray<SummaryPart> => {
	const subject = isKeyed(condition.field)
		? [text(`${FIELD_LABELS[condition.field]} `), code(condition.key ?? "")]
		: [text(FIELD_LABELS[condition.field])]
	const operand =
		condition.values !== undefined
			? [
					text(" "),
					...joined(
						Arr.map(condition.values, (value) => [code(value)]),
						" or ",
					),
				]
			: condition.value === undefined
				? []
				: [text(" "), code(condition.value)]
	return [...subject, text(` ${OP_LABELS[condition.op]}`), ...operand]
}

const actionParts = (action: IngestRuleAction): ReadonlyArray<SummaryPart> => {
	if (action._tag === "drop")
		return action.keepPercent === 0
			? [text("drop")]
			: [text(`keep ${action.keepPercent}%, drop the rest`)]
	if (action._tag === "parse" && action.steps.length === 0) return [text("parse, with no steps yet")]
	if (action._tag === "parse")
		return [
			text("parse with "),
			...joined(
				Arr.map(action.steps, (step) => [
					step._tag === "json" || step._tag === "regex" || step._tag === "grok"
						? text(STEP_LABELS[step._tag])
						: text(Str.toLowerCase(STEP_LABELS[step._tag])),
					...(step.source === "attribute" ? [text(" from "), code(step.key ?? "")] : []),
				]),
				", then ",
			),
		]
	const targets = [
		...Arr.map(action.detectors, (detector) => [text(Str.toLowerCase(DETECTOR_LABELS[detector]))]),
		...Arr.map(action.keys, (key) => [code(key)]),
		...(action.patterns.length === 0
			? []
			: [[text(action.patterns.length === 1 ? "1 pattern" : `${action.patterns.length} patterns`)]]),
	]
	const verb = action.method === "hash" ? "hash" : action.method === "remove" ? "remove" : "mask"
	return [text(`${verb} `), ...joined(targets), text(` in ${Arr.join(action.scopes, ", ")}`)]
}

export const summaryParts = (rule: {
	readonly conditions: ReadonlyArray<IngestRuleCondition>
	readonly action: IngestRuleAction
}): ReadonlyArray<SummaryPart> => {
	const action = actionParts(rule.action)
	if (rule.conditions.length === 0) return [text("Always "), ...action]
	return [text("Where "), ...joined(Arr.map(rule.conditions, conditionParts)), text(": "), ...action]
}
