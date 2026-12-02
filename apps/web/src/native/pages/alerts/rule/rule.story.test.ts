// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { incidentRow, NOW, ORG, ruleRow, stateRow } from "../../../../page/kit/alert-test-rows"
import { Navigate, ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { ruleCheck, rulePage, rulePreview } from "./fixture-wire"
import { fixtureWindow, ruleFixtureProps, ruleSeed } from "./fixtures"
import {
	CompleteReloadSpin,
	FetchBucketChecks,
	LoadMoreChecks,
	OpenRuleInvestigation,
	ReadClock,
	RefreshRule,
	RuleMessage as Msg,
	ToggleRuleEnabled,
} from "./messages"
import { RulePageNoDeps } from "./RulePage"
import { ENGINEER } from "./states"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const rows = <A>(value: ReadonlyArray<A>) => ({ _tag: "Rows" as const, rows: value })
const down = toLoadFailure(new Error("down"))

type Fixture = Readonly<{
	rule?: Parameters<typeof ruleRow>[1]
	incidents?: ReadonlyArray<ReturnType<typeof incidentRow>>
	cursor?: string | null
}>

/** Rule 2 with every read answered, its clock read at `NOW`. */
const loaded = (fixture: Fixture = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(RulePageNoDeps, ruleFixtureProps(ORG, {}))
		s.expectExact(ReadClock).resolve(ReadClock, Msg.ReadClock({ nowMs: NOW }))
		s.given(ruleSeed({}), {
			window: { window: fixtureWindow({}), nowMs: NOW },
			rules: rows([ruleRow(2, fixture.rule)]),
			incidents: rows(fixture.incidents ?? []),
			states: [stateRow(2)],
			destinations: [],
			grants: ENGINEER,
			chartRuntime: {},
			themeColors: {},
			silences: [],
			deliveries: [],
			checks: rulePage(undefined, fixture.cursor ?? null),
			preview: rulePreview(),
		})
		return s
	})

type S = Effect.Success<ReturnType<typeof loaded>>

const expectToast = (s: S, title: string, description = "") => {
	s.expectExact(ShowToast)
	assert.deepStrictEqual(s.pending[0]?.command.args, { type: "error", title, description })
	s.resolve(ShowToast, Component.noop)
}

const expectNavigate = (s: S, url: string) => {
	s.expectExact(Navigate)
	assert.deepStrictEqual(s.pending[0]?.command.args, { url, isReplace: false })
	s.resolve(Navigate, Component.noop)
}

