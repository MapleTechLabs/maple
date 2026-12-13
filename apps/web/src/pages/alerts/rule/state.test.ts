// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AlertRuleId } from "@maple/domain/http"
import { DateTime, Array as Arr, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, test } from "vitest"
import { incidentRow, NOW, ruleId, ruleRow } from "../../../kit/alert-test-rows"
import { breadcrumbsOf, stateOf } from "./state"

const iso = (msBefore: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - msBefore))
const incident = (id: string, rule: number, msBefore: number) =>
	incidentRow({ id, rule_id: ruleId(rule), last_triggered_at: iso(msBefore) })
const live = <A>(rows: ReadonlyArray<A>) => AsyncResult.success({ _tag: "Rows" as const, rows })

const stateFor = (
	rules: AsyncResult.AsyncResult<
		| Readonly<{ _tag: "Rows"; rows: ReadonlyArray<ReturnType<typeof ruleRow>> }>
		| Readonly<{ _tag: "Unavailable" }>
	>,
) =>
	stateOf({
		props: { ruleId: Schema.decodeSync(AlertRuleId)(ruleId(2)), search: {} },
		queries: {
			window: AsyncResult.initial(),
			rules,
			incidents: live([
				incident("0199a003-0000-7000-8000-000000000001", 2, 60_000),
				incident("0199a003-0000-7000-8000-000000000002", 3, 30_000),
				incident("0199a003-0000-7000-8000-000000000003", 2, 10_000),
			]),
			states: AsyncResult.success([]),
			destinations: AsyncResult.success([]),
			deliveries: AsyncResult.success([]),
		},
	})

describe("alert rule state", () => {
	test("lists only this rule's incidents, latest trigger first", () => {
		expect(Arr.map(stateFor(live([ruleRow(2), ruleRow(3)])).incidents, (i) => i.id)).toEqual([
			"0199a003-0000-7000-8000-000000000003",
			"0199a003-0000-7000-8000-000000000001",
		])
	})

	test("the crumbs go through Rules to the rule, or say why there is none", () => {
		const label = (rules: Parameters<typeof stateFor>[0]) => breadcrumbsOf(stateFor(rules))[2]?.label
		expect(breadcrumbsOf(stateFor(live([ruleRow(2, { name: "Checkout p95" })])))).toEqual([
			{ label: "Alerts", href: "/alerts" },
			{ label: "Rules", href: "/alerts/rules" },
			{ label: "Checkout p95" },
		])
		expect(label(live([]))).toBe("Not found")
		expect(label(AsyncResult.initial())).toBe("Loading…")
		expect(label(AsyncResult.success({ _tag: "Unavailable" as const }))).toBe("Unavailable")
	})
})
