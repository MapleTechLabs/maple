/**
 * Components under Settings > Monitors: opened in place and saved from the save bar (leaving
 * unsaved edits asks first), removed behind a confirm, moved within their group (the order saves
 * from the same bar), and added from the same checklist the builder uses.
 */
import { type StatusPageComponentId, StatusPageComponentStatus, UptimeMonitorId } from "@maple/domain"
import type { V2StatusPageComponent, V2UptimeMonitor } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { encodeJson } from "@maple/views/data/request-key"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { groupIndexOf, groupOrder, moved, movedGroup } from "../model/shared/component-order"
import {
	type ComponentForm,
	componentFormOf,
	componentPayload,
	type ComponentTextField,
	emptyComponentForm,
	orNull,
} from "../model/shared/form"
import {
	draftComponents,
	hasRowIssues,
	monitorCreated,
	monitorFailed,
	type PickerMessage,
	seedPicker,
	updatePicker,
} from "../shared/picker"
import { FocusEditorElement, RefreshEditorReads, TrackEditorMonitorCreated } from "./commands-local"
import {
	AddEditorComponents,
	CreateEditorMonitor,
	DeleteEditorComponent,
	ReorderEditorComponents,
	SaveEditorComponent,
} from "./commands-writes"
import type { ComponentLeave } from "./model"
import { canManage, componentsOf, type Ctx, listedComponentsOf, monitorsOf, pageIdOf } from "./reads"
import { andRun, chain, errorToast, out, type Out, toast } from "./step"

export const ADD_PICKER_ID = "status-page-add"

/** A component's row in the Monitors list: the button that opens and closes it. */
export const componentRowId = (componentId: StatusPageComponentId): string =>
	`status-page-item-${componentId}`

/** A component's drag grip in the Monitors list. */
export const componentGripId = (componentId: StatusPageComponentId): string =>
	`status-page-grip-${componentId}`

/** A group's drag grip in the Monitors list. */
export const groupGripId = (group: string | null): string =>
	`status-page-group-grip-${group === null ? "none" : encodeURIComponent(group)}`

const isSame = (form: ComponentForm, other: ComponentForm): boolean =>
	encodeJson(componentPayload(form)) === encodeJson(componentPayload(other))

const decodeMonitorId = Schema.decodeUnknownOption(UptimeMonitorId)
const decodeStatus = Schema.decodeUnknownOption(StatusPageComponentStatus)

/** The component as its open form has it, so previews follow every keystroke. */
export const asEdited = (c: Ctx, component: V2StatusPageComponent): V2StatusPageComponent =>
	c.model.panel?._tag === "Component" ? withForm(c, component) : component

/** The component with its form's edits, also those a tab switch left behind a closed panel. */
export const withForm = (c: Ctx, component: V2StatusPageComponent): V2StatusPageComponent => {
	const form = c.model.componentForm
	if (form.editingId !== component.id) return component
	return {
		...component,
		name: Str.trim(form.name) === "" ? component.name : Str.trim(form.name),
		description: orNull(form.description),
		group: orNull(form.group),
		monitor_id: Option.getOrNull(decodeMonitorId(form.monitorId)),
		manual_status: Option.getOrNull(decodeStatus(form.manualStatus)),
		show_uptime: form.showUptime,
	}
}

/** The listed component the open form edits, while the form differs from it. */
export const unsavedComponent = (c: Ctx): Option.Option<V2StatusPageComponent> =>
	Arr.findFirst(
		componentsOf(c),
		(row) =>
			row.id === c.model.componentForm.editingId &&
			!isSame(c.model.componentForm, componentFormOf(row)),
	)

/** Unsaved edits that leaving would lose: during a save, what differs from the form it is sending. */
export const editsAtRisk = (c: Ctx): Option.Option<V2StatusPageComponent> => {
	const { componentForm, componentSave } = c.model
	return componentSave?._tag === "Saving" && componentSave.componentId === componentForm.editingId
		? Arr.findFirst(
				componentsOf(c),
				(row) => row.id === componentForm.editingId && !isSame(componentSave.form, componentForm),
			)
		: unsavedComponent(c)
}

/** Opens the component in its row; its unsaved edits, left there by a tab switch, open with it. */
const openComponent = (c: Ctx, componentId: StatusPageComponentId, isRevealed: boolean): Out =>
	Option.match(
		Arr.findFirst(componentsOf(c), (row) => row.id === componentId),
		{
			onNone: () => out(c.model),
			onSome: (component) =>
				out({
					...c.model,
					panel: { _tag: "Component", componentId },
					componentForm:
						c.model.componentForm.editingId === componentId
							? c.model.componentForm
							: componentFormOf(component),
					revealComponentId: isRevealed ? componentId : null,
					groupQuery: "",
				}),
		},
	)

