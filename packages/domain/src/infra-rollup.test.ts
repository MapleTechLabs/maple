import { describe, expect, it } from "vitest"
import { Array as Arr } from "effect"
import {
	INFRA_METRIC_ALIASES,
	INFRA_METRICS,
	INFRA_ROLLUP_METRICS,
	infraMetricSpellings,
} from "./infra-rollup"

describe("INFRA_METRIC_ALIASES", () => {
	const aliases = Arr.flatMap(INFRA_METRICS, (metric) => INFRA_METRIC_ALIASES[metric] ?? [])

	it("gives each spelling one canonical name, never another metric's", () => {
		expect(Arr.dedupe(aliases)).toEqual(aliases)
		expect(Arr.filter(aliases, (alias) => Arr.contains(INFRA_METRICS, alias))).toEqual([])
	})

	it("keeps every spelling in the rollup", () => {
		expect(Arr.filter(aliases, (alias) => !Arr.contains(INFRA_ROLLUP_METRICS, alias))).toEqual([])
		expect(infraMetricSpellings("k8s.container.restarts")).toEqual([
			"k8s.container.restarts",
			"k8s.container.restart.count",
			"k8s.container.restart_count",
		])
	})
})
