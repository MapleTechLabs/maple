// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One Google Cloud workload's reads: its series, the service overview its trace gap reads, and a
 * Cloud SQL instance's statements, trace side and a statement's slowest spans. Reload invalidates
 * them all (`GcpInfraTag`); the spans' Try again retries them alone.
 */
import { Command, Query } from "effect/ui"
import { GCP_INFRA_SOURCE_IDS } from "@maple/domain/gcp-infra"
import { LoadFailure } from "@maple/views/data/load-failure"
import {
	getGcpCloudSqlStatementSpans,
	getGcpCloudSqlTopQueries,
	getGcpCloudSqlTraceSide,
	getGcpInfraTimeseries,
} from "@maple/web-data/warehouse/gcp-infra"
import { getServiceOverview } from "@maple/web-data/warehouse/services"
import { Array as Arr, Effect, Schema } from "effect"
import {
	BucketPoint,
	OverviewRow,
	Statement,
	StatementSpan,
	TraceSide,
} from "../pages/infra-integrations/model/gcp/data"
import { GcpInfraTag } from "./gcp-infra"
import { warehouseRead } from "./warehouse"

const Range = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }
const READ = { error: LoadFailure, staleTime: "30 seconds", tags: [GcpInfraTag] } as const

export class ReadGcpTimeseries extends Query.Service<ReadGcpTimeseries>()("maple/ReadGcpTimeseries", {
	...READ,
	args: {
		...Range,
		bucketSeconds: Schema.Number,
		source: Schema.Literals(GCP_INFRA_SOURCE_IDS),
		keys: Schema.Array(Schema.String),
	},
	success: Schema.Array(BucketPoint),
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, bucketSeconds, source, keys }) =>
		warehouseRead(
			Effect.map(
				getGcpInfraTimeseries({
					data: { startTime, endTime, bucketSeconds, source, keys: [...keys] },
				}),
				(response): ReadonlyArray<BucketPoint> => response.points,
			),
		),
	)
}

/** The service overview over the window, with the org's namespace pin applied. */
export class ReadGcpOverview extends Query.Service<ReadGcpOverview>()("maple/ReadGcpOverview", {
	...READ,
	args: { ...Range, namespace: Schema.NullOr(Schema.String) },
	success: Schema.Array(OverviewRow),
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, namespace }) =>
		warehouseRead(
			Effect.map(
				getServiceOverview({
					data:
						namespace === null
							? { startTime, endTime }
							: { startTime, endTime, namespaces: [namespace] },
				}),
				(response): ReadonlyArray<OverviewRow> =>
					Arr.map(response.data, (row) => ({
						serviceName: row.serviceName,
						errorRate: row.errorRate,
						throughput: row.throughput,
					})),
			),
		),
	)
}

const SqlArgs = { ...Range, keys: Schema.Array(Schema.String) }

export class ReadGcpTopQueries extends Query.Service<ReadGcpTopQueries>()("maple/ReadGcpTopQueries", {
	...READ,
	args: SqlArgs,
	success: Schema.Array(Statement),
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, keys }) =>
		warehouseRead(
			Effect.map(
				getGcpCloudSqlTopQueries({ data: { startTime, endTime, keys: [...keys] } }),
				(response): ReadonlyArray<Statement> => response.statements,
			),
		),
	)
}

export class ReadGcpTraceSide extends Query.Service<ReadGcpTraceSide>()("maple/ReadGcpTraceSide", {
	...READ,
	args: SqlArgs,
	success: TraceSide,
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, keys }) =>
		warehouseRead(
			Effect.map(
				getGcpCloudSqlTraceSide({ data: { startTime, endTime, keys: [...keys] } }),
				(response): TraceSide => ({
					databases: response.databases,
					tracedQueries: Arr.map(response.tracedQueries, (query) => ({
						queryKey: query.queryKey,
						sampleStatement: query.sampleStatement,
						sampleService: query.sampleService,
						serviceCount: query.serviceCount,
						estimatedQueryCount: query.estimatedQueryCount,
						p95DurationMs: query.p95DurationMs,
					})),
					services: response.services,
				}),
			),
		),
	)
}

/** The peeked statement's spans; its Try again retries them alone. */
export const GcpStatementSpansTag = Query.Tag("infra/gcp/statement-spans")

export class RetryGcpStatementSpans extends Command.Service<RetryGcpStatementSpans>()(
	"infra/gcp/RetryStatementSpans",
	{ invalidates: () => [GcpStatementSpansTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReadGcpStatementSpans extends Query.Service<ReadGcpStatementSpans>()(
	"maple/ReadGcpStatementSpans",
	{
		...READ,
		tags: [GcpInfraTag, GcpStatementSpansTag],
		args: { ...Range, databases: Schema.Array(Schema.String), queryKeys: Schema.Array(Schema.String) },
		success: Schema.Array(StatementSpan),
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, databases, queryKeys }) =>
		warehouseRead(
			Effect.map(
				getGcpCloudSqlStatementSpans({
					data: { startTime, endTime, databases: [...databases], queryKeys: [...queryKeys] },
				}),
				(response): ReadonlyArray<StatementSpan> => response.spans,
			),
		),
	)
}
