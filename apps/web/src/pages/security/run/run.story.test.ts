// The Foldkit run scene tests, on the Effect UI page: what the run reported, how it ran, cancel,
// the event log's paging and gap filling, and the reads a finished run takes once more.
import type { SecurityAuditEvent } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { SecurityAuditRunId } from "@maple/domain/security-audit"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Number as Num, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import {
	DEEP_RUN_IDS,
	eventsOf,
	labTargetsOf,
	RUN_IDS,
	runDetailOf,
	runFindingsOf,
	settingsOf,
	unitsOf,
} from "../../../lab/security-fixture"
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
		settings: settingsOf(NOW),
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
		s.loaded("settings", answers.settings)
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

it("security run: what it reported", async () => {
	// a finished run leads with its findings by severity and folds how it ran
	await expect(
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
	).resolves.toBeUndefined()

	// an earlier run still lists a finding a later run saw again, as new to it
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn(RUN_IDS.billingCancelled)
				s.expect(Locator.text("Refund endpoint skips the invoice ownership check")).toExist()
				s.expect(Locator.text("New")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a severity tab narrows the list to its group
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn(RUN_IDS.billing, { severity: "high" })
				s.expect(Locator.text("Webhook replay accepted after signature window")).toExist()
				s.expect(Locator.text("Refund endpoint skips the invoice ownership check")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()

	// disproved findings start folded and open on their header
	await expect(
		run(
			Effect.gen(function* () {
				const folded = yield* drawn(RUN_IDS.billing)
				folded.expect(Locator.text("Admin export reachable without role check")).toBeAbsent()
				const open = yield* drawn(RUN_IDS.billing, { collapsed: [] })
				open.expect(Locator.text("Admin export reachable without role check")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a finding opens in the side sheet with its record
	await expect(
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
	).resolves.toBeUndefined()
})

it("security run: how it ran", async () => {
	// a live run shows hunting as the active phase and offers Cancel run
	await expect(
		run(
			Effect.gen(function* () {
				const phases = phasesOf(runDetailOf(NOW, RUN_IDS.dashboard))
				assert.strictEqual(Arr.getUnsafe(phases, 1).state, "active")
				const s = yield* drawn(RUN_IDS.dashboard)
				s.expect(Locator.text("Coverage ledger")).toExist()
				s.expect(HtmlLocator.role("button", { name: "Cancel run" })).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a quick run stopped by the org's spend limit marks hunting with gaps and skips verification
	await expect(
		run(
			Effect.gen(function* () {
				const phases = phasesOf(runDetailOf(NOW, RUN_IDS.billing))
				assert.deepStrictEqual(
					Arr.map(phases, (phase) => phase.state),
					["done", "warn", "done", "skipped", "done"],
				)
				const s = yield* drawn(RUN_IDS.billing, { isDetailsOpen: true })
				s.expect(Locator.text("Stopped at the organization's monthly spend limit")).toExist()
				s.expect(HtmlLocator.role("link", { name: "Raise the limit" })).toExist()
				s.expect(Locator.text("Gaps")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a run that stopped for several reasons says each and offers a new run
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn(DEEP_RUN_IDS.incomplete, { isDetailsOpen: true })
				s.expect(Locator.text("Stopped adding units after wave 2")).toExist()
				s.expect(HtmlLocator.role("button", { name: "Start run" })).toExist()
				s.expect(Locator.text("6 to validate · 2 disproved")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// the Problems chip narrows the events to what went wrong
	await expect(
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
	).resolves.toBeUndefined()

	// a cancelled run reads as cancelled, not as a spend limit stop
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn(RUN_IDS.billingCancelled)
				s.expect(Locator.text("Cancelled")).toExist()
				s.expect(Locator.text("Stopped at the organization's", { exact: false })).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})

it("security run: what a live run is doing", async () => {
	// hunting: the wave, its agents by the unit each works on, and the month's limit
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn(RUN_IDS.dashboard)
				s.expect(Locator.text("Hunting, wave 2")).toExist()
				s.expect(Locator.text("GET /share/:token")).toExist()
				s.expect(Locator.text("2 now, 186 started")).toExist()
				s.expect(Locator.text("Kept for checks")).toExist()
				s.expect(Locator.text("No activity for", { exact: false })).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()

	// the bar follows the units closed, whatever page of events the log holds
	const hunting = Arr.getUnsafe(phasesOf(runDetailOf(NOW, RUN_IDS.dashboard)), 1)
	assert.deepStrictEqual(
		{ state: hunting.state, percent: Num.round(hunting.fraction * 100, 0), detail: hunting.detail },
		{ state: "active", percent: 43, detail: "64 of 148 units closed" },
	)

	// the last pass counts the claims it got through
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn(DEEP_RUN_IDS.checking)
				s.expect(Locator.text("Checking the last claims")).toExist()
				s.expect(Locator.text("claim 8")).toExist()
				const checking = Arr.getUnsafe(phasesOf(runDetailOf(NOW, DEEP_RUN_IDS.checking)), 2)
				assert.deepStrictEqual(checking, {
					name: "Validation",
					state: "active",
					detail: "6 of 12 claims checked",
					fraction: 0.5,
				})
			}),
		),
	).resolves.toBeUndefined()

	// a run silent for longer than an agent may work says so
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn(RUN_IDS.dashboard, { nowMs: NOW + 2 * 3_600_000 })
				s.expect(Locator.text("No activity for 2h 00m")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// a run that finished inside its limit says what it left out, and is not a failure
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn(DEEP_RUN_IDS.withinLimit)
				s.expect(Locator.text("Finished within its limit, with 18 units left out")).toExist()
				s.expect(HtmlLocator.role("link", { name: "Raise the limit" })).toExist()
				s.expect(Locator.text("Agents at work")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})

describe("security run: writes and reads", () => {
	it("confirming cancel sends it once; a run that already finished says so", async () => {
		await expect(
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
		).resolves.toBeUndefined()

		// a poll reads the live run's findings too; Try again reads everything
		await expect(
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
		).resolves.toBeUndefined()

		// a run that finishes reads its results once more and keeps its details open
		await expect(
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
		).resolves.toBeUndefined()

		// load older asks for events before the oldest one on screen
		await expect(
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
		).resolves.toBeUndefined()

		// a full newer page that does not reach the held events reads older pages until it does
		await expect(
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
		).resolves.toBeUndefined()

		// the backfill stops when the API returns a page that adds nothing
		await expect(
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
		).resolves.toBeUndefined()
	})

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
