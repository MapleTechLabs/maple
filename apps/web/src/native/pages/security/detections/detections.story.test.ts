// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit Detections scene tests, on the Effect UI page: what is asked of the API, the writes
// and their toasts, the delete dialog and the edit navigation.
import {
	AuditDetectionNotFoundError,
	AuditTrailForbiddenError,
	AuditTrailPersistenceError,
	type AuditDetection,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { detectionsOf } from "../../../../lab/security-detections-fixture"
import { Navigate, ShowToast } from "../../../app-requests"
import { SECURITY_NOW_MS, securityFixtureEnvelope } from "../fixtures"
import { DetectionsPageNoDeps } from "./DetectionsPage"
import { DeleteDetection, DetectionsMessage as Msg, RetryDetections, SaveDetectionEnabled } from "./messages"

const props = securityFixtureEnvelope("org_story")
const LIST = detectionsOf(SECURITY_NOW_MS)
const ENGINEER = Policy.grantsOf(["org:engineer"])
const IDLE = { togglingIds: [], confirmDeleteId: null, deletingId: null }

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const named = (name: string): AuditDetection =>
	Option.getOrThrow(Arr.findFirst(LIST.detections, (detection) => detection.name === name))

/** An admin's page with the list answered. */
const entered = Effect.gen(function* () {
	const s = yield* Story.make(DetectionsPageNoDeps, props)
	s.loaded("grants", Policy.allPermissions)
	s.loaded("list", LIST)
	return s
})

const table = HtmlLocator.role("table", { name: "Detections" })
const adminsOnly = Locator.text("Your role can't see or change detections")
const inTable = (value: string) => Locator.inside(table, Locator.text(value))

describe("security detections", () => {
	it("asks nothing of the API until the session says who is looking", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(DetectionsPageNoDeps, props)
					assert.throws(() => s.loaded("list", LIST))
					s.keepPending("grants")
				}),
			),
		).resolves.toBeUndefined())

	it("a self-hosted install has one role, so the list is asked for on entry", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						DetectionsPageNoDeps,
						securityFixtureEnvelope("org_story", false),
					)
					s.loaded("list", LIST)
					assert.deepStrictEqual(s.queries.list._tag, "Success")
				}),
			),
		).resolves.toBeUndefined())

	it("an engineer is told detections are for admins and nothing is asked of the API", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					s.loaded("grants", ENGINEER)
					assert.throws(() => s.loaded("list", LIST))
					s.expect(adminsOnly).toExist()
					s.expect(table).toBeAbsent()
					s.expect(HtmlLocator.role("link", { name: "New detection" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	// A session that could not be read is "unknown", not "member": an admin must not be locked out.
	it("a session that could not be read asks the API, and the API's refusal is what locks the page", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					s.loaded("grants", null)
					s.loaded("list", LIST)
					s.expect(table).toExist()
					const refused = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					refused.loaded("grants", null)
					refused.loadFailed(
						"list",
						toLoadFailure(
							new AuditTrailForbiddenError({
								message: "Only org admins can read the audit log.",
							}),
						),
					)
					refused.expect(adminsOnly).toExist()
					refused.expect(HtmlLocator.role("button", { name: "Try again" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a row says what the detection counts, when it fires, how severe and who is told", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					s.given(IDLE, {
						grants: Policy.allPermissions,
						list: { detections: [named("Burst of refused requests")] },
					})
					s.expect(
						Locator.inside(
							table,
							HtmlLocator.role("link", { name: "Burst of refused requests" }),
						),
					).toExist()
					s.expect(inTable("Denied")).toExist()
					s.expect(inTable("10 or more in 10 minutes")).toExist()
					s.expect(inTable("Critical")).toExist()
					s.expect(inTable("2 destinations")).toExist()
					s.expect(inTable("Notifies no one")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("reads filters by name, an exact action as written, every event, and a detection that notifies no one", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					s.given(IDLE, { grants: Policy.allPermissions, list: LIST })
					s.expect(inTable("team.member.role.updated")).toExist()
					s.expect(inTable("1 or more in 5 minutes")).toExist()
					s.expect(inTable("1 destination")).toExist()
					s.expect(inTable("Google Cloud · Credentials")).toExist()
					s.expect(inTable("Every audit event")).toExist()
					s.expect(inTable("500 or more in 1 hour")).toExist()
					s.expect(inTable("Notifies no one")).toExist()
					s.expect(
						Locator.text(
							"Every member of the org can see a detection's name and that it fired. Only roles that read the audit log see the events it counted.",
						),
					).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the switch shows whether a detection is on, and names what a press would do", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					s.given(IDLE, { grants: Policy.allPermissions, list: LIST })
					s.expect(
						HtmlLocator.role("switch", { name: "Enable Repeated sign-in failures" }),
					).toHaveAttribute("aria-checked", "false")
					s.expect(
						HtmlLocator.role("switch", { name: "Disable Role changes on Vercel" }),
					).toHaveAttribute("aria-checked", "true")
				}),
			),
		).resolves.toBeUndefined())

	it("the switch saves on toggle, and settles once the list read again says what is stored", () =>
		expect(
			run(
				Effect.gen(function* () {
					const detection = named("Role changes on Vercel")
					const s = yield* entered
					s.send(Msg.ToggledDetection({ id: detection.id })).expectExact(SaveDetectionEnabled)
					assert.deepStrictEqual(s.pending[0]?.command.args, { id: detection.id, enabled: false })
					// No optimistic flip, and a second press while the save runs sends nothing.
					s.keepPending(SaveDetectionEnabled).send(Msg.ToggledDetection({ id: detection.id }))
					s.expectExact(SaveDetectionEnabled)
					assert.deepStrictEqual(s.model.togglingIds, [detection.id])
					s.resolve(SaveDetectionEnabled, Component.noop)
					assert.deepStrictEqual(s.model.togglingIds, [detection.id])
					s.loaded("list", {
						detections: Arr.map(LIST.detections, (row) =>
							row.id === detection.id ? { ...row, enabled: false } : row,
						),
					})
					assert.deepStrictEqual(s.model.togglingIds, [])
				}),
			),
		).resolves.toBeUndefined())

	it("a toggle the API refuses leaves the detection as it was and says why", () =>
		expect(
			run(
				Effect.gen(function* () {
					const detection = named("Role changes on Vercel")
					const down = toLoadFailure(
						new AuditTrailPersistenceError({ message: "The audit trail could not be read" }),
					)
					const s = yield* entered
					s.send(Msg.ToggledDetection({ id: detection.id }))
					s.fail(SaveDetectionEnabled, down)
					assert.deepStrictEqual(s.model.togglingIds, [])
					s.expectExact(ShowToast)
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						type: "error",
						title: "Couldn't update the detection",
						description: down.message,
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("delete asks first, and says the detection's incidents go with it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					s.given(IDLE, { grants: Policy.allPermissions, list: LIST })
					s.click(
						HtmlLocator.role("button", { name: "Delete Burst of refused requests" }),
					).expectNone()
					const dialog = HtmlLocator.role("alertdialog")
					s.expect(
						Locator.inside(dialog, Locator.text("Delete Burst of refused requests?")),
					).toExist()
					s.expect(
						Locator.inside(
							dialog,
							Locator.text("the incidents it opened are deleted with it", { exact: false }),
						),
					).toExist()
					s.expect(
						Locator.inside(dialog, HtmlLocator.role("button", { name: "Delete detection" })),
					).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a confirmed delete toasts once the list read again leaves the detection out", () =>
		expect(
			run(
				Effect.gen(function* () {
					const detection = named("Burst of refused requests")
					const s = yield* entered
					s.send(Msg.ClickedDelete({ id: detection.id })).expectNone()
					s.send(Msg.ClickedConfirmDelete()).expectExact(DeleteDetection)
					assert.deepStrictEqual(s.pending[0]?.command.args, { id: detection.id })
					// Escape while it runs keeps the dialog: closing it would hide whether it went through.
					s.keepPending(DeleteDetection).send(Msg.ClosedDeleteDialog())
					assert.strictEqual(s.model.confirmDeleteId, detection.id)
					s.expectExact(DeleteDetection)
					s.resolve(DeleteDetection, Component.noop)
					s.loaded("list", {
						detections: Arr.filter(LIST.detections, (row) => row.id !== detection.id),
					})
					assert.deepStrictEqual(s.model, IDLE)
					s.expectExact(ShowToast)
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						type: "success",
						title: "Detection deleted",
						description: "",
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a delete the API refuses keeps the dialog open and says why", () =>
		expect(
			run(
				Effect.gen(function* () {
					const detection = named("Burst of refused requests")
					const failure = toLoadFailure(
						new AuditDetectionNotFoundError({
							detectionId: detection.id,
							message: "No such detection.",
						}),
					)
					const s = yield* entered
					s.send(Msg.ClickedDelete({ id: detection.id })).send(Msg.ClickedConfirmDelete())
					s.fail(DeleteDetection, failure)
					assert.strictEqual(s.model.confirmDeleteId, detection.id)
					assert.strictEqual(s.model.deletingId, null)
					s.expectExact(ShowToast)
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						type: "error",
						title: "Couldn't delete the detection",
						description: failure.message,
					})
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("edit opens the editor on that detection", () =>
		expect(
			run(
				Effect.gen(function* () {
					const detection = named("Burst of refused requests")
					const s = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					s.given(IDLE, { grants: Policy.allPermissions, list: LIST })
					s.click(
						HtmlLocator.role("button", { name: "Edit Burst of refused requests" }),
					).expectExact(Navigate)
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						url: `/security/detections/new?detectionId=${detection.id}`,
						isReplace: false,
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("with no detections the page offers the ready-made ones, each opening the editor filled in", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					s.given(IDLE, { grants: Policy.allPermissions, list: { detections: [] } })
					s.expect(Locator.text("No detections yet")).toExist()
					s.expect(table).toBeAbsent()
					s.expect(Locator.text("Fires on 5 or more failed sign-ins within 10 minutes.")).toExist()
					s.expect(
						HtmlLocator.role("link", {
							name: "Use template: Force push to someone else's pull request",
						}),
					).toHaveAttribute("href", "/security/detections/new?template=force_push_non_author")
					s.expect(HtmlLocator.role("link", { name: "Start from scratch" })).toHaveAttribute(
						"href",
						"/security/detections/new",
					)
					s.expect(HtmlLocator.role("link", { name: "New detection" })).toHaveAttribute(
						"href",
						"/security/detections/new",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed load says so, and trying again reads the list again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DetectionsPageNoDeps, props)
					s.loaded("grants", Policy.allPermissions)
					s.loadFailed(
						"list",
						toLoadFailure(
							new AuditTrailPersistenceError({ message: "The audit trail could not be read" }),
						),
					)
					s.expect(Locator.text("Couldn't load detections")).toExist()
					s.expect(table).toBeAbsent()
					s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetry()) }))
					s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RetryDetections)
					s.resolve(RetryDetections, Component.noop)
					s.loaded("list", LIST)
					s.expect(table).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
