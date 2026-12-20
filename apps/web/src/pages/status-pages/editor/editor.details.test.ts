// Editing an incident's details, deleting one, and an update in flight, as the Foldkit editor's
// scene tests drove them. The re-reads after a write are each write's `invalidates`.
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { componentId, incident, incidentId } from "../model/shared/test-pages"
import { DeleteEditorIncident, PostEditorIncidentUpdate, SaveEditorIncident } from "./commands-writes"
import {
	argsOf,
	countOf,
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

type Row = ReturnType<typeof incident>

const fixtureOf = (row: Row, extra: Fixture = {}): Fixture => ({ incidents: [row], ...extra })

/** The incident open in the side sheet. */
const shown = (row: Row, extra: Fixture = {}) =>
	entered(fixtureOf(row, extra)).send(Msg.ClickedIncident({ incidentId: row.id }))

const editing = (row: Row, extra: Fixture = {}) =>
	shown(row, extra).send(Msg.ClickedEditIncident({ incidentId: row.id }))

const MAINTENANCE = incident(1, {
	kind: "maintenance",
	status: "scheduled",
	impact: "none",
	scheduled_start: "1970-01-01T01:10:00.000Z",
	scheduled_end: "1970-01-01T02:10:00.000Z",
})

const RESOLVED = incident(1, { status: "resolved", resolved_at: "2026-10-01T11:55:00.000Z" })

const payloadOf = (s: ReturnType<typeof entered>): object => {
	const args = argsOf(s, "statusPageEditor/SaveIncident")
	return args !== undefined &&
		"payload" in args &&
		typeof args.payload === "object" &&
		args.payload !== null
		? args.payload
		: {}
}

describe("editing an incident's details", () => {
	it("saving an edit sends the trimmed title, the impact and the components once, and posts no update", () => {
		const s = editing(incident(1))
			.send(Msg.ChangedIncidentEditField({ field: "title", value: " Checkout errors " }))
			.send(Msg.ChangedIncidentEditField({ field: "impact", value: "critical" }))
			.send(Msg.ToggledIncidentEditComponent({ componentId: componentId(2) }))
			.send(Msg.SubmittedIncidentEdit())
		expect(argsOf(s, "statusPageEditor/SaveIncident")).toMatchObject({
			incidentId: incidentId(1),
			payload: {
				title: "Checkout errors",
				impact: "critical",
				component_ids: [componentId(1), componentId(2)],
			},
		})
		s.keepPending(SaveEditorIncident).send(Msg.SubmittedIncidentEdit())
		expect(countOf(s, "statusPageEditor/SaveIncident")).toBe(1)
		s.resolve(
			SaveEditorIncident,
			Msg.SucceededSaveIncident({
				incident: incident(1, { title: "Checkout errors", impact: "critical" }),
			}),
		)
		expect(s.model.isEditIncidentOpen).toBe(false)
		expect(pendingNames(s)).not.toContain("statusPageEditor/PostUpdate")
		expect(toastsOf(s)).toContainEqual(expect.objectContaining({ type: "success" }))
	})

	it("maintenance has no impact to edit, so its save sends none", () => {
		const opened = editing(MAINTENANCE)
		const model = opened.model
		opened.send(Msg.SubmittedIncidentEdit())
		expect(pendingNames(opened)).toContain("statusPageEditor/SaveIncident")
		expect(payloadOf(opened)).not.toHaveProperty("impact")
		return expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(model, fixtureOf(MAINTENANCE))
					s.expect(role("textbox", { name: "Title" })).toExist()
					s.expect(role("combobox", { name: "Impact" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a resolved incident's start and end can be corrected, but not out of order", () => {
		const s = editing(RESOLVED).send(
			Msg.ChangedIncidentEditField({ field: "start", value: "2026-10-01T11:57" }),
		)
		const inverted = s.model
		s.send(Msg.ChangedIncidentEditField({ field: "start", value: "2026-10-01T11:40" })).send(
			Msg.SubmittedIncidentEdit(),
		)
		expect(payloadOf(s)).toMatchObject({ started_at: "2026-10-01T11:40:00.000Z" })
		expect(payloadOf(s)).not.toHaveProperty("resolved_at")
		return expect(
			run(
				Effect.gen(function* () {
					const scene = yield* drawn(inverted, fixtureOf(RESOLVED))
					scene.expect(text("It can't end before it started.")).toExist()
					scene.expect(role("button", { name: "Save changes" })).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("deleting an incident", () => {
	it("while a delete is out, another incident's delete cannot be asked, and the toast names the one deleted", () => {
		const s = entered({ incidents: [incident(1), incident(2)] })
			.send(Msg.ClickedIncident({ incidentId: incidentId(1) }))
			.send(Msg.ClickedDeleteIncident({ incidentId: incidentId(1) }))
			.send(Msg.ClickedConfirmDeleteIncident())
			.keepPending(DeleteEditorIncident)
			.send(Msg.RequestedCloseDeleteIncident())
		expect(s.model.isDeleteIncidentOpen).toBe(true)
		s.send(Msg.ClickedDeleteIncident({ incidentId: incidentId(2) }))
		expect(s.model.confirmDeleteIncidentId).toBe(incidentId(1))
		s.resolve(DeleteEditorIncident, Msg.SucceededDeleteIncident({ incidentId: incidentId(1) }))
		expect(s.model.panel).toBeNull()
		expect(toastsOf(s)).toContainEqual(
			expect.objectContaining({ title: "Incident deleted", description: "Incident 1" }),
		)
	})
})

describe("an update in flight", () => {
	const posting = () =>
		entered({ incidents: [incident(1, { status: "identified" }), incident(2, { status: "identified" })] })
			.send(Msg.ClickedPostUpdate({ incidentId: incidentId(1), isResolving: false }))
			.send(Msg.ChangedUpdateField({ field: "body", value: "Fixed." }))
			.send(Msg.SubmittedUpdateWrite())
			.send(Msg.SubmittedUpdate())

	it("edits, closing and another incident's Post update wait, and a failure keeps the text", () => {
		const s = posting()
			.keepPending(PostEditorIncidentUpdate)
			.send(Msg.ChangedUpdateField({ field: "body", value: "Other" }))
			.send(Msg.ClickedUpdateBack())
			.send(Msg.RequestedCloseUpdate())
			.send(Msg.ClickedPostUpdate({ incidentId: incidentId(2), isResolving: false }))
		expect(s.model.isUpdateOpen).toBe(true)
		expect(s.model.updateForm).toMatchObject({
			_tag: "Posting",
			form: { incidentId: incidentId(1), body: "Fixed." },
		})
		s.resolve(
			PostEditorIncidentUpdate,
			Msg.FailedPostUpdate({ failure: toLoadFailure(new Error("unreachable")) }),
		)
		expect(s.model.updateForm).toMatchObject({ _tag: "Failed", form: { body: "Fixed." } })
	})
})
