/**
 * Settings > Monitors: the page's components by group, each opening in place with its fields and
 * reordered by its grip, both saved from one bar; the page preview beside Settings shows how it reads.
 */
import type { V2StatusPageComponent } from "@maple/domain/http/v2"
import { Component, Mount } from "effect/ui"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Option, String as Str } from "effect"
import { denialReason } from "../../../kit/session-grants"
import { groupedOrder } from "../model/shared/component-order"
import { COMPONENT_STATUS_TONE, componentStatus, statusReason } from "../model/shared/derive"
import { GatedControl } from "../../../kit/GatedControl"
import { SaveBar } from "../../../kit/SaveBar"
import { AdminOnlyNote, SettingsSection } from "../../../kit/SettingsSection"
import { ComponentFields, ComponentList, LABEL_TONE, RemoveButton, sourceLine } from "../shared/ComponentList"
import { GroupPickerField, groupsOf } from "../shared/GroupPicker"
import { componentGripId, componentRowId, groupGripId, unsavedComponent, unsavedOrder } from "./components"
import { EditorMessage as Msg } from "./messages"
import type { ComponentSave } from "./model"
import {
	canManage,
	componentsOf,
	type Ctx,
	grantsModel,
	incidentsOf,
	listedComponentsOf,
	monitorsOf,
	pageOf,
} from "./reads"
import type { H } from "./view"
import { FailureAlert } from "./view-panel"

/** What picking another monitor does to the bars of a component visitors already read. */
const monitorChangeHint = (c: Ctx): string | undefined => {
	const form = c.model.componentForm
	const saved = Option.getOrUndefined(
		Arr.findFirst(componentsOf(c), (component) => component.id === form.editingId),
	)
	const isDraft = Option.match(pageOf(c), { onNone: () => true, onSome: (page) => page.draft })
	return isDraft || saved === undefined || saved.monitor_id === null || saved.monitor_id === form.monitorId
		? undefined
		: "Past days keep the previous monitor's uptime. This one counts from today."
}

const SAVE_LABEL = { Saving: "Saving", Saved: "Saved", Failed: "Not saved" } as const satisfies Record<
	ComponentSave["_tag"],
	string
>

/** Scrolls a component opened from the page preview into view as its row mounts. */
export const RevealOpenComponent = Mount.make("RevealStatusPageComponent", {}, (element: HTMLElement) =>
	Effect.sync(() => {
		element.scrollIntoView({ block: "nearest" })
		return Component.noop
	}),
)

/** The last save, when it was this component's. */
const saveOf = (c: Ctx, component: V2StatusPageComponent): ComponentSave | null =>
	c.model.componentSave?.componentId === component.id ? c.model.componentSave : null

const SaveIndicator = (h: H, save: ComponentSave | null) =>
	Typography(h, { size: "xs", mono: true, tone: save?._tag === "Failed" ? "destructive" : "muted" })
		.attr("aria-live", "polite")
		.children(save === null ? "" : SAVE_LABEL[save._tag])

/** Why the component shows what it shows, when that is not its monitor's plain reading. */
const ReasonLine = (h: H, c: Ctx, component: V2StatusPageComponent) => {
	const reason = statusReason(component, monitorsOf(c), incidentsOf(c))
	const tone = COMPONENT_STATUS_TONE[componentStatus(component, monitorsOf(c), incidentsOf(c))]
	return (
		reason !== null &&
		HStack(h, { gap: "2", align: "start" }).children(
			Typography(h, { tone: LABEL_TONE[tone], className: "mt-px shrink-0" }).children(
				Icon(h, "AlertWarningIcon", { size: 14 }),
			),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(reason),
		)
	)
}

/** The open component's fields, why it shows what it shows. The page preview beside Settings shows its row. */
const ComponentBody = (h: H, c: Ctx, component: V2StatusPageComponent) => {
	const isReadOnly = !canManage(c)
	const save = saveOf(c, component)
	return [
		isReadOnly && AdminOnlyNote(h, [denialReason("status_pages:edit")]),
		...ComponentFields(h, {
			idPrefix: "status-page-panel",
			form: c.model.componentForm,
			monitors: monitorsOf(c),
			isReadOnly,
			monitorHint: monitorChangeHint(c),
			onField: (field, value) => Msg.ChangedComponentField({ field, value }),
			onToggleUptime: Msg.ToggledComponentUptime(),
			group: GroupPickerField(h, {
				id: "status-page-component-group",
				query: c.model.groupQuery,
				groups: groupsOf(Arr.map(listedComponentsOf(c), (row) => row.group)),
				current: c.model.componentForm.group,
				isDisabled: isReadOnly,
				onSearch: (query) => Msg.SearchedGroup({ query }),
				onPick: (group) => Msg.PickedGroup({ group }),
			}),
		}),
		ReasonLine(h, c, component),
		FailureAlert(h, "Couldn't save the component", save?._tag === "Failed" ? save.failure : null),
		HStack(h, { gap: "3", justify: "between", wrap: true }).children(
			GatedControl(h, grantsModel(c), "status_pages:edit", (isDisabled) =>
				RemoveButton(h, {
					isDisabled,
					onClick: Msg.ClickedDeleteComponent({ componentId: component.id }),
				}),
			),
			SaveIndicator(h, save),
		),
	]
}

