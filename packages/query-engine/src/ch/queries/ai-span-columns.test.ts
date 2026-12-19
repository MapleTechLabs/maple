import { describe, expect, it } from "vitest"
import * as CH from "@maple-dev/effect-orm/expr"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { compile } from "@maple-dev/effect-orm/sql"
import { sessionUsageSum, traceUsageColumns } from "./ai-span-columns"

const sql = (expr: { toFragment(): Parameters<typeof compile>[0] }) => compile(expr.toFragment())

/** `body` with `name` bound to `value` once, as `bind` writes it. */
const bind = (name: string, value: string, body: string) => `arrayMap(${name} -> ${body}, [${value}])[1]`

/** A lookup, as `lookupExpr` writes it: table entries and needles sorted
 *  together, the table's value filled down each run of a key. */
const lookup = (table: string, needles: string, fallback: string) =>
	bind(
		"entries",
		`arrayConcat(arrayMap(t -> (t.1, 0, t.2), ${table}), arrayMap(k -> (k, 1, ${fallback}), ${needles}))`,
		bind(
			"sorted",
			"arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))",
			"tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1)",
		),
	)

/** A span id as the netting compares it: a 63-bit hash, 0 for none. */
const key = (column: string) => `if(${column} = '', 0, bitShiftRight(cityHash64(${column}), 1))`

describe("session usage SQL", () => {
	const trace = traceUsageColumns({
		SpanId: CH.dynamicColumn("SpanId", T.string),
		ParentSpanId: CH.dynamicColumn("ParentSpanId", T.string),
		Tokens: CH.dynamicColumn<number>("Tokens", T.float64),
		Cost: CH.dynamicColumn<number>("Cost", T.float64),
		ResponseId: CH.dynamicColumn("ResponseId", T.string),
		IsLlmCall: CH.dynamicColumn<number>("IsLlmCall", T.uint8),
		InputTokens: CH.dynamicColumn<number>("InputTokens", T.float64),
		CacheReadTokens: CH.dynamicColumn<number>("CacheReadTokens", T.float64),
		CacheWriteTokens: CH.dynamicColumn<number>("CacheWriteTokens", T.float64),
		OutputTokens: CH.dynamicColumn<number>("OutputTokens", T.float64),
		ReasoningTokens: CH.dynamicColumn<number>("ReasoningTokens", T.float64),
	})

	it("collects a trace's reporters and model calls, capped", () => {
		// The five buckets ride along as elements 7–11; a span reports by its
		// total or cost, which the buckets sum to, so they add no predicate.
		expect
			.soft(sql(trace.usageSpans))
			.toBe(
				`groupArrayIf(2000)(tuple(${key("SpanId")}, ${key("ParentSpanId")}, Tokens, Cost, ResponseId, IsLlmCall, InputTokens, CacheReadTokens, CacheWriteTokens, OutputTokens, ReasoningTokens), ((Tokens > 0 OR Cost > 0) OR IsLlmCall = 1))`,
			)

		// maps each of a trace's spans to itself when it reported the measure, else to its parent
		// Both measures in one table, the key's lowest bit telling them apart.
		expect
			.soft(sql(trace.usageLinks))
			.toBe(
				`groupArrayArray(4000)([tuple(${key("SpanId")} * 2 + 0, if(Tokens > 0, ${key("SpanId")}, ${key("ParentSpanId")}) * 2 + 0), tuple(${key("SpanId")} * 2 + 1, if(Cost > 0, ${key("SpanId")}, ${key("ParentSpanId")}) * 2 + 1)])`,
			)

		// climbs four links from every reporter's parent, each hop one lookup
		const parents =
			"arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))"
		const hop = (needles: string) => lookup("usageLinks", needles, "toUInt64(0)")
		// Each reporter gains the nearest ancestor that reported tokens (12) and
		// the nearest that reported a cost (13).
		expect
			.soft(sql(trace.usageReporters))
			.toBe(
				bind(
					"ancestors",
					hop(hop(hop(hop(parents)))),
					"arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1))",
				),
			)
	})

	it("sums every unkeyed claim and the largest per response id", () => {
		for (const [measure, element] of [
			["tokens", 3],
			["cost", 4],
			["inputTokens", 5],
			["reasoningTokens", 9],
		] as const) {
			expect
				.soft(sql(sessionUsageSum("netted", measure)), String(measure))
				.toBe(
					`arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), ${element})) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.${element}), arrayFilter(n -> n.1 != '', netted)))))`,
				)
		}
	})
})
