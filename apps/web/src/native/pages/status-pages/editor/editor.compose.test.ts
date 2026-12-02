// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Posting an incident or maintenance: write it, review it, publish or save it as a draft, as the
// Foldkit editor's scene tests drove the dialog.
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { downMonitor } from "../../../../page/kit/uptime/test-monitors"
import { component, componentId, incident, incidentId } from "../../../../page/status-pages/shared/test-pages"
import { CreateEditorIncident } from "./commands-writes"
import {
	argsOf,
	countOf,
	type Cursor,
	drawn,
	entered,
	type Fixture,
	pendingNames,
	role,
	run,
	text,
	toastsOf,
} from "./editor-test-kit"
import { EditorMessage as Msg } from "./messages"

const { inside } = Locator

const composing = (fixture: Fixture = {}) =>
	entered(fixture).send(Msg.ClickedNewIncident({ kind: "incident" }))

const reviewing = () =>
	composing()
		.send(Msg.ChangedIncidentField({ field: "title", value: "Slow checkout" }))
		.send(Msg.ChangedIncidentField({ field: "impact", value: "critical" }))
		.send(Msg.ToggledIncidentComponent({ componentId: componentId(2) }))
		.send(Msg.ChangedIncidentField({ field: "body", value: "**Checkout** is slow." }))
		.send(Msg.SubmittedIncidentWrite())

const maintenance = (fixture: Fixture, start: string, end: string, body = "Brief read-only periods.") =>
	entered(fixture)
		.send(Msg.ClickedNewIncident({ kind: "maintenance" }))
		.send(Msg.ChangedIncidentField({ field: "title", value: "Database upgrade" }))
		.send(Msg.ChangedIncidentField({ field: "body", value: body }))
		.send(Msg.ChangedIncidentField({ field: "scheduledStart", value: start }))
		.send(Msg.ChangedIncidentField({ field: "scheduledEnd", value: end }))

const created = (s: Cursor) => argsOf(s, "statusPageEditor/CreateIncident")

