/** Which data a dashboard or alert uses: only what both tools hold of it can be compared. */
import type { AlertRuleDocument } from "@maple/domain/http"
import type { MigrationHistorySignal } from "@maple/domain/migration/model"
import { dataSourcePromql, dataSourceQuerySet, dataSourceRawSql } from "@maple/widgets/dashboard"
import { Array as Arr, String as Str } from "effect"
import type { DashboardWidget } from "./inspect-widget"
import { referencedTableNames } from "./sql-identifiers"

type Signals = ReadonlyArray<MigrationHistorySignal>

/** Nothing says what it reads, so it waits for all of them. */
const UNKNOWN: Signals = ["traces", "logs", "metrics"]

const signalsOfSource = (source: string | undefined): Signals => {
	switch (source) {
		case "traces":
		case "logs":
		case "metrics":
			return [source]
		case "product_events":
			return ["events"]
		default:
			return UNKNOWN
	}
}

const signalsOfTable = (table: string): Signals => {
	if (table === "product_events") return ["events"]
	if (Str.startsWith("logs")(table)) return ["logs"]
	if (/^(traces|trace_|span_|service_|error_)/.test(table)) return ["traces"]
	return /metric/.test(table) ? ["metrics"] : UNKNOWN
}

const signalsOfSql = (sql: string): Signals => {
	const tables = referencedTableNames(sql)
	return tables.length === 0 ? UNKNOWN : Arr.dedupe(Arr.flatMap(tables, signalsOfTable))
}

const signalsOfWidget = ({ dataSource }: Pick<DashboardWidget, "dataSource">): Signals => {
	const queries = dataSourceQuerySet(dataSource)?.queries
	if (queries !== undefined) return Arr.flatMap(queries, (query) => signalsOfSource(query.dataSource))
	const sql = dataSourceRawSql(dataSource)
	if (sql !== null) return signalsOfSql(sql.sql)
	return dataSourcePromql(dataSource) === null ? UNKNOWN : ["metrics"]
}

export const signalsOfWidgets = (widgets: ReadonlyArray<Pick<DashboardWidget, "dataSource">>): Signals =>
	Arr.dedupe(Arr.flatMap(widgets, signalsOfWidget))

export const signalsOfRule = (
	rule: Pick<AlertRuleDocument, "signalType" | "queryBuilderDraft" | "rawQuerySql">,
): Signals => {
	switch (rule.signalType) {
		case "error_rate":
		case "p95_latency":
		case "p99_latency":
		case "apdex":
		case "throughput":
			return ["traces"]
		case "builder_query":
			return signalsOfSource(rule.queryBuilderDraft?.dataSource)
		case "raw_query":
			return rule.rawQuerySql === null ? UNKNOWN : signalsOfSql(rule.rawQuerySql)
		default:
			return UNKNOWN
	}
}