/** Closing a component hands focus back to its row. */
const closeComponent = (c: Ctx): Out =>
	c.model.panel?._tag === "Component"
		? out(
				{ ...c.model, panel: null, componentForm: emptyComponentForm },
				FocusEditorElement.make({ id: componentRowId(c.model.panel.componentId) }),
			)
		: out(c.model)

const leave = (c: Ctx, action: ComponentLeave): Out => {
	switch (action._tag) {
		case "Open":
			return openComponent(c, action.componentId, action.isRevealed)
		case "Close":
			return closeComponent(c)
		case "Add":
			return openAdd(c)
	}
}

/**
 * Opens another component, closes this one or opens Add: at once while nothing typed would be
 * lost, else once the edits are discarded behind a confirm. Nothing saves on the way out.
 */
export const leaveComponent = (c: Ctx, action: ComponentLeave): Out =>
	Option.match(
		Option.filter(
			editsAtRisk(c),
			(component) => action._tag !== "Open" || action.componentId !== component.id,
		),
		{
			onNone: () => leave(c, action),
			onSome: (component) =>
				out({ ...c.model, pendingLeave: { componentId: component.id, action }, isDiscardOpen: true }),
		},
	)

/** Discard changes: the edits go and the leave they held up goes ahead. */
export const confirmDiscardComponent = (c: Ctx): Out => {
	const pending = c.model.pendingLeave
	if (pending === null || !c.model.isDiscardOpen) return out(c.model)
	return leave(
		{ ...c, model: { ...c.model, isDiscardOpen: false, componentForm: emptyComponentForm } },
		pending.action,
	)
}

/** An edit only changes the form; a "Saved" from before it no longer holds. */
const editComponent = (c: Ctx, componentForm: ComponentForm): Out =>
	out({
		...c.model,
		componentForm,
		componentSave: c.model.componentSave?._tag === "Saved" ? null : c.model.componentSave,
	})

export const changeComponent = (c: Ctx, field: ComponentTextField, value: string): Out =>
	editComponent(c, { ...c.model.componentForm, [field]: value })

export const toggleComponentUptime = (c: Ctx): Out =>
	editComponent(c, { ...c.model.componentForm, showUptime: !c.model.componentForm.showUptime })

/** The Group dropdown: picking or creating a group sets the open component's, waiting on Save. */
export const pickGroup = (c: Ctx, group: string): Out =>
	changeComponent({ ...c, model: { ...c.model, groupQuery: "" } }, "group", group)

/** One PATCH of the whole component, while it differs, has a name and no save is in flight. */
const saveComponent = (c: Ctx): Out => {
	const found = unsavedComponent(c)
	const pageId = pageIdOf(c)
	if (
		!canManage(c) ||
		pageId === null ||
		Option.isNone(found) ||
		Str.trim(c.model.componentForm.name) === "" ||
		c.model.componentSave?._tag === "Saving"
	)
		return out(c.model)
	return out(
		{
			...c.model,
			componentSave: { _tag: "Saving", componentId: found.value.id, form: c.model.componentForm },
		},
		SaveEditorComponent.make({
			pageId,
			componentId: found.value.id,
			payload: componentPayload(c.model.componentForm),
		}),
	)
}

/** The form goes back to the saved component, and a refused save's alert with it. */
const discardComponent = (c: Ctx): Out =>
	Option.match(unsavedComponent(c), {
		onNone: () => out(c.model),
		onSome: (component) =>
			out({
				...c.model,
				componentForm: componentFormOf(component),
				componentSave:
					c.model.componentSave?._tag === "Failed" &&
					c.model.componentSave.componentId === component.id
						? null
						: c.model.componentSave,
			}),
	})

/**
 * A save landed: the saved row shows at once over the read, so the save bar goes unless more was
 * typed meanwhile, and the components and page are read again.
 */
export const savedComponent = (c: Ctx, component: V2StatusPageComponent): Out => {
	const save = c.model.componentSave
	if (save?._tag !== "Saving") return out(c.model)
	return out(
		{
			...c.model,
			componentSave: { _tag: "Saved", componentId: save.componentId },
			savedComponents: Arr.map(componentsOf(c), (row) => (row.id === component.id ? component : row)),
		},
		RefreshEditorReads.make({}),
	)
}

