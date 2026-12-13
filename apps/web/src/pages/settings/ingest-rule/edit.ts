/** The ingest rule editor's edits, as pure changes of the draft. */
import { toV2IngestRuleAction, type V2IngestRuleCreateParams } from "@maple/domain/http/v2"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import {
	type ActionType,
	type ConditionDraft,
	defaultCondition,
	defaultStep,
	type Draft,
	fieldsFor,
	type StepDraft,
	type StepKind,
	specOf,
} from "./form"

export const toggled = <A>(list: ReadonlyArray<A>, value: A): ReadonlyArray<A> =>
	list.includes(value) ? Arr.filter(list, (entry) => entry !== value) : [...list, value]

export const mapCondition = (
	draft: Draft,
	id: number,
	change: (condition: ConditionDraft) => ConditionDraft,
): Draft => ({
	...draft,
	conditions: Arr.map(draft.conditions, (condition) =>
		condition.id === id ? change(condition) : condition,
	),
})

export const mapStep = (draft: Draft, id: number, change: (step: StepDraft) => StepDraft): Draft => ({
	...draft,
	steps: Arr.map(draft.steps, (step) => (step.id === id ? change(step) : step)),
})

/** Parse rules are logs-only; the first switch to parse starts from a JSON step. */
export const pickAction = (draft: Draft, actionType: ActionType): Draft => {
	const { steps, nextStepId, signals, signalsBeforeParse } = draft
	if (actionType === draft.actionType) return draft
	if (actionType !== "parse")
		return {
			...draft,
			actionType,
			// Leaving parse gives back the signals parse narrowed to logs.
			...(draft.actionType === "parse" && signalsBeforeParse.length > 0
				? { signals: signalsBeforeParse, signalsBeforeParse: [] }
				: undefined),
		}
	const firstStep =
		steps.length > 0
			? undefined
			: { steps: [defaultStep(nextStepId, "json")], nextStepId: Num.increment(nextStepId) }
	return { ...draft, actionType, signals: ["logs"], signalsBeforeParse: signals, ...firstStep }
}

export const moveStep = (steps: ReadonlyArray<StepDraft>, id: number, by: -1 | 1): ReadonlyArray<StepDraft> =>
	Option.match(
		Arr.findFirstIndex(steps, (step) => step.id === id),
		{
			onNone: () => steps,
			onSome: (from) => {
				const moving = steps[from]
				const other = steps[Num.sum(from, by)]
				if (moving === undefined || other === undefined) return steps
				return Arr.map(steps, (step, index) =>
					index === from ? other : index === Num.sum(from, by) ? moving : step,
				)
			},
		},
	)

export const addedStep = (draft: Draft, kind: StepKind): Draft => ({
	...draft,
	steps: [...draft.steps, defaultStep(draft.nextStepId, kind)],
	nextStepId: Num.increment(draft.nextStepId),
})

/** Keep what was typed; an empty or untouched example takes the new kind's example. */
export const changedStepKind = (draft: Draft, id: number, kind: StepKind): Draft =>
	mapStep(draft, id, (step) => ({
		...step,
		kind,
		pattern:
			step.pattern === "" || step.pattern === defaultStep(id, step.kind).pattern
				? defaultStep(id, kind).pattern
				: step.pattern,
	}))

export const addedCondition = (draft: Draft): Draft => {
	const field = fieldsFor(draft.signals)[0] ?? "service_name"
	return {
		...draft,
		conditions: [...draft.conditions, defaultCondition(draft.nextConditionId, field)],
		nextConditionId: Num.increment(draft.nextConditionId),
	}
}

/** What Save sends for the draft. */
export const savePayload = (draft: Draft): V2IngestRuleCreateParams => {
	const spec = specOf(draft)
	return {
		name: Str.trim(draft.name),
		enabled: draft.enabled,
		signals: spec.signals,
		conditions: spec.conditions,
		action: toV2IngestRuleAction(spec.action),
	}
}
