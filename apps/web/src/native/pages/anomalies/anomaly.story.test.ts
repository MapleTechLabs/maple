// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { Navigate, ShowToast } from "../../app-requests"
import { LoadChartRuntime } from "@maple/views/kit/charts/ChartEnv"
import { ChartRuntimeMessage } from "@maple/views/charts/chart-runtime"
import { AnomalyPageNoDeps } from "./AnomalyPage"
import { errorIssueFromV2 } from "../../../data/error-issues"
import { ANOMALY_ID, ANOMALY_NOW, anomalyIncident, anomalyTimeseries, LINK_ISSUES } from "./fixture-wire"
import { anomalyFixtureProps } from "./fixtures"
import {
	AnomalyMessage,
	CreateInvestigation,
	ReadClock,
	RefreshAnomaly,
	ResolveIncident,
	SetIncidentIssue,
} from "./messages"

const props = anomalyFixtureProps("org_story")
const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const down = toLoadFailure(new Error("down"))

/** The page entered, its clock and chart runtime read, and the open incident answered. */
const entered = Effect.gen(function* () {
	const s = yield* Story.make(AnomalyPageNoDeps, props)
	s.expectExact(ReadClock, LoadChartRuntime)
		.resolve(ReadClock, AnomalyMessage.ReadClock({ nowMs: ANOMALY_NOW }))
		.resolve(LoadChartRuntime, ChartRuntimeMessage.CompletedLoadChartRuntime())
	s.loaded("incident", anomalyIncident())
	// The series is read once the incident answers.
	s.loaded("timeseries", anomalyTimeseries())
	return s
})

const expectToast = (
	s: Effect.Success<typeof entered>,
	toast: Readonly<{ type: "success" | "error"; title: string; description: string }>,
) => {
	s.expectExact(ShowToast)
	assert.deepStrictEqual(s.pending[0]?.command.args, toast)
	s.resolve(ShowToast, Component.noop)
}

describe("anomaly page", () => {
	it("entry reads the clock and the chart runtime; the series follows the incident", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				assert.strictEqual(s.model.nowMs, ANOMALY_NOW)
				assert.strictEqual(s.model.chartRuntime._tag, "Ready")
				assert.strictEqual(s.queries.timeseries._tag, "Success")
			}),
		))

	it("resolving sends one request, then toasts and closes the dialog", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				s.send(AnomalyMessage.ClickedResolve())
				assert.isTrue(s.model.resolveOpen)
				s.send(AnomalyMessage.ClickedConfirmResolve()).expectExact(ResolveIncident)
				assert.deepStrictEqual(s.pending[0]?.command.args, { id: ANOMALY_ID })
				// A second confirm while the write runs starts nothing, and the dialog stays.
				s.keepPending(ResolveIncident)
					.send(AnomalyMessage.ClickedConfirmResolve())
					.send(AnomalyMessage.ClosedResolveDialog())
					.expectExact(ResolveIncident)
				assert.isTrue(s.model.resolveOpen)
				s.resolve(ResolveIncident, AnomalyMessage.SucceededResolve())
				assert.isFalse(s.model.resolveOpen)
				assert.strictEqual(s.model.busy, null)
				expectToast(s, { type: "success", title: "Anomaly resolved", description: "" })
			}),
		))

	it("a refused resolve toasts and clears the busy state", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				s.send(AnomalyMessage.ClickedConfirmResolve()).resolve(
					ResolveIncident,
					AnomalyMessage.FailedResolve({ failure: down }),
				)
				assert.strictEqual(s.model.busy, null)
				expectToast(s, { type: "error", title: "Resolve failed", description: down.message })
			}),
		))

	it("Open investigation navigates to the new investigation", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				s.send(AnomalyMessage.ClickedInvestigate()).expectExact(CreateInvestigation)
				assert.strictEqual(s.model.busy, "investigate")
				s.resolve(CreateInvestigation, AnomalyMessage.SucceededInvestigate({ id: "inv-1" }))
				s.expectExact(Navigate)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					url: "/investigations/inv-1",
					isReplace: false,
				})
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("the link dialog reads the service's issues, then all of them", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				s.send(AnomalyMessage.ClickedLinkIssue())
				assert.isTrue(s.model.linkOpen)
				s.loaded("linkIssues", LINK_ISSUES)
				s.send(AnomalyMessage.ToggledLinkScope())
				assert.isTrue(s.model.linkAllServices)
				// A new scope is a new read, its old list dropped.
				assert.strictEqual(s.queries.linkIssues._tag, "Initial")
				s.loaded("linkIssues", LINK_ISSUES)
			}),
		))

	it("linking toasts and closes the dialog; a failed link keeps it open", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				const issueId = errorIssueFromV2(Arr.getUnsafe(LINK_ISSUES, 1)).id
				s.send(AnomalyMessage.ClickedLinkIssue()).loaded("linkIssues", LINK_ISSUES)
				s.send(AnomalyMessage.SelectedLinkIssue({ issueId })).expectExact(SetIncidentIssue)
				assert.deepStrictEqual(s.pending[0]?.command.args, { id: ANOMALY_ID, issueId })
				s.resolve(SetIncidentIssue, AnomalyMessage.FailedSetIssue({ issueId, failure: down }))
				assert.isTrue(s.model.linkOpen)
				expectToast(s, { type: "error", title: "Link failed", description: down.message })
				s.send(AnomalyMessage.SelectedLinkIssue({ issueId })).resolve(
					SetIncidentIssue,
					AnomalyMessage.SucceededSetIssue({ issueId }),
				)
				assert.isFalse(s.model.linkOpen)
				expectToast(s, { type: "success", title: "Linked to issue", description: "" })
			}),
		))

	it("unlinking toasts", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				s.send(AnomalyMessage.ClickedUnlink()).expectExact(SetIncidentIssue)
				assert.deepStrictEqual(s.pending[0]?.command.args, { id: ANOMALY_ID, issueId: null })
				s.resolve(SetIncidentIssue, AnomalyMessage.SucceededSetIssue({ issueId: null }))
				expectToast(s, { type: "success", title: "Issue unlinked", description: "" })
			}),
		))

	it("a live tick reads the clock and refreshes the incident and its series", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered
				const later = ANOMALY_NOW + 30 * 86_400_000
				s.subscription("live:true", AnomalyMessage.TickedLiveRefresh({ nowMs: later })).expectExact(
					RefreshAnomaly,
				)
				assert.strictEqual(s.model.nowMs, later)
				s.resolve(RefreshAnomaly, Component.noop)
			}),
		))
})
