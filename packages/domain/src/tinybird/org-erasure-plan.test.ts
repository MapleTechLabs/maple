import { expect, it } from "vitest"
import { Array as Arr } from "effect"
import { RETAINED_ON_ORG_ERASURE, WAREHOUSE_ERASURE_TARGETS, warehouseErasureRank } from "./org-erasure-plan"

const names = Arr.map(WAREHOUSE_ERASURE_TARGETS, (target) => target.datasource)
const position = (name: string) => names.indexOf(name)

it("WAREHOUSE_ERASURE_TARGETS", () => {
	// erases a rollup before the raw table it is filled from
	expect.soft(warehouseErasureRank("traces")).toBe(0)
	expect.soft(warehouseErasureRank("logs")).toBe(0)
	expect.soft(warehouseErasureRank("service_overview_minutely")).toBeGreaterThan(0)
	expect.soft(position("service_overview_minutely")).toBeLessThan(position("traces"))
	// Filled by a scheduled job rather than a view, so only the plan's own list orders it.
	expect.soft(position("service_map_edges_hourly")).toBeLessThan(position("traces"))

	// ranks a view's target above every table that feeds it
	expect
		.soft(warehouseErasureRank("service_map_edges_hourly"))
		.toBeGreaterThan(warehouseErasureRank("service_map_edges_hourly_ingest"))

	// keeps the org audit log and erases the rest, connected platforms' audit events included
	expect.soft([...RETAINED_ON_ORG_ERASURE]).toEqual(["audit_log"])
	expect.soft(names).not.toContain("audit_log")
	expect.soft(names).toContain("audit_trail_events")
	expect.soft(names).toContain("session_replay_events")
	expect.soft(Arr.dedupe(names)).toEqual(names)

	// is ordered by rank, deepest first
	const ranks = Arr.map(WAREHOUSE_ERASURE_TARGETS, (target) => target.rank)
	expect.soft(ranks).toEqual(Arr.sort(ranks, (a: number, b: number) => (a > b ? -1 : a < b ? 1 : 0)))
})
