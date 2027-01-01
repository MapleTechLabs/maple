import { describe, expect, it } from "vitest"
import { DateTime } from "effect"
import { compileUnsafe } from "../index"
import { compile as compileFragment } from "@maple-dev/effect-orm/sql"
import * as CH from "../index"
import { edgeCondition, hourGrain, interiorBounds, minuteGrain, utcInteriorConditions } from "./rollup-splice"
import * as T from "@maple-dev/effect-orm/clickhouse"

// These pin the tiling invariant: the raw edge and the aggregate interior must
// cover the window exactly once. Getting it wrong does not raise — it inflates
// or deflates counts — so the boundary is asserted directly rather than
// inferred from a query's output.
//
// What this can and cannot prove: it proves both halves are built from ONE
// boundary definition, which is the failure mode five hand-copied definitions
// had. It does NOT prove the tiers tile against real data; that needs a live
// ClickHouse (insert spans straddling a boundary, assert raw-only total ==
// spliced total) and belongs with the apps/api DESCRIBE sweep.

const sqlOf = (cond: CH.Condition) => compileFragment(cond.toFragment())

/** Compile a trivial query carrying `conds` so the WHERE text can be inspected. */
const whereSql = (
	conds: ReadonlyArray<CH.Condition>,
	params: { readonly startTime: string | DateTime.Utc; readonly endTime: string | DateTime.Utc } = {
		startTime: "2026-01-01 10:30:00",
		endTime: "2026-01-03 14:15:00",
	},
) => {
	const t = CH.table("t", {
		external: true,
		columns: { OrgId: CH.string, Hour: CH.dateTime, Minute: CH.dateTime },
	})
	return compileUnsafe(
		CH.from(t)
			.select(($) => ({ c: $.OrgId }))
			.where(($) => [$.OrgId.eq("org"), ...conds]),
		params,
	).sql
}

describe("rollup splice boundaries", () => {
	it("half-open interior", () => {
		// A `<=` on the upper bound would include the trailing partial bucket that
		// the raw edge also covers — the silent double-count.
		// bounds the interior with >= lower and strictly < upper
		const [lower, upper] = utcInteriorConditions(CH.rawExpr("Hour", T.dateTime))
		expect.soft(sqlOf(lower)).toContain(">=")
		expect.soft(sqlOf(upper)).toContain("<")
		expect.soft(sqlOf(upper)).not.toContain("<=")

		// uses the same bounds in interiorBounds as in utcInteriorConditions
		const bounds = interiorBounds()
		expect.soft(bounds.gte).toBe(hourGrain.firstFullBucket)
		expect.soft(bounds.lt).toBe(hourGrain.endFloor)
	})

	describe("aligned start", () => {
		// When the window begins exactly on a boundary, startFloor IS the first
		// whole bucket. Advancing unconditionally would drop it entirely.
		it("guards firstFullBucket against advancing past an aligned start", () => {
			expect(whereSql([edgeCondition("Hour")])).toContain(
				"if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)",
			)
			expect(minuteGrain.firstFullBucket).toContain("INTERVAL 1 MINUTE")
		})
	})

	describe("complementarity", () => {
		// The edge is the exact complement of the interior: same two boundary
		// expressions, opposite inequalities. This is what makes the two tiers
		// tile rather than gap or overlap.
		it.each([
			["hour", hourGrain],
			["minute", minuteGrain],
		])("edge and interior share one boundary definition (%s grain)", (_label, grain) => {
			const edge = sqlOf(edgeCondition("Timestamp", grain))
			expect(edge).toBe(`(Timestamp < ${grain.firstFullBucket} OR Timestamp >= ${grain.endFloor})`)

			const [lower, upper] = utcInteriorConditions(CH.rawExpr("Hour", T.dateTime), grain)
			// The edge excludes exactly what the interior includes.
			expect(sqlOf(lower)).toContain(grain.firstFullBucket)
			expect(sqlOf(upper)).toContain(grain.endFloor)
		})

		it("lets the edge take a different physical column than the interior", () => {
			// The three-tier service-operations splice reads its minutely tier with
			// the HOUR grain, so column and grain vary independently.
			expect(sqlOf(edgeCondition("Minute", hourGrain))).toBe(
				`(Minute < ${hourGrain.firstFullBucket} OR Minute >= ${hourGrain.endFloor})`,
			)
		})
	})

	// A bucket that begins half a second before the window is partial, so the edge has to read it.
	it.each([
		["string", "2026-01-01 10:00:00.500", "2026-01-01 10:00:01"],
		["DateTime.Utc", DateTime.makeUnsafe("2026-01-01T10:00:00.500Z"), "2026-01-01 10:00:01"],
		["string just before a boundary", "2026-01-01 09:59:59.500", "2026-01-01 10:00:00"],
		["string below a millisecond", "2026-01-01 10:00:00.000500000", "2026-01-01 10:00:01"],
		["string of one nanosecond", "2026-01-01T10:00:00.000000001Z", "2026-01-01 10:00:01"],
		["string with a zero fraction", "2026-01-01 10:00:00.000000000", "2026-01-01 10:00:00"],
	] as const)("rounds a sub-second start up for the first whole bucket (%s)", (_, startTime, ceiled) => {
		const sql = whereSql([edgeCondition("Hour")], { startTime, endTime: "2026-01-01 14:15:00" })
		expect(sql).toContain(`if(toDateTime('${ceiled}') = toStartOfHour(toDateTime('${ceiled}'))`)
	})

	it("emits placeholders that survive to compile time", () => {
		// The fragments embed param placeholders rather than literals, so a
		// compiled query resolves them once at the outer compile() call.
		expect(hourGrain.startDt).toContain("__PARAM_")
		const sql = whereSql([edgeCondition("Hour")])
		expect(sql).not.toContain("__PARAM_")
		expect(sql).toContain("2026-01-01 10:30:00")
	})

	// `toDateTime('2026-10-08 17:16:03.729')` is a ClickHouse parse error, and
	// callers pass millisecond `DateTime.Utc` bounds (or ms strings).
	it.each([
		["DateTime.Utc", DateTime.makeUnsafe("2026-10-08T17:16:03.729Z")],
		["string", "2026-10-08 17:16:03.729"],
	] as const)("floors a millisecond %s bound before toDateTime", (_, endTime) => {
		const sql = whereSql([edgeCondition("Minute", minuteGrain)], {
			startTime: "2026-10-08 13:20:05",
			endTime,
		})
		expect(sql).toContain("toDateTime('2026-10-08 17:16:03')")
		expect(sql).not.toContain(".729")
	})
})
