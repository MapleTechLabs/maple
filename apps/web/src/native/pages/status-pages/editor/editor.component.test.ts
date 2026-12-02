// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A component opened under Settings > Monitors: its edits, save, discard, removal, and Add monitors,
// as the Foldkit editor's scene tests drove them.
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { downMonitor, httpMonitor } from "../../../../page/kit/uptime/test-monitors"
import { component, componentId, statusPage } from "../../../../page/status-pages/shared/test-pages"
import { MEMBER } from "../editor-states"
import { groupPickerItems, groupPickerValue, groupsOf } from "../shared/GroupPicker"
import { PickerMessage } from "../shared/picker"
import { DeleteEditorComponent, SaveEditorComponent } from "./commands-writes"
import {
	argsOf,
	countOf,
	type Cursor,
	drawn,
	entered,
	type Fixture,
	pendingNames,
	propsOf,
	role,
	run,
	settled,
	text,
	toastsOf,
} from "./editor-test-kit"
import { TrackEditorMonitorCreated } from "./commands-local"
import { EditorMessage as Msg } from "./messages"
import { canvasDocument } from "./view-canvas"
import { removeComponentCopy } from "./view-dialogs"

const MONITORS = { tab: "settings", section: "monitors" } as const

const selected = (n: number, fixture: Fixture = {}) =>
	entered({ ...MONITORS, ...fixture }).send(Msg.ClickedComponent({ componentId: componentId(n) }))

const ctxOf = (s: Cursor) => ({ model: s.model, props: propsOf(MONITORS), queries: s.queries })

