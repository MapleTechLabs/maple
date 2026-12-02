// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { AnnotationSegment } from "@maple/domain/chat-annotations"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import { approvalCard } from "../../../../page/investigations/conversation/kit/view-cards"
import { inlineCard } from "../../../../page/investigations/conversation/kit/view-inline"
import { held, nulls, pair } from "./parity-pairs"
import { ApprovalCard } from "./view-cards"
import { InlineCard } from "./view-inline"

const NOW = Date.parse("2026-10-01T12:00:00.000Z")

type Card = Exclude<AnnotationSegment, { type: "text" }>

const CARDS: ReadonlyArray<Card> = [
	{
		type: "trace",
		data: {
			id: "4bf92f3577b34da6a3ce929d0e0e4736",
			name: "POST /checkout",
			durationMs: 1820,
			hasError: true,
			spanCount: 42,
			services: ["checkout", "payments", "inventory", "email"],
		},
	},
	{ type: "trace", data: { id: "abc", name: "GET /", durationMs: 4 } },
	{ type: "service", data: { name: "checkout", throughputRpm: 1240, errorRate: 4.5, p95Ms: 820 } },
	{ type: "service", data: { name: "payments", p99Ms: 2400 } },
	{ type: "service", data: { name: "bare" } },
	{
		type: "error",
		data: { errorType: "TimeoutError", count: 312, affectedServices: ["checkout", "payments"] },
	},
	{ type: "error", data: { errorType: "Bare" } },
	{
		type: "log",
		data: {
			severity: "ERROR",
			body: "payment provider timed out after 30s",
			serviceName: "payments",
			timestamp: "2026-10-01T11:58:00Z",
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
		},
	},
	{ type: "log", data: { severity: "info", body: "started" } },
]

const WIDGETS = JSON.stringify([
	{
		visualization: "chart",
		display: { title: "Latency" },
		params: { source: "traces", group_by: "service" },
	},
	{ visualization: "stat", title: "Errors" },
])

const APPROVALS: ReadonlyArray<readonly [string, unknown]> = [
	["create_dashboard", { name: "Checkout", description: "Golden signals", widgets: WIDGETS }],
	["create_dashboard", { name: "Templated", template: "service-overview" }],
	["update_dashboard", { dashboard_id: "dash_1", name: "Renamed", description: "New", time_range: "24h" }],
	["update_dashboard", { dashboard_id: "dash_1", dashboard_json: JSON.stringify({ widgets: [] }) }],
	[
		"add_dashboard_widget",
		{ dashboard_id: "dash_1", widget: JSON.stringify({ title: "p95", visualization: "chart" }) },
	],
	["update_dashboard_widget", { dashboard_id: "dash_1", widget_id: "w_1", title: "p99" }],
	["remove_dashboard_widget", { dashboard_id: "dash_1", widget_id: "w_1" }],
	["reorder_dashboard_widgets", { dashboard_id: "dash_1", widget_ids: JSON.stringify(["w_2", "w_1"]) }],
	[
		"update_alert_rule",
		{ ruleId: "rule_9182", muteUntil: "2026-10-07T14:05:00Z", enabled: false, tags: ["a"] },
	],
	["delete_monitor", {}],
]

type ApprovalState = Readonly<{ resolved?: "applied" | "denied"; isRawOpen?: boolean; isDeciding?: boolean }>

const approvalOptions = ([toolName, input]: readonly [string, unknown], state: ApprovalState) => ({
	toolName,
	input,
	timeZone: "America/New_York",
	resolved: state.resolved,
	isRawOpen: state.isRawOpen ?? false,
	isDeciding: state.isDeciding ?? false,
	onToggleRaw: { raw: true },
	onApprove: { approve: true },
	onDeny: { deny: true },
})

describe("chat card parity", () => {
	it("draws every inline card", async () => {
		expect(
			await held("inline-cards", 
				Arr.map(CARDS, (card) =>
					pair(
						(h) => inlineCard(h, card, "UTC", NOW),
						(h) => InlineCard(h, card, "UTC", NOW),
					),
				),
			),
		).toEqual(nulls(CARDS.length))
	})

	it("draws every approval summary", async () => {
		expect(
			await held("approval-summaries", 
				Arr.map(APPROVALS, (entry) =>
					pair(
						(h) => approvalCard(h, approvalOptions(entry, {})),
						(h) => ApprovalCard(h, approvalOptions(entry, {})),
					),
				),
			),
		).toEqual(nulls(APPROVALS.length))
	})

	it("draws an approval raw, deciding, applied and denied", async () => {
		const states: ReadonlyArray<ApprovalState> = [
			{ isRawOpen: true },
			{ isDeciding: true },
			{ resolved: "applied" },
			{ resolved: "denied" },
		]
		const entry: readonly [string, unknown] = [
			"update_alert_rule",
			{ ruleId: "rule_9182", enabled: false },
		]
		expect(
			await held("approval-states", 
				Arr.map(states, (state) =>
					pair(
						(h) => approvalCard(h, approvalOptions(entry, state)),
						(h) => ApprovalCard(h, approvalOptions(entry, state)),
					),
				),
			),
		).toEqual(nulls(states.length))
	})
})
