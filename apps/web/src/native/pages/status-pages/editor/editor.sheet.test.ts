// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The side sheet, the previews and the reads they wait on, and an analyst's view of incidents, as
// the Foldkit editor's scene tests (`editor.scene.test.ts`, `analyst.scene.test.ts`) drove them.
import { Locator } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { TrackColorPicker } from "@maple/views/kit/ColorPicker"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	component,
	componentId,
	incident,
	incidentId,
	statusPage,
	statusPageConfig,
} from "../../../../page/status-pages/shared/test-pages"
import { DeleteEditorIncident } from "./commands-writes"
import { drawn, entered, type Fixture, propsOf, role, run, text } from "./editor-test-kit"
import { type Focused, popupOwnsEscape } from "./EditorPage"
import { EditorMessage as Msg } from "./messages"
import { maintenanceDurationMs } from "./view-incidents"

const { inside } = Locator
const APPEARANCE = { tab: "settings", section: "appearance" } as const
const ACCENT_PICKER = "status-page-theme-accent-picker-trigger"
const MONITORS = { tab: "settings", section: "monitors" } as const
const ADVANCED = { tab: "settings", section: "advanced" } as const
const BASIC = { tab: "settings", section: "basic" } as const

const opened = (fixture: Fixture) => entered(fixture).send(Msg.ClickedIncident({ incidentId: incidentId(1) }))

