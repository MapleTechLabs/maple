// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The step picker, in the inspector's place: a search over the step kinds its anchor takes. */
import { type AlertFlowGraph, alertFlowOutputPorts } from "@maple/domain/alert-flows"
import type { View } from "@effect/ui"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { PortNodeMark } from "@maple/views/kit/flow/PortNodeCard"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { ListRow } from "@maple/views/kit/ListRow"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { pickerKinds, stepName } from "../../../../model/alerts/flows/editor-derive"
import { nodeOf } from "../../../../model/alerts/flows/graph"
import { KIND_META, portLabel, STEP_GROUPS } from "../../../../model/alerts/flows/kinds"
import { FlowEditorMessage as Msg, PICKER_SEARCH_ID } from "./messages"
import type { StepPicker } from "./model"
import type { H } from "./view-fields"

/** Where the picked step will go, in a sentence. */
const anchorLine = (graph: AlertFlowGraph, picker: StepPicker): string => {
	const anchor = picker.anchor
	if (anchor === null) return "It lands in view, not connected yet. Drag from an output dot to wire it in."
	const source = nodeOf(graph, anchor.nodeId)
	const isDecision = source !== undefined && alertFlowOutputPorts(source).length > 1
	const from = isDecision
		? `${stepName(graph, anchor.nodeId)}, on ${portLabel(anchor.port)}`
		: stepName(graph, anchor.nodeId)
	return anchor.before === null
		? `Runs after ${from}.`
		: `Runs between ${from} and ${stepName(graph, anchor.before)}.`
}

export const StepPickerView = (
	h: H,
	graph: AlertFlowGraph,
	picker: StepPicker,
): ReadonlyArray<View.Content<Msg>> => {
	const kinds = pickerKinds(picker)
	const query = Str.trim(picker.query)
	return [
		VStack(h, { gap: "3", className: "border-b border-border-subtle px-4 py-4" }).children(
			HStack(h, { gap: "2", justify: "between" }).children(
				Typography(h, { size: "sm", weight: "medium" }).children("Add a step"),
				IconButton(h, { label: "Close", size: "icon-xs", variant: "ghost-muted" }, [
					Icon(h, "XmarkIcon"),
				]).on("click", Msg.ClosedPicker()),
			),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(anchorLine(graph, picker)),
			SearchInput(h, {
				id: PICKER_SEARCH_ID,
				value: picker.query,
				placeholder: "Search steps",
				ariaLabel: "Search steps",
				onInput: (value) => Msg.ChangedPickerQuery({ value }),
				onClear: Msg.ChangedPickerQuery({ value: "" }),
			}).on(
				"keydown",
				({ key }) =>
					key === "Enter"
						? Msg.SubmittedPicker()
						: key === "Escape"
							? Msg.ClosedPicker()
							: undefined,
				{ preventDefault: true },
			),
		),
		...(Arr.isReadonlyArrayNonEmpty(kinds)
			? Arr.flatMap(STEP_GROUPS, (group) => {
					const listed = Arr.filter(kinds, (kind) => KIND_META[kind].group === group.id)
					return Arr.isReadonlyArrayNonEmpty(listed)
						? [
								VStack(h, { gap: "1", className: "px-2 pt-3 last:pb-3" }).children(
									Eyebrow(h, { className: "px-2" }, [group.label]),
									...Arr.map(listed, (kind) =>
										ListRow(h, {
											as: "button",
											density: "compact",
											leading: PortNodeMark(
												h,
												KIND_META[kind].icon,
												KIND_META[kind].tone,
											),
											title: KIND_META[kind].palette,
											meta: KIND_META[kind].hint,
											wrapMeta: true,
										}).on("click", Msg.ClickedAddNode({ kind })),
									),
								),
							]
						: []
				})
			: [
					Typography(h, { size: "xs", tone: "muted", as: "p", className: "px-4 py-4" }).children(
						query === "" ? "No step can go here" : `No step matches "${query}"`,
					),
				]),
	]
}
