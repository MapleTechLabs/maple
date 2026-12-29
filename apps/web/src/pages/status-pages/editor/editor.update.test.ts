// Posting an update on an open incident: the next status, resolving with an end time, review and
// post, as the Foldkit editor's scene tests drove the dialog.
import { Locator } from "effect/ui/testing"

import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { incident, incidentId } from "../model/shared/test-pages"
import { PostEditorIncidentUpdate } from "./commands-writes"
import { argsOf, drawn, entered, type Fixture, role, run, text, toastsOf } from "./editor-test-kit"
import { EditorMessage as Msg } from "./messages"

const { inside } = Locator

const withIncident = (fields: Parameters<typeof incident>[1] = {}): Fixture => ({
	incidents: [incident(1, fields)],
})

const updating = (isResolving: boolean, fixture: Fixture = withIncident()) =>
	entered(fixture).send(Msg.ClickedPostUpdate({ incidentId: incidentId(1), isResolving }))

const resolving = () => updating(true, withIncident({ impact: "major" })).send(Msg.SubmittedUpdateWrite())

describe("posting an update", () => {
	it("closing asks about a typed message, not about the one Resolve starts with", () => {
		const prefilled = updating(true).send(Msg.RequestedCloseUpdate())
		expect(prefilled.model.isUpdateOpen).toBe(false)
		const typed = updating(false)
			.send(Msg.ChangedUpdateField({ field: "body", value: "A fix is rolling out." }))
			.send(Msg.RequestedCloseUpdate())
		expect(typed.model).toMatchObject({ isUpdateOpen: true, discardingIncident: "update" })
		typed.send(Msg.ClickedConfirmDiscardIncident())
		expect(typed.model).toMatchObject({ isUpdateOpen: false, discardingIncident: null })
		// The closing message typed by hand is still typed, and so is an end time.
		const byHand = updating(false)
			.send(Msg.ChangedUpdateField({ field: "body", value: "This incident has been resolved." }))
			.send(Msg.RequestedCloseUpdate())
		expect(byHand.model.discardingIncident).toBe("update")
		const ended = updating(true).send(
			Msg.ChangedUpdateField({ field: "endedAt", value: "2026-10-01T11:45" }),
		)
		expect(ended.subscriptions).toContain("blocking:true")
		const restated = updating(true).send(Msg.ChangedUpdateField({ field: "status", value: "monitoring" }))
		expect(restated.subscriptions).toContain("blocking:true")
	})

	it("Edit details over an update is asked about on its own, and leaves the update open", () => {
		const s = updating(false)
			.send(Msg.ClickedEditIncident({ incidentId: incidentId(1) }))
			.send(Msg.ChangedIncidentEditField({ field: "title", value: "Slow checkout" }))
		expect(s.subscriptions).toContain("blocking:true")
		s.send(Msg.RequestedCloseEditIncident())
		expect(s.model.discardingIncident).toBe("edit")
		s.send(Msg.ClickedConfirmDiscardIncident())
		expect(s.model).toMatchObject({ isEditIncidentOpen: false, isUpdateOpen: true })
		expect(s.subscriptions).toContain("blocking:false")
	})

	it("resolving reviews the components going back to operational, then posts the closing message", () => {
		const s = resolving()
		const model = s.model
		s.send(Msg.SubmittedUpdate())
		expect(argsOf(s, "statusPageEditor/PostUpdate")).toMatchObject({
			incidentId: incidentId(1),
			payload: { status: "resolved", body: "This incident has been resolved." },
		})
		s.resolve(
			PostEditorIncidentUpdate,
			Msg.SucceededPostUpdate({ incident: incident(1, { status: "resolved" }) }),
		)
		expect(s.model.isUpdateOpen).toBe(false)
		expect(toastsOf(s)).toContainEqual(expect.objectContaining({ title: "Incident resolved" }))
		const changes = role("region", { name: "What changes" })
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(model, withIncident({ impact: "major" }))
					scene.expect(inside(role("region", { name: "On the page" }), text("Resolved"))).toExist()
					scene
						.expect(
							inside(
								role("region", { name: "On the page" }),
								Locator.and(Locator.tag("p"), text("This incident has been resolved.")),
							),
						)
						.toExist()
					expect(scene.all(inside(changes, role("listitem"))).length).toBe(2)
					scene.expect(inside(changes, text("Page banner"))).toExist()
					scene.expect(inside(changes, text("Component 1"))).toExist()
					expect(scene.all(inside(changes, text("Partial outage"))).length).toBe(2)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("resolving can say when it ended, but not before the incident started", () => {
		const s = updating(true)
			.send(Msg.ChangedUpdateField({ field: "endedAt", value: "2026-10-01T11:45" }))
			.send(Msg.SubmittedUpdateWrite())
		expect(s.model.updateForm._tag).toBe("Writing")
		const early = s.model
		s.send(Msg.ChangedUpdateField({ field: "endedAt", value: "2026-10-01T11:58" }))
			.send(Msg.SubmittedUpdateWrite())
			.send(Msg.SubmittedUpdate())
		expect(argsOf(s, "statusPageEditor/PostUpdate")).toMatchObject({
			payload: { status: "resolved", resolved_at: "2026-10-01T11:58:00.000Z" },
		})
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(early, withIncident())
					scene.expect(text("It can't end before it started.")).toExist()
					scene.expect(role("button", { name: "Review" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})
})