/** A refused save is shown on that component's row, its edits kept. */
export const failedSaveComponent = (c: Ctx, failure: LoadFailure): Out => {
	const save = c.model.componentSave
	return save?._tag !== "Saving"
		? out(c.model)
		: out({ ...c.model, componentSave: { _tag: "Failed", componentId: save.componentId, failure } })
}

/** The listed order with the row at `index` in its group, waiting on Save; null when nothing moves. */
const reorder = (c: Ctx, componentId: StatusPageComponentId, index: number) => {
	const next = moved(listedComponentsOf(c), componentId, index)
	return next === null || c.model.isSavingOrder || !canManage(c)
		? null
		: { ...c.model, pendingOrder: Arr.map(next, (component) => component.id) }
}

/** A drop: the row takes the slot it was let go over, and the order waits on Save. */
export const moveComponent = (c: Ctx, componentId: StatusPageComponentId, index: number): Out =>
	out(reorder(c, componentId, index) ?? c.model)

/** An arrow key on the grip: one slot up (-1) or down (1), focus kept on the moved row's grip. */
export const nudgeComponent = (c: Ctx, componentId: StatusPageComponentId, offset: number): Out => {
	const from = groupIndexOf(listedComponentsOf(c), componentId)
	const next = from === null ? null : reorder(c, componentId, Num.sum(from, offset))
	return next === null
		? out(c.model)
		: out(next, FocusEditorElement.make({ id: componentGripId(componentId) }))
}

const reorderGroup = (c: Ctx, group: string | null, index: number) => {
	const next = movedGroup(listedComponentsOf(c), group, index)
	return next === null || c.model.isSavingOrder || !canManage(c)
		? null
		: { ...c.model, pendingOrder: Arr.map(next, (component) => component.id) }
}

/** A group's drop: its components take the group's new place together. */
export const moveGroup = (c: Ctx, group: string | null, index: number): Out =>
	out(reorderGroup(c, group, index) ?? c.model)

/** An arrow key on a group's grip: one place up or down, focus kept on its grip. */
export const nudgeGroup = (c: Ctx, group: string | null, offset: number): Out => {
	const from = groupOrder(listedComponentsOf(c)).indexOf(group)
	const next = from === -1 ? null : reorderGroup(c, group, Num.sum(from, offset))
	return next === null ? out(c.model) : out(next, FocusEditorElement.make({ id: groupGripId(group) }))
}

/** The ids Save sends as the new order, while the listed order differs from the saved one. */
export const unsavedOrder = (c: Ctx): Option.Option<ReadonlyArray<StatusPageComponentId>> => {
	const saved = componentsOf(c)
	const listed = listedComponentsOf(c)
	return Arr.every(listed, (component, index) => component.id === saved[index]?.id)
		? Option.none()
		: Option.some(Arr.map(listed, (component) => component.id))
}

/** The whole order as one reorder, while it differs from the saved one and no order save is in flight. */
const saveOrder = (c: Ctx): Out => {
	const order = unsavedOrder(c)
	const pageId = pageIdOf(c)
	return !canManage(c) || pageId === null || Option.isNone(order) || c.model.isSavingOrder
		? out(c.model)
		: out(
				{ ...c.model, isSavingOrder: true, orderFailure: null },
				ReorderEditorComponents.make({ pageId, componentIds: order.value }),
			)
}

/** Save under Monitors: a moved order and the open component's edits, each its own write. */
export const saveMonitors = (c: Ctx): Out => chain(c, saveOrder, saveComponent)

/** Discard under Monitors: the saved order and the saved component come back. */
export const discardMonitors = (c: Ctx): Out =>
	discardComponent({ ...c, model: { ...c.model, pendingOrder: null, orderFailure: null } })

/** The order saved: the list keeps it as the saved order until the read brings the server's. */
export const reordered = (c: Ctx): Out =>
	out(
		{ ...c.model, isSavingOrder: false, pendingOrder: null, savedComponents: listedComponentsOf(c) },
		RefreshEditorReads.make({}),
	)

export const askDeleteComponent = (c: Ctx, componentId: StatusPageComponentId): Out =>
	canManage(c)
		? out({ ...c.model, confirmDeleteComponentId: componentId, isDeleteComponentOpen: true })
		: out(c.model)

export const confirmDeleteComponent = (c: Ctx): Out => {
	const id = c.model.confirmDeleteComponentId
	const pageId = pageIdOf(c)
	return pageId === null || id === null || c.model.isDeletingComponent
		? out(c.model)
		: out(
				{ ...c.model, isDeletingComponent: true },
				DeleteEditorComponent.make({ pageId, componentId: id }),
			)
}

