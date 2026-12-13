// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// An incident an alert flow opened: named after the flow, linked to the flow and its run in the
// alertFlows rollout, and to its rule once the rollout is withdrawn.
import { AlertRulePreviewResponse } from "@maple/domain/http"
import { V2AlertIncidentEvent } from "@maple/domain/http/v2"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { DateTime, Array as Arr, Effect, Schema, type Scope, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { incidentRow, NOW, ORG, ruleRow } from "../../../kit/alert-test-rows"
import { incidentChecks, incidentPreview } from "./fixture-wire"
import { incidentFixtureProps, incidentSeed } from "./fixtures"
import { IncidentPageNoDeps } from "./IncidentPage"
import { breadcrumbsOf } from "./state"
import { ENGINEER } from "./states"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const rows = <A>(value: ReadonlyArray<A>) => ({ _tag: "Rows" as const, rows: value })

const FLOW_ID = "0199d000-0000-7000-8000-000000000001"
const RUN_ID = "0199d000-0000-7000-8000-000000000002"
const FLOW_ROW = incidentRow({ rule_name: "Checkout, confirmed", flow_id: FLOW_ID, flow_run_id: RUN_ID })

type Fixture = Readonly<{
	hasAlertFlows: boolean
	row?: ReturnType<typeof incidentRow>
	activity?: ReadonlyArray<V2AlertIncidentEvent>
}>

/** The flow's incident and the rule that started it, every read answered. */
const loaded = (fixture: Fixture) =>
	Effect.gen(function* () {
		const props = incidentFixtureProps(ORG, {})
		const s = yield* HtmlScene.make(IncidentPageNoDeps, {
			...props,
			context: { ...props.context, hasAlertFlows: fixture.hasAlertFlows },
		})
		s.given(incidentSeed({}, NOW), {
			incidents: rows([fixture.row ?? FLOW_ROW]),
			rules: rows([ruleRow(2)]),
			states: [],
			grants: ENGINEER,
			chartRuntime: {},
			themeColors: {},
			silences: [],
			deliveries: [],
			escalation: null,
			activity: fixture.activity ?? [],
			investigation: null,
			// Nothing to plot, so no chart mounts: these checks are about the header and timeline.
			checks: { ...incidentChecks(), points: [] },
			preview: new AlertRulePreviewResponse({ ...incidentPreview(), series: [] }),
		})
		return s
	})

/** The crumbs the page reports for the flow's incident. */
const crumbsOf = (hasAlertFlows: boolean) =>
	breadcrumbsOf({
		props: { incidentId: FLOW_ROW.id, context: { hasAlertFlows } },
		model: { nowMs: NOW, patch: null },
		queries: {
			incidents: AsyncResult.success(rows([FLOW_ROW])),
			rules: AsyncResult.success(rows([ruleRow(2)])),
			states: AsyncResult.success([]),
		},
	})

const isToFlow = (crumb: { readonly href?: string | undefined }) =>
	Str.includes("/alerts/flows/")(crumb.href ?? "")

describe("alert incident opened by an alert flow", () => {
	it("is named after the flow and links to the flow and its run, with the rule that started it", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded({ hasAlertFlows: true })
					s.expect(HtmlLocator.role("heading", { name: "Checkout, confirmed" })).toExist()
					s.expect(HtmlLocator.role("link", { name: "Alert flow" })).toExist()
					s.expect(HtmlLocator.role("link", { name: "This run" })).toExist()
					s.expect(Locator.text("· started by Rule 2")).toExist()
				}),
			),
		).resolves.toBeUndefined()
		expect(Arr.map(crumbsOf(true), (crumb) => crumb.label)).toEqual([
			"Alerts",
			"Checkout, confirmed",
			"Incident",
		])
		expect(Arr.some(crumbsOf(true), isToFlow)).toBe(true)
	})

	it("once the org's alert flows are withdrawn, the incident links to its rule, not the flow", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded({ hasAlertFlows: false })
					s.expect(HtmlLocator.role("link", { name: "This run" })).toBeAbsent()
					s.expect(HtmlLocator.role("link", { name: "Alert flow" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
		expect(Arr.some(crumbsOf(false), isToFlow)).toBe(false)
	})

	it("Maple's own resolve gives its reason on the one Resolved row", async () => {
		const resolvedAt = DateTime.formatIso(DateTime.makeUnsafe(NOW - 60_000))
		const handed = Schema.decodeSync(V2AlertIncidentEvent)({
			id: "evt_tC4d9V79DCDzgbGKhAnff9",
			object: "alert_incident_event",
			incident_id: "inc_tC4d9V79DCDzgbGKhAnff9",
			type: "resolved",
			actor: null,
			source: null,
			detail: "Handed to alert flow Checkout, confirmed",
			created_at: resolvedAt,
		})
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded({
						hasAlertFlows: true,
						row: incidentRow({ status: "resolved", resolved_at: resolvedAt }),
						activity: [handed],
					})
					s.expect(Locator.text("Handed to alert flow Checkout, confirmed · after ")).toExist()
					s.expect(Locator.text("Resolved")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
