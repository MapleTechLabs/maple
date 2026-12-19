import { expect, it } from "vitest"
import { canonicalJSON, normalizeCacheSetArrays } from "@maple/query-client"

it("canonicalJSON", () => {
	// sorts object keys deterministically in UTF-16 code-unit order
	expect.soft(canonicalJSON({ b: 1, A: 2, a: 3 })).toBe('{"A":2,"a":3,"b":1}')
	expect.soft(canonicalJSON({ z: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"z":1}')

	// preserves shared DAG object and array references instead of collapsing repeats to null
	const sharedObj = { service: "api" }
	const sharedArr = ["prod", "staging"]

	expect
		.soft(canonicalJSON({ a: sharedObj, b: sharedObj }))
		.toBe(canonicalJSON({ a: { service: "api" }, b: { service: "api" } }))
	expect
		.soft(canonicalJSON({ a: sharedObj, b: sharedObj }))
		.not.toBe(canonicalJSON({ a: sharedObj, b: null }))
	expect
		.soft(canonicalJSON({ a: sharedArr, b: sharedArr }))
		.toBe(canonicalJSON({ a: ["prod", "staging"], b: ["prod", "staging"] }))

	// collapses ancestor cycles in both objects and arrays to null without overflowing
	interface CyclicNode {
		a: number
		self?: CyclicNode
	}
	const cyclicObj: CyclicNode = { a: 1 }
	cyclicObj.self = cyclicObj
	expect.soft(canonicalJSON(cyclicObj)).toBe('{"a":1,"self":null}')

	const cyclicArr: unknown[] = [1]
	cyclicArr.push(cyclicArr)
	expect.soft(canonicalJSON(cyclicArr)).toBe("[1,null]")

	// preserves metricNames order so sparkline responses keep requested ordering
	const a = canonicalJSON(normalizeCacheSetArrays({ kind: "sparklines", metricNames: ["cpu", "memory"] }))
	const b = canonicalJSON(normalizeCacheSetArrays({ kind: "sparklines", metricNames: ["memory", "cpu"] }))
	expect.soft(a).not.toBe(b)

	// preserves duplicate filter values when matchModes uses contains, while deduplicating ordinary IN filters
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
	expect.soft(singleContains).not.toBe(dupContains)

	const singleIn = canonicalJSON(normalizeCacheSetArrays({ environments: ["prod"] }))
	const dupIn = canonicalJSON(normalizeCacheSetArrays({ environments: ["prod", "prod"] }))
	expect.soft(singleIn).toBe(dupIn)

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
	expect.soft(singleEnvContains).not.toBe(dupEnvContains)

	const singleAttrContains = canonicalJSON(
		normalizeCacheSetArrays({ key: "http.route", mode: "contains", values: ["api"] }),
	)
	const dupAttrContains = canonicalJSON(
		normalizeCacheSetArrays({ key: "http.route", mode: "contains", values: ["api", "api"] }),
	)
	expect.soft(singleAttrContains).not.toBe(dupAttrContains)
})