describe("the sheet, the previews and the reads they wait on", () => {
	it("a closing sheet keeps showing its incident until it has animated out", () => {
		const s = opened({ tab: "incidents", incidents: [incident(1, { title: "Elevated errors" })] }).send(
			Msg.RequestedCloseSheet(),
		)
		expect(s.model.panel).toBeNull()
		expect(s.model.sheetPanel).toEqual({ _tag: "Incident", incidentId: incidentId(1) })
	})

	it("a created incident shows in its sheet at once, before the read lands", () => {
		const s = entered({ tab: "incidents" })
			.send(Msg.ClickedNewIncident({ kind: "incident" }))
			.send(Msg.SucceededCreateIncident({ incident: incident(2, { title: "Slow checkout" }) }))
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(s.model, { tab: "incidents" })
					scene.expect(role("dialog", { name: "Slow checkout" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an incident missing from a failed read says so in its sheet, with a retry", () => {
		const fixture = { tab: "incidents", incidents: [incident(1)] }
		const model = opened(fixture).model
		return expect(
			run(
				Effect.gen(function* () {
					const failed = yield* drawn(model, { ...fixture, incidentsFail: true })
					failed.expect(text("Couldn't load the incident")).toExist()
					const reading = yield* drawn(model, { ...fixture, incidentsPending: true })
					reading.expect(text("Couldn't load the incident")).toBeAbsent()
					reading
						.expect(
							inside(role("dialog", { name: "Incident" }), Locator.attr("aria-busy", "true")),
						)
						.toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the page preview waits for the statuses' reads, and says so when they fail", () =>
		expect(
			run(
				Effect.gen(function* () {
					const waiting = yield* drawn(entered(APPEARANCE).model, {
						...APPEARANCE,
						componentsPending: true,
					})
					waiting.expectMount(TrackColorPicker({ triggerId: ACCENT_PICKER }))
					waiting
						.expect(Locator.attr("frame-title", "Acme Status with these settings"))
						.toBeAbsent()
					waiting.expect(role("region", { name: "Page preview" })).toExist()
					const failed = { ...APPEARANCE, monitorsFail: true }
					const s = yield* drawn(entered(failed).model, failed)
					s.expectMount(TrackColorPicker({ triggerId: ACCENT_PICKER }))
					s.expect(Locator.attr("frame-title", "Acme Status with these settings")).toBeAbsent()
					s.expect(text("No preview: the page's components didn't load.")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("opening a component after a JSON apply renamed an untouched one opens it without asking", () => {
		const fixture = { ...MONITORS, components: [component(1, { name: "API" }), component(2)] }
		const s = entered(fixture).send(Msg.ClickedComponent({ componentId: componentId(1) }))
		s.props(propsOf(ADVANCED))
			.loaded("config", statusPageConfig(statusPage(), fixture.components))
			.send(Msg.ReadLocation({ tab: "settings", section: "advanced" }))
		// The apply's read lands the rename made in the JSON.
		s.loaded("components", [component(1, { name: "Payments" }), component(2)])
		s.props(propsOf(MONITORS)).send(Msg.ReadLocation({ tab: "settings", section: "monitors" }))
		s.send(Msg.ClickedComponent({ componentId: componentId(2) }))
		expect(s.model.isDiscardOpen).toBe(false)
		expect(s.model.panel).toEqual({ _tag: "Component", componentId: componentId(2) })
	})

	it("Escape closes an expanded component row, but an open popup trigger or list keeps it", () => {
		const focused = (attributes: Readonly<Record<string, string>>, inList = false): Focused => ({
			getAttribute: (name) => attributes[name] ?? null,
			isInside: () => inList,
		})
		expect(popupOwnsEscape(focused({ "aria-expanded": "true" }))).toBe(false)
		expect(popupOwnsEscape(focused({ "aria-expanded": "true", "aria-haspopup": "listbox" }))).toBe(true)
		expect(popupOwnsEscape(focused({ "aria-expanded": "false", "aria-haspopup": "menu" }))).toBe(false)
		expect(popupOwnsEscape(focused({}, true))).toBe(true)
	})

	it("a deleted incident's closing sheet keeps showing it after the read drops it", () => {
		const s = opened({ tab: "incidents", incidents: [incident(1)] })
			.send(Msg.ClickedDeleteIncident({ incidentId: incidentId(1) }))
			.send(Msg.ClickedConfirmDeleteIncident())
			.resolve(DeleteEditorIncident, Msg.SucceededDeleteIncident({ incidentId: incidentId(1) }))
		s.loaded("incidents", [])
		expect(s.model.panel).toBeNull()
		expect(s.model.sheetIncident?.id).toBe(incidentId(1))
	})

	it("completed maintenance lasts from its first In progress update to completion, else its window", () => {
		const done = incident(1, {
			kind: "maintenance",
			status: "completed",
			scheduled_start: "2026-10-01T02:00:00.000Z",
			scheduled_end: "2026-10-01T03:00:00.000Z",
			started_at: "2026-10-01T02:00:00.000Z",
			resolved_at: "2026-10-01T02:24:00.000Z",
			updates: Arr.map(incident(1).updates, (update) => ({
				...update,
				status: "in_progress" as const,
				created_at: "2026-10-01T02:05:00.000Z",
			})),
		})
		expect(maintenanceDurationMs(done)).toBe(19 * 60_000)
		expect(maintenanceDurationMs({ ...done, updates: [] })).toBe(60 * 60_000)
	})

	it("a failed custom domain read can be retried, and Who can view does not offer Internal until it is known", () => {
		const failed = { ...BASIC, customDomainFail: true }
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(BASIC).model, failed)
					s.expect(text("Couldn't load the custom domain")).toExist()
					s.expect(role("button", { name: "Try again" })).toExist()
					s.expect(role("radio", { name: "Internal" })).toBeDisabled()
					s.expect(text("Couldn't check for a custom domain. Try again above.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

// An analyst reads a status page and its incidents; posting, updating, editing and deleting an
// incident or maintenance need `status_page_incidents:post`.
const MEMBER = Policy.grantsOf(["org:member"])
const ANALYST = Policy.grantsOf(["org:analyst"])
const POST_DENIAL = Policy.denialFor("status_page_incidents:post").message
const DRAFT = incident(1, { published: false })
const MAINTENANCE = incident(2, { kind: "maintenance", title: "Database upgrade" })

const shownTo = (grants: ReadonlyArray<Policy.Permission>, row: ReturnType<typeof incident>) => {
	const fixture = { tab: "incidents", grants, components: [component(1), component(2)], incidents: [row] }
	return drawn(entered(fixture).send(Msg.ClickedIncident({ incidentId: row.id })).model, fixture)
}

describe("status page editor, analyst", () => {
	it("Declare incident is offered to a member and locked for an analyst", () =>
		expect(
			run(
				Effect.gen(function* () {
					const analyst = { tab: "incidents", grants: ANALYST }
					const s = yield* drawn(entered(analyst).model, analyst)
					s.expect(text("No incidents yet")).toExist()
					s.expect(role("button", { name: "Declare incident" })).toBeDisabled()
					s.expect(role("group", { name: POST_DENIAL })).toExist()
					const member = { tab: "incidents", grants: MEMBER }
					const m = yield* drawn(entered(member).model, member)
					m.expect(role("button", { name: "Declare incident" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())

	it("an analyst reads an open incident's updates and sees its actions locked", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shownTo(ANALYST, DRAFT)
					s.expect(text("Draft, not public")).toExist()
					s.expect(role("region", { name: "Updates" })).toExist()
					for (const name of [
						"Publish",
						"Post update",
						"Resolve",
						"Edit details",
						"Delete incident",
					])
						s.expect(role("button", { name })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())

	it("a member publishes, updates, resolves, edits and deletes an incident", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shownTo(MEMBER, DRAFT)
					for (const name of [
						"Publish",
						"Post update",
						"Resolve",
						"Edit details",
						"Delete incident",
					])
						s.expect(role("button", { name })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())

	it("a maintenance notice is the same: a member completes or deletes it, an analyst reads it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const analyst = yield* shownTo(ANALYST, MAINTENANCE)
					analyst.expect(role("button", { name: "Complete" })).toBeDisabled()
					analyst.expect(role("button", { name: "Delete maintenance" })).toBeDisabled()
					const member = yield* shownTo(MEMBER, MAINTENANCE)
					member.expect(role("button", { name: "Complete" })).toBeDisabled(false)
					member.expect(role("button", { name: "Delete maintenance" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined())
})
