import { createQueryDraft } from "@maple/query-client/query-builder"
import { componentHtml } from "@maple/views/testing/render"
import { Array as Arr, Layer, Schema } from "effect"
import { Html } from "effect/ui/html"
import { expect, test } from "vitest"
import { QueryPanelMessage } from "./messages"
import { addOnKeysOf, ignoredAddOnsOf } from "./parts"
import { PanelSelectView } from "./select"

const draft = createQueryDraft(0)
const stored = { ...draft, addOns: { ...draft.addOns, having: true, limit: true } }
const keysOf = (query: typeof draft, isBreakdown: boolean) =>
	Arr.map(addOnKeysOf({ query, isBreakdown }), ({ key }) => key)

test("offers only add-ons that change the results, and names a stored one that does not", () => {
	expect(keysOf(draft, false)).toEqual(["groupBy", "legend"])
	expect(keysOf(draft, true)).toEqual(["groupBy", "limit", "legend"])
	expect(ignoredAddOnsOf({ query: draft, isBreakdown: false })).toEqual([])
	// still offered, so it can be turned off
	expect(keysOf(stored, false)).toEqual(["groupBy", "having", "limit", "legend"])
	expect(ignoredAddOnsOf({ query: stored, isBreakdown: false })).toEqual([
		"Having is not applied to the results.",
		"Limit is not applied to the results.",
	])
	expect(ignoredAddOnsOf({ query: stored, isBreakdown: true })).toEqual([
		"Having is not applied to the results.",
	])
})

test("a named select is announced with what it is set to", async () => {
	const Probe = Html.component({
		name: "SelectProbe",
		model: Schema.Struct({}),
		message: QueryPanelMessage,
	}).make({
		init: () => ({}),
		update: ($) => $.model,
		view: (h) =>
			PanelSelectView(h, {
				id: "spans",
				value: "root",
				options: [
					{ value: "all", label: "All spans" },
					{ value: "root", label: "Root spans" },
				],
				onPick: () => undefined,
				name: "Spans",
				toView: (parts) => h.div.children(...parts),
			}),
	})
	const html = await componentHtml(Probe, {}, Layer.empty)
	expect(html).toContain('aria-label="Spans: Root spans"')
})
