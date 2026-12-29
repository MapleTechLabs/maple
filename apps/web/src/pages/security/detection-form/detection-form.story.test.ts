// The Foldkit detection editor scene tests, on the Effect UI page: the session first, the form a
// link or a template fills, the bounds, the save and its answer, the destinations and a missing detection.
import {
	AlertRuleId,
	AuditDetectionCreateRequest,
	AuditDetectionInvalidError,
	AuditTrailForbiddenError,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Select, SelectEvents } from "@maple/views/kit/Select"
import { Effect, Schema, type Scope, String as Str } from "effect"
import { assert, describe, expect, it } from "vitest"
import {
	detectionDestinationsOf,
	detectionsOf,
	ON_CALL_ID,
	SECURITY_CHANNEL_ID,
} from "../../../lab/security-detections-fixture"
import type { SecurityDetectionNewSearch } from "../../../route/search"
import { Navigate } from "../../../app-requests"
import { securityFixtureEnvelope } from "../fixtures"
import { formIssues } from "./derive"
import { DetectionFormPageNoDeps } from "./DetectionFormPage"
import { emptyForm } from "./form"
import { DetectionFormMessage as Msg, SaveDetection } from "./messages"

const NOW = Date.UTC(2026, 9, 31, 14, 32)
const ADMIN = Policy.allPermissions
const ENGINEER = Policy.grantsOf(["org:engineer"])
const LIST = detectionsOf(NOW)
const VERCEL_ROLES = LIST.detections[0]
const DESTINATIONS = [...detectionDestinationsOf("org_story", NOW)]
const INVALID = 'Another alert rule is already named "Burst of refused requests".'

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const props = (search: SecurityDetectionNewSearch = {}) => ({
	...securityFixtureEnvelope("org_story"),
	search,
})
type Pending = { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }
const argsOf = (s: Pending) => s.pending[0]?.command.args

const adminsOnly = Locator.text(Policy.denialFor("audit_log:read").message)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const createButton = button("Create detection")
const saveButton = button("Save changes")
const issues = Locator.attr("aria-label", "Fix before saving")

/** The editor as an admin opens it on a new detection, the destinations synced. */
const fresh = (search: SecurityDetectionNewSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(DetectionFormPageNoDeps, props(search))
		s.loaded("grants", ADMIN)
		s.loaded("destinations", DESTINATIONS)
		return s
	})

const freshScene = (search: SecurityDetectionNewSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(DetectionFormPageNoDeps, props(search))
		s.loaded("grants", ADMIN)
		s.loaded("destinations", DESTINATIONS)
		return s
	})

const LABEL = {
	name: "Name",
	threshold: "Count",
	windowMinutes: "Window in minutes",
	action: "Action (optional)",
} as const
const SELECT_LABEL = { provider: "Platform", category: "Category", outcome: "Outcome" } as const
type Fires = {
	fire: (locator: Locator.Locator, event: string, payload: { readonly value: string }) => void
	childEmit: (component: typeof Select, key: string, event: typeof SelectEvents.Type) => void
}
/** Types `value` into a field, as the browser's input event sends it. */
const typeIn = (s: Fires, field: keyof typeof LABEL, value: string) =>
	s.fire(HtmlLocator.role("textbox", { name: LABEL[field] }), "input", { value })
/** Picks `value` in a filter's select, as its list emits it. */
const choose = (s: Fires, field: keyof typeof SELECT_LABEL, value: string) =>
	s.childEmit(Select, `detection-${field}`, SelectEvents.ChangedValue({ value }))
/** A save left pending ends as the API's refusal: the test only read what it sent. */
const INVALID_FAILURE = toLoadFailure(
	new AuditDetectionInvalidError({
		message: 'Another alert rule is already named "Burst of refused requests".',
	}),
)

const SaveArgs = Schema.Struct({
	editingId: Schema.NullOr(AlertRuleId),
	payload: AuditDetectionCreateRequest,
})

/** What a save sends once `s` asked for one. */
const sentPayload = (s: Pending) => Schema.decodeUnknownSync(SaveArgs)(argsOf(s))