describe("a component under Settings > Monitors", () => {
	it("typing raises the save bar and sends nothing; Save sends one PATCH of the whole component", () => {
		const editing = selected(2)
		const before = editing.pending.length
		editing.send(Msg.ChangedComponentField({ field: "name", value: " Payments " }))
		expect(editing.pending.length).toBe(before)
		const typed = editing.model
		editing.send(Msg.ClickedSaveMonitors())
		expect(argsOf(editing, "statusPageEditor/SaveComponent")).toEqual({
			pageId: statusPage().id,
			componentId: componentId(2),
			payload: {
				name: "Payments",
				description: null,
				group: null,
				monitor_id: null,
				manual_status: null,
				show_uptime: true,
			},
		})
		// One save at a time, and nothing to save while the form matches the component.
		editing.keepPending(SaveEditorComponent).send(Msg.ClickedSaveMonitors())
		expect(countOf(editing, "statusPageEditor/SaveComponent")).toBe(1)
		expect(pendingNames(selected(2).send(Msg.ClickedSaveMonitors()))).not.toContain(
			"statusPageEditor/SaveComponent",
		)
		editing.resolve(
			SaveEditorComponent,
			Msg.SucceededSaveComponent({ component: component(2, { name: "Payments" }) }),
		)
		return expect(
			run(
				Effect.gen(function* () {
					const clean = yield* drawn(selected(2).model, MONITORS)
					clean.expect(text("Unsaved changes")).toBeAbsent()
					const dirty = yield* drawn(typed, MONITORS)
					dirty.expect(text("Unsaved changes")).toExist()
					dirty.expect(role("button", { name: "Save" })).toBeDisabled(false)
					const saved = yield* drawn(editing.model, MONITORS)
					saved.expect(text("Saved")).toExist()
					saved.expect(text("Unsaved changes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a component without a name cannot be saved", () => {
		const unnamed = selected(2).send(Msg.ChangedComponentField({ field: "name", value: " " }))
		const model = unnamed.model
		unnamed.send(Msg.ClickedSaveMonitors())
		expect(pendingNames(unnamed)).not.toContain("statusPageEditor/SaveComponent")
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(model, MONITORS)
					s.expect(text("Add a name.")).toExist()
					s.expect(role("button", { name: "Save" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Discard puts the saved values back", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(selected(2).model, MONITORS)
					s.type(role("textbox", { name: "Shown as" }), "Payments")
					s.click(role("button", { name: "Discard" }))
					s.expectNone()
					s.expect(role("textbox", { name: "Shown as" })).toHaveValue("Component 2")
					s.expect(text("Unsaved changes")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a description typed in the panel shows in the preview as typed and goes out with Save", () => {
		const editing = selected(2).send(
			Msg.ChangedComponentField({ field: "description", value: " Card payments and payouts " }),
		)
		expect(canvasDocument(ctxOf(editing), statusPage())).toContain("Card payments and payouts")
		const model = editing.model
		editing.send(Msg.ClickedSaveMonitors())
		expect(argsOf(editing, "statusPageEditor/SaveComponent")).toMatchObject({
			componentId: componentId(2),
			payload: { description: "Card payments and payouts" },
		})
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(model, MONITORS)
					s.expect(role("textbox", { name: "Description" })).toHaveValue(
						" Card payments and payouts ",
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Group is a dropdown: pick one of the page's groups, or type a name and create it; it waits for Save", () => {
		const rows = [component(1, { group: "Core" }), component(2, { group: "Edge" }), component(3)]
		const groups = groupsOf(Arr.map(rows, (row) => row.group))
		expect(groupPickerItems("", groups)).toEqual([
			groupPickerValue.none,
			groupPickerValue.group("Core"),
			groupPickerValue.group("Edge"),
		])
		expect(groupPickerItems("Pay", groups)).toEqual([groupPickerValue.create("Pay")])
		const picked = selected(3, { components: rows }).send(Msg.PickedGroup({ group: "Edge" }))
		picked.send(Msg.ClickedSaveMonitors())
		expect(argsOf(picked, "statusPageEditor/SaveComponent")).toMatchObject({
			componentId: componentId(3),
			payload: { group: "Edge" },
		})
		const created = selected(3, { components: rows })
			.send(Msg.SearchedGroup({ query: " Payments " }))
			.send(Msg.PickedGroup({ group: "Payments" }))
		// The pick leaves the field on the group, with nothing typed in its search.
		expect(created.model.groupQuery).toBe("")
		const fixture = { ...MONITORS, components: rows }
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(created.model, fixture)
					s.expect(role("combobox", { name: "Group: Payments" })).toExist()
					s.expect(text("Unsaved changes")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed save keeps the edits and says so in the panel, and Save tries again", () => {
		const monitor = downMonitor()
		const s = selected(1)
		const before = s.pending.length
		s.send(Msg.ChangedComponentField({ field: "monitorId", value: monitor.id }))
		expect(s.pending.length).toBe(before)
		s.send(Msg.ClickedSaveMonitors())
		expect(argsOf(s, "statusPageEditor/SaveComponent")).toMatchObject({
			payload: { monitor_id: monitor.id },
		})
		s.resolve(
			SaveEditorComponent,
			Msg.FailedSaveComponent({ failure: toLoadFailure(new Error("refused")) }),
		)
		expect(s.model.componentForm.monitorId).toBe(monitor.id)
		const failed = s.model
		s.send(Msg.ClickedSaveMonitors())
		expect(argsOf(s, "statusPageEditor/SaveComponent")).toMatchObject({
			payload: { monitor_id: monitor.id },
		})
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(failed, MONITORS)
					scene.expect(text("Not saved")).toExist()
					scene.expect(text("Couldn't save the component")).toExist()
					scene.expect(text("Unsaved changes")).toExist()
					scene.expect(role("button", { name: "Save" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a component without a monitor shows its stored uptime setting, disabled, and says why", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(selected(1).model, MONITORS)
					s.expect(role("switch", { name: "Show uptime bars" })).toBeChecked()
					s.expect(role("switch", { name: "Show uptime bars" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					s.expect(text("Uptime bars need a monitor.")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the remove confirm names the monitor only when there is one, and the draft wording for drafts", () => {
		expect(removeComponentCopy(statusPage(), component(1, { monitor_id: httpMonitor().id }))).toBe(
			"Visitors stop seeing it within a minute. Its monitor keeps running.",
		)
		expect(removeComponentCopy(statusPage(), component(1))).toBe(
			"Visitors stop seeing it within a minute.",
		)
		expect(removeComponentCopy(statusPage({ draft: true }), component(1))).toBe(
			"It leaves the draft; visitors never see it.",
		)
	})

	it("Escape closes the panel, and with unsaved edits asks first", () => {
		expect(selected(1).send(Msg.PressedEscape()).model.panel).toBeNull()
		const asked = selected(2)
			.send(Msg.ChangedComponentField({ field: "name", value: "Payments" }))
			.send(Msg.PressedEscape())
		expect(asked.model.panel).toEqual({ _tag: "Component", componentId: componentId(2) })
		expect(asked.model.isDiscardOpen).toBe(true)
		expect(pendingNames(asked)).not.toContain("statusPageEditor/SaveComponent")
		asked.send(Msg.ClickedConfirmDiscardComponent())
		expect(asked.model.panel).toBeNull()
		expect(pendingNames(asked)).not.toContain("statusPageEditor/SaveComponent")
	})

	it("opening another component with unsaved edits asks first, and Keep editing stays on them", () => {
		const asked = selected(1)
			.send(Msg.ChangedComponentField({ field: "name", value: "Payments" }))
			.send(Msg.ClickedComponent({ componentId: componentId(2) }))
		expect(pendingNames(asked)).not.toContain("statusPageEditor/SaveComponent")
		const askedModel = asked.model
		asked.send(Msg.RequestedCloseDiscard())
		expect(asked.model.isDiscardOpen).toBe(false)
		return expect(
			run(
				Effect.gen(function* () {
					const dialog = yield* drawn(askedModel, MONITORS)
					dialog.expect(role("alertdialog", { name: "Discard changes to Component 1?" })).toExist()
					dialog.expect(role("button", { name: "Keep editing" })).toExist()
					const kept = yield* drawn(asked.model, MONITORS)
					kept.expect(role("button", { name: /^Component 1/u })).toHaveAttribute(
						"aria-expanded",
						"true",
					)
					kept.expect(role("button", { name: /^Component 2/u })).toHaveAttribute(
						"aria-expanded",
						"false",
					)
					kept.expect(role("textbox", { name: "Shown as" })).toHaveValue("Payments")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Discard changes drops the edits and opens the other component", () => {
		const s = selected(1)
			.send(Msg.ChangedComponentField({ field: "name", value: "Payments" }))
			.send(Msg.ClickedComponent({ componentId: componentId(2) }))
			.send(Msg.ClickedConfirmDiscardComponent())
		expect(pendingNames(s)).not.toContain("statusPageEditor/SaveComponent")
		expect(s.model.panel).toEqual({ _tag: "Component", componentId: componentId(2) })
		expect(s.model.componentForm.name).toBe("Component 2")
		// Component 1 opens again as saved.
		s.send(Msg.ClickedComponent({ componentId: componentId(1) }))
		expect(s.model.componentForm.name).toBe("Component 1")
	})

	it("Add monitors with unsaved edits asks first, and opens once they are discarded", () => {
		const asked = selected(1)
			.send(Msg.ChangedComponentField({ field: "group", value: "Core" }))
			.send(Msg.ClickedAddComponent())
		expect(asked.model.panel?._tag).toBe("Component")
		expect(asked.model.isDiscardOpen).toBe(true)
		expect(asked.send(Msg.ClickedConfirmDiscardComponent()).model.panel?._tag).toBe("Add")
	})

	it("edits being saved are not offered for discarding", () => {
		const saving = () =>
			selected(1)
				.send(Msg.ChangedComponentField({ field: "name", value: "Payments" }))
				.send(Msg.ClickedSaveMonitors())
				.keepPending(SaveEditorComponent)
		const switched = saving().send(Msg.ClickedComponent({ componentId: componentId(2) }))
		expect(switched.model.isDiscardOpen).toBe(false)
		expect(switched.model.panel).toEqual({ _tag: "Component", componentId: componentId(2) })
		// Typed after Save, they are.
		const typedAfter = saving()
			.send(Msg.ChangedComponentField({ field: "name", value: "Payments API" }))
			.send(Msg.ClickedComponent({ componentId: componentId(2) }))
		expect(typedAfter.model.isDiscardOpen).toBe(true)
	})

	it("removing a component asks first, then deletes it once", () => {
		const s = selected(2).send(Msg.ClickedDeleteComponent({ componentId: componentId(2) }))
		expect(s.model.confirmDeleteComponentId).toBe(componentId(2))
		expect(s.model.isDeleteComponentOpen).toBe(true)
		expect(pendingNames(s)).not.toContain("statusPageEditor/DeleteComponent")
		s.send(Msg.ClickedConfirmDeleteComponent())
		expect(argsOf(s, "statusPageEditor/DeleteComponent")).toMatchObject({ componentId: componentId(2) })
		s.keepPending(DeleteEditorComponent).send(Msg.ClickedConfirmDeleteComponent())
		expect(countOf(s, "statusPageEditor/DeleteComponent")).toBe(1)
	})

	it("Add component offers the monitors not on the page yet and adds the picked ones", () => {
		const monitor = downMonitor()
		const s = entered({ ...MONITORS, components: [component(1, { monitor_id: httpMonitor().id })] }).send(
			Msg.ClickedAddComponent(),
		)
		expect(Arr.map(s.model.addPicker.rows, (row) => row.monitorId)).toEqual([monitor.id])
		s.send(
			Msg.GotAddPickerMessage({ message: PickerMessage.ToggledRow({ key: `m:${monitor.id}` }) }),
		).send(Msg.ClickedSubmitAdd())
		expect(argsOf(s, "statusPageEditor/AddComponents")).toMatchObject({
			components: [{ name: monitor.name, monitor_id: monitor.id }],
		})
	})

	it("a monitor created from a URL goes onto the page at once, unless that Add panel closed meanwhile", () => {
		const monitor = downMonitor()
		const adding = () => entered(MONITORS).send(Msg.ClickedAddComponent())
		const session = adding().model.addSession
		const created = Msg.SucceededCreateMonitor({ session, monitor })
		const open = adding().send(created)
		expect(argsOf(open, "statusPageEditor/AddComponents")).toMatchObject({
			components: [{ name: monitor.name, monitor_id: monitor.id }],
		})
		expect(argsOf(open, "statusPageEditor/TrackMonitorCreated")).toEqual({ kind: monitor.kind })
		const closed = adding().send(Msg.RequestedCloseSheet())
		expect(pendingNames(closed.send(created))).not.toContain("statusPageEditor/AddComponents")
		// Reopened before the first monitor arrived: the new panel's picker stays its own.
		const reopened = adding().send(Msg.RequestedCloseSheet()).send(Msg.ClickedAddComponent())
		const picker = reopened.model.addPicker
		const panel = reopened.model.panel
		reopened.send(created)
		expect(pendingNames(reopened)).not.toContain("statusPageEditor/AddComponents")
		expect(reopened.model.addPicker).toEqual(picker)
		// And a late add from the first panel does not close the reopened one.
		reopened
			.keepPending(TrackEditorMonitorCreated)
			.send(Msg.SucceededAddComponents({ session, added: [] }))
		expect(reopened.model.panel).toEqual(panel)
	})

	it("the Add panel is locked while a pasted URL is being monitored", () => {
		const adding = entered(MONITORS).send(Msg.ClickedAddComponent()).model
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						{ ...adding, addPicker: { ...adding.addPicker, isCreatingMonitor: true } },
						MONITORS,
					)
					s.expect(role("button", { name: "Add a component without a monitor" })).toBeDisabled()
					s.expect(role("button", { name: "Add component" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Add does not reopen while an earlier add is still saving", () => {
		const s = settled(entered(MONITORS))
		s.given({ ...s.model, isAddingComponents: true })
		expect(s.send(Msg.ClickedAddComponent()).model.panel).toBeNull()
	})

	it("a failed add closes the panel, so a retry cannot add the components that did land twice", () => {
		const s = settled(entered(MONITORS).send(Msg.ClickedAddComponent()))
		const session = s.model.addSession
		s.given({ ...s.model, isAddingComponents: true })
		s.send(
			Msg.FailedAddComponents({ session, failure: toLoadFailure(new Error("second create refused")) }),
		)
		expect(s.model.panel).toBeNull()
		expect(s.model.isAddingComponents).toBe(false)
		expect(toastsOf(s)).toContainEqual(expect.objectContaining({ type: "error" }))
	})

	it("members see the page and its components with every control to change them locked", () => {
		const member = selected(1, { grants: MEMBER })
		expect(member.send(Msg.ClickedAddComponent()).model.panel?._tag).toBe("Component")
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(selected(1, { grants: MEMBER }).model, {
						...MONITORS,
						grants: MEMBER,
					})
					s.expect(text("Component 1")).toExist()
					s.expect(role("button", { name: "Add monitor" })).toBeAbsent()
					s.expect(role("button", { name: "Reorder Component 1" })).toBeDisabled()
					s.expect(role("button", { name: "Remove from page" })).toBeDisabled()
					s.expect(role("textbox", { name: "Shown as" })).toBeDisabled()
					s.expect(text(Policy.denialFor("status_pages:edit").message)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
