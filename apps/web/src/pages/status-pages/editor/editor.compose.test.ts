// Posting an incident or maintenance: write it, review it, publish or save it as a draft, as the
// Foldkit editor's scene tests drove the dialog.
import { Locator } from "effect/ui/testing"

import { Effect } from "effect"
import { describe, expect, it } from "vitest"

import { componentId, incident, incidentId } from "../model/shared/test-pages"
import { CreateEditorIncident } from "./commands-writes"
import {
	argsOf,
	countOf,
	type Cursor,
	drawn,
	entered,
	type Fixture,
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
	it("closing asks about a maintenance time typed before anything else", () => {
		const s = entered({})
			.send(Msg.ClickedNewIncident({ kind: "maintenance" }))
			.send(Msg.ChangedIncidentField({ field: "scheduledStart", value: "2026-10-03T02:00" }))
			.send(Msg.RequestedCloseCompose())
		expect(s.model).toMatchObject({ isComposeOpen: true, discardingIncident: "compose" })
	})

	it("closing with something written asks first, and keeps it when told to", () => {
		const untouched = composing().send(Msg.RequestedCloseCompose())
		expect(untouched.model.isComposeOpen).toBe(false)
		const s = reviewing().send(Msg.RequestedCloseCompose())
		expect(s.model).toMatchObject({ isComposeOpen: true, discardingIncident: "compose" })
		s.send(Msg.RequestedCloseDiscardIncident())
		expect(s.model).toMatchObject({ isComposeOpen: true, discardingIncident: null })
		expect(s.model.incidentForm.title).toBe("Slow checkout")
		// Back or a link would lose it too.
		expect(s.subscriptions).toContain("blocking:true")
		s.send(Msg.RequestedCloseCompose()).send(Msg.ClickedConfirmDiscardIncident())
		expect(s.model).toMatchObject({ isComposeOpen: false, discardingIncident: null })
		expect(s.subscriptions).toContain("blocking:false")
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
})
