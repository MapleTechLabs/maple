import { describe, expect, it } from "vitest"

import type { DashboardQueryVariableSource, DashboardVariable } from "@maple/domain/http/dashboards"
import { ALL_VALUE } from "./interpolate"
import {
	dashboardVariableOptionsFromResult,
	dashboardVariableOptionsQuery,
	resolveDashboardVariableValue,
} from "./options"

// SAFETY: test fixtures; the shape is the decoded query-variable arm.
const query = (source: DashboardQueryVariableSource): DashboardVariable => ({
	name: "v",
	type: "query",
	source,
})

const loaded = (options: string[]) => ({ options, loading: false })

describe("resolveDashboardVariableValue", () => {
	const variable = { type: "query" as const }

	it("falls back to the declared default, then All, then the first option", () => {
		expect(
			resolveDashboardVariableValue({ ...variable, defaultValue: "d" }, undefined, loaded(["a"])),
		).toBe("d")
		expect(
			resolveDashboardVariableValue({ ...variable, includeAll: true }, undefined, loaded(["a"])),
		).toBe(ALL_VALUE)
		expect(resolveDashboardVariableValue(variable, undefined, loaded(["a", "b"]))).toBe("a")
		expect(resolveDashboardVariableValue(variable, "", loaded(["a", "b"]))).toBe("a")
	})
})

describe("dashboardVariableOptionsQuery", () => {
	it("maps an attribute variable onto an attribute-values scan of its scope", () => {
		expect(
			dashboardVariableOptionsQuery(
				query({ kind: "attribute", scope: "resource", attributeKey: "k8s.pod" }),
			),
		).toEqual({ kind: "attributeValues", source: "traces", scope: "resource", attributeKey: "k8s.pod" })
	})

	it("maps a promql variable onto Prometheus label discovery, with and without a selector", () => {
		expect(
			dashboardVariableOptionsQuery({
				name: "handler",
				type: "query",
				source: { kind: "promql", label: "handler", match: "http_request_duration_seconds_bucket" },
			}),
		).toEqual({
			kind: "promqlLabelValues",
			source: "metrics",
			label: "handler",
			match: "http_request_duration_seconds_bucket",
		})
		expect(
			dashboardVariableOptionsQuery({
				name: "namespace",
				type: "query",
				source: { kind: "promql", label: "namespace" },
			}),
		).toEqual({ kind: "promqlLabelValues", source: "metrics", label: "namespace" })
	})
})

describe("dashboardVariableOptionsFromResult", () => {
	it("drops the empty severity for logs, as the browser does", () => {
		expect(
			dashboardVariableOptionsFromResult(
				{ kind: "facets", source: "logs", facet: "severity" },
				{
					kind: "facets",
					source: "logs",
					data: [
						{ facetType: "severity", name: "", count: 1 },
						{ facetType: "severity", name: "ERROR", count: 3 },
					],
				},
			),
		).toEqual(["ERROR"])
	})

	it("reads attribute values, and nothing from a result of another kind", () => {
		const query = { kind: "attributeValues", source: "traces", scope: "span", attributeKey: "k" } as const
		expect(
			dashboardVariableOptionsFromResult(query, {
				kind: "attributeValues",
				source: "traces",
				data: [
					{ value: "a", count: 2 },
					{ value: "b", count: 1 },
				],
			}),
		).toEqual(["a", "b"])
		expect(
			dashboardVariableOptionsFromResult(query, { kind: "facets", source: "traces", data: [] }),
		).toEqual([])
	})
})
