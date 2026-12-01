// @effect-diagnostics experimentalApiUsage:off
import type { HtmlBuilder } from "foldkit/html"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { attributeFilterAction, attributeRow, copyableValue } from "../../ui/attributes/attribute-row"
import { init, type Message, type Model } from "../../ui/attributes/attributes-panel"
import { attributesSection, tableView, view } from "../../ui/attributes/attributes-view"
import { AttributeFilterAction, AttributeRow, CopyableValue } from "./AttributeRow"
import { panelParityDifference } from "./typed-parity"
import { AttributesPanel, AttributesTable } from "./AttributesPanel"
import { AttributesPanelView, AttributesSection, AttributesTableView } from "./AttributesView"

const base = init("panel")
const withOpen = (open: Readonly<Record<string, boolean>>): Model => ({ ...base, open })
const copied = (id: string, status: "copied" | "error"): Model => ({
	...base,
	copy: { id, status, generation: 1 },
})

type Foldkit = HtmlBuilder<Message>

const SHA = "0123456789abcdef0123456789abcdef01234567"

describe("attribute row parity", () => {
	const rows: ReadonlyArray<
		readonly [
			Model,
			Readonly<{ key: string; value: string; displayKey?: string; canFilter?: boolean; sha?: boolean }>,
		]
	> = [
		[base, { key: "http.route", value: "/api/checkout" }],
		[base, { key: "http.route", value: "/api/checkout", canFilter: false }],
		[base, { key: "k8s.pod.name", value: "storefront-1", displayKey: "pod.name" }],
		[base, { key: "empty", value: "" }],
		[base, { key: "db.statement", value: Str.repeat(500)("x") }],
		[base, { key: "payload", value: '{"a":1,"b":[2]}' }],
		[withOpen({ "json:log:payload": true }), { key: "payload", value: '{"a":1,"b":[2]}' }],
		[
			withOpen({ "json:log:big": true }),
			{ key: "big", value: JSON.stringify({ text: Str.repeat(300_000)("y") }) },
		],
		[base, { key: "vcs.ref.head.revision", value: SHA }],
		[base, { key: "vcs.ref.head.revision", value: "abc123" }],
		[base, { key: "vcs.ref.head.revision", value: SHA, sha: false }],
		[copied("key:log:http.route", "copied"), { key: "http.route", value: "/x" }],
		[copied("value:log:http.route", "error"), { key: "http.route", value: "/x" }],
	]

	it("every kind of value, with and without filters and copy states", async () => {
		for (const [model, row] of rows) {
			const context = {
				model,
				source: "log" as const,
				canFilter: row.canFilter ?? true,
				idPrefix: "log",
				hasCommitShaValues: row.sha,
			}
			expect(
				await panelParityDifference(
					(h) => attributeRow(h as Foldkit, context, row.key, row.value, row.displayKey),
					(h) => AttributeRow(h, context, row.key, row.value, row.displayKey),
				),
			).toBeNull()
		}
	})

	it("a copyable value in each copy status, and the filter action", async () => {
		for (const model of [base, copied("v", "copied"), copied("v", "error")]) {
			expect(
				await panelParityDifference(
					(h) =>
						copyableValue(h as Foldkit, model, { id: "v", value: "abc", className: "x" }, [
							"abc",
						]),
					(h) => CopyableValue(h, model, { id: "v", value: "abc", className: "x" }).children("abc"),
				),
			).toBeNull()
		}
		expect(
			await panelParityDifference(
				(h) => attributeFilterAction(h, { label: "Filter by a = b", text: "Filter", onClick: "F" }),
				(h) => AttributeFilterAction(h, { label: "Filter by a = b", text: "Filter" }),
			),
		).toBeNull()
	})
})

const LOG = { "http.route": "/api/checkout", duration_ms: "785", maple_org_id: "org_1", maple_x: "1" }
const RESOURCE = { "cloud.region": "us-east-1", "k8s.pod.name": "storefront-1" }
const MANY = Rec.fromEntries(Arr.map(Arr.range(1, 10), (i) => [`k8s.label.l${i}`, `v${i}`] as const))

describe("attributes view parity", () => {
	it("a section: grouped, internal keys closed and open, gen_ai keys, empty", async () => {
		const sections: ReadonlyArray<readonly [Model, Readonly<Record<string, string>>]> = [
			[base, LOG],
			[withOpen({ "log:internal": true }), LOG],
			[withOpen({ "log:k8s": true }), MANY],
			[base, MANY],
			[base, { "gen_ai.system": "openai", "gen_ai.request.model": "gpt" }],
			[base, {}],
		]
		for (const [model, attributes] of sections) {
			const context = { model, source: "log" as const, canFilter: true, idPrefix: "log" }
			const options = { attributes, title: "Log Attributes", section: "log", isGrouped: true }
			expect(
				await panelParityDifference(
					(h) => attributesSection(h as Foldkit, context, options),
					(h) => AttributesSection(h, context, options),
				),
			).toBeNull()
		}
	})

	it("the panel: searched, unmatched, retitled, empty and without commit links", async () => {
		for (const [model, inputs] of [
			[base, { logAttributes: LOG, resourceAttributes: RESOURCE, canFilter: true }],
			[
				{ ...base, search: "region" },
				{ logAttributes: LOG, resourceAttributes: RESOURCE, canFilter: true },
			],
			[
				base,
				{
					logAttributes: LOG,
					resourceAttributes: RESOURCE,
					canFilter: false,
					logTitle: "Log attributes",
					hasCommitShaValues: false,
				},
			],
			[base, { logAttributes: {}, resourceAttributes: {}, canFilter: true }],
		] as const) {
			expect(
				await panelParityDifference(
					(h) => view(model, inputs, h as Foldkit),
					(h) => AttributesPanelView(h, model, inputs),
				),
			).toBeNull()
		}
	})

	it("the bare table", async () => {
		for (const model of [base, { ...base, search: "nothing" }]) {
			expect(
				await panelParityDifference(
					(h) => tableView(model, { attributes: LOG, title: "Attributes" }, h as Foldkit),
					(h) => AttributesTableView(h, model, { attributes: LOG, title: "Attributes" }),
				),
			).toBeNull()
		}
	})

	it("the components at their first render", async () => {
		expect(
			await panelParityDifference(
				(h) =>
					view(
						base,
						{ logAttributes: LOG, resourceAttributes: RESOURCE, canFilter: true },
						h as Foldkit,
					),
				(h) =>
					AttributesPanel(h, {
						props: {
							id: "panel",
							logAttributes: LOG,
							resourceAttributes: RESOURCE,
							canFilter: true,
						},
					}),
			),
		).toBeNull()
		expect(
			await panelParityDifference(
				(h) => tableView(base, { attributes: LOG, title: "Attributes" }, h as Foldkit),
				(h) => AttributesTable(h, { props: { id: "panel", attributes: LOG, title: "Attributes" } }),
			),
		).toBeNull()
	})
})
