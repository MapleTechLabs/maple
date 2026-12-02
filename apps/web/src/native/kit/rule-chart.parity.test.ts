// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AlertRulePreviewResponse, IsoDateTimeString } from "@maple/domain/http"
import * as Chart from "@maple/views/charts/chart"
import { parityDifference } from "@maple/views/parity/render"
import { rowToAlertIncidentDocument, rowToAlertRuleDocument } from "@maple/web-data/collections/alerts"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { incidentChecksOf, summaryChecksOf } from "../../page/alerts/shared/check-summary"
import { ruleChart, type RuleChartInputs as FoldkitInputs } from "../../page/alerts/shared/rule-chart"
import { incidentRow, NOW, ruleRow } from "../../page/kit/alert-test-rows"
import { incidentChecks, incidentPreview } from "../pages/alerts/incident/fixture-wire"
import { RuleChart } from "./RuleChart"

const HOUR = 3_600_000
const incident = Option.getOrThrow(rowToAlertIncidentDocument(incidentRow()))
const held = Option.getOrThrow(
	rowToAlertIncidentDocument(
		incidentRow({ hold_reason: "no_data", held_since: new Date(NOW - 20 * 60_000).toISOString() }),
	),
)
const rule = Option.getOrThrow(rowToAlertRuleDocument(ruleRow(2), new Map()))
const checks = incidentChecksOf(summaryChecksOf(rule, incidentChecks()), incident)
const preview = incidentPreview()
const multi = new AlertRulePreviewResponse({
	...preview,
	series: [preview.series[0]!, { ...preview.series[0]!, groupKey: "checkout" }],
	wouldFire: [
		{
			groupKey: "checkout",
			start: IsoDateTimeString.make(new Date(NOW - HOUR).toISOString()),
			end: IsoDateTimeString.make(new Date(NOW - HOUR / 2).toISOString()),
			severity: "critical",
		},
	],
})
const truncated = new AlertRulePreviewResponse({
	...preview,
	truncatedToStart: IsoDateTimeString.make(new Date(NOW - HOUR).toISOString()),
})

type Case = Omit<FoldkitInputs<never>, "chart" | "toChartMessage">

const BASE: Case = {
	chartId: "rule-chart",
	colors: {},
	timeZone: "UTC",
	preview,
	threshold: 800,
	comparator: "gt",
	signalType: "p95_latency",
	window: { min: NOW - 2 * HOUR, max: NOW },
}

const CASES: ReadonlyArray<readonly [string, Case]> = [
	["preview", BASE],
	["checks and incidents", { ...BASE, checks, incidents: [incident] }],
	["checks only", { ...BASE, preview: null, checks, incidents: [incident], source: "checks" }],
	["fell back to checks", { ...BASE, preview: null, checks, error: "Preview query failed: timeout" }],
	["held incident", { ...BASE, incidents: [held] }],
	["multi series, would fire", { ...BASE, preview: multi, showWouldFire: true }],
	["truncated", { ...BASE, preview: truncated }],
	["critical and range", { ...BASE, criticalThreshold: 1200, thresholdUpper: 1500 }],
	["below", { ...BASE, comparator: "lt", criticalThreshold: 200 }],
	["loading", { ...BASE, preview: null, isLoading: true }],
	["loading text", { ...BASE, preview: null, isLoading: true, loadingText: "Fill in the query" }],
	["error", { ...BASE, preview: null, error: "Syntax error" }],
	["empty", { ...BASE, preview: null }],
	["empty text", { ...BASE, preview: null, emptyText: { title: "Nothing yet", hint: undefined } }],
	["coverage, selected", { ...BASE, checks, railCoverage: "3 of 60 windows", selectedBucket: 55 }],
]

describe("rule chart parity", () => {
	it.each(CASES)("%s", async (_name, inputs) => {
		const chart = Chart.init()
		expect(
			await parityDifference(
				(h) => ruleChart(h, { ...inputs, chart, toChartMessage: (message) => message }),
				(h) => RuleChart(h, { ...inputs, model: chart, onMessage: (message) => message }),
			),
		).toBeNull()
	})

	it("a rail with a select handler draws its cells as buttons", async () => {
		const chart = Chart.init()
		const inputs = { ...BASE, checks, selectedBucket: 3 }
		expect(
			await parityDifference(
				(h) =>
					ruleChart(h, {
						...inputs,
						chart,
						toChartMessage: (message) => message,
						onSelectBucket: () => Chart.Message.CompletedMountChart(),
					}),
				(h) =>
					RuleChart(h, {
						...inputs,
						model: chart,
						onMessage: (message) => message,
						onSelectBucket: () => Chart.Message.CompletedMountChart(),
					}),
			),
		).toBeNull()
	})
})
