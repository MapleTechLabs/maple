import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { downMonitor, httpMonitor } from "../../../kit/uptime/test-monitors"
import { daysOf } from "../preview-model"
import { component, componentId } from "../model/shared/test-pages"

import { groupPickerItems, groupPickerValue, groupsOf } from "../shared/GroupPicker"
import { PickerMessage } from "../shared/picker"

import { DeleteEditorComponent, SaveEditorComponent } from "./commands-writes"
import {
	argsOf,
	countOf,
	drawn,
	entered,
	type Fixture,
	pendingNames,
	role,
	run,
	settled,
	text,
	toastsOf,
} from "./editor-test-kit"
import { TrackEditorMonitorCreated, WaitEditorPreview } from "./commands-local"
import { EditorMessage as Msg } from "./messages"

const MONITORS = { tab: "settings", section: "monitors" } as const

const selected = (n: number, fixture: Fixture = {}) =>
	entered({ ...MONITORS, ...fixture }).send(Msg.ClickedComponent({ componentId: componentId(n) }))

describe("a component under Settings > Monitors", () => {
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

	it("leaving the page during a save asks only about what was typed since", () => {
		const s = selected(2)
			.send(Msg.ChangedComponentField({ field: "name", value: "Payments" }))
			.send(Msg.ClickedSaveMonitors())
			.keepPending(SaveEditorComponent)
		expect(s.subscriptions).toContain("blocking:false")
		s.send(Msg.ChangedComponentField({ field: "name", value: "Payments API" }))
		expect(s.subscriptions).toContain("blocking:true")
		// Back to the saved name, while the save is sending another.
		s.send(Msg.ChangedComponentField({ field: "name", value: "Component 2" }))
		expect(s.subscriptions).toContain("blocking:true")
	})

	it("leaving the page asks about a component picked or a URL typed in the Add sheet", () => {
		const step = (message: PickerMessage) => Msg.GotAddPickerMessage({ message })
		const s = entered(MONITORS).send(Msg.ClickedAddComponent())
		expect(s.subscriptions).toContain("blocking:false")
		s.send(step(PickerMessage.ChangedUrl({ value: "acme.com" })))
		expect(s.subscriptions).toContain("blocking:true")
		s.send(step(PickerMessage.ClickedCancelUrl())).send(step(PickerMessage.ClickedAddManual()))
		expect(s.subscriptions).toContain("blocking:false")
		s.send(step(PickerMessage.ChangedRowName({ key: "c:1", value: "Payments" })))
		expect(s.subscriptions).toContain("blocking:true")
		s.send(Msg.RequestedCloseSheet())
		expect(s.subscriptions).toContain("blocking:false")
	})

	it("Escape closes the panel, and with unsaved edits asks first", () => {
		expect.soft(selected(1).send(Msg.PressedEscape()).model.panel).toBeNull()
		const asked = selected(2)
			.send(Msg.ChangedComponentField({ field: "name", value: "Payments" }))
			.send(Msg.PressedEscape())
		expect.soft(asked.model.panel).toEqual({ _tag: "Component", componentId: componentId(2) })
		expect.soft(asked.model.isDiscardOpen).toBe(true)
		expect.soft(pendingNames(asked)).not.toContain("statusPageEditor/SaveComponent")
		asked.send(Msg.ClickedConfirmDiscardComponent())
		expect.soft(asked.model.panel).toBeNull()
		expect.soft(pendingNames(asked)).not.toContain("statusPageEditor/SaveComponent")

		// removing a component asks first, then deletes it once
		const s = selected(2).send(Msg.ClickedDeleteComponent({ componentId: componentId(2) }))
		expect.soft(s.model.confirmDeleteComponentId).toBe(componentId(2))
		expect.soft(s.model.isDeleteComponentOpen).toBe(true)
		expect.soft(pendingNames(s)).not.toContain("statusPageEditor/DeleteComponent")
		s.send(Msg.ClickedConfirmDeleteComponent())
		expect
			.soft(argsOf(s, "statusPageEditor/DeleteComponent"))
			.toMatchObject({ componentId: componentId(2) })
		s.keepPending(DeleteEditorComponent).send(Msg.ClickedConfirmDeleteComponent())
		expect.soft(countOf(s, "statusPageEditor/DeleteComponent")).toBe(1)

		// a monitor created from a URL goes onto the page at once, unless that Add panel closed meanwhile
		const monitor = downMonitor()
		const adding = () => entered(MONITORS).send(Msg.ClickedAddComponent())
		const session = adding().model.addSession
		const created = Msg.SucceededCreateMonitor({ session, monitor })
		const open = adding().send(created)
		expect.soft(argsOf(open, "statusPageEditor/AddComponents")).toMatchObject({
			components: [{ name: monitor.name, monitor_id: monitor.id }],
		})
		expect.soft(argsOf(open, "statusPageEditor/TrackMonitorCreated")).toEqual({ kind: monitor.kind })
		const closed = adding().send(Msg.RequestedCloseSheet())
		expect.soft(pendingNames(closed.send(created))).not.toContain("statusPageEditor/AddComponents")
		// Reopened before the first monitor arrived: the new panel's picker stays its own.
		const reopened = adding().send(Msg.RequestedCloseSheet()).send(Msg.ClickedAddComponent())
		const picker = reopened.model.addPicker
		const panel = reopened.model.panel
		reopened.send(created)
		expect.soft(pendingNames(reopened)).not.toContain("statusPageEditor/AddComponents")
		expect.soft(reopened.model.addPicker).toEqual(picker)
		// And a late add from the first panel does not close the reopened one.
		reopened
			.keepPending(TrackEditorMonitorCreated)
			.send(Msg.SucceededAddComponents({ session, added: [] }))
		expect.soft(reopened.model.panel).toEqual(panel)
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

	it("another monitor keeps the past days' bars, and the panel says so", () => {
		const [api, web] = [componentId(1), componentId(2)]
		const history = Arr.map(
			[
				[api, downMonitor().id, 10],
				[web, downMonitor().id, 30],
			] as const,
			([component, monitorId, checks]) => ({
				componentId: component,
				monitorId,
				days: [{ day: "2026-10-28", checks, failures: 0, downChecks: 0 }],
			}),
		)
		// Its own bars, and those until the newly picked monitor's are read.
		expect(daysOf(history, downMonitor().id, web)?.[0]?.checks).toBe(30)
		expect(daysOf(history, httpMonitor().id, api)?.[0]?.checks).toBe(10)
		expect(daysOf(history, null, api)).toBeUndefined()
		const rows = [component(1, { monitor_id: downMonitor().id })]
		const s = settled(entered({ ...MONITORS, components: rows }))
			.send(Msg.ClickedComponent({ componentId: componentId(1) }))
			.send(Msg.ChangedComponentField({ field: "monitorId", value: httpMonitor().id }))
		// The preview asks for the picked monitor's bars before anything is saved.
		s.resolve(WaitEditorPreview, Msg.ElapsedPreviewDebounce({ generation: s.model.previewGeneration }))
		expect(argsOf(s, "statusPageEditor/Preview")).toMatchObject({
			draft: {
				components: [
					{ id: api, monitor_id: downMonitor().id },
					{ id: api, monitor_id: httpMonitor().id },
				],
			},
		})
		settled(s)
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(s.model, { ...MONITORS, components: rows })
					scene
						.expect(
							text("Past days keep the previous monitor's uptime. This one counts from today."),
						)
						.toExist()
				}),
			),
		).resolves.toBeUndefined()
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
})
