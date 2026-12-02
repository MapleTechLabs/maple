// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Foldkit run scene tests, on the Effect UI page: what the run reported, how it ran, cancel,
// the event log's paging and gap filling, and the reads a finished run takes once more.
import type { SecurityAuditEvent } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { SecurityAuditRunId } from "@maple/domain/security-audit"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import {
	DEEP_RUN_IDS,
	eventsOf,
	labTargetsOf,
	RUN_IDS,
	runDetailOf,
	runFindingsOf,
	unitsOf,
} from "../../../../lab/security-fixture"
import { ShowToast } from "../../../app-requests"
import { SECURITY_NOW_MS } from "../fixtures"
import { phasesOf } from "./derive"
import { runFixtureProps } from "./fixtures"
import {
	CancelSecurityRun,
	EVENTS_PAGE,
	FetchOlderEvents,
	ReadRunClock,
	RefreshRun,
	RunMessage as Msg,
	type RunModel,
} from "./messages"
import { makeRunPage, RunPageNoDeps } from "./RunPage"

const NOW = SECURITY_NOW_MS
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
type Pending = { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }
const argsOf = (s: Pending) => s.pending[0]?.command.args

const IDLE: RunModel = {
	nowMs: NOW,
	eventLog: [],
	isLoadingOlder: false,
	gapUntil: null,
	queuedGaps: [],
	olderCursor: null,
	hasMoreOlder: true,
	severity: null,
	collapsed: ["rejected"],
	openFingerprint: null,
	isFindingOpen: false,
	isDetailsOpen: null,
	unitFilter: "all",
	eventFilter: "all",
	isLedgerOpen: false,
	busy: null,
	isCancelOpen: false,
	isReportOpen: false,
	report: "report",
	parsedReports: [],
	wasLive: null,
}

const answersOf = (runId: string) => {
	const detail = runDetailOf(NOW, runId)
	return {
		grants: Policy.allPermissions,
		run: detail,
		events: eventsOf(NOW, runId),
		units: detail.unitTotal === 0 ? { units: [] } : unitsOf(runId),
		targets: labTargetsOf(NOW),
		findings: runFindingsOf(NOW, runId),
	}
}

/** The page drawn over a run's answers, its log holding the newest page. */
const drawn = (runId: string, seed: Partial<RunModel> = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(makeRunPage(), runFixtureProps({ runId }))
		s.given({ ...IDLE, eventLog: eventsOf(NOW, runId).events, ...seed }, answersOf(runId))
		return s
	})

/** The page entered on a run, every read answered. */
const entered = (runId: string) =>
	Effect.gen(function* () {
		const s = yield* Story.make(RunPageNoDeps, runFixtureProps({ runId }))
		s.resolve(ReadRunClock, Msg.ReadClock({ nowMs: NOW }))
		const answers = answersOf(runId)
		s.loaded("grants", answers.grants)
		s.loaded("run", answers.run)
		s.loaded("events", answers.events)
		s.loaded("units", answers.units)
		s.loaded("targets", answers.targets)
		s.loaded("findings", answers.findings)
		return s
	})

const event = (id: string, at: number): SecurityAuditEvent => ({
	...Arr.getUnsafe(eventsOf(NOW, RUN_IDS.dashboard).events, 0),
	id,
	at,
})

/** `count` events, newest first, ids `prefix-0` (newest) on. */
const page = (prefix: string, from: number, count: number) =>
	Arr.makeBy(count, (index) => event(`${prefix}-${index}`, from - index * 1000))