describe("posting an incident", () => {
	it("switching between incident and maintenance keeps what was typed", () => {
		const s = composing()
			.send(Msg.ChangedIncidentField({ field: "title", value: "Database upgrade" }))
			.send(Msg.ChangedIncidentField({ field: "body", value: "Planned work." }))
		const componentIds = s.model.incidentForm.componentIds
		s.send(Msg.ChangedIncidentKind({ kind: "maintenance" }))
		expect(s.model.incidentForm).toMatchObject({
			kind: "maintenance",
			title: "Database upgrade",
			body: "Planned work.",
			status: "scheduled",
			impact: "none",
			componentIds,
		})
	})

	it("Post incident opens a dialog on its write step, with the affected components picked", () => {
		const fixture = { components: [component(1), component(2, { monitor_id: downMonitor().id })] }
		const opened = composing(fixture)
		expect(opened.model.isComposeOpen).toBe(true)
		expect(opened.model.incidentForm.impact).toBe("critical")
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(opened.model, fixture)
					s.expect(role("dialog", { name: "Post incident" })).toExist()
					// The trail marks Write as the step, not Review.
					s.expect(Locator.attr("aria-current", "step")).toHaveText(/Write/u)
					s.expect(role("textbox", { name: "Title" })).toExist()
					s.expect(role("checkbox", { name: "Component 2" })).toBeChecked()
					s.expect(role("checkbox", { name: "Component 1" })).toBeChecked(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Review waits for a title and a message, and names what is missing", () => {
		const opened = composing()
		const model = opened.model
		expect(opened.send(Msg.SubmittedIncidentWrite()).model.composeStep).toBe("write")
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(model)
					s.expect(text("Add a title.")).toExist()
					s.expect(role("button", { name: "Review" })).toBeDisabled()
					s.type(role("textbox", { name: "Title" }), "Elevated API errors")
					s.expect(text("Write the first update.")).toExist()
					s.type(role("textbox", { name: "Message" }), "Looking into it.")
					s.expect(text("Nothing is public until you confirm on the next step.")).toExist()
					s.expect(role("button", { name: "Review" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the review shows the post as the page renders it and what visitors see change", () => {
		const model = reviewing().model
		expect(model.composeStep).toBe("review")
		const onPage = role("region", { name: "On the page" })
		const changes = role("region", { name: "What changes when you publish" })
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(model)
					s.expect(role("dialog", { name: "Review before publishing" })).toExist()
					s.expect(inside(onPage, text("Slow checkout"))).toExist()
					s.expect(inside(onPage, text("Affects Component 2 · Posted just now"))).toExist()
					s.expect(inside(onPage, Locator.and(Locator.tag("strong"), text("Checkout")))).toExist()
					expect(s.all(inside(changes, role("listitem"))).length).toBe(2)
					s.expect(inside(changes, text("Page banner"))).toExist()
					s.expect(inside(changes, text("Component 2"))).toExist()
					expect(s.all(inside(changes, text("Major outage"))).length).toBe(2)
					s.expect(inside(changes, text("Component 1"))).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Publish creates the incident as reviewed, then the dialog closes on the incident's panel", () => {
		const s = reviewing().send(Msg.SubmittedIncident({ isPublished: true }))
		expect(created(s)).toMatchObject({
			payload: {
				kind: "incident",
				title: "Slow checkout",
				impact: "critical",
				status: "investigating",
				component_ids: [componentId(2)],
				body: "**Checkout** is slow.",
				published: true,
			},
		})
		s.keepPending(CreateEditorIncident).send(Msg.SubmittedIncident({ isPublished: true }))
		expect(countOf(s, "statusPageEditor/CreateIncident")).toBe(1)
		s.resolve(CreateEditorIncident, Msg.SucceededCreateIncident({ incident: incident(2) }))
		expect(s.model.isComposeOpen).toBe(false)
		expect(s.model.panel).toEqual({ _tag: "Incident", incidentId: incidentId(2) })
		expect(toastsOf(s)).toContainEqual(expect.objectContaining({ title: "Incident published" }))
		// With no incident in the list yet, the sheet still shows the new one.
		expect(s.model.sheetIncident?.id).toBe(incidentId(2))
	})

	it("Save as draft sends the same incident unpublished", () => {
		const s = reviewing().send(Msg.SubmittedIncident({ isPublished: false }))
		expect(created(s)).toMatchObject({ payload: { title: "Slow checkout", published: false } })
	})

	it("Back returns to the write step with everything as typed", () => {
		const back = reviewing().send(Msg.ClickedIncidentBack())
		expect(back.model.composeStep).toBe("write")
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(back.model)
					s.expect(role("textbox", { name: "Title" })).toHaveValue("Slow checkout")
					s.expect(role("textbox", { name: "Message" })).toHaveValue("**Checkout** is slow.")
					s.expect(role("checkbox", { name: "Component 2" })).toBeChecked()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused create stays on the review with the reason", () => {
		const s = reviewing()
			.send(Msg.SubmittedIncident({ isPublished: true }))
			.resolve(
				CreateEditorIncident,
				Msg.FailedCreateIncident({ failure: toLoadFailure(new Error("create refused")) }),
			)
		expect(s.model.isComposeOpen).toBe(true)
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(s.model)
					scene.expect(text("Couldn't open the incident")).toExist()
					scene.expect(role("button", { name: "Publish" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the dialog cannot be dismissed while the incident is being created", () => {
		const s = reviewing()
			.send(Msg.SubmittedIncident({ isPublished: true }))
			.keepPending(CreateEditorIncident)
			.send(Msg.RequestedCloseCompose())
		expect(s.model.isComposeOpen).toBe(true)
	})

	it("maintenance needs a window that ends after it starts, read in the viewer's zone", () => {
		const zoned = { timeZone: "Europe/Berlin" }
		const s = maintenance(zoned, "2026-10-30T22:00", "2026-10-30T21:00").send(
			Msg.SubmittedIncidentWrite(),
		)
		expect(s.model.composeStep).toBe("write")
		s.send(Msg.ChangedIncidentField({ field: "scheduledEnd", value: "2026-10-31T01:00" }))
			.send(Msg.SubmittedIncidentWrite())
			.send(Msg.SubmittedIncident({ isPublished: true }))
		expect(created(s)).toMatchObject({
			payload: {
				kind: "maintenance",
				status: "scheduled",
				scheduled_start: "2026-10-30T21:00:00.000Z",
				scheduled_end: "2026-10-31T00:00:00.000Z",
			},
		})
	})

	it("future maintenance is scheduled, and changes nothing on the page yet", () => {
		const model = maintenance({}, "2026-10-30T22:00", "2026-10-30T23:00")
			.send(Msg.ToggledIncidentComponent({ componentId: componentId(1) }))
			.send(Msg.SubmittedIncidentWrite()).model
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(model)
					s.expect(text("Nothing on the page changes")).toExist()
					s.expect(role("button", { name: "Schedule" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("maintenance takes its status from its window, so the dialog asks for none", () => {
		const post = (start: string, end: string) =>
			maintenance({}, start, end, "Read-only for a few minutes.")
				.send(Msg.SubmittedIncidentWrite())
				.send(Msg.SubmittedIncident({ isPublished: true }))
		// The clock reads 12:00.
		expect(created(post("2026-10-01T13:00", "2026-10-01T14:00"))).toMatchObject({
			payload: { status: "scheduled" },
		})
		expect(created(post("2026-10-01T11:00", "2026-10-01T14:00"))).toMatchObject({
			payload: { status: "in_progress" },
		})
		expect(pendingNames(post("2026-10-01T10:00", "2026-10-01T11:00"))).not.toContain(
			"statusPageEditor/CreateIncident",
		)
		return expect(
			run(
				Effect.gen(function* () {
					const written = yield* drawn(
						maintenance({}, "2026-10-01T13:00", "2026-10-01T14:00").model,
					)
					written.expect(role("combobox", { name: "Status" })).toBeAbsent()
					const over = yield* drawn(maintenance({}, "2026-10-01T10:00", "2026-10-01T11:00").model)
					over.expect(text("The maintenance must end in the future.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("maintenance can stay in progress past its window: the choice, the review and the post", () => {
		const writing = maintenance({}, "2026-10-30T22:00", "2026-10-30T23:00", "Rebuilding indexes.").send(
			Msg.ChangedIncidentField({ field: "title", value: "Index rebuild" }),
		)
		const written = writing.model
		writing
			.send(Msg.ChangedIncidentAutoComplete({ autoComplete: false }))
			.send(Msg.SubmittedIncidentWrite())
		const reviewed = writing.model
		writing.send(Msg.SubmittedIncident({ isPublished: true }))
		expect(created(writing)).toMatchObject({ payload: { auto_complete: false } })
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(written)
					s.expect(role("radio", { name: "Complete automatically" })).toBeChecked()
					s.expect(
						role("radio", { name: "Keep it in progress until someone completes it" }),
					).toBeChecked(false)
					const review = yield* drawn(reviewed)
					review
						.expect(
							text(
								"Starts Oct 30, 22:00 and ends Oct 30, 23:00 (UTC). It moves to In progress at the start on its own and stays there past the end until someone completes it.",
							),
						)
						.toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an incident can be backdated: the review says when it started and the post carries it", () => {
		const s = composing()
			.send(Msg.ChangedIncidentField({ field: "title", value: "Elevated errors" }))
			.send(Msg.ChangedIncidentField({ field: "body", value: "Looking into it." }))
			// The clock reads 12:00: a start after it is refused before Review, as the API would.
			.send(Msg.ChangedIncidentField({ field: "startedAt", value: "2026-10-01T12:30" }))
			.send(Msg.SubmittedIncidentWrite())
		expect(s.model.composeStep).toBe("write")
		const future = s.model
		s.send(Msg.ChangedIncidentField({ field: "startedAt", value: "2026-10-01T09:05" })).send(
			Msg.SubmittedIncidentWrite(),
		)
		const reviewed = s.model
		s.send(Msg.SubmittedIncident({ isPublished: true }))
		expect(created(s)).toMatchObject({ payload: { started_at: "2026-10-01T09:05:00.000Z" } })
		return expect(
			run(
				Effect.gen(function* () {
					const before = yield* drawn(future)
					before.expect(text("It can't start in the future.")).toExist()
					before.expect(role("button", { name: "Review" })).toBeDisabled()
					const after = yield* drawn(reviewed)
					after
						.expect(
							inside(
								role("region", { name: "On the page" }),
								text("Started Oct 1, 09:05 · Posted just now"),
							),
						)
						.toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the maintenance review says it starts and completes on its own", () => {
		const reviewed = maintenance({}, "2026-10-30T22:00", "2026-10-31T01:00").send(
			Msg.SubmittedIncidentWrite(),
		).model
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(reviewed)
					s.expect(
						inside(
							role("region", { name: "Schedule" }),
							text(
								"Starts Oct 30, 22:00 and ends Oct 31, 01:00 (UTC). It moves to In progress at the start and to Completed at the end on its own; subscribers see both updates.",
							),
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a first update over 20,000 characters keeps Review shut and says so", () => {
		const long = composing()
			.send(Msg.ChangedIncidentField({ field: "title", value: "Elevated errors" }))
			.send(Msg.ChangedIncidentField({ field: "body", value: Str.repeat(20_001)("x") }))
		const model = long.model
		expect(long.send(Msg.SubmittedIncidentWrite()).model.composeStep).toBe("write")
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(model)
					expect(s.all(text("Keep it under 20,000 characters (20,001 now).")).length).toBe(2)
					s.expect(role("button", { name: "Review" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the write step lists what is missing for maintenance", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						entered().send(Msg.ClickedNewIncident({ kind: "maintenance" })).model,
					)
					s.type(role("textbox", { name: "Title" }), "Database upgrade")
					s.type(role("textbox", { name: "Message" }), "Brief read-only periods.")
					s.expect(text("Set when the maintenance starts and ends.")).toExist()
					s.expect(role("button", { name: "Review" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined())
})
