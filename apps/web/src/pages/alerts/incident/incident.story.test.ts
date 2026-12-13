// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { DateTime, Effect, Schema, type Scope } from "effect"
import { AlertRuleId, AlertRulePreviewResponse } from "@maple/domain/http"
import { assert, describe, expect, it } from "vitest"
import { runOf } from "../model/shared/escalation-test-fixtures"
import { incidentRow, INCIDENT_ID, NOW, ORG, ruleRow } from "../../../kit/alert-test-rows"
import { Navigate, ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { incidentAnswer, incidentChecks, incidentPreview, incidentSilence } from "./fixture-wire"
import { incidentFixtureProps, incidentSeed } from "./fixtures"
import { IncidentPageNoDeps } from "./IncidentPage"
import {
	CreateInvestigation,
	IncidentMessage as Msg,
	ReadClock,
	ResolveIncident,
	SetAcknowledged,
	TrackAcknowledged,
} from "./messages"
import { ENGINEER } from "./states"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const rows = <A>(value: ReadonlyArray<A>) => ({ _tag: "Rows" as const, rows: value })
const down = toLoadFailure(new Error("down"))
const MINUTE = 60_000

type Loaded = Readonly<{
	row?: Parameters<typeof incidentRow>[0]
	rule?: Parameters<typeof ruleRow>[1]
	escalation?: ReturnType<typeof runOf> | null
}>

/** The open incident on rule 2 with every read answered (nothing to plot, so no chart mounts). */
const loaded = (fixture: Loaded = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(IncidentPageNoDeps, incidentFixtureProps(ORG, {}))
		s.expectExact(ReadClock).resolve(ReadClock, Msg.ReadClock({ nowMs: NOW }))
		s.given(incidentSeed({}, NOW), {
			incidents: rows([incidentRow(fixture.row)]),
			rules: rows([ruleRow(2, fixture.rule)]),
			states: [],
			grants: ENGINEER,
			chartRuntime: {},
			themeColors: {},
			silences: [],
			deliveries: [],
			escalation: fixture.escalation ?? null,
			activity: [],
			investigation: null,
			checks: { ...incidentChecks(), points: [] },
			preview: new AlertRulePreviewResponse({ ...incidentPreview(), series: [] }),
		})
		return s
	})

type S = Effect.Success<ReturnType<typeof loaded>>

const expectToast = (
	s: S,
	toast: Readonly<{ type: "success" | "error"; title: string; description: string }>,
) => {
	s.expectExact(ShowToast)
	assert.deepStrictEqual(s.pending[0]?.command.args, toast)
	s.resolve(ShowToast, Component.noop)
}

