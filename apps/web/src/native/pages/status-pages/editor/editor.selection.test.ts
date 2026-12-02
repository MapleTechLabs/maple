// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Groups, clicks in the page previews and tab switches, as the Foldkit editor's scene tests drove them.
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	component,
	componentId,
	incident,
	incidentId,
	statusPage,
} from "../../../../page/status-pages/shared/test-pages"
import { statusPageHref } from "../api"
import { selectionOf } from "../preview-model"
import { groupGripId } from "./components"
import {
	acknowledgeNavigations,
	argsOf,
	type Cursor,
	drawn,
	entered,
	type Fixture,
	KEY,
	navigationsOf,
	pendingNames,
	propsOf,
	role,
	run,
	text,
} from "./editor-test-kit"
import { EditorMessage as Msg } from "./messages"
import { canvasDocument } from "./view-canvas"
import { RevealOpenComponent } from "./view-monitors"

const MONITORS = { tab: "settings", section: "monitors" } as const

const ctxOf = (s: Cursor, fixture: Fixture = {}) => ({
	model: s.model,
	props: propsOf(fixture),
	queries: s.queries,
})

/** The newest navigation's URL. */
const navigatedTo = (s: Cursor) =>
	Option.getOrUndefined(Option.map(Arr.last(navigationsOf(s)), (args) => args))

/** The address moved to `fixture`'s tab and section, as the root hands it over. */
const moved = (s: Cursor, fixture: Fixture) =>
	acknowledgeNavigations(s)
		.props(propsOf(fixture))
		.send(Msg.ReadLocation({ tab: fixture.tab ?? "page", section: fixture.section ?? "basic" }))

const selected = (n: number, fixture: Fixture = {}) =>
	entered({ ...MONITORS, ...fixture }).send(Msg.ClickedComponent({ componentId: componentId(n) }))

/** The `srcdoc` of the preview frame titled `title`; "" without one. */
const srcdocOf = (s: Effect.Success<ReturnType<typeof drawn>>, title: string): string =>
	Arr.head(s.all(Locator.attr("frame-title", title))).pipe(
		Option.flatMap((node) => Option.fromNullishOr(node.attrs?.srcdoc)),
		Option.getOrElse(() => ""),
	)

