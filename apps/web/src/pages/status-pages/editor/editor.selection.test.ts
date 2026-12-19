import { Array as Arr, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { component, componentId, incident, incidentId, statusPage } from "../model/shared/test-pages"
import { statusPageHref } from "../api"

import { groupGripId } from "./components"
import {
	acknowledgeNavigations,
	argsOf,
	type Cursor,
	drawn,
	entered,
	type Fixture,
	navigationsOf,
	propsOf,
	role,
	run,
} from "./editor-test-kit"
import { EditorMessage as Msg } from "./messages"

import { RevealOpenComponent } from "./view-monitors"

const MONITORS = { tab: "settings", section: "monitors" } as const

/** The newest navigation's URL. */
const navigatedTo = (s: Cursor) =>
	Option.getOrUndefined(Option.map(Arr.last(navigationsOf(s)), (args) => args))

/** The address moved to `fixture`'s tab and section, as the root hands it over. */
const moved = (s: Cursor, fixture: Fixture) =>
	acknowledgeNavigations(s)
		.props(propsOf(fixture))
		.send(Msg.ReadLocation({ tab: fixture.tab ?? "page", section: fixture.section ?? "basic" }))

describe("components under Settings > Monitors: groups", () => {
	it("a group moves with its components, by its grip or the arrow keys, and waits for Save", () => {
		const rows = [
			component(1, { group: "Core" }),
			component(2, { group: "Edge" }),
			component(3, { group: "Core" }),
			component(4),
		]
		const fixture = { ...MONITORS, components: rows }
		const dropped = entered(fixture)
			.send(Msg.DroppedGroup({ group: "Edge", index: 0 }))
			.send(Msg.ClickedSaveMonitors())
		expect(argsOf(dropped, "statusPageEditor/Reorder")).toMatchObject({
			componentIds: [componentId(2), componentId(1), componentId(3), componentId(4)],
		})
		const nudged = entered(fixture).send(Msg.PressedMoveGroup({ group: null, offset: -1 }))
		expect(argsOf(nudged, "statusPageEditor/Focus")).toEqual({ id: groupGripId(null) })
		nudged.send(Msg.ClickedSaveMonitors())
		expect(argsOf(nudged, "statusPageEditor/Reorder")).toMatchObject({
			componentIds: [componentId(1), componentId(3), componentId(4), componentId(2)],
		})
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(fixture).model, fixture)
					s.expect(role("button", { name: "Reorder group Core" })).toExist()
					s.expect(role("button", { name: "Reorder group No group" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("clicks in the page previews", () => {
	it("a click in the live page opens the component under Monitors and the incident under its tab", () => {
		const fixture = { incidents: [incident(1), incident(2, { kind: "maintenance" })] }
		const picked = entered(fixture).send(
			Msg.ReceivedPreviewSelection({ kind: "component", id: componentId(3) }),
		)
		expect(picked.model.panel).toEqual({ _tag: "Component", componentId: componentId(3) })
		expect(picked.model.componentForm.name).toBe("Component 3")
		expect(navigatedTo(picked)).toMatchObject({
			url: statusPageHref(statusPage().id, "settings", "monitors"),
		})
		// Landing on Monitors keeps the component open.
		moved(picked, { ...MONITORS, ...fixture })
		expect(picked.model.panel).toEqual({ _tag: "Component", componentId: componentId(3) })
		const incidentPicked = entered(fixture).send(
			Msg.ReceivedPreviewSelection({ kind: "incident", id: incidentId(1) }),
		)
		expect(incidentPicked.model.panel).toEqual({ _tag: "Incident", incidentId: incidentId(1) })
		expect(incidentPicked.model.sheetPanel).toEqual({ _tag: "Incident", incidentId: incidentId(1) })
		expect(navigatedTo(incidentPicked)).toMatchObject({
			url: statusPageHref(statusPage().id, "incidents"),
		})
		const maintenance = entered(fixture).send(
			Msg.ReceivedPreviewSelection({ kind: "incident", id: incidentId(2) }),
		)
		expect(navigatedTo(maintenance)).toMatchObject({
			url: statusPageHref(statusPage().id, "maintenance"),
		})
		expect(
			entered(fixture).send(Msg.ReceivedPreviewSelection({ kind: "component", id: "elsewhere" })).model
				.panel,
		).toBeNull()
		return expect(
			run(
				Effect.gen(function* () {
					// Opened from the page, its row scrolls into view as it mounts.
					const s = yield* drawn(picked.model, { ...MONITORS, ...fixture })
					s.expectMount(RevealOpenComponent({}))
				}),
			),
		).resolves.toBeUndefined()
	})
})