describe("security run: what it reported", () => {
	it("a finished run leads with its findings by severity and folds how it ran", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(RUN_IDS.billing)
					s.expect(HtmlLocator.role("group", { name: "Severity" })).toExist()
					s.expect(Locator.text("Refund endpoint skips the invoice ownership check")).toExist()
					s.expect(HtmlLocator.role("button", { name: /^How the run ran/ })).toHaveAttribute(
						"aria-expanded",
						"false",
					)
					s.expect(Locator.text("Gaps")).toBeAbsent()
					s.expect(Locator.text("Seen before")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an earlier run still lists a finding a later run saw again, as new to it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(RUN_IDS.billingCancelled)
					s.expect(Locator.text("Refund endpoint skips the invoice ownership check")).toExist()
					s.expect(Locator.text("New")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a severity tab narrows the list to its group", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(RUN_IDS.billing, { severity: "high" })
					s.expect(Locator.text("Webhook replay accepted after signature window")).toExist()
					s.expect(Locator.text("Refund endpoint skips the invoice ownership check")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("disproved findings start folded and open on their header", () =>
		expect(
			run(
				Effect.gen(function* () {
					const folded = yield* drawn(RUN_IDS.billing)
					folded.expect(Locator.text("Admin export reachable without role check")).toBeAbsent()
					const open = yield* drawn(RUN_IDS.billing, { collapsed: [] })
					open.expect(Locator.text("Admin export reachable without role check")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a finding opens in the side sheet with its record", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(RUN_IDS.billing)
					const finding = Arr.getUnsafe(runFindingsOf(NOW, RUN_IDS.billing).findings, 0)
					s.send(Msg.ClickedFinding({ fingerprint: finding.fingerprint }))
					assert.strictEqual(s.model.openFingerprint, finding.fingerprint)
					assert.isTrue(s.model.isFindingOpen)
					const shown = yield* drawn(RUN_IDS.billing, {
						openFingerprint: finding.fingerprint,
						isFindingOpen: true,
					})
					shown.expect(HtmlLocator.role("link", { name: "Open finding page" })).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

describe("security run: how it ran", () => {
	it("a live run shows hunting as the active phase and offers Cancel run", () =>
		expect(
			run(
				Effect.gen(function* () {
					const phases = phasesOf(
						runDetailOf(NOW, RUN_IDS.dashboard),
						eventsOf(NOW, RUN_IDS.dashboard).events,
					)
					assert.strictEqual(Arr.getUnsafe(phases, 1).state, "active")
					const s = yield* drawn(RUN_IDS.dashboard)
					s.expect(Locator.text("Coverage ledger")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Cancel run" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a quick run stopped by the org's spend limit marks hunting with gaps and skips verification", () =>
		expect(
			run(
				Effect.gen(function* () {
					const phases = phasesOf(
						runDetailOf(NOW, RUN_IDS.billing),
						eventsOf(NOW, RUN_IDS.billing).events,
					)
					assert.deepStrictEqual(
						Arr.map(phases, (phase) => phase.state),
						["done", "warn", "done", "skipped", "done"],
					)
					const s = yield* drawn(RUN_IDS.billing, { isDetailsOpen: true })
					s.expect(Locator.text("Stopped at the org's monthly spend limit")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Raise the limit" })).toExist()
					s.expect(Locator.text("Gaps")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a run that stopped for several reasons says each and offers a new run", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(DEEP_RUN_IDS.incomplete, { isDetailsOpen: true })
					s.expect(Locator.text("Stopped adding units after wave 2")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Start run" })).toExist()
					s.expect(Locator.text("6 to validate · 2 disproved")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the Problems chip narrows the events to what went wrong", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(DEEP_RUN_IDS.incomplete, {
						isDetailsOpen: true,
						eventFilter: "problems",
					})
					s.expect(
						Locator.text("Hunter failed: the agent did not answer within its time limit"),
					).toExist()
					s.expect(Locator.text("Hunter finished: Attachment names", { exact: false })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a cancelled run reads as cancelled, not as a spend limit stop", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(RUN_IDS.billingCancelled)
					s.expect(Locator.text("Cancelled")).toExist()
					s.expect(Locator.text("Stopped at the org's", { exact: false })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})

describe("security run: writes and reads", () => {
	it("confirming cancel sends it once; a run that already finished says so", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(RUN_IDS.dashboard)
					s.send(Msg.ClickedCancel())
					s.send(Msg.ClickedConfirmCancel()).expectExact(CancelSecurityRun)
					// A second confirm while it runs, and Escape, both keep the one in flight.
					s.keepPending(CancelSecurityRun).send(Msg.ClickedConfirmCancel())
					s.send(Msg.ClosedCancel())
					assert.isTrue(s.model.isCancelOpen)
					const failure = {
						...toLoadFailure(new Error("Not running")),
						code: "security_audit_run_not_in_progress",
					}
					s.fail(CancelSecurityRun, failure).expectExact(ShowToast)
					assert.deepStrictEqual(argsOf(s), {
						type: "error",
						title: "The run had already finished",
						description: failure.message,
					})
					s.resolve(ShowToast, Component.noop)
					assert.isFalse(s.model.isCancelOpen)
				}),
			),
		).resolves.toBeUndefined())

	it("a poll reads the live run's findings too; Try again reads everything", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(RUN_IDS.dashboard)
					s.send(Msg.TickedPoll({ nowMs: NOW + 5000 })).expectExact(RefreshRun)
					assert.deepStrictEqual(argsOf(s), { findings: true })
					s.resolve(RefreshRun, Component.noop)
					s.send(Msg.ClickedRetry()).expectExact(RefreshRun)
					s.resolve(RefreshRun, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a run that finishes reads its results once more and keeps its details open", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(RUN_IDS.dashboard)
					s.send(Msg.SawRunLive({ isLive: true })).expectNone()
					s.send(Msg.SawRunLive({ isLive: false })).expectExact(RefreshRun)
					assert.deepStrictEqual(argsOf(s), { findings: true })
					s.resolve(RefreshRun, Component.noop)
					assert.isTrue(s.model.isDetailsOpen)
				}),
			),
		).resolves.toBeUndefined())

	it("load older asks for events before the oldest one on screen", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(RUN_IDS.dashboard)
					const held = page("held", NOW, 3)
					s.send(Msg.ReceivedEventsPage({ events: held }))
					s.send(Msg.ClickedLoadOlder()).expectExact(FetchOlderEvents)
					const oldest = Arr.getUnsafe(held, 2)
					assert.deepStrictEqual(argsOf(s), {
						runId: Schema.decodeSync(SecurityAuditRunId)(RUN_IDS.dashboard),
						beforeAt: oldest.at,
						beforeId: oldest.id,
					})
					s.resolve(FetchOlderEvents, { events: [] })
					assert.isFalse(s.model.hasMoreOlder)
				}),
			),
		).resolves.toBeUndefined())

	it("a full newer page that does not reach the held events reads older pages until it does", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(RUN_IDS.dashboard)
					const held = page("held", NOW, 3)
					s.send(Msg.ReceivedEventsPage({ events: held }))
					const newer = page("newer", NOW + 1_000_000, EVENTS_PAGE)
					s.send(Msg.ReceivedEventsPage({ events: newer })).expectExact(FetchOlderEvents)
					const oldestNewer = Arr.getUnsafe(newer, EVENTS_PAGE - 1)
					assert.deepStrictEqual(argsOf(s), {
						runId: Schema.decodeSync(SecurityAuditRunId)(RUN_IDS.dashboard),
						beforeAt: oldestNewer.at,
						beforeId: oldestNewer.id,
					})
					// The older page reaches what was held: the gap closes and nothing more is read.
					s.resolve(FetchOlderEvents, {
						events: [event("bridge", oldestNewer.at - 1), ...held],
					}).expectNone()
					assert.strictEqual(s.model.gapUntil, null)
					assert.strictEqual(s.model.eventLog.length, EVENTS_PAGE + 4)
				}),
			),
		).resolves.toBeUndefined())

	it("the backfill stops when the API returns a page that adds nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(RUN_IDS.dashboard)
					s.send(Msg.ReceivedEventsPage({ events: page("held", NOW, 3) }))
					const newer = page("newer", NOW + 1_000_000, EVENTS_PAGE)
					s.send(Msg.ReceivedEventsPage({ events: newer })).expectExact(FetchOlderEvents)
					s.resolve(FetchOlderEvents, { events: newer }).expectNone()
					assert.strictEqual(s.model.gapUntil, null)
					assert.isFalse(s.model.isLoadingOlder)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed older read says so and frees the cursor", () =>
		expect(
			run(
				Effect.gen(function* () {
					const failure = toLoadFailure(new Error("The events could not be read"))
					const s = yield* entered(RUN_IDS.dashboard)
					s.send(Msg.ReceivedEventsPage({ events: page("held", NOW, 3) }))
					s.send(Msg.ClickedLoadOlder()).expectExact(FetchOlderEvents)
					s.fail(FetchOlderEvents, failure).expectExact(ShowToast)
					assert.deepStrictEqual(argsOf(s), {
						type: "error",
						title: "Couldn't load older events",
						description: failure.message,
					})
					s.resolve(ShowToast, Component.noop)
					assert.isFalse(s.model.isLoadingOlder)
				}),
			),
		).resolves.toBeUndefined())
})
