import { alertFlowOutputPorts } from "@maple/domain/alert-flows"
import { portNodeMark } from "@maple/views/service-map/xyflow/port-node"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { icon } from "@maple/views/ui/icon"
import { iconButton } from "@maple/views/ui/icon-button"
import { listRow } from "@maple/views/ui/list-row"
import { searchInput } from "@maple/views/ui/search-input"
import { hstack, vstack } from "@maple/views/ui/stack"
import { typography } from "@maple/views/ui/typography"
import { Array as Arr, String as Str } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { nodeOf } from "../shared/graph"
import { KIND_META, portLabel, STEP_GROUPS } from "../shared/kinds"
import { type InspectorSlot, pickerSearchId } from "./command"
import { pickerKinds } from "./derive"
import { Message, type Model, type StepPicker } from "./model"

type H = HtmlBuilder<Message>

const nameOf = (model: Model, nodeId: string): string => {
	const node = nodeOf(model.graph, nodeId)
	return node === undefined ? nodeId : KIND_META[node.kind].palette
}

/** Where the picked step will go, in a sentence. */
const anchorLine = (model: Model, picker: StepPicker): string => {
	const anchor = picker.anchor
	if (anchor === null) return "It lands in view, not connected yet. Drag from an output dot to wire it in."
	const source = nodeOf(model.graph, anchor.nodeId)
	const isDecision = source !== undefined && alertFlowOutputPorts(source).length > 1
	const from = isDecision
		? `${nameOf(model, anchor.nodeId)}, on ${portLabel(anchor.port)}`
		: nameOf(model, anchor.nodeId)
	return anchor.before === null
		? `Runs after ${from}.`
		: `Runs between ${from} and ${nameOf(model, anchor.before)}.`
}

/** The step picker, in the inspector's place: a search over the step kinds its anchor takes. */
export const stepPicker = (
	h: H,
	model: Model,
	picker: StepPicker,
	slot: InspectorSlot,
): ReadonlyArray<Html> => {
	const kinds = pickerKinds(picker)
	return [
		vstack(h, { gap: "3", className: "border-b border-border-subtle px-4 py-4" }, [
			hstack(h, { gap: "2", justify: "between" }, [
				typography(h, { size: "sm", weight: "medium" }, ["Add a step"]),
				iconButton(
					h,
					{
						label: "Close",
						size: "icon-xs",
						variant: "ghost-muted",
						attributes: [h.OnClick(Message.ClosedPicker())],
					},
					[icon(h, "XmarkIcon")],
				),
			]),
			typography(h, { size: "xs", tone: "muted", as: "p" }, [anchorLine(model, picker)]),
			searchInput(h, {
				id: pickerSearchId(slot),
				value: picker.query,
				placeholder: "Search steps",
				ariaLabel: "Search steps",
				onInput: (value) => Message.ChangedPickerQuery({ value }),
				onClear: Message.ChangedPickerQuery({ value: "" }),
				attributes: [
					h.OnKeyDown((key) =>
						key === "Enter"
							? Message.SubmittedPicker()
							: key === "Escape"
								? Message.ClosedPicker()
								: Message.ChangedPickerQuery({ value: picker.query }),
					),
				],
			}),
		]),
		...(Arr.isReadonlyArrayNonEmpty(kinds)
			? Arr.flatMap(STEP_GROUPS, (group) => {
					const listed = Arr.filter(kinds, (kind) => KIND_META[kind].group === group.id)
					return Arr.isReadonlyArrayNonEmpty(listed)
						? [
								vstack(h, { gap: "1", className: "px-2 pt-3 last:pb-3" }, [
									eyebrow(h, { className: "px-2" }, [group.label]),
									...Arr.map(listed, (kind) =>
										listRow(h, {
											density: "compact",
											leading: portNodeMark(
												h,
												KIND_META[kind].icon,
												KIND_META[kind].tone,
											),
											title: KIND_META[kind].palette,
											meta: KIND_META[kind].hint,
											wrapMeta: true,
											onClick: Message.ClickedAddNode({ kind }),
										}),
									),
								]),
							]
						: []
				})
			: [
					typography(h, { size: "xs", tone: "muted", as: "p", className: "px-4 py-4" }, [
						Str.trim(picker.query) === ""
							? "No step can go here"
							: `No step matches "${Str.trim(picker.query)}"`,
					]),
				]),
	]
}
