import { describe, expect, it } from "vitest"

import type { PlanetScaleBranchStat } from "@maple/web-data/warehouse/service-map"
import {
	isExcluded,
	matchesGlob,
	mergeBranchCandidates,
	resolveSelectedBranch,
	type BranchCandidate,
} from "./branch-selection"
import { Array as Arr, Option } from "effect"

const branch = (name: string, production = false, ready = true) => ({ id: name, name, production, ready })

const stat = (name: string, connectionsAvg: number): PlanetScaleBranchStat => ({
	database: "maple",
	branch: name,
	connectionsAvg,
	connectionsMax: connectionsAvg,
	cpuMaxPercent: 0,
	memMaxPercent: 0,
	replicaLagMaxSeconds: 0,
	storageUsedPercent: null,
})

const candidate = (over: Partial<BranchCandidate> & { name: string }): BranchCandidate => ({
	production: false,
	ready: true,
	stat: null,
	excluded: false,
	unknownToInventory: false,
	...over,
})

it("matchesGlob", () => {
	// anchors the pattern
	expect.soft(matchesGlob("pr-*", "pr-246")).toBe(true)
	expect.soft(matchesGlob("pr-*", "not-pr-246")).toBe(false)
	expect.soft(matchesGlob("main", "main")).toBe(true)
	expect.soft(matchesGlob("main", "maintenance")).toBe(false)

	// treats regex metacharacters as literals
	expect.soft(matchesGlob("v1.0", "v1.0")).toBe(true)
	expect.soft(matchesGlob("v1.0", "v1x0")).toBe(false)

	// `?` is a single-character wildcard on the scraper side. The client used to
	// escape it as a literal, so a `pr-?` filter collected different branches
	// than the preview showed. Both now share @maple/domain/glob.
	// treats `?` as a one-character wildcard, matching the scraper
	expect.soft(matchesGlob("pr-?", "pr-1")).toBe(true)
	expect.soft(matchesGlob("pr-?", "pr-12")).toBe(false)
	expect.soft(matchesGlob("pr-?", "pr-")).toBe(false)
	expect.soft(matchesGlob("main?", "main?")).toBe(true)
	expect.soft(matchesGlob("main?", "mainx")).toBe(true)

	// matches nothing for an empty pattern
	expect.soft(matchesGlob("", "main")).toBe(false)
	expect.soft(matchesGlob("", "")).toBe(false)
})

describe("isExcluded", () => {
	it("treats a non-empty include list as authoritative", () => {
		expect(isExcluded("main", ["main", "staging"], [])).toBe(false)
		expect(isExcluded("pr-1", ["main", "staging"], [])).toBe(true)
	})
})

describe("mergeBranchCandidates", () => {
	it("treats an include list as authoritative", () => {
		const merged = mergeBranchCandidates([branch("main", true), branch("staging")], [], ["main"], [])
		expect(Option.getOrUndefined(Arr.findFirst(merged, (c) => c.name === "staging"))?.excluded).toBe(true)
	})
})

describe("resolveSelectedBranch", () => {
	const candidates = [
		candidate({ name: "main", production: true, stat: stat("main", 18) }),
		candidate({ name: "pr-246", stat: stat("pr-246", 0) }),
	]

	it("reports an unknown branch instead of snapping to the default", () => {
		const resolved = resolveSelectedBranch(candidates, "pr-999")
		expect(resolved.kind).toBe("unknown")
		if (resolved.kind !== "unknown") throw new Error("expected unknown")
		expect(resolved.name).toBe("pr-999")
		// The recovery target is offered, but not silently substituted.
		expect(resolved.fallback?.name).toBe("main")
	})
})