describe("alert rule", () => {
	it("Load 100 more asks once with the page's cursor; a new window drops the late answer", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded({ cursor: "cursor-a" })
				s.send(Msg.ClickedLoadMoreChecks()).expectExact(LoadMoreChecks)
				assert.include(s.pending[0]?.command.args, {
					cursor: "cursor-a",
					status: "all",
					generation: 0,
				})
				s.keepPending(LoadMoreChecks).send(Msg.ClickedLoadMoreChecks()).expectExact(LoadMoreChecks)
				// The window moved: the panel starts over, and the old page's answer is dropped.
				s.send(Msg.ChangedWindow())
				s.resolve(
					LoadMoreChecks,
					Msg.CompletedLoadMoreChecks({
						generation: 0,
						page: { checks: [ruleCheck(30)], nextCursor: "b" },
					}),
				)
				assert.deepStrictEqual(s.model.extraChecks, [])
				assert.isNull(s.model.cursorOverride)
				assert.strictEqual(s.model.checksGeneration, 1)
			}),
		))

	it("the next page's cursor follows the last one loaded, and a failed page toasts", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded({ cursor: "cursor-a" })
				s.send(Msg.ClickedLoadMoreChecks()).resolve(
					LoadMoreChecks,
					Msg.CompletedLoadMoreChecks({
						generation: 0,
						page: { checks: [ruleCheck(30)], nextCursor: "cursor-b" },
					}),
				)
				assert.lengthOf(s.model.extraChecks, 1)
				s.send(Msg.ClickedLoadMoreChecks()).expectExact(LoadMoreChecks)
				assert.include(s.pending[0]?.command.args, { cursor: "cursor-b" })
				s.resolve(LoadMoreChecks, Msg.CompletedLoadMoreChecks({ generation: 0, page: null }))
				assert.isFalse(s.model.isLoadingMoreChecks)
				expectToast(s, "Couldn't load more alert checks")
			}),
		))

	it("a status filter starts the checks panel over", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedCheckStatusFilter({ filter: "breached" }))
				assert.strictEqual(s.model.checkStatusFilter, "breached")
				assert.strictEqual(s.model.checksGeneration, 1)
			}),
		))

	it("a rail bucket reads only its own span and drops an answer for an older pick", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedRailBucket({ index: 59 })).expectExact(FetchBucketChecks)
				assert.include(s.pending[0]?.command.args, {
					request: 1,
					since: "2026-10-01T11:36:00.000Z",
					until: "2026-10-01T12:00:00.000Z",
				})
				s.keepPending(FetchBucketChecks).send(Msg.ClickedRailBucket({ index: 58 }))
				s.resolve(
					FetchBucketChecks,
					Msg.CompletedFetchBucketChecks({ request: 1, checks: [ruleCheck(30)] }),
				)
				assert.deepStrictEqual(s.model.bucketChecks, [])
				assert.isTrue(s.model.isBucketLoading)
				s.resolve(FetchBucketChecks, Msg.CompletedFetchBucketChecks({ request: 2, checks: null }))
				assert.isFalse(s.model.isBucketLoading)
				expectToast(s, "Couldn't load checks for that bucket")
				s.send(Msg.ClickedClearBucket())
				assert.isNull(s.model.selectedBucket)
			}),
		))

	it("a disabled rule's Enable asks once, and a refusal toasts", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded({ rule: { enabled: false } })
				s.send(Msg.ClickedToggleEnabled()).expectExact(ToggleRuleEnabled)
				assert.include(s.pending[0]?.command.args, { isEnabled: true })
				s.keepPending(ToggleRuleEnabled)
					.send(Msg.ClickedToggleEnabled())
					.expectExact(ToggleRuleEnabled)
				s.resolve(ToggleRuleEnabled, Msg.CompletedToggleEnabled({ failure: down }))
				assert.isFalse(s.model.isTogglingRule)
				expectToast(s, "Couldn't update rule", down.message)
			}),
		))

	it("an incident's Open investigation starts one seeded with the rule, then opens it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded({ incidents: [incidentRow({ rule_name: "Rule 2" })] })
				s.send(Msg.PickedIncidentAction({ incidentId: incidentRow().id, action: "investigate" }))
				s.expectExact(OpenRuleInvestigation)
				const args = s.pending[0]?.command.args
				assert.deepInclude(args, {
					payload: {
						subject: { type: "incident", incident_kind: "alert", incident_id: incidentRow().id },
						snapshot: {
							title: "Rule 2",
							scope: "__total__",
							status: "open",
							severity: "critical",
							facts: [
								{ label: "Signal", value: "P95 latency" },
								{ label: "Observed", value: "1.84s" },
								{ label: "Threshold", value: "800ms" },
							],
							references: [],
							incidentStartedAt: incidentRow().first_triggered_at,
							incidentEndedAt: null,
						},
					},
				})
				s.resolve(OpenRuleInvestigation, Msg.SucceededOpenInvestigation({ id: "inv-1" }))
				assert.isFalse(s.model.isOpeningInvestigation)
				expectNavigate(s, "/investigations/inv-1")
				s.send(Msg.PickedIncidentAction({ incidentId: incidentRow().id, action: "all" }))
				expectNavigate(s, "/alerts")
			}),
		))

	it("Reload re-reads the window up to now and refreshes every read, its spinner held a moment", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedReload()).expectExact(RefreshRule, CompleteReloadSpin)
				assert.strictEqual(s.model.refreshVersion, 1)
				assert.isTrue(s.model.isReloading)
				// The window is read again for the new version.
				s.loaded("window", { window: fixtureWindow({}), nowMs: NOW + 60_000 })
				s.resolve(RefreshRule, Component.noop).resolve(
					CompleteReloadSpin,
					Msg.CompletedReloadSpin({ version: 1 }),
				)
				assert.isFalse(s.model.isReloading)
			}),
		))

	it("a picked range goes into the URL; a refused one toasts; reset goes back to 24h", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(
					Msg.PickedTimeRange({
						patch: { timePreset: "7d", startTime: undefined, endTime: undefined },
					}),
				)
				expectNavigate(s, "/alerts/rules/0199a002-0000-7000-8000-000000000002?timePreset=7d")
				s.send(Msg.RejectedTimeRange({ maxRangeSeconds: 30 * 86_400 }))
				expectToast(s, "This page supports a maximum range of 30 days")
				s.send(Msg.ClickedResetTimeRange())
				expectNavigate(s, "/alerts/rules/0199a002-0000-7000-8000-000000000002?timePreset=24h")
			}),
		))

	it("Silence opens a fresh form each time; a refused silence toasts", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedSilence())
				assert.isTrue(s.model.silenceOpen)
				assert.strictEqual(s.model.silenceOpening, 1)
				s.send(Msg.ClosedSilence()).send(Msg.ClickedSilence())
				assert.strictEqual(s.model.silenceOpening, 2)
				s.send(Msg.FailedSilence({ message: "nope" }))
				expectToast(s, "Couldn't silence alerts", "nope")
			}),
		))
})

describe("alert rule sync", () => {
	it("Try again on a stalled sync asks the app to reconnect its collections", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedReconnect()).expectExact(ReconnectOrgCollections)
				assert.deepStrictEqual(s.pending[0]?.command.args, {})
				s.resolve(ReconnectOrgCollections, Component.noop)
			}),
		))
})
