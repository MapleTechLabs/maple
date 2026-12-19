import { Component } from "effect/ui"

import { Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { DateTime, Effect, Schema, type Scope } from "effect"
import { AlertRuleId, AlertRulePreviewResponse } from "@maple/domain/http"
import { assert, describe, it } from "vitest"
import { runOf } from "../model/shared/escalation-test-fixtures"
import { incidentRow, INCIDENT_ID, NOW, ORG, ruleRow } from "../../../kit/alert-test-rows"
import { ShowToast } from "../../../app-requests"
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
	it("Acknowledge sends one request, shows who is on it and counts the event", async () => {
		await story(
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
		)

		// Resolve asks first; while it runs Escape is ignored; then it toasts and closes
		await story(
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
		)

		// a refused investigation toasts
		await story(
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
		)

		// Silence on a service-grouped rule's incident silences only that group, and says when it did
		await story(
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
		)
	})

	it("the clock reads a running chain again once its step is due", async () => {
		await story(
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
		)

		// a change to the incident's synced row reads the clock again
		await story(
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
		)
	})
})