describe("components under Settings > Monitors: groups", () => {
	it("a drop moves a component within its group and leaves every other where it was", () => {
		const rows = [
			component(1),
			component(2, { group: "Core" }),
			component(3),
			component(4, { group: "Core" }),
		]
		const s = entered({ ...MONITORS, components: rows })
			.send(Msg.DroppedComponent({ componentId: componentId(3), index: 0 }))
			.send(Msg.ClickedSaveMonitors())
		expect(argsOf(s, "statusPageEditor/Reorder")).toMatchObject({
			componentIds: [componentId(3), componentId(2), componentId(1), componentId(4)],
		})
	})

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

	it("the page preview follows the open component as typed, with no preview of its own", () => {
		const fixture = { components: [component(1, { group: "Core" }), component(2, { group: "Core" })] }
		const editing = selected(2, fixture).send(
			Msg.ChangedComponentField({ field: "name", value: "Payments" }),
		)
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(editing.model, { ...MONITORS, ...fixture })
					s.expect(Locator.attr("frame-title", "Component 2 as visitors see it")).toBeAbsent()
					const page = srcdocOf(s, "Acme Status with these settings")
					expect(page).toContain("Payments")
					expect(page).toContain("Core")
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

	it("a click in a Settings preview opens the component under Monitors, in place when already there, and the incident under its tab", () => {
		const picked = entered({ tab: "settings", section: "appearance" }).send(
			Msg.ReceivedPreviewSelection({ kind: "component", id: componentId(2) }),
		)
		expect(picked.model.panel).toEqual({ _tag: "Component", componentId: componentId(2) })
		expect(navigatedTo(picked)).toMatchObject({
			url: statusPageHref(statusPage().id, "settings", "monitors"),
		})
		const inPlace = entered(MONITORS).send(
			Msg.ReceivedPreviewSelection({ kind: "component", id: componentId(2) }),
		)
		expect(inPlace.model.panel).toEqual({ _tag: "Component", componentId: componentId(2) })
		expect(navigationsOf(inPlace)).toEqual([])
		const incidentPicked = entered({ ...MONITORS, incidents: [incident(1)] }).send(
			Msg.ReceivedPreviewSelection({ kind: "incident", id: incidentId(1) }),
		)
		expect(navigatedTo(incidentPicked)).toMatchObject({
			url: statusPageHref(statusPage().id, "incidents"),
		})
	})

	it("a click on the header or footer opens the section that edits it, then reveals the field", () => {
		const clicked = entered().send(Msg.ReceivedPreviewSelection({ kind: "field", id: "supportUrl" }))
		expect(navigatedTo(clicked)).toMatchObject({
			url: statusPageHref(statusPage().id, "settings", "appearance"),
		})
		moved(clicked, { tab: "settings", section: "appearance" })
		expect(argsOf(clicked, "statusPageEditor/RevealField")).toEqual({ id: "status-page-support" })
		expect(clicked.model.revealFieldId).toBeNull()
		const inPlace = entered({ tab: "settings", section: "appearance" }).send(
			Msg.ReceivedPreviewSelection({ kind: "field", id: "showPoweredBy" }),
		)
		expect(navigationsOf(inPlace)).toEqual([])
		expect(argsOf(inPlace, "statusPageEditor/RevealField")).toEqual({ id: "status-page-powered-by" })
		expect(
			navigatedTo(entered().send(Msg.ReceivedPreviewSelection({ kind: "field", id: "name" }))),
		).toMatchObject({ url: statusPageHref(statusPage().id, "settings", "basic") })
		expect(
			navigationsOf(entered().send(Msg.ReceivedPreviewSelection({ kind: "field", id: "slug" }))),
		).toEqual([])
	})

	it("a click on a group name opens its first component under Monitors", () => {
		const picked = entered().send(Msg.ReceivedPreviewSelection({ kind: "group", id: componentId(2) }))
		expect(picked.model.panel).toEqual({ _tag: "Component", componentId: componentId(2) })
		expect(navigatedTo(picked)).toMatchObject({
			url: statusPageHref(statusPage().id, "settings", "monitors"),
		})
	})

	it("switching to a tab that does not show the open component closes it, keeping unsaved edits for Monitors", () => {
		expect(moved(selected(1), {}).model.panel).toBeNull()
		const left = moved(
			selected(1).send(Msg.ChangedComponentField({ field: "name", value: "Payments" })),
			{},
		)
		expect(left.model.panel).toBeNull()
		expect(pendingNames(left)).not.toContain("statusPageEditor/SaveComponent")
		// The live page shows the component as saved while its edits wait.
		expect(canvasDocument(ctxOf(left), statusPage())).not.toContain("Payments")
		moved(left, MONITORS)
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(left.model, MONITORS)
					s.expect(role("button", { name: /^Component 1/u })).toHaveAttribute(
						"aria-expanded",
						"true",
					)
					s.expect(role("textbox", { name: "Shown as" })).toHaveValue("Payments")
					s.expect(text("Unsaved changes")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a preview message that is not exactly a selection is ignored", () => {
		expect(selectionOf({ type: "select", kind: "component", id: componentId(1) })).toEqual(
			Option.some({ kind: "component", id: componentId(1) }),
		)
		expect(selectionOf({ type: "navigate", kind: "component", id: componentId(1) })).toEqual(
			Option.none(),
		)
		expect(selectionOf({ type: "select", kind: "page", id: componentId(1) })).toEqual(Option.none())
		expect(selectionOf({ type: "select", kind: "component", id: "<script>" })).toEqual(Option.none())
		expect(selectionOf("select")).toEqual(Option.none())
	})

	it("the live page is a sandboxed frame whose components and incidents can be clicked", () => {
		const fixture = { incidents: [incident(1)] }
		const s = entered(fixture)
		const document = canvasDocument(ctxOf(s, fixture), statusPage())
		expect(document).toContain(`data-incident-id="${incidentId(1)}"`)
		expect(document).toContain(`data-component-id="${componentId(1)}"`)
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(s.model, fixture)
					scene
						.expect(Locator.tag("maple-preview-frame"))
						.toHaveAttribute("sandbox", "allow-scripts")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the preview's subscribe dialog carries the Slack command for the page's public address", () => {
		const s = selected(2)
		const withDomain = {
			...ctxOf(s),
			model: { ...s.model, publicBaseUrl: "https://status-pr-7.maple.dev" },
		}
		expect(canvasDocument(withDomain, statusPage())).toContain(
			`value="/feed subscribe https://status-pr-7.maple.dev/s/${KEY}/acme-status/feed.rss"`,
		)
		// Slack fetches the feed itself: without a status domain there is no address to give it.
		expect(
			canvasDocument(
				{ ...withDomain, model: { ...withDomain.model, publicBaseUrl: "" } },
				statusPage(),
			),
		).not.toContain("/feed subscribe")
	})
})
