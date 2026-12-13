// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The chain as a column of sentence cards: the start, each step and the connectors, the end. */
import { MAX_ESCALATION_REPEATS, MAX_ESCALATION_STEPS, MAX_ESCALATION_WAIT_MINUTES } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { pluralize } from "@maple/ui/lib/format"
import { FieldInput, FieldLabel } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { Panel } from "@maple/views/kit/Panel"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"
import { cannotRespondSentence, unableToRespond } from "../model/shared/escalation-chains"
import { denialReason } from "../../../kit/session-grants"
import { ChainConnector, RowWarning } from "../../../kit/ChainConnector"
import { PickChips } from "../../../kit/PickChips"
import { insertButtonId, menuIdOf } from "./def"
import {
	canAddStep,
	numberOf,
	repeatError,
	type StepDraft,
	stepsError,
	targetsError,
	waitError,
} from "./form"
import { EscalationChainMessage as Msg } from "./messages"
import {
	addEntries,
	type ChainView,
	ErrorText,
	type H,
	idsOf,
	isLocked,
	isOutOfRange,
	shown,
	stateOf,
	targetChip,
} from "./view-targets"

/** The step's actions; a viewer without `oncall:manage` sees each one disabled with the reason. */
const stepActions = (v: ChainView, index: number): ReadonlyArray<MenuEntry<Msg>> => {
	const count = v.form.steps.length
	const entries: ReadonlyArray<MenuEntry<Msg>> = [
		{ _tag: "Item", value: "up", label: "Move up", icon: "ArrowUpIcon", isDisabled: index === 0 },
		{
			_tag: "Item",
			value: "down",
			label: "Move down",
			icon: "ArrowDownIcon",
			isDisabled: index === Num.decrement(count),
		},
		{
			_tag: "Item",
			value: "duplicate",
			label: "Duplicate",
			icon: "CopyIcon",
			isDisabled: !canAddStep(v.form),
		},
		{ _tag: "Separator" },
		{
			_tag: "Item",
			value: "remove",
			label: "Remove",
			icon: "TrashIcon",
			variant: "destructive",
			isDisabled: count === 1,
		},
	]
	if (v.mayManage) return entries
	const reason = denialReason("oncall:manage" satisfies Policy.Permission)
	return Arr.map(entries, (entry): MenuEntry<Msg> =>
		entry._tag === "Item" ? { ...entry, isDisabled: true, tooltip: { content: [reason] } } : entry,
	)
}

/** What follows a step's wait: the next step, another pass, or nothing once the chain stops. */
const waitTail = (v: ChainView, index: number): string => {
	if (index < Num.decrement(v.form.steps.length)) return "minutes for an acknowledgement"
	return (numberOf(v.form.repeatCount) ?? 0) > 0
		? "minutes for an acknowledgement, then repeat"
		: "minutes, then stop"
}

const StepCard = (h: H, v: ChainView, step: StepDraft, index: number) => {
	const key = step.key
	const wait = waitError(step.waitMinutes)
	const waitId = `escalation-chain-wait-${key}`
	const shownWait = shown(v, wait, isOutOfRange(step.waitMinutes, wait))
	const waitState = stateOf(step.waitMinutes, Option.isSome(shownWait))
	return Panel(h, { padded: "sm", className: "gap-2" })
		.key(key)
		.children(
			HStack(h, { gap: "2", align: "start" }).children(
				HStack(h, {
					gap: "1.5",
					wrap: true,
					grow: true,
					shrink: true,
					className: "min-h-7",
				}).children(
					Typography(h, { size: "sm", weight: "medium", className: "mr-0.5" }).children(
						index === 0 ? "Notify" : "Then notify",
					),
					...PickChips(h, {
						menuId: menuIdOf("targets", key),
						entries: Arr.map(step.targets, (target) => targetChip(h, v, key, index, target)),
						addEntries: addEntries(h, v, step),
						onPick: (value) => Msg.PickedStepTarget({ key, value }),
						addLabel: "Add destination, person or schedule",
						addAriaLabel: `Add destination, person or schedule to step ${Num.increment(index)}`,
						isDisabled: v.model.isSaving,
						isReadOnly: !v.mayManage,
						emptyText: "nobody",
					}),
				),
				RowActionsMenu(h, {
					key: menuIdOf("actions", key),
					id: menuIdOf("actions", key),
					entries: stepActions(v, index),
					label: `Actions for step ${Num.increment(index)}`,
					onEmit: (event) =>
						event._tag === "SelectedItem"
							? Msg.PickedStepAction({ key, value: event.value })
							: undefined,
				}),
			),
			Option.match(cannotRespondSentence(unableToRespond(step.targets, v.members)), {
				onNone: () => null,
				onSome: (sentence) => RowWarning(h, { icon: "AlertWarningIcon", text: sentence }),
			}),
			ErrorText(h, shown(v, targetsError(step.targets))),
			HStack(h, { gap: "2", wrap: true }).children(
				FieldLabel(h, { ids: idsOf(waitId), state: waitState, className: "font-normal" }).children(
					"then wait",
				),
				FieldInput(h, {
					ids: idsOf(waitId),
					state: waitState,
					className: "w-20",
					isDisabled: isLocked(v),
				})
					.attrs({
						type: "number",
						min: "1",
						max: String(MAX_ESCALATION_WAIT_MINUTES),
						step: "1",
						"aria-label": `Step ${Num.increment(index)} wait, in minutes`,
					})
					.value(step.waitMinutes)
					.on("input", ({ value }) => Msg.ChangedWait({ key, value })),
				Typography(h, { size: "sm" }).children(waitTail(v, index)),
			),
			ErrorText(h, shownWait),
		)
}