describe("alert incident", () => {
	it("Acknowledge sends one request, shows who is on it and counts the event", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedAcknowledge({ acknowledged: true })).expectExact(SetAcknowledged)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					incidentId: INCIDENT_ID,
					acknowledged: true,
				})
				// A second click while the write runs starts nothing.
				s.keepPending(SetAcknowledged).send(Msg.ClickedAcknowledge({ acknowledged: true }))
				s.expectExact(SetAcknowledged)
				const at = DateTime.formatIso(DateTime.makeUnsafe(NOW - MINUTE))
				s.resolve(
					SetAcknowledged,
					Msg.SucceededAcknowledge({
						acknowledged: true,
						incident: incidentAnswer({ acknowledgedAt: at }),
					}),
				)
				assert.isFalse(s.model.isUpdatingAcknowledgement)
				assert.strictEqual(s.model.patch?.kind, "acknowledged")
				s.expectExact(TrackAcknowledged).resolve(TrackAcknowledged, Component.noop)
				// The acknowledgement moves the escalation and the history: both are read again.
				s.loaded("escalation", null).loaded("activity", [])
			}),
		))

	it("a refused acknowledgement says so and clears the busy state", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedAcknowledge({ acknowledged: false })).resolve(
					SetAcknowledged,
					Msg.FailedAcknowledge({ acknowledged: false, failure: down }),
				)
				assert.isFalse(s.model.isUpdatingAcknowledgement)
				expectToast(s, {
					type: "error",
					title: "Couldn't unacknowledge the incident",
					description: down.message,
				})
			}),
		))

	it("Resolve asks first; while it runs Escape is ignored; then it toasts and closes", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedResolve())
				assert.isTrue(s.model.resolveOpen)
				s.send(Msg.ClickedConfirmResolve()).expectExact(ResolveIncident)
				assert.deepStrictEqual(s.pending[0]?.command.args, { incidentId: INCIDENT_ID })
				s.keepPending(ResolveIncident)
					.send(Msg.ClosedResolveDialog())
					.send(Msg.ClickedConfirmResolve())
				s.expectExact(ResolveIncident)
				assert.isTrue(s.model.resolveOpen)
				s.resolve(
					ResolveIncident,
					Msg.SucceededResolve({ incident: incidentAnswer({ status: "resolved" }) }),
				)
				assert.isFalse(s.model.resolveOpen)
				assert.strictEqual(s.model.patch?.kind, "resolved")
				// The resolve ends the chart's window, so its reads follow.
				s.loaded("checks", { ...incidentChecks(), points: [] })
				s.loaded("preview", new AlertRulePreviewResponse({ ...incidentPreview(), series: [] }))
				s.loaded("escalation", null).loaded("activity", [])
				expectToast(s, {
					type: "success",
					title: "Incident resolved",
					description: "Everyone it notified gets the all-clear.",
				})
			}),
		))

	it("a refused resolve keeps the dialog and says why", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedResolve()).send(Msg.ClickedConfirmResolve())
				s.resolve(ResolveIncident, Msg.FailedResolve({ failure: down }))
				assert.isTrue(s.model.resolveOpen)
				assert.isFalse(s.model.isResolving)
				expectToast(s, {
					type: "error",
					title: "Couldn't resolve the incident",
					description: down.message,
				})
			}),
		))

	it("Investigate starts one investigation and opens it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedInvestigate()).expectExact(CreateInvestigation)
				s.keepPending(CreateInvestigation)
					.send(Msg.ClickedInvestigate())
					.expectExact(CreateInvestigation)
				s.resolve(CreateInvestigation, Msg.SucceededInvestigate({ id: "inv-1" }))
				s.expectExact(Navigate)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					url: "/investigations/inv-1",
					isReplace: false,
				})
				s.resolve(Navigate, Component.noop)
			}),
		))

	it("a refused investigation toasts", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ClickedInvestigate()).resolve(
					CreateInvestigation,
					Msg.FailedInvestigate({ failure: down }),
				)
				assert.isFalse(s.model.isStartingInvestigation)
				expectToast(s, {
					type: "error",
					title: "Couldn't start investigation",
					description: down.message,
				})
			}),
		))

	it("Silence on a service-grouped rule's incident silences only that group, and says when it did", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded({
					row: { group_key: "checkout" },
					rule: { group_by: JSON.stringify(["service.name"]) },
				})
				s.send(Msg.ClickedSilence())
				assert.isTrue(s.model.silenceOpen)
				assert.deepStrictEqual(s.model.silenceScope, {
					_tag: "Fixed",
					label: "Rule 2 · checkout",
					matchers: {
						rule_ids: [Schema.decodeSync(AlertRuleId)(ruleRow(2).id)],
						services: ["checkout"],
					},
				})
				s.send(Msg.CreatedSilence({ silence: incidentSilence() }))
				assert.isFalse(s.model.silenceOpen)
				s.expectExact(ShowToast, ReadClock)
				assert.deepStrictEqual(s.pending[0]?.command.args, {
					type: "success",
					title: "Alerts silenced",
					description: "",
				})
				s.resolve(ShowToast, Component.noop).resolve(
					ReadClock,
					Msg.ReadClock({ nowMs: NOW + MINUTE }),
				)
				// A minute later the chart's window ends later, so its reads follow.
				s.loaded("checks", { ...incidentChecks(), points: [] })
				s.loaded("preview", new AlertRulePreviewResponse({ ...incidentPreview(), series: [] }))
			}),
		))

	it("the clock reads a running chain again once its step is due", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded({
					escalation: runOf("active", {
						nextStepAt: DateTime.formatIso(DateTime.makeUnsafe(NOW + 10 * MINUTE)),
					}),
				})
				s.send(Msg.TickedClock({ nowMs: NOW + 5 * MINUTE }))
				assert.strictEqual(s.model.escalationRefresh, 0)
				s.send(Msg.TickedClock({ nowMs: NOW + 11 * MINUTE }))
				assert.strictEqual(s.model.escalationRefresh, 1)
				// The refresh is a new read of the run.
				s.loaded("escalation", runOf("exhausted"))
				s.send(Msg.TickedClock({ nowMs: NOW + 20 * MINUTE }))
				assert.strictEqual(s.model.escalationRefresh, 1)
			}),
		))

	it("a run that paged another step reads the activity again", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.loaded("escalation", runOf("active", { stepsSent: 1 }))
				assert.strictEqual(s.model.activityRefresh, 0)
				s.loaded("escalation", runOf("active", { stepsSent: 2 }))
				assert.strictEqual(s.model.activityRefresh, 1)
				s.loaded("activity", [])
			}),
		))

	it("a change to the incident's synced row reads the clock again", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				// The first answer the page hears sets the version; a later one that moves the row reads the clock.
				s.loaded(
					"incidents",
					rows([
						incidentRow({ updated_at: DateTime.formatIso(DateTime.makeUnsafe(NOW - 30_000)) }),
					]),
				)
				s.loaded(
					"incidents",
					rows([
						incidentRow({
							updated_at: DateTime.formatIso(DateTime.makeUnsafe(NOW)),
							severity: "warning",
						}),
					]),
				)
				s.expectExact(ReadClock).resolve(ReadClock, Msg.ReadClock({ nowMs: NOW + MINUTE }))
				assert.strictEqual(s.model.nowMs, NOW + MINUTE)
				s.loaded("escalation", null).loaded("activity", [])
				s.loaded("checks", { ...incidentChecks(), points: [] })
				s.loaded("preview", new AlertRulePreviewResponse({ ...incidentPreview(), series: [] }))
			}),
		))

	it("a stalled sync says the incident is unavailable, and Try again reconnects it", async () => {
		await expect(
			story(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(IncidentPageNoDeps, incidentFixtureProps(ORG, {}))
					s.given(incidentSeed({}, NOW), {
						incidents: { _tag: "Unavailable" },
						rules: { _tag: "Unavailable" },
						states: [],
						grants: ENGINEER,
						chartRuntime: {},
						themeColors: {},
						silences: [],
					})
					s.expect(Locator.text("Couldn't load the incident")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" }))
					s.expectExact(ReconnectOrgCollections).resolve(ReconnectOrgCollections, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