it("security detection editor: access", async () => {
	// nothing is asked of the API until the session says who is looking
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					DetectionFormPageNoDeps,
					props({ detectionId: VERCEL_ROLES?.id }),
				)
				assert.throws(() => s.loaded("existing", LIST))
				s.expect(createButton).toBeAbsent()
				s.expect(adminsOnly).toBeAbsent()
				s.keepPending("grants").keepPending("destinations")
			}),
		),
	).resolves.toBeUndefined()

	// an engineer is told the editor is for admins and gets no form
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					DetectionFormPageNoDeps,
					props({ detectionId: VERCEL_ROLES?.id }),
				)
				s.loaded("grants", ENGINEER)
				assert.throws(() => s.loaded("existing", LIST))
				s.expect(adminsOnly).toExist()
				s.expect(saveButton).toBeAbsent()
				s.expect(HtmlLocator.role("link", { name: "Back to detections" })).toHaveAttribute(
					"href",
					"/security/detections",
				)
				s.keepPending("destinations")
			}),
		),
	).resolves.toBeUndefined()

	// A failed session read answers with no grants at all: the form opens, and the API decides.
	// a session that could not be read opens the form, and the API's refusal is what locks it
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(DetectionFormPageNoDeps, props())
				s.loaded("grants", null)
				s.loaded("destinations", DESTINATIONS)
				typeIn(s, "name", "Any")
				s.expect(createButton).toExist()
				s.click(createButton).expectExact(SaveDetection)
				s.fail(
					SaveDetection,
					toLoadFailure(
						new AuditTrailForbiddenError({
							message: "Only org admins can read the audit log.",
						}),
					),
				)
				s.expect(adminsOnly).toExist()
				s.expect(createButton).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()

	// a detection the org no longer has, or an id that is not one, says so
	await expect(
		run(
			Effect.gen(function* () {
				const gone = yield* HtmlScene.make(
					DetectionFormPageNoDeps,
					props({ detectionId: VERCEL_ROLES?.id }),
				)
				gone.loaded("grants", ADMIN)
				gone.loaded("destinations", DESTINATIONS)
				gone.loaded("existing", { detections: [] })
				gone.expect(Locator.text("Detection not found")).toExist()
				gone.expect(saveButton).toBeAbsent()
				const mistyped = yield* HtmlScene.make(
					DetectionFormPageNoDeps,
					props({ detectionId: "not-an-id" }),
				)
				mistyped.loaded("grants", ADMIN)
				mistyped.loaded("destinations", DESTINATIONS)
				assert.throws(() => mistyped.loaded("existing", LIST))
				mistyped.expect(Locator.text("Detection not found")).toExist()
				mistyped.expect(HtmlLocator.role("heading", { name: "New detection" })).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})

it("security detection editor: the form", async () => {
	// a new detection counts every event, says what is missing and cannot be created
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* freshScene()
				s.expect(HtmlLocator.role("heading", { name: "New detection" })).toExist()
				s.expect(Locator.text("Every audit event")).toExist()
				s.expect(issues).toHaveText("Fix before saving: Name the detection.")
				s.expect(createButton).toHaveAttribute("disabled")
			}),
		),
	).resolves.toBeUndefined()

	// a ready-made detection opens filled in, and nothing is created by opening it
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* freshScene({ template: "sign_in" })
				s.expect(button("Critical")).toHaveAttribute("aria-pressed", "true")
				s.expect(Locator.text("Fires on 5 or more in 10 minutes. Checked every minute.")).toExist()
				s.expect(Locator.text("Ready to save")).toExist()
				s.click(createButton).expectExact(SaveDetection)
				expect(sentPayload(s).payload).toMatchObject({
					name: "Repeated sign-in failures",
					filters: { category: "authentication", outcome: "failure" },
					threshold: 5,
					windowMinutes: 10,
					severity: "critical",
				})
				s.fail(SaveDetection, INVALID_FAILURE)
			}),
		),
	).resolves.toBeUndefined()

	// the audit log's filters prefill what it counts, and nothing else
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* fresh({
					provider: "vercel",
					category: "credential",
					outcome: "denied",
					action: " project.env-var.created ",
				})
				// The name is left to the viewer: nothing is sent until it is typed.
				s.send(Msg.ClickedSave()).expectNone()
				s.send(Msg.ChangedText({ field: "name", value: "Env vars" }))
				s.send(Msg.ClickedSave()).expectExact(SaveDetection)
				expect(sentPayload(s).payload.filters).toEqual({
					provider: "vercel",
					category: "credential",
					outcome: "denied",
					action: "project.env-var.created",
				})
				s.fail(SaveDetection, INVALID_FAILURE)
			}),
		),
	).resolves.toBeUndefined()

	// The URL is anyone's to write: a value the API has no name for counts as "Any" and is never sent.
	// a prefill value this build does not know is dropped
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* fresh({
					provider: "okta",
					category: "licensing",
					outcome: "throttled",
					template: "nope",
				})
				s.send(Msg.ChangedText({ field: "name", value: "Odd" }))
				s.send(Msg.ClickedSave()).expectExact(SaveDetection)
				expect(sentPayload(s).payload.filters).toEqual({})
				s.fail(SaveDetection, INVALID_FAILURE)
			}),
		),
	).resolves.toBeUndefined()

	{
		// the count and the window are held to the bounds the API takes
		const named = { ...emptyForm(), name: "Refusals" }
		const issuesOf = (fields: Partial<typeof named>) => formIssues({ ...named, ...fields })
		expect.soft(issuesOf({})).toEqual([])
		expect.soft(issuesOf({ threshold: "0" })).toEqual(["Set a count from 1 to 100,000."])
		expect.soft(issuesOf({ threshold: "100001" })).toEqual(["Set a count from 1 to 100,000."])
		expect.soft(issuesOf({ threshold: "2.5" })).toEqual(["Set a count from 1 to 100,000."])
		expect.soft(issuesOf({ threshold: "100000", windowMinutes: "1440" })).toEqual([])
		expect.soft(issuesOf({ windowMinutes: "4" })).toEqual(["Set a window from 5 to 1,440 minutes."])
		expect.soft(issuesOf({ windowMinutes: "1441" })).toEqual(["Set a window from 5 to 1,440 minutes."])
		expect.soft(issuesOf({ windowMinutes: "" })).toEqual(["Set a window from 5 to 1,440 minutes."])
	}
	{
		// a name or an action longer than the API takes blocks saving
		const named = { ...emptyForm(), name: "Refusals" }
		expect.soft(formIssues({ ...named, name: Str.repeat(120)("a") })).toEqual([])
		expect
			.soft(formIssues({ ...named, name: Str.repeat(121)("a") }))
			.toEqual(["Keep the name to 120 characters."])
		expect.soft(formIssues({ ...named, name: "   " })).toEqual(["Name the detection."])
		expect.soft(formIssues({ ...named, action: Str.repeat(256)("a") })).toEqual([])
		expect
			.soft(formIssues({ ...named, action: Str.repeat(257)("a") }))
			.toEqual(["Keep the action to 256 characters."])
	}

	// a window out of bounds is named in the bar and the button stays off until it is fixed
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* freshScene({ template: "refused" })
				typeIn(s, "windowMinutes", "2")
				s.expect(issues).toHaveText("Fix before saving: Set a window from 5 to 1,440 minutes.")
				s.expect(createButton).toHaveAttribute("disabled")
				typeIn(s, "windowMinutes", "30")
				s.expect(Locator.text("Ready to save")).toExist()
				s.expect(createButton).toHaveAttribute("disabled", false)
			}),
		),
	).resolves.toBeUndefined()
})

