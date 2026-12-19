import { parseWhereClause } from "@maple/domain/where-clause"
import { describe, expect, it } from "vitest"

import {
	ALL_VALUE,
	collectVariableRefs,
	collectWhereClauses,
	hasUnresolvedVariableRefs,
	interpolateDisplayText,
	interpolateWidgetParams,
	type VariableValues,
} from "./interpolate"
import { Array as Arr } from "effect"

const single = (value: string): VariableValues[string] => ({ value, isAll: false, options: [] })
const all = (options: string[]): VariableValues[string] => ({
	value: ALL_VALUE,
	isAll: true,
	options,
})

describe("collectVariableRefs", () => {
	it("collects bare and braced references", () => {
		expect(collectVariableRefs('service.name = "$service" AND env = "${env}"')).toEqual([
			"service",
			"env",
		])
	})
})

describe("interpolateWidgetParams — plain strings", () => {
	it("substitutes braced references adjacent to text", () => {
		const result = interpolateWidgetParams({ title: "svc-${env}-suffix" }, { env: single("prod") })
		expect(result).toEqual({ title: "svc-prod-suffix" })
	})
})

describe("interpolateWidgetParams — sql", () => {
	it("substitutes quoted escaped literals in sql params", () => {
		const result = interpolateWidgetParams(
			{ sql: "SELECT 1 WHERE $__orgFilter AND ServiceName IN ($service)" },
			{ service: single("api") },
		)
		expect(result).toEqual({ sql: "SELECT 1 WHERE $__orgFilter AND ServiceName IN ('api')" })
	})

	it("escapes single quotes and backslashes against literal breakout", () => {
		const result = interpolateWidgetParams(
			{ sql: "SELECT 1 WHERE x = $v" },
			{ v: single("a' OR '1'='1") },
		)
		expect(result).toEqual({ sql: "SELECT 1 WHERE x = 'a\\' OR \\'1\\'=\\'1'" })

		const backslash = interpolateWidgetParams({ sql: "x = $v" }, { v: single("a\\'b") })
		expect(backslash).toEqual({ sql: "x = 'a\\\\\\'b'" })
	})

	it("handles All safely inside single-quoted SQL literals without injecting unescaped quotes", () => {
		expect(
			interpolateWidgetParams(
				{ sql: "SELECT * FROM logs WHERE Body LIKE '%$service%'" },
				{ service: all(["api", "auth'svc"]) },
			),
		).toEqual({
			sql: "SELECT * FROM logs WHERE Body LIKE '%api,auth\\'svc%'",
		})
	})

	it("leaves variable references inside SQL comments untouched", () => {
		expect(
			interpolateWidgetParams(
				{
					sql: "-- filter $service\nSELECT * /* $service */ FROM traces WHERE ServiceName = $service",
				},
				{ service: single("api") },
			),
		).toEqual({
			sql: "-- filter $service\nSELECT * /* $service */ FROM traces WHERE ServiceName = 'api'",
		})
	})

	it("preserves double-quoted and backtick-quoted identifiers containing apostrophes before bare variables", () => {
		expect(
			interpolateWidgetParams(
				{
					sql: 'SELECT count() AS "Today\'s requests" FROM traces WHERE ServiceName = $service',
				},
				{ service: single("api") },
			),
		).toEqual({
			sql: "SELECT count() AS \"Today's requests\" FROM traces WHERE ServiceName = 'api'",
		})
		expect(
			interpolateWidgetParams(
				{
					sql: "SELECT count() AS `Today's $service` FROM traces WHERE ServiceName = $service",
				},
				{ service: single("api") },
			),
		).toEqual({
			sql: "SELECT count() AS `Today's $service` FROM traces WHERE ServiceName = 'api'",
		})
	})

	it("ignores Object.prototype keys like $toString and $constructor across all modes", () => {
		expect(
			interpolateWidgetParams(
				{
					sql: "SELECT * FROM traces WHERE a = $toString AND b = '$constructor'",
					whereClause: 'service.name = "$constructor" AND env = "$toString"',
					plain: "$toString-$constructor",
				},
				{},
			),
		).toEqual({
			sql: "SELECT * FROM traces WHERE a = $toString AND b = '$constructor'",
			whereClause: 'service.name = "$constructor" AND env = "$toString"',
			plain: "$toString-$constructor",
		})
		expect(interpolateDisplayText("$toString $constructor", {})).toBe("$toString $constructor")
		expect(hasUnresolvedVariableRefs({ sql: "x = $toString" }, ["toString"], {})).toBe(true)
	})
})

describe("interpolateWidgetParams: values that would reshape a clause", () => {
	const PINNED = 'service.name = "$service" AND deployment.environment = "prod" AND has_error = "true"'

	/** The predicates the engine would apply to the interpolated clause. */
	const predicates = (whereClause: string) => {
		const parsed = parseWhereClause(whereClause, { orGroups: true })
		return {
			clauses: Arr.map(parsed.clauses, (clause) => `${clause.key} ${clause.operator} ${clause.value}`),
			groups: parsed.groups.length,
			warnings: parsed.warnings.length,
		}
	}

	const interpolatedClause = (template: string, value: string) => {
		const result = interpolateWidgetParams({ whereClause: template }, { service: single(value) })
		return String(result.whereClause)
	}

	it.each([['a"'], ['a" OR has_error = "false'], ['a" AND x = "'], ['a" OR (x = "']])(
		"keeps every pinned clause for %j",
		(value) => {
			expect(predicates(interpolatedClause(PINNED, value))).toEqual({
				clauses: ["service.name = $service", "deployment.environment = prod", "has_error = true"],
				groups: 0,
				warnings: 0,
			})
		},
	)

	it.each([["a'"], ["a(b"], ["a) OR (x"], ['a"']])(
		"keeps every pinned clause for %j in an unquoted position",
		(value) => {
			const unquoted =
				'service.name = $service AND deployment.environment = "prod" AND has_error = "true"'
			expect(predicates(interpolatedClause(unquoted, value))).toEqual({
				clauses: ["service.name = $service", "deployment.environment = prod", "has_error = true"],
				groups: 0,
				warnings: 0,
			})
		},
	)
})

describe("collectWhereClauses", () => {
	it("finds every *whereClause string at any depth", () => {
		expect(
			collectWhereClauses({
				dataSource: { params: { queries: [{ whereClause: "a = 1" }, { whereClause: "b = 2" }] } },
				display: { listWhereClause: "c = 3", sparkline: { dataSource: { whereClause: "d = 4" } } },
				title: "e = 5",
			}),
		).toEqual(["a = 1", "b = 2", "c = 3", "d = 4"])
	})
})
