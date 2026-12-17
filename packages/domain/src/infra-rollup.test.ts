import { describe, expect, it } from "vitest"
import { Array as Arr, Record as Rec } from "effect"
import {
	DATAPOINT_ATTRIBUTE_SPELLINGS,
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

describe("DATAPOINT_ATTRIBUTE_SPELLINGS", () => {
	const entries = Rec.toEntries(DATAPOINT_ATTRIBUTE_SPELLINGS)

	it("reads the typed key first, each spelling once", () => {
		expect(Arr.filter(entries, ([key, spellings]) => spellings[0] !== key)).toEqual([])
		expect(
			Arr.filter(entries, ([, spellings]) => Arr.dedupe(spellings).length !== spellings.length),
		).toEqual([])
	})

	it("is symmetric: a key one spelling reads also reads that spelling back", () => {
		const oneWay = Arr.flatMap(entries, ([key, spellings]) =>
			Arr.filter(
				Arr.map(spellings, (other) => [key, other] as const),
				([, other]) => !Arr.contains(DATAPOINT_ATTRIBUTE_SPELLINGS[other] ?? [], key),
			),
		)
		expect(oneWay).toEqual([])
	})
})