describe("security detection editor: saving", () => {
	it("creating sends the form as the API takes it and goes back to the list on its answer", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* freshScene()
					typeIn(s, "name", "  Denied credential changes ")
					choose(s, "category", "credential")
					choose(s, "outcome", "denied")
					typeIn(s, "threshold", "3")
					typeIn(s, "windowMinutes", "15")
					s.click(button("Critical"))
					s.expect(Locator.text("Credentials · Denied")).toExist()
					s.click(createButton).expectExact(SaveDetection)
					expect(sentPayload(s)).toEqual({
						editingId: null,
						payload: {
							name: "Denied credential changes",
							enabled: true,
							filters: { category: "credential", outcome: "denied" },
							windowMinutes: 15,
							threshold: 3,
							severity: "critical",
							destinationIds: [],
						},
					})
					s.resolve(SaveDetection, Component.noop).expectExact(Navigate)
					expect(argsOf(s)).toEqual({
						url: "/security/detections",
						isReplace: true,
						toast: { type: "success", title: "Detection created", description: "" },
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// editing reads the detection, fills the form from it and saves the change to that detection
		await expect(
			run(
				Effect.gen(function* () {
					const detection = VERCEL_ROLES
					assert.isDefined(detection)
					const s = yield* HtmlScene.make(
						DetectionFormPageNoDeps,
						props({ detectionId: detection?.id }),
					)
					s.loaded("grants", ADMIN)
					s.loaded("destinations", DESTINATIONS)
					s.loaded("existing", LIST)
					s.expect(HtmlLocator.role("heading", { name: "Edit detection" })).toExist()
					s.expect(HtmlLocator.role("combobox", { name: "Start from" })).toBeAbsent()
					s.expect(Locator.text("#security")).toExist()
					typeIn(s, "threshold", "2")
					s.click(saveButton).expectExact(SaveDetection)
					expect(sentPayload(s)).toEqual({
						editingId: detection?.id,
						payload: {
							name: "Role changes on Vercel",
							enabled: true,
							filters: { provider: "vercel", action: "team.member.role.updated" },
							windowMinutes: 5,
							threshold: 2,
							severity: "warning",
							destinationIds: [SECURITY_CHANNEL_ID],
						},
					})
					s.resolve(SaveDetection, Component.noop).expectExact(Navigate)
					expect(argsOf(s)).toMatchObject({ toast: { title: "Changes saved" } })
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()

		// A duplicate name, an unknown destination and the per-org cap all come back as this error.
		// a save the API calls invalid stays on the form, shows its message, and a change takes it off
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* freshScene({ template: "refused" })
					s.click(createButton).expectExact(SaveDetection)
					s.fail(SaveDetection, toLoadFailure(new AuditDetectionInvalidError({ message: INVALID })))
					s.expect(Locator.text("Couldn't save the detection")).toExist()
					s.expect(Locator.text(INVALID)).toExist()
					s.expect(createButton).toHaveAttribute("disabled", false)
					// The API's message is about the form as it was sent: it must not sit over a corrected one.
					typeIn(s, "name", "Refused requests, EU")
					s.expect(Locator.text(INVALID)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// a save in flight is not sent twice
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* fresh({ template: "refused" })
					s.send(Msg.ClickedSave()).expectExact(SaveDetection)
					// The one save still runs; a second click asks for nothing more.
					s.keepPending(SaveDetection).send(Msg.ClickedSave()).expectExact(SaveDetection)
					expect(s.pending).toHaveLength(1)
					s.fail(SaveDetection, INVALID_FAILURE)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the destinations it notifies are picked from the org's and can be removed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* fresh({ template: "refused" })
					s.send(Msg.PickedDestination({ id: ON_CALL_ID }))
					// A destination the org does not have is not added.
					s.send(Msg.PickedDestination({ id: "dest_unknown" }))
					expect(s.model.form?.destinationIds).toEqual([ON_CALL_ID])
					s.send(Msg.RemovedDestination({ id: ON_CALL_ID }))
					expect(s.model.form?.destinationIds).toEqual([])
					s.send(Msg.PickedDestination({ id: ON_CALL_ID }))
					s.send(Msg.ClickedSave()).expectExact(SaveDetection)
					expect(sentPayload(s).payload.destinationIds).toEqual([ON_CALL_ID])
					s.fail(SaveDetection, INVALID_FAILURE)
					const shown = yield* freshScene({ template: "refused" })
					shown.expect(Locator.text("Nobody yet. The incident still opens in the inbox.")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// starting from a ready-made detection keeps a name already typed, and a template's name follows the next
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* fresh()
					s.send(Msg.ChangedText({ field: "name", value: "Key churn" }))
					s.send(Msg.PickedTemplate({ id: "credential" }))
					s.send(Msg.ClickedSave()).expectExact(SaveDetection)
					expect(sentPayload(s).payload).toMatchObject({
						name: "Key churn",
						filters: { category: "credential" },
						threshold: 1,
						windowMinutes: 5,
						severity: "warning",
					})
					s.fail(SaveDetection, INVALID_FAILURE)
					const switched = yield* fresh({ template: "membership" })
					switched.send(Msg.PickedTemplate({ id: "refused" }))
					expect(switched.model.form?.name).toBe("Burst of refused requests")
				}),
			),
		).resolves.toBeUndefined()

		// going back to a blank detection undoes what the template set and keeps what was typed
		await expect(
			run(
				Effect.gen(function* () {
					const blank = { ...emptyForm(), name: "Key churn" }
					const named = yield* fresh()
					named.send(Msg.ChangedText({ field: "name", value: "Key churn" }))
					named.send(Msg.PickedTemplate({ id: "credential" }))
					named.send(Msg.PickedTemplate({ id: "" }))
					expect(named.model.form).toEqual(blank)
					// With no template picked there is nothing to undo: filters set by hand stay.
					const byHand = yield* fresh()
					byHand.send(Msg.ChangedSelect({ field: "outcome", value: "denied" }))
					byHand.send(Msg.PickedTemplate({ id: "" }))
					expect(byHand.model.form?.outcome).toBe("denied")
				}),
			),
		).resolves.toBeUndefined()
	})
})

it("leaving asks only while the detection differs from the one it opened with", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* fresh()
				assert.include(s.subscriptions, "blocking:false")
				s.send(Msg.ChangedText({ field: "name", value: "Role changes" }))
				assert.include(s.subscriptions, "blocking:true")
				s.send(Msg.ChangedText({ field: "name", value: "" }))
				assert.include(s.subscriptions, "blocking:false")
			}),
		),
	).resolves.toBeUndefined())
