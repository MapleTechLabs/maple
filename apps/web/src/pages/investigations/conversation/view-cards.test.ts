import { effectUiHtml } from "@maple/views/testing/render"
import { String as Str } from "effect"
import { describe, expect, test } from "vitest"
import { ApprovalCard } from "./view-cards"

describe("approval card arguments", () => {
	test("explains probe scope, access and automatic follow-up before approval", async () => {
		const html = await effectUiHtml((h) =>
			ApprovalCard(h, {
				toolName: "investigate_probe",
				input: {
					service: "checkout",
					environment: "prod",
					target: "charge",
					parameter: "provider",
					question: "Which route is slow?",
					trace_id: "0123456789abcdef0123456789abcdef",
					reference_trace_id: "11111111111111111111111111111111",
					if_supported: "Check the affected route.",
					if_refuted: "Inspect the shared network.",
					span_name: "payments.charge",
					comparison: { kind: "latency", threshold_ms: 40 },
				},
				timeZone: "UTC",
				resolved: undefined,
				isRawOpen: false,
				isDeciding: false,
				onToggleRaw: "toggle",
				onApprove: "approve",
				onDeny: "deny",
			}),
		)
		for (const text of [
			"checkout",
			"prod",
			"charge",
			"provider",
			"Which route is slow?",
			"/traces/0123456789abcdef0123456789abcdef",
			"/traces/11111111111111111111111111111111",
			"If supported",
			"If refuted",
			"Check the affected route.",
			"Inspect the shared network.",
			"payments.charge",
			"below vs. at or above 40 ms",
			"60 seconds",
			"5 events",
			"share with Maple AI",
			"continues this investigation automatically",
		])
			expect(html).toContain(text)
	})
})

describe("dashboard approval summaries", () => {
	const card = (toolName: string, input: unknown) =>
		effectUiHtml((h) =>
			ApprovalCard(h, {
				toolName,
				input,
				timeZone: "UTC",
				resolved: undefined,
				isRawOpen: false,
				isDeciding: false,
				onToggleRaw: "toggle",
				onApprove: "approve",
				onDeny: "deny",
			}),
		)

	test("a long query or note is shown in full, not as a character count", async () => {
		const sql = `SELECT ServiceName, count() FROM traces WHERE ${Str.repeat(10)("SpanName != 'health' AND ")}1 = 1`
		const html = await card("create_alert_rule", {
			name: "Errors",
			raw_sql: sql,
			filters_json: `[${Str.repeat(150)("1,")}1]`,
		})
		expect(html).toContain("1 = 1</div>")
		expect(html).toContain("JSON · 303 chars")
	})

	test("a widget patch lists every key it changes", async () => {
		const html = await card("update_dashboard_widget", {
			dashboard_id: "dash_1",
			widget_id: "w1",
			title: "Checkout latency",
			patch_json: '{"display":{"unit":"ms","legend":null},"layout":{"w":6}}',
		})
		for (const text of [
			"(4)",
			"display.unit",
			"ms",
			"display.legend",
			"removed",
			"layout.w",
			"Title",
			"Checkout latency",
		])
			expect(html).toContain(text)
	})

	test("a whole new widget says it replaces the old one", async () => {
		const widget = {
			visualization: "table",
			display: { title: "Slow routes" },
			dataSource: { kind: "raw_sql" },
		}
		for (const widget_json of [widget, JSON.stringify(widget)]) {
			const html = await card("update_dashboard_widget", {
				dashboard_id: "d",
				widget_id: "w1",
				widget_json,
			})
			for (const text of ["Replaces entire widget", "Slow routes", "raw_sql"])
				expect(html).toContain(text)
		}
	})

	test("an added widget shows its panel type and source, a reorder its widgets, a new dashboard its service", async () => {
		const added = await card("add_dashboard_widget", {
			dashboard_id: "d",
			panel_type: "table",
			display_json: '{"title":"Routes"}',
			sql: "SELECT 1 WHERE $__orgFilter",
		})
		for (const text of ["Table", "Routes", "raw_sql"]) expect(added).toContain(text)
		const reordered = await card("reorder_dashboard_widgets", {
			dashboard_id: "d",
			layouts_json: '[{"widget_id":"w-latency","x":0,"y":0,"w":6,"h":4}]',
		})
		for (const text of ["1 widget", "w-latency"]) expect(reordered).toContain(text)
		expect(await card("create_dashboard", { name: "Checkout", service: "checkout-api" })).toContain(
			"checkout-api",
		)
	})
})
