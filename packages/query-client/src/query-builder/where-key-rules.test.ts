import type { QueryBuilderQueryDraftPayload, QueryBuilderDataSource } from "@maple/query-model"
import { describe, expect, it } from "vitest"
import { Operator } from "@maple/domain/where-clause"
import { buildTimeseriesQuerySpec, WHERE_OPERATORS, whereKeyMatchesAnyOf, whereOperatorsOf } from "./model"
import { Array as Arr, Order } from "effect"

// The key rules against the clause handlers: every allowlisted operator is applied without a
// warning, and every other operator on a dimension warns, so the table cannot drift.

const draft = (dataSource: QueryBuilderDataSource, whereClause: string): QueryBuilderQueryDraftPayload => ({
	id: "q1",
	name: "A",
	enabled: true,
	hidden: false,
	dataSource,
	aggregation: dataSource === "metrics" ? "avg" : "count",
	whereClause,
	stepInterval: "",
	orderByDirection: "desc",
	addOns: { groupBy: false, having: false, orderBy: false, limit: false, legend: false },
	groupBy: [],
	having: "",
	orderBy: "",
	limit: "",
	legend: "",
	...(dataSource === "metrics"
		? {
				metricName: "system.cpu.utilization",
				metricType: "gauge",
				isMonotonic: false,
				signalSource: "default",
			}
		: undefined),
})

const valueOf = (key: string) => {
	switch (key) {
		case "has_error":
			return "true"
		case "metric.type":
			return "sum"
		case "visitor.type":
			return "new"
		default:
			return "x"
	}
}

const clauseOf = (key: string, operator: string): string =>
	operator === "exists" || operator === "!exists"
		? `${key} ${operator}`
		: `${key} ${operator} "${valueOf(key)}"`

const sources: ReadonlyArray<QueryBuilderDataSource> = ["traces", "logs", "metrics", "product_events"]

// A handler that drops a filter silently would pass a warning-only check.
const appliesClauseFor = (dataSource: QueryBuilderDataSource) => {
	const unfiltered = buildTimeseriesQuerySpec(draft(dataSource, "")).query
	return (clause: string) => {
		const { query, warnings } = buildTimeseriesQuerySpec(draft(dataSource, clause))
		expect(query, clause).not.toBeNull()
		if (warnings.length === 0) {
			expect(query, clause).not.toEqual(unfiltered)
			return true
		}
		expect(query, clause).toEqual(unfiltered)
		return false
	}
}

describe("where key rules", () => {
	// One field per operator family on each source, including the two attribute maps.
	const keys = [
		{ dataSource: "traces", key: "service.name" },
		{ dataSource: "traces", key: "vcs.ref.head.revision" },
		{ dataSource: "traces", key: "has_error" },
		{ dataSource: "traces", key: "attr.http.route" },
		{ dataSource: "logs", key: "severity" },
		{ dataSource: "logs", key: "body" },
		{ dataSource: "logs", key: "resource.host.name" },
		{ dataSource: "metrics", key: "metric.type" },
		{ dataSource: "product_events", key: "event.name" },
		{ dataSource: "product_events", key: "visitor.type" },
	] as const

	it("applies exactly the offered operators for each source and key", () => {
		for (const { dataSource, key } of keys) {
			const applies = appliesClauseFor(dataSource)
			const offered = whereOperatorsOf(dataSource, key)
			if (key === "attr.http.route" || key === "resource.host.name")
				expect(offered).toEqual(WHERE_OPERATORS)
			for (const operator of WHERE_OPERATORS) {
				const clause = clauseOf(key, operator)
				expect(applies(clause), clause).toBe(offered.includes(operator))
			}
		}
	})

	it("product events offer no operator on resource.*, which they would read as a prop of that name", () => {
		expect.soft(whereOperatorsOf("product_events", "resource.host.name")).toEqual([])

		// the operator list is the grammar's: an operator added there is one an attribute key takes
		expect
			.soft(Arr.sort(WHERE_OPERATORS, Order.String))
			.toEqual(Arr.sort(Operator.literals, Order.String))
	})

	const anyOfCases = Arr.flatMap(sources, (dataSource) =>
		Arr.map(["attr.http.route", "resource.host.name", "service.name"], (key) => ({ dataSource, key })),
	)

	it("applies OR groups only where offered", () => {
		for (const { dataSource, key } of anyOfCases) {
			const applies = appliesClauseFor(dataSource)
			expect(applies(`(${key} = "a" OR ${key} = "b")`)).toBe(whereKeyMatchesAnyOf(dataSource, key))
		}
	})

	it("a bare unknown key is an attribute on traces and dropped on logs and metrics", () => {
		const clause = 'db.system = "x"'
		expect(whereOperatorsOf("traces", "db.system")).toEqual(WHERE_OPERATORS)
		expect(appliesClauseFor("traces")(clause)).toBe(true)
		for (const source of ["logs", "metrics"] as const) {
			expect(whereOperatorsOf(source, "db.system")).toEqual([])
			expect(appliesClauseFor(source)(clause)).toBe(false)
		}
	})
})
