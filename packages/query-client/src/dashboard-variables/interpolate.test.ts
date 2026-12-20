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

it("interpolateWidgetParams — sql", () => {
	{
		// substitutes quoted escaped literals in sql params
		const result = interpolateWidgetParams(
			{ sql: "SELECT 1 WHERE $__orgFilter AND ServiceName IN ($service)" },
			{ service: single("api") },
		)
		expect.soft(result).toEqual({ sql: "SELECT 1 WHERE $__orgFilter AND ServiceName IN ('api')" })
	}
	{
		// escapes single quotes and backslashes against literal breakout
		const result = interpolateWidgetParams(
			{ sql: "SELECT 1 WHERE x = $v" },
			{ v: single("a' OR '1'='1") },
		)
		expect.soft(result).toEqual({ sql: "SELECT 1 WHERE x = 'a\\' OR \\'1\\'=\\'1'" })

		const backslash = interpolateWidgetParams({ sql: "x = $v" }, { v: single("a\\'b") })
		expect.soft(backslash).toEqual({ sql: "x = 'a\\\\\\'b'" })
	}

	// handles All safely inside single-quoted SQL literals without injecting unescaped quotes
	expect
		.soft(
			interpolateWidgetParams(
				{ sql: "SELECT * FROM logs WHERE Body LIKE '%$service%'" },
				{ service: all(["api", "auth'svc"]) },
			),
		)
		.toEqual({
			sql: "SELECT * FROM logs WHERE Body LIKE '%api,auth\\'svc%'",
		})

	// leaves variable references inside SQL comments untouched
	expect
		.soft(
			interpolateWidgetParams(
				{
					sql: "-- filter $service\nSELECT * /* $service */ FROM traces WHERE ServiceName = $service",
				},
				{ service: single("api") },
			),
		)
		.toEqual({
			sql: "-- filter $service\nSELECT * /* $service */ FROM traces WHERE ServiceName = 'api'",
		})

	// preserves double-quoted and backtick-quoted identifiers containing apostrophes before bare variables
	expect
		.soft(
			interpolateWidgetParams(
				{
					sql: 'SELECT count() AS "Today\'s requests" FROM traces WHERE ServiceName = $service',
				},
				{ service: single("api") },
			),
		)
		.toEqual({
			sql: "SELECT count() AS \"Today's requests\" FROM traces WHERE ServiceName = 'api'",
		})
	expect
		.soft(
			interpolateWidgetParams(
				{
					sql: "SELECT count() AS `Today's $service` FROM traces WHERE ServiceName = $service",
				},
				{ service: single("api") },
			),
		)
		.toEqual({
			sql: "SELECT count() AS `Today's $service` FROM traces WHERE ServiceName = 'api'",
		})

	// ignores Object.prototype keys like $toString and $constructor across all modes
	expect
		.soft(
			interpolateWidgetParams(
				{
					sql: "SELECT * FROM traces WHERE a = $toString AND b = '$constructor'",
					whereClause: 'service.name = "$constructor" AND env = "$toString"',
					plain: "$toString-$constructor",
				},
				{},
			),
		)
		.toEqual({
			sql: "SELECT * FROM traces WHERE a = $toString AND b = '$constructor'",
			whereClause: 'service.name = "$constructor" AND env = "$toString"',
			plain: "$toString-$constructor",
		})
	expect.soft(interpolateDisplayText("$toString $constructor", {})).toBe("$toString $constructor")
	expect.soft(hasUnresolvedVariableRefs({ sql: "x = $toString" }, ["toString"], {})).toBe(true)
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

	it("preserves pinned clauses through quoted interpolation", () => {
		for (const [value] of [
			['a"'],
			['a" OR has_error = "false'],
			['a" AND x = "'],
			['a" OR (x = "'],
		] as const) {
			expect.soft(predicates(interpolatedClause(PINNED, value)), String(value)).toEqual({
				clauses: ["service.name = $service", "deployment.environment = prod", "has_error = true"],
				groups: 0,
				warnings: 0,
			})
		}
	})

	it("preserves pinned clauses through unquoted interpolation", () => {
		for (const [value] of [["a'"], ["a(b"], ["a) OR (x"], ['a"']] as const) {
			const unquoted =
				'service.name = $service AND deployment.environment = "prod" AND has_error = "true"'
			expect.soft(predicates(interpolatedClause(unquoted, value)), String(value)).toEqual({
				clauses: ["service.name = $service", "deployment.environment = prod", "has_error = true"],
				groups: 0,
				warnings: 0,
			})
		}
	})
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
