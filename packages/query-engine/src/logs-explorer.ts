import { LogsFilters } from "@maple/domain/query-engine"
import { Effect, Schema, Array as Arr } from "effect"
import type { LogsFacetsOutput, LogsListOutput } from "./ch/queries/logs"
import { logsQueryOptions } from "./logs-filters"

// The logs explorer's reads as Maple Local runs them on chDB: the API's own query builders, plus
// the two things a client must spell itself, the page cursor and the facet rows' shape.

/** A `LogsFilters` as plain strings (a URL's spelling) decoded into `CH.logs*Query` options. */
export const decodeLogsQueryOptions = (filters: typeof LogsFilters.Encoded) =>
	Effect.map(Schema.decodeEffect(LogsFilters)(filters), logsQueryOptions)

/** The keyset `logsListQuery` pages on: the whole row identity, so equal timestamps never skip. */
const LogsCursor = Schema.fromJsonString(
	Schema.Struct({
		timestamp: Schema.String,
		serviceName: Schema.String,
		traceId: Schema.String,
		spanId: Schema.String,
		recordIdentity: Schema.String,
	}),
)

export const decodeLogsCursor = Schema.decodeEffect(LogsCursor)

/** The cursor after `rows`, or `null` when the page came back short (nothing older). */
export const nextLogsCursor = (rows: ReadonlyArray<LogsListOutput>, limit: number): string | null => {
	const last = rows.length === limit ? rows.at(-1) : undefined
	return last === undefined
		? null
		: Schema.encodeSync(LogsCursor)({
				timestamp: last.exactTimestamp,
				serviceName: last.serviceName,
				traceId: last.traceId,
				spanId: last.spanId,
				recordIdentity: last.recordIdentity,
			})
}

interface FacetCount {
	readonly name: string
	readonly count: number
}

/** `logsFacetsQuery`'s union rows split into the rail's four facets, empty names dropped. */
export const logFacetsOf = (rows: ReadonlyArray<LogsFacetsOutput>) => {
	const of = (facetType: string, name: (row: LogsFacetsOutput) => string): ReadonlyArray<FacetCount> =>
		Arr.flatMap(rows, (row) =>
			row.facetType === facetType && name(row) !== "" ? [{ name: name(row), count: row.count }] : [],
		)
	return {
		services: of("service", (row) => row.serviceName),
		severities: of("severity", (row) => row.severityText),
		deploymentEnvs: of("deploymentEnv", (row) => row.deploymentEnv),
		namespaces: of("namespace", (row) => row.namespace),
	}
}
