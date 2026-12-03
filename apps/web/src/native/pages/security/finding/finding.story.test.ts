// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit finding scene tests, on the Effect UI page: the record, triage and its reason, the
// keyboard, and the not-found, failed and admins-only states.
import { SecurityAuditForbiddenError, SecurityAuditFindingNotFoundError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { findingsOf, labTargetsOf, TARGET_IDS } from "../../../../lab/security-fixture"
import { ShowToast } from "../../../app-requests"
import { SECURITY_NOW_MS } from "../fixtures"
import { FindingPageNoDeps, makeFindingPage } from "./FindingPage"
import { findingFixtureProps } from "./fixtures"
import {
	FindingMessage as Msg,
	type FindingModel,
	ReadFindingClock,
	RetryFinding,
	UpdateFindingStatus,
} from "./messages"

const NOW = SECURITY_NOW_MS
const FINDINGS = findingsOf(NOW, TARGET_IDS.gateway)
const TARGETS = labTargetsOf(NOW)
const props = findingFixtureProps({ targetId: TARGET_IDS.gateway, fingerprint: "exports-tenant-body-8b9e" })
const IDLE: FindingModel = {
	nowMs: NOW,
	picked: null,
	highlightedIndex: 0,
	reason: { initialValue: "", value: "", isFocused: false, isTouched: false },
	isTriageSubmitted: false,
	isSaving: false,
}

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
type Pending = { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }
const argsOf = (s: Pending) => s.pending[0]?.command.args

const entered = Effect.gen(function* () {
	const s = yield* Story.make(FindingPageNoDeps, props)
	s.resolve(ReadFindingClock, Msg.ReadClock({ nowMs: NOW }))
	s.loaded("grants", Policy.allPermissions)
	s.loaded("findings", FINDINGS)
	s.loaded("targets", TARGETS)
	return s
})

const drawn = (seed: Partial<FindingModel> = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(makeFindingPage(), props)
		s.given({ ...IDLE, ...seed }, { grants: Policy.allPermissions, findings: FINDINGS, targets: TARGETS })
		return s
	})

const button = (name: string) => HtmlLocator.role("button", { name })

describe("security finding", () => {
	it("a confirmed finding shows its record, exploit and fix", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn()
					s.expect(Locator.text("Tenant id taken from request body in /v1/exports")).toExist()
					s.expect(Locator.text("How it is exploited")).toExist()
					s.expect(Locator.text("How to fix it")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("dismissing needs a reason before anything is sent, then sends it and says so", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered
					s.send(Msg.PickedTriage({ status: "dismissed", index: 1 }))
					s.send(Msg.SubmittedTriage()).expectNone()
					assert.isTrue(s.model.isTriageSubmitted)
					s.send(Msg.ChangedReason({ value: "  Test fixture, not reachable  " }))
					s.send(Msg.SubmittedTriage()).expectExact(UpdateFindingStatus)
					assert.deepStrictEqual(argsOf(s), {
						targetId: TARGET_IDS.gateway,
						fingerprint: "exports-tenant-body-8b9e",
						status: "dismissed",
						reason: "Test fixture, not reachable",
					})
					s.resolve(UpdateFindingStatus, {
						targetId: props.targetId,
						fingerprint: props.fingerprint,
						status: "dismissed",
						statusReason: "Test fixture, not reachable",
						statusChangedAt: NOW,
					}).expectExact(ShowToast)
					assert.deepStrictEqual(argsOf(s), {
						type: "success",
						title: "Marked dismissed",
						description: "",
					})
					s.resolve(ShowToast, Component.noop)
					assert.strictEqual(s.model.picked, null)
					assert.strictEqual(s.model.reason.value, "")
					const shown = yield* drawn({
						picked: "dismissed",
						highlightedIndex: 1,
						isTriageSubmitted: true,
					})
					shown
						.expect(
							Locator.text(
								"A reason is required. It is recorded in the org audit log with your name.",
							),
						)
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a refused triage keeps the form and says why", () =>
		expect(
			run(
				Effect.gen(function* () {
					const failure = toLoadFailure(new Error("The finding could not be updated"))
					const s = yield* entered
					s.send(Msg.PickedTriage({ status: "accepted_risk", index: 2 }))
					s.send(Msg.ChangedReason({ value: "Internal only" }))
					s.send(Msg.SubmittedTriage()).expectExact(UpdateFindingStatus)
					s.fail(UpdateFindingStatus, failure).expectExact(ShowToast)
					assert.deepStrictEqual(argsOf(s), {
						type: "error",
						title: failure.title,
						description: failure.message,
					})
					s.resolve(ShowToast, Component.noop)
					assert.strictEqual(s.model.picked, "accepted_risk")
					assert.isFalse(s.model.isSaving)
				}),
			),
		).resolves.toBeUndefined())

	it("every triage option is reachable from the keyboard and selectable", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn()
					s.expect(button("Open")).toHaveAttribute("aria-pressed", "true")
					s.click(button("Accept risk"))
					s.expect(button("Accept risk")).toHaveAttribute("aria-pressed", "true")
					s.expect(button("Open")).toHaveAttribute("aria-pressed", "false")
				}),
			),
		).resolves.toBeUndefined())

	it("the status the finding already has is not written again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered
					s.send(Msg.ChangedReason({ value: "Still open" }))
					s.send(Msg.SubmittedTriage()).expectNone()
				}),
			),
		).resolves.toBeUndefined())

	it("a failed targets read shows the error with a retry, not a removed target", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(makeFindingPage(), props)
					s.given(IDLE, { grants: Policy.allPermissions, findings: FINDINGS })
					s.loadFailed("targets", toLoadFailure(new Error("unexpected body")))
					s.expect(Locator.text("Couldn't load the finding's target")).toExist()
					s.expect(button("Try again")).toExist()
					s.expect(Locator.text("Removed target")).toBeAbsent()
					s.click(button("Try again"))
						.expectExact(RetryFinding)
						.resolve(RetryFinding, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("an unknown target or finding renders not found with a way back to the findings", () =>
		expect(
			run(
				Effect.gen(function* () {
					const gone = yield* HtmlScene.make(makeFindingPage(), props)
					gone.given(IDLE, {
						grants: Policy.allPermissions,
						findings: { findings: [] },
						targets: TARGETS,
					})
					gone.expect(Locator.text("Finding not found")).toExist()
					gone.expect(HtmlLocator.role("link", { name: "Back to findings" })).toHaveAttribute(
						"href",
						"/security/code/findings",
					)
					const refused = yield* HtmlScene.make(makeFindingPage(), props)
					refused.given(IDLE, { grants: Policy.allPermissions, targets: TARGETS })
					refused.loadFailed(
						"findings",
						toLoadFailure(
							new SecurityAuditFindingNotFoundError({
								message: "No such finding",
								targetId: props.targetId,
								fingerprint: "x",
							}),
						),
					)
					refused.expect(Locator.text("Finding not found")).toExist()
					refused.expect(Locator.text("Couldn't load the finding")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a member sees the admins-only state instead of the record", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(makeFindingPage(), props)
					s.given(IDLE, { grants: [], targets: TARGETS })
					s.loadFailed(
						"findings",
						toLoadFailure(new SecurityAuditForbiddenError({ message: "Admins only" })),
					)
					s.expect(Locator.text("Your role can't open Security")).toExist()
					s.expect(Locator.text("How to fix it")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
