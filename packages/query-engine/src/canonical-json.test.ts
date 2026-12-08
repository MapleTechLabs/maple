import { describe, expect, it } from "vitest"
import { canonicalJSON, normalizeCacheSetArrays } from "@maple/query-client"

describe("canonicalJSON", () => {
	it("sorts object keys deterministically in UTF-16 code-unit order", () => {
		expect(canonicalJSON({ b: 1, A: 2, a: 3 })).toBe('{"A":2,"a":3,"b":1}')
		expect(canonicalJSON({ z: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"z":1}')
	})

	it("preserves shared DAG object and array references instead of collapsing repeats to null", () => {
		const sharedObj = { service: "api" }
		const sharedArr = ["prod", "staging"]

		expect(canonicalJSON({ a: sharedObj, b: sharedObj })).toBe(
			canonicalJSON({ a: { service: "api" }, b: { service: "api" } }),
		)
		expect(canonicalJSON({ a: sharedObj, b: sharedObj })).not.toBe(
			canonicalJSON({ a: sharedObj, b: null }),
		)
		expect(canonicalJSON({ a: sharedArr, b: sharedArr })).toBe(
			canonicalJSON({ a: ["prod", "staging"], b: ["prod", "staging"] }),
		)
	})

	it("collapses ancestor cycles in both objects and arrays to null without overflowing", () => {
		interface CyclicNode {
			a: number
			self?: CyclicNode
		}
		const cyclicObj: CyclicNode = { a: 1 }
		cyclicObj.self = cyclicObj
		expect(canonicalJSON(cyclicObj)).toBe('{"a":1,"self":null}')

		const cyclicArr: unknown[] = [1]
		cyclicArr.push(cyclicArr)
		expect(canonicalJSON(cyclicArr)).toBe("[1,null]")
	})

	it("preserves metricNames order so sparkline responses keep requested ordering", () => {
		const a = canonicalJSON(
			normalizeCacheSetArrays({ kind: "sparklines", metricNames: ["cpu", "memory"] }),
		)
		const b = canonicalJSON(
			normalizeCacheSetArrays({ kind: "sparklines", metricNames: ["memory", "cpu"] }),
		)
		expect(a).not.toBe(b)
	})

	it("preserves duplicate filter values when matchModes uses contains, while deduplicating ordinary IN filters", () => {
		const singleContains = canonicalJSON(
			normalizeCacheSetArrays({
				environments: ["prod"],
				matchModes: { deploymentEnv: "contains" },
			}),
		)
		const dupContains = canonicalJSON(
			normalizeCacheSetArrays({
				environments: ["prod", "prod"],
				matchModes: { deploymentEnv: "contains" },
			}),
		)
		expect(singleContains).not.toBe(dupContains)

		const singleIn = canonicalJSON(normalizeCacheSetArrays({ environments: ["prod"] }))
		const dupIn = canonicalJSON(normalizeCacheSetArrays({ environments: ["prod", "prod"] }))
		expect(singleIn).toBe(dupIn)

		const singleEnvContains = canonicalJSON(
			normalizeCacheSetArrays({
				environments: ["prod"],
				deploymentEnvMatchMode: "contains",
			}),
		)
		const dupEnvContains = canonicalJSON(
			normalizeCacheSetArrays({
				environments: ["prod", "prod"],
				deploymentEnvMatchMode: "contains",
			}),
		)
		expect(singleEnvContains).not.toBe(dupEnvContains)

		const singleAttrContains = canonicalJSON(
			normalizeCacheSetArrays({ key: "http.route", mode: "contains", values: ["api"] }),
		)
		const dupAttrContains = canonicalJSON(
			normalizeCacheSetArrays({ key: "http.route", mode: "contains", values: ["api", "api"] }),
		)
		expect(singleAttrContains).not.toBe(dupAttrContains)
	})
})