/** The line between two cards; while a step can be added, an editor gets a + on it that adds one there. */
const Connector = (h: H, v: ChainView, index: number) => {
	const count = v.form.steps.length
	return ChainConnector(h, {
		insert:
			v.mayManage && !v.model.isSaving && canAddStep(v.form)
				? {
						id: insertButtonId(index),
						label:
							index === 0
								? "Add a step at the start"
								: index === count
									? "Add a step at the end"
									: `Add a step after step ${index}`,
						onClick: Msg.ClickedInsertStep({ index }),
						isPinned: index === count,
					}
				: null,
	}).key(`connector-${index}`)
}

const StartCard = (h: H) =>
	Panel(h, { padded: "sm", tone: "muted" }).children(
		HStack(h, { gap: "2" }).children(
			Icon(h, "BellIcon", { size: 16, className: "shrink-0 text-muted-foreground" }),
			Typography(h, { size: "sm" }).children("When an alert escalates to this chain"),
		),
	)

const EndCard = (h: H, v: ChainView) => {
	const repeat = repeatError(v.form.repeatCount)
	const count = numberOf(v.form.repeatCount) ?? 0
	const id = "escalation-chain-repeat"
	const shownRepeat = shown(v, repeat, isOutOfRange(v.form.repeatCount, repeat))
	const state = stateOf(v.form.repeatCount, Option.isSome(shownRepeat))
	return Panel(h, { padded: "sm", tone: "muted", className: "gap-2" }).children(
		HStack(h, { gap: "2" }).children(
			Icon(h, "ArrowPathIcon", { size: 16, className: "shrink-0 text-muted-foreground" }),
			HStack(h, { gap: "2", wrap: true, shrink: true }).children(
				FieldLabel(h, { ids: idsOf(id), state, className: "font-normal" }).children(
					"If nobody acknowledges, repeat the chain",
				),
				FieldInput(h, { ids: idsOf(id), state, className: "w-16", isDisabled: isLocked(v) })
					.attrs({ type: "number", min: "0", max: String(MAX_ESCALATION_REPEATS), step: "1" })
					.value(v.form.repeatCount)
					.on("input", ({ value }) => Msg.ChangedRepeatCount({ value })),
				Typography(h, { size: "sm" }).children(
					count === 0 ? "times, then stop" : pluralize(count, "time"),
				),
			),
		),
		ErrorText(h, shownRepeat),
	)
}

export const ChainColumn = (h: H, v: ChainView) =>
	VStack(h, { className: "min-w-0" }).children(
		StartCard(h),
		...Arr.flatMap(v.form.steps, (step, index) => [Connector(h, v, index), StepCard(h, v, step, index)]),
		Connector(h, v, v.form.steps.length),
		EndCard(h, v),
		ErrorText(h, shown(v, stepsError(v.form.steps))),
		v.mayManage &&
			!canAddStep(v.form) &&
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "mt-2" }).children(
				`A chain has at most ${MAX_ESCALATION_STEPS} steps`,
			),
	)
