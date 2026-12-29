import { Array as Arr, Schema } from "effect"
import { expect, it } from "vitest"
import { MAX_REPORTED_PAIRS, ProbeReport } from "./probes"

const report = (targets: number, parameters: number) => ({
	service: "checkout",
	environment: "staging",
	instance: "2580ee4e-d011-4c62-9eb3-3c568c0de9f0",
	revision: 0,
	targets: Arr.makeBy(targets, (target) => ({
		target: `t${target}`,
		bound: true,
		parameters: Arr.makeBy(parameters, (parameter) => `p${parameter}`),
	})),
})

it("bounds the pairs one process reports, since a listing reads many reports at once", () => {
	const accepts = Schema.is(ProbeReport)
	expect(accepts(report(MAX_REPORTED_PAIRS / 32, 32))).toBe(true)
	expect(accepts(report(MAX_REPORTED_PAIRS / 32 + 1, 32))).toBe(false)
	expect(accepts(report(128, 32))).toBe(false)
})