export const deletedComponent = (c: Ctx): Out => {
	const removedId = c.model.confirmDeleteComponentId
	const isOpen = c.model.panel?._tag === "Component" && c.model.panel.componentId === removedId
	return out(
		{
			...c.model,
			isDeletingComponent: false,
			isDeleteComponentOpen: false,
			panel: isOpen ? null : c.model.panel,
			componentForm: isOpen ? emptyComponentForm : c.model.componentForm,
		},
		RefreshEditorReads.make({}),
		toast("success", "Component removed"),
	)
}

/** The monitors not on the page yet, none picked; a URL or a component by hand join them. */
export const openAdd = (c: Ctx): Out => {
	if (!canManage(c) || c.model.isAddingComponents) return out(c.model)
	const used = new Set(
		Arr.flatMap(componentsOf(c), (component) =>
			component.monitor_id === null ? [] : [component.monitor_id],
		),
	)
	const session = Num.increment(c.model.addSession)
	return out({
		...c.model,
		panel: { _tag: "Add", session },
		addSession: session,
		addPicker: seedPicker(
			Arr.filter(monitorsOf(c), (monitor) => !used.has(monitor.id)),
			false,
		),
		componentForm: emptyComponentForm,
	})
}

/** Whether the Add panel open now is the one `session` started in. */
const isAddSession = (c: Ctx, session: number): boolean =>
	c.model.panel?._tag === "Add" && c.model.panel.session === session

/** The Add sheet holds picked components or a typed URL, and no request is adding them. */
export const isAddAtRisk = (c: Ctx): boolean =>
	c.model.panel?._tag === "Add" &&
	!c.model.isAddingComponents &&
	(draftComponents(c.model.addPicker).length > 0 || Str.trim(c.model.addPicker.url) !== "")

export const addPickerStep = (c: Ctx, message: PickerMessage): Out => {
	const step = updatePicker(c.model.addPicker, message)
	return Option.match(step.createMonitor, {
		onNone: () => out({ ...c.model, addPicker: step.picker }),
		onSome: (url) =>
			out(
				{ ...c.model, addPicker: step.picker },
				CreateEditorMonitor.make({ session: c.model.addSession, url }),
			),
	})
}

export const submitAdd = (c: Ctx): Out => {
	const components = draftComponents(c.model.addPicker)
	const pageId = pageIdOf(c)
	return pageId === null ||
		c.model.isAddingComponents ||
		components.length === 0 ||
		hasRowIssues(c.model.addPicker)
		? out(c.model)
		: out(
				{ ...c.model, isAddingComponents: true },
				AddEditorComponents.make({ session: c.model.addSession, pageId, components }),
			)
}

/** A monitored URL goes straight onto the page, with any rows already ticked beside it. */
export const addMonitorCreated = (c: Ctx, session: number, monitor: V2UptimeMonitor): Out => {
	const withMonitor = { ...c.model, createdMonitors: [...c.model.createdMonitors, monitor] }
	const track = TrackEditorMonitorCreated.make({ kind: monitor.kind })
	// Closed or reopened while the monitor was created: keep the monitor, touch nothing else.
	if (!isAddSession(c, session)) return out(withMonitor, track)
	return andRun(
		submitAdd({ ...c, model: { ...withMonitor, addPicker: monitorCreated(c.model.addPicker, monitor) } }),
		track,
	)
}

export const addMonitorFailed = (c: Ctx, session: number, failure: LoadFailure): Out =>
	isAddSession(c, session)
		? out({ ...c.model, addPicker: monitorFailed(c.model.addPicker, failure.message) })
		: out(c.model)

/** Closes the Add sheet it came from; anything opened since stays open. */
const settleAdd = (c: Ctx, session: number) => ({
	...c.model,
	isAddingComponents: false,
	panel: isAddSession(c, session) ? null : c.model.panel,
})

export const addedComponents = (c: Ctx, session: number, added: ReadonlyArray<V2StatusPageComponent>): Out =>
	out(
		settleAdd(c, session),
		RefreshEditorReads.make({}),
		toast(
			"success",
			added.length === 1 ? "Component added" : `${added.length} components added`,
			Arr.join(
				Arr.map(added, (component) => component.name),
				", ",
			),
		),
	)

/**
 * Some may have been created before the failure, so the panel closes rather than offer a retry
 * that would add them twice; the read lists what landed.
 */
export const addComponentsFailed = (c: Ctx, session: number, failure: LoadFailure): Out =>
	out(
		settleAdd(c, session),
		RefreshEditorReads.make({}),
		errorToast("Couldn't add every component", failure),
	)
