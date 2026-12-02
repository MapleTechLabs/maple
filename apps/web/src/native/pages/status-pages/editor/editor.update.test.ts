// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Posting an update on an open incident: the next status, resolving with an end time, review and
// post, as the Foldkit editor's scene tests drove the dialog.
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { incident, incidentId } from "../../../../page/status-pages/shared/test-pages"
import { PostEditorIncidentUpdate } from "./commands-writes"
import {
	argsOf,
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

const withIncident = (fields: Parameters<typeof incident>[1] = {}): Fixture => ({
	incidents: [incident(1, fields)],
})

const updating = (isResolving: boolean, fixture: Fixture = withIncident()) =>
	entered(fixture).send(Msg.ClickedPostUpdate({ incidentId: incidentId(1), isResolving }))

const resolving = () => updating(true, withIncident({ impact: "major" })).send(Msg.SubmittedUpdateWrite())

describe("posting an update", () => {
	it("an open incident carries its actions, and a draft can be published", () => {
		const fixture = {
			incidents: [
				incident(1, { published: false }),
				incident(2, { status: "resolved", title: "Old outage" }),
			],
		}
		const s = entered(fixture).send(Msg.ClickedIncident({ incidentId: incidentId(1) }))
		const model = s.model
		s.send(Msg.ClickedPublishIncident({ incidentId: incidentId(1) }))
		expect(argsOf(s, "statusPageEditor/PublishIncident")).toEqual({ incidentId: incidentId(1) })
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(model, fixture)
					scene.expect(text("Draft, not public")).toExist()
					scene.expect(role("button", { name: "Publish" })).toExist()
					scene.expect(role("button", { name: "Resolve" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Post update opens a dialog with the status one step along, and Review needs a message", () => {
		const fixture = withIncident({ status: "identified" })
		const opened = updating(false, fixture)
		expect(opened.model.isUpdateOpen).toBe(true)
		expect(opened.model.updateForm).toMatchObject({ _tag: "Writing", form: { status: "monitoring" } })
		const model = opened.model
		expect(opened.send(Msg.SubmittedUpdateWrite()).model.updateForm._tag).toBe("Writing")
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(model, fixture)
					s.expect(role("dialog", { name: "Post update" })).toExist()
					// The last update reads as the page renders it.
					s.expect(
						inside(
							role("dialog", { name: "Post update" }),
							Locator.and(Locator.tag("p"), text("We are looking into elevated error rates.")),
						),
					).toExist()
					s.expect(role("button", { name: "Monitoring" })).toHaveAttribute("aria-pressed", "true")
					s.expect(role("button", { name: "Review" })).toBeDisabled()
					s.type(role("textbox", { name: "Message" }), "A fix is rolling out.")
					s.expect(role("button", { name: "Review" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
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

	it("a typed time re-reads the clock, so it is checked against the time it was typed", () => {
		const s = updating(true)
		s.send(Msg.ChangedUpdateField({ field: "endedAt", value: "2026-10-01T11:58" }))
		expect(pendingNames(s)).toContain("statusPageEditor/ReadClock")
	})

	it("resolving can say when it ended, but not in the future", () => {
		const s = updating(true)
			.send(Msg.ChangedUpdateField({ field: "endedAt", value: "2026-10-01T12:30" }))
			.send(Msg.SubmittedUpdateWrite())
		expect(s.model.updateForm._tag).toBe("Writing")
		const late = s.model
		// A clock read after the typed minute lets it through.
		s.send(Msg.ReadClock({ nowMs: Date.UTC(2026, 9, 1, 12, 31) })).send(Msg.SubmittedUpdateWrite())
		expect(s.model.updateForm._tag).toBe("Reviewing")
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(late, withIncident())
					scene.expect(text("It can't end in the future.")).toExist()
					scene.expect(role("button", { name: "Review" })).toBeDisabled()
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

	it("an update that does not close the incident has no end time to set", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(updating(false).model, withIncident())
					s.expect(role("textbox", { name: "Ended" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("Back keeps the message, and a failed post stays on the review with the reason", () => {
		const s = resolving().send(Msg.ClickedUpdateBack())
		expect(s.model.updateForm).toMatchObject({
			_tag: "Writing",
			form: { status: "resolved", body: "This incident has been resolved." },
		})
		s.send(Msg.SubmittedUpdateWrite())
			.send(Msg.SubmittedUpdate())
			.resolve(
				PostEditorIncidentUpdate,
				Msg.FailedPostUpdate({ failure: toLoadFailure(new Error("unreachable")) }),
			)
		expect(s.model.isUpdateOpen).toBe(true)
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(s.model, withIncident({ impact: "major" }))
					scene.expect(text("Couldn't post the update")).toExist()
					scene.expect(role("button", { name: "Publish update" })).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Change title, impact, times or components opens Edit details over the update, which keeps its message", () => {
		const fixture = withIncident({ title: "Elevated errors" })
		const s = updating(false, fixture).send(
			Msg.ChangedUpdateField({ field: "body", value: "Still looking." }),
		)
		const typed = s.model
		s.send(Msg.ClickedEditIncident({ incidentId: incidentId(1) }))
		expect(s.model.isEditIncidentOpen).toBe(true)
		expect(s.model.isUpdateOpen).toBe(true)
		expect(s.model.updateForm).toMatchObject({ _tag: "Writing", form: { body: "Still looking." } })
		return expect(
			run(
				Effect.gen(function* () {
					const before = yield* drawn(typed, fixture)
					before.click(role("button", { name: "Change title, impact, times or components" }))
					before.expect(role("dialog", { name: "Edit details" })).toExist()
					const editing = yield* drawn(s.model, fixture)
					// Post update stays open under it (inert while Edit details is on top).
					editing.expect(text("Post update")).toExist()
					editing.expect(role("dialog", { name: "Edit details" })).toExist()
					editing.expect(role("textbox", { name: "Title" })).toHaveValue("Elevated errors")
				}),
			),
		).resolves.toBeUndefined()
	})
})
