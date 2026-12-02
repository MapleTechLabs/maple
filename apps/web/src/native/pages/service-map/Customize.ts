// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { type BuildingType, serviceBuildingId } from "@maple/domain/http"
import type { Topology3D } from "../../../page/service-map/three/types"
import { Array as Arr, Option } from "effect"
import type * as Policy from "@maple/domain/policy"
import { BUILDINGS, buildingsFor, defaultBuilding } from "../../../page/service-map/factory/catalog"
import {
	canRedo,
	canUndo,
	ResetAll,
	ResetBuilding,
	SetBuildingType,
} from "../../../page/service-map/factory/edits"
import { sceneToCell } from "../../../page/service-map/factory/grid"
import { Message, type Model } from "../../../page/service-map/scene3d"
import type { CustomLayout } from "../../../page/service-map/scene-layout"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { GatedControl } from "../../kit/GatedControl"
import { Button } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// Customize mode's DOM (Effect UI), as `page/service-map/view-customize`: the toolbar controls beside the perspective toggle and the panel that
// sets the selected building's type. Moving happens on the canvas (`three/move-tool.ts`).

const saveStatus = <M>(h: Html.H<M>, model: Model, toMessage: (message: Message) => M) =>
	model.isSaveFailed
		? HStack(h, { gap: "1.5", as: "span" }).children(
				Typography(h, { size: "2xs", tone: "error" })
					.attr("aria-live", "polite")
					.children("Not saved"),
				Button(h, { size: "xs", variant: "outline" }, ["Try again"]).on(
					"click",
					toMessage(Message.ClickedRetrySave()),
				),
			)
		: model.isConflicted && !model.isSaving
			? Typography(h, { size: "2xs", tone: "warning" })
					.attr("aria-live", "polite")
					.children("A teammate changed this first, showing theirs")
			: model.rejection !== null && !model.isSaving
				? Typography(h, { size: "2xs", tone: "error" })
						.attrs({ "aria-live": "polite", title: model.rejection })
						.children("Change not allowed, undone")
				: Typography(h, { size: "2xs", tone: "muted" })
						.attr("aria-live", "polite")
						.children(model.isSaving ? "Saving…" : "Saved for your org")

/** Customize (or, while customizing, undo, redo, reset, save state and Done) for the bar. */
export const CustomizeControls = <M>(
	h: Html.H<M>,
	model: Model,
	grants: ReadonlyArray<Policy.Permission>,
	toMessage: (message: Message) => M,
): ReadonlyArray<View.Content<M, unknown>> => {
	if (model.worldState === "failed")
		return [
			HStack(h, { gap: "1.5", as: "span", className: "ml-3" }).children(
				Typography(h, { size: "2xs", tone: "muted" }).children("Saved layout didn't load"),
				Button(h, { size: "xs", variant: "outline" }, ["Try again"]).on(
					"click",
					toMessage(Message.ClickedRetryLoad()),
				),
			),
		]
	// After Done, a save still in flight (or one that failed) stays visible with its Retry.
	const needsAttention =
		model.isSaving || model.isSaveFailed || model.rejection !== null || model.isConflicted
	if (!model.isEditing)
		return [
			...(needsAttention ? [saveStatus(h, model, toMessage)] : []),
			GatedControl(h, { grants }, "service_map:edit", (isLocked) =>
				Button(
					h,
					{
						size: "sm",
						variant: "ghost",
						isDisabled: isLocked || model.worldState !== "ready" || model.isFailed,
					},
					[Icon(h, "PencilIcon"), "Customize"],
				).on("click", toMessage(Message.ClickedCustomize())),
			),
		]
	const edits = model.world.value
	return [
		HStack(h, { gap: "1", className: "ml-3" }).children(
			IconButton(h, { size: "icon-xs", label: "Undo", isDisabled: !canUndo(edits) }, [
				Icon(h, "UndoIcon"),
			]).on("click", toMessage(Message.ClickedUndo())),
			IconButton(h, { size: "icon-xs", label: "Redo", isDisabled: !canRedo(edits) }, [
				Icon(h, "RedoIcon"),
			]).on("click", toMessage(Message.ClickedRedo())),
			Button(
				h,
				{
					size: "xs",
					variant: "ghost",
					isDisabled: !Arr.some(
						[...edits.local.values()],
						(entity) => entity._tag === "ServiceBuilding",
					),
				},
				["Reset all"],
			)
				.attr("title", "Put every building back in its automatic place")
				.on("click", toMessage(Message.EditedWorld({ command: ResetAll.make({}) }))),
			saveStatus(h, model, toMessage),
		),
		Button(h, { size: "sm", variant: "default" }, ["Done"]).on(
			"click",
			toMessage(Message.ClickedDoneCustomizing()),
		),
	]
}

export type EditPanelOptions<M> = Readonly<{
	model: Model
	topology: Topology3D
	selectedId: string | null
	custom: CustomLayout
	className: string
	toMessage: (message: Message) => M
}>

/** The selected building's type picker and reset, top right of the paper while customizing. */
export const EditPanel = <M>(h: Html.H<M>, options: EditPanelOptions<M>) => {
	const { model, topology, selectedId, custom, toMessage } = options
	if (!model.isEditing) return null
	const node = Arr.findFirst(topology.nodes, (candidate) => candidate.id === selectedId)
	const position = Option.flatMap(node, (found) =>
		Option.fromUndefinedOr(custom.layout.positions.get(found.id)),
	)
	// Nothing picked: the footer already says how to drag, so nothing covers the map.
	if (Option.isNone(node) || Option.isNone(position)) return null
	const { id, label, kind } = node.value
	const cell = sceneToCell(position.value)
	const stored = model.world.value.local.get(serviceBuildingId(id))
	const override = stored === undefined ? null : stored.building
	const choose = (building: BuildingType | null) =>
		toMessage(Message.EditedWorld({ command: SetBuildingType.make({ nodeId: id, building, cell }) }))

	const option = (value: BuildingType | null, text: string, description: string) =>
		Button(
			h,
			{
				size: "xs",
				variant: override === value ? "outline" : "ghost",
				className: "w-full justify-start",
			},
			[text],
		)
			.attrs({ "aria-pressed": override === value ? "true" : "false", title: description })
			.on("click", choose(value))

	const fallback = BUILDINGS[defaultBuilding(node.value)]
	return VStack(h, {
		gap: "1",
		className: `pointer-events-auto absolute top-3 right-3 w-48 p-1.5 ${options.className}`,
	})
		.attrs({ role: "group", "aria-label": `Customize ${label}` })
		.children(
			Heading(h, {
				level: 3,
				variant: "label",
				inheritsColor: true,
				className: "truncate px-1",
			}).children(label),
			option(null, `Automatic (${fallback.label})`, "Follow the node's kind"),
			Arr.map(buildingsFor(kind), (building) =>
				option(building, BUILDINGS[building].label, BUILDINGS[building].description),
			),
			Button(
				h,
				{
					size: "xs",
					variant: "ghost",
					className: "mt-1 w-full justify-start",
					isDisabled: stored === undefined,
				},
				[Icon(h, "ArrowRotateAnticlockwiseIcon"), "Reset building"],
			).on("click", toMessage(Message.EditedWorld({ command: ResetBuilding.make({ nodeId: id }) }))),
		)
}