const REORDER_HINT_ID = "status-page-reorder-hint"

/** The components under each group's head, in page order, ungrouped last. */
const ComponentListView = (h: H, c: Ctx) =>
	ComponentList(h, {
		grants: grantsModel(c),
		isReorderBusy: c.model.isSavingOrder,
		hintId: REORDER_HINT_ID,
		onMoveGroup: (group, offset) => Msg.PressedMoveGroup({ group, offset }),
		groupGripId,
		leading:
			c.model.orderFailure === null
				? []
				: [
						h.div
							.key("order-failure")
							.class("p-4 pb-0")
							.children(FailureAlert(h, "Couldn't save the order", c.model.orderFailure)),
					],
		rows: Arr.map(groupedOrder(listedComponentsOf(c)), (component) => {
			const isOpen = c.model.panel?._tag === "Component" && c.model.panel.componentId === component.id
			const body = VStack(h, { gap: "4" }).children(ComponentBody(h, c, component))
			return {
				key: component.id,
				name: component.name,
				group: component.group,
				status: componentStatus(component, monitorsOf(c), incidentsOf(c)),
				source: sourceLine(monitorsOf(c), component.monitor_id),
				isOpen,
				rowId: componentRowId(component.id),
				gripId: componentGripId(component.id),
				onToggle: Msg.ClickedComponent({ componentId: component.id }),
				onMove: (offset) => Msg.PressedMoveComponent({ componentId: component.id, offset }),
				body: isOpen
					? [
							c.model.revealComponentId === component.id
								? body.onMount(RevealOpenComponent({}))
								: body,
						]
					: [],
			}
		}),
	})

/**
 * The Monitors save bar, while the order was moved or the open component's form differs from it,
 * or either saves. Save sends both.
 */
export const MonitorsSaveBar = (h: H, c: Ctx) => {
	const unsaved = Option.getOrNull(unsavedComponent(c))
	const isOrderUnsaved = Option.isSome(unsavedOrder(c))
	const isNameMissing = unsaved !== null && Str.trim(c.model.componentForm.name) === ""
	const save = c.model.componentSave
	return SaveBar(h, {
		isDirty: unsaved !== null || isOrderUnsaved,
		isPending:
			c.model.isSavingOrder ||
			(save?._tag === "Saving" && save.componentId === c.model.componentForm.editingId),
		context: isNameMissing
			? "Fix the fields marked above."
			: Arr.join(
					[...(isOrderUnsaved ? ["New order"] : []), ...(unsaved === null ? [] : [unsaved.name])],
					", ",
				),
		onDiscard: Msg.ClickedDiscardMonitors(),
		onSave: Msg.ClickedSaveMonitors(),
		// One save at a time, even another component's.
		isSaveDisabled: isNameMissing || save?._tag === "Saving" || c.model.isSavingOrder,
	})
}

export const MonitorsSection = (h: H, c: Ctx) =>
	SettingsSection(
		h,
		{
			id: "status-page-settings-monitors",
			title: "Monitors",
			description: ["Each one is a row under System status, in this order."],
			padded: false,
			actions: GatedControl(h, grantsModel(c), "status_pages:edit", (isDisabled) =>
				Button(
					h,
					// Reopened mid-save, Add would list the monitors being added again.
					{ size: "sm", isLoading: c.model.isAddingComponents, isDisabled },
					[Icon(h, "PlusIcon"), "Add monitors"],
				).on("click", Msg.ClickedAddComponent()),
			),
		},
		[
			componentsOf(c).length === 0
				? Typography(h, { size: "sm", tone: "muted", as: "p", className: "p-4" }).children(
						canManage(c)
							? "Nothing yet. Add a monitor and visitors see its status and uptime."
							: "No monitors on this page yet.",
					)
				: ComponentListView(h, c),
		],
	)
