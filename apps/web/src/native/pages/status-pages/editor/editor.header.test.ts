// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The header, the tabs and the Incidents and Maintenance lists, and a draft's Publish, as the
// Foldkit editor's scene tests drove them.
import { Locator } from "@effect/ui/testing"
import { TrackColorPicker } from "@maple/views/kit/ColorPicker"
import { Effect } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { incident, incidentId, statusPage, updateId } from "../../../../page/status-pages/shared/test-pages"
import { PublishEditorPage } from "./commands-writes"
import {
	argsOf,
	type Cursor,
	drawn,
	entered,
	type Fixture,
	KEY,
	navigationsOf,
	pendingNames,
	role,
	run,
	settled,
	text,
} from "./editor-test-kit"
import { EditorMessage as Msg } from "./messages"
import { EDITOR_PUBLIC_ID } from "./fixtures"

const { inside } = Locator

const BASE_URL = "https://status-pages.maple.dev"

/** The page served at `BASE_URL`, as a deployment with a status domain has it. */
const withDomain = (fixture: Fixture = {}): Cursor => {
	const s = settled(entered(fixture))
	return s.given({ ...s.model, publicBaseUrl: BASE_URL })
}

describe("header", () => {
	it("Incidents leads with Declare incident and Maintenance with Schedule maintenance", () => {
		const declaring = entered({ tab: "incidents" }).send(Msg.ClickedNewIncident({ kind: "incident" }))
		expect(declaring.model.incidentForm.kind).toBe("incident")
		return expect(
			run(
				Effect.gen(function* () {
					const incidents = yield* drawn(entered({ tab: "incidents" }).model, { tab: "incidents" })
					incidents.expect(role("button", { name: "Declare incident" })).toExist()
					incidents.expect(role("link", { name: "Open page" })).toBeAbsent()
					const maintenance = yield* drawn(entered({ tab: "maintenance" }).model, {
						tab: "maintenance",
					})
					maintenance.expect(role("button", { name: "Schedule maintenance" })).toExist()
					maintenance.expect(text("No maintenance yet")).toExist()
					const page = yield* drawn(entered().model)
					page.expect(role("button", { name: "Declare incident" })).toBeAbsent()
					page.expect(role("link", { name: "Live page" })).toHaveAttribute("aria-current", "page")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an empty Incidents or Maintenance tab explains it, links the docs and offers one button to post", () =>
		expect(
			run(
				Effect.gen(function* () {
					for (const [tab, title, action, kind] of [
						["incidents", "No incidents yet", "Declare incident", "incident"],
						["maintenance", "No maintenance yet", "Schedule maintenance", "maintenance"],
					] as const) {
						const fixture = {
							tab,
							incidents: [
								incident(1, { kind: kind === "incident" ? "maintenance" : "incident" }),
							],
						}
						const s = yield* drawn(entered(fixture).model, fixture)
						s.expect(text(title)).toExist()
						s.expect(role("link", { name: "Read the docs" })).toHaveAttribute(
							"href",
							"https://maple.dev/docs/alerting/status-pages#incidents-and-maintenance-notices",
						)
						s.expect(role("button", { name: action })).toExist()
						s.expect(role("table")).toBeAbsent()
					}
					const listed = { tab: "incidents", incidents: [incident(1)] }
					const s = yield* drawn(entered(listed).model, listed)
					s.expect(text("No incidents yet")).toBeAbsent()
					s.expect(role("button", { name: "Declare incident" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the Incidents tab counts open incidents and lists them apart from resolved ones", () => {
		const fixture = {
			tab: "incidents",
			incidents: [
				incident(1, { title: "Elevated errors" }),
				incident(2, {
					title: "Old outage",
					status: "resolved",
					resolved_at: "2026-09-30T12:00:00.000Z",
				}),
				incident(3, { kind: "maintenance", title: "Database upgrade" }),
			],
		}
		const opened = entered(fixture).send(Msg.ClickedIncident({ incidentId: incidentId(1) }))
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(fixture).model, fixture)
					s.expect(role("link", { name: /^Incidents\s*1$/u })).toHaveAttribute(
						"aria-current",
						"page",
					)
					s.expect(inside(role("table", { name: "Active" }), text("Elevated errors"))).toExist()
					s.expect(inside(role("table", { name: "Resolved" }), text("Old outage"))).toExist()
					s.expect(text("Database upgrade")).toBeAbsent()
					s.click(role("button", { name: "Elevated errors" }))
					const sheet = yield* drawn(opened.model, fixture)
					sheet.expect(role("dialog", { name: "Elevated errors" })).toExist()
					sheet.expect(role("button", { name: "Post update" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the Maintenance tab lists what is in progress, how each ends, and completes one over time", () => {
		const fixture = {
			tab: "maintenance",
			incidents: [
				incident(1, {
					kind: "maintenance",
					title: "Index rebuild",
					status: "in_progress",
					impact: "none",
					auto_complete: false,
					scheduled_start: "2026-10-01T08:00:00.000Z",
					scheduled_end: "2026-10-01T10:00:00.000Z",
				}),
				incident(2, {
					kind: "maintenance",
					title: "Database upgrade",
					status: "scheduled",
					impact: "none",
					scheduled_start: "2026-10-03T02:00:00.000Z",
					scheduled_end: "2026-10-03T03:00:00.000Z",
				}),
			],
		}
		const reopened = {
			tab: "maintenance",
			incidents: [
				incident(3, {
					kind: "maintenance",
					title: "Reopened upgrade",
					status: "completed",
					impact: "none",
					resolved_at: "2026-10-01T11:00:00.000Z",
					updates: [
						{
							id: updateId(3),
							status: "completed",
							body: "Done.",
							source: "dashboard",
							created_at: "2026-10-01T11:00:00.000Z",
						},
						{
							id: updateId(2),
							status: "in_progress",
							body: "Back on it.",
							source: "dashboard",
							created_at: "2026-10-01T10:30:00.000Z",
						},
						{
							id: updateId(1),
							status: "completed",
							body: "The scheduled maintenance is complete.",
							source: "auto",
							created_at: "2026-10-01T10:00:00.000Z",
						},
					],
				}),
			],
		}
		const completing = entered(fixture).send(
			Msg.ClickedPostUpdate({ incidentId: incidentId(1), isResolving: true }),
		)
		expect(completing.model.isUpdateOpen).toBe(true)
		expect(completing.model.updateForm).toMatchObject({ form: { status: "completed" } })
		const inProgress = role("table", { name: "In progress" })
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered(fixture).model, fixture)
					s.expect(inside(inProgress, text("Index rebuild"))).toExist()
					s.expect(inside(inProgress, text("You complete it"))).toExist()
					s.expect(inside(inProgress, text("2h over"))).toExist()
					s.expect(inside(inProgress, role("button", { name: "Complete" }))).toExist()
					s.expect(inside(role("table", { name: "Upcoming" }), text("Database upgrade"))).toExist()
					s.expect(inside(role("table", { name: "Upcoming" }), text("Auto-complete"))).toExist()
					const done = yield* drawn(entered(reopened).model, reopened)
					done.expect(inside(role("table", { name: "Completed" }), text("Manually"))).toExist()
					// Without the post grant the overrun still shows, with Complete locked.
					const locked = { ...fixture, grants: [] }
					const without = yield* drawn(entered(locked).model, locked)
					without.expect(inside(inProgress, text("2h over"))).toExist()
					without.expect(inside(inProgress, role("button", { name: "Complete" }))).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("closing the incident's sheet closes the incident", () => {
		const s = entered({ tab: "incidents", incidents: [incident(1)] }).send(
			Msg.ClickedIncident({ incidentId: incidentId(1) }),
		)
		expect(s.model.panel).toEqual({ _tag: "Incident", incidentId: incidentId(1) })
		s.send(Msg.RequestedCloseSheet())
		expect(s.model.panel).toBeNull()
	})

	it("old Appearance and JSON links open those Settings sections", () => {
		// The JSON link reads the config, which only Advanced reads.
		expect(AsyncResult.isSuccess(entered({ tab: "json" }).queries.config)).toBe(true)
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(entered({ tab: "appearance" }).model, { tab: "appearance" })
					// In Auto only the accent has a picker.
					s.expectMount(TrackColorPicker({ triggerId: "status-page-theme-accent-picker-trigger" }))
					s.expect(role("link", { name: "Settings" })).toHaveAttribute("aria-current", "page")
					s.expect(role("link", { name: "Appearance" })).toHaveAttribute("aria-current", "page")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the header has no open button: the menu opens the public page or the dev preview", () => {
		const published = withDomain()
		published.send(Msg.PickedPageMenuItem({ value: "open-public" }))
		expect(argsOf(published, "statusPageEditor/OpenPublicPage")).toEqual({
			url: `${BASE_URL}/s/${KEY}/acme-status`,
		})
		const internal = withDomain({ page: statusPage({ visibility: "internal" }) }).send(
			Msg.PickedPageMenuItem({ value: "open-public" }),
		)
		expect(pendingNames(internal)).not.toContain("statusPageEditor/OpenPublicPage")
		const draft = withDomain({ page: statusPage({ draft: true, published_at: null }) }).send(
			Msg.PickedPageMenuItem({ value: "open-public" }),
		)
		expect(pendingNames(draft)).not.toContain("statusPageEditor/OpenPublicPage")
		for (const fixture of [
			{},
			{ page: statusPage({ visibility: "internal" }) },
			{ page: statusPage({ draft: true }) },
		]) {
			const s = withDomain(fixture).send(Msg.PickedPageMenuItem({ value: "open-preview" }))
			expect(navigationsOf(s)).toContainEqual({
				url: `/status-pages/${EDITOR_PUBLIC_ID}/view`,
				isReplace: false,
			})
		}
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(published.model)
					s.expect(role("link", { name: "Open page" })).toBeAbsent()
					s.expect(role("link", { name: "Open public page" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("drafts", () => {
	it("a draft page says it is not public and offers Publish, which goes to the live screen", () => {
		const fixture = { page: statusPage({ draft: true, published_at: null }) }
		const s = entered(fixture)
		const model = s.model
		s.send(Msg.ClickedPublish())
		expect(pendingNames(s)).toContain("statusPageEditor/Publish")
		s.resolve(
			PublishEditorPage,
			Msg.SucceededPublish({
				result: {
					id: statusPage().id,
					object: "status_page.publish_result",
					outcome: "published",
					revision: 4,
				},
			}),
		)
		expect(navigationsOf(s)).toContainEqual(
			expect.objectContaining({ url: `/status-pages/${EDITOR_PUBLIC_ID}?view=live` }),
		)
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(model, fixture)
					scene.expect(text("Draft, not public")).toExist()
					scene.expect(text("Draft. Nothing is public until you publish.")).toExist()
					scene.expect(text("This page is a draft")).toExist()
					scene.expect(role("button", { name: "Publish page" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
