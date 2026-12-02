/** The workload page's derived data (as the Foldkit `gcp/workload/derive`), over plain read values. */
import type { GcpInfraServiceId } from "@maple/domain/gcp-infra"
import type { GcpResource } from "@maple/domain/http"
import { windowDurationSeconds } from "@maple/query-engine"
import { chartBucketSeconds } from "@maple/views/charts/infra-metric-series"
import { Array as Arr, Option } from "effect"
import type { TimeWindow } from "../../../../data/time-range"
import { type GcpBucketPoint, gcpWindowPoints } from "../../../../page/infra-integrations/gcp/charts"
import {
	gcpCloudSqlView,
	gcpMatchStatements,
	gcpQueryInsightsUnavailable,
	type GcpStatement,
	gcpStatements,
} from "../../../../page/infra-integrations/gcp/cloud-sql-signals"
import type {
	BucketPoint,
	FleetRead,
	OverviewRow,
	Resources,
	Statement,
	TraceSide,
} from "../../../../page/infra-integrations/gcp/data"
import {
	type GcpCloudSqlInstance,
	gcpCloudSqlInstances,
	gcpMatchResource,
	gcpWorkloadTelemetry,
} from "../../../../page/infra-integrations/gcp/inventory"
import {
	gcpDatabaseRows,
	type GcpReplica,
	gcpSqlEngineOf,
	NO_GCP_SPARKS,
} from "../../../../page/infra-integrations/gcp/list-model"
import { gcpWorkload, gcpWorkloadKeys, gcpWorkloadTone } from "../../../../page/infra-integrations/gcp/tabs"
import {
	gcpRailFacts,
	gcpTraceGap,
	gcpTracedErrors,
} from "../../../../page/infra-integrations/gcp/workload-signals"
import type { InfraGcpResourceSearch } from "../../../../route/search"
import { type QueryPeek, resolveQueryPeek } from "./peek"

type Search = typeof InfraGcpResourceSearch.Type

export const keysOf = (service: GcpInfraServiceId, name: string, search: Search): ReadonlyArray<string> =>
	gcpWorkloadKeys(service, name, search)

export const bucketSecondsOf = (window: TimeWindow | null) =>
	window === null ? 300 : chartBucketSeconds(window.startTime, window.endTime)

/** The statements of the table, Query Insights' rows over the instance's series. */
export const statementsOf = (rows: ReadonlyArray<Statement> | null, points: ReadonlyArray<BucketPoint>) =>
	rows === null ? [] : gcpStatements(rows, points)

/** The peeked statement, resolved against the statements and the trace side. */
export const peekOf = (
	statements: ReadonlyArray<GcpStatement>,
	traceSide: TraceSide | null,
	queryHash: string | undefined,
): QueryPeek | null =>
	queryHash === undefined
		? null
		: resolveQueryPeek(
				statements,
				gcpMatchStatements(statements, traceSide?.tracedQueries ?? []),
				traceSide?.databases ?? [],
				queryHash,
			)

export type WorkloadReads = Readonly<{
	service: GcpInfraServiceId
	name: string
	keys: ReadonlyArray<string>
	window: TimeWindow | null
	points: ReadonlyArray<BucketPoint>
	resources: Resources | null
	overview: ReadonlyArray<OverviewRow> | null
	sqlInventory: Resources | null
	fleet: ReadonlyArray<FleetRead> | null
	traceSide: TraceSide | null
	statements: ReadonlyArray<GcpStatement>
}>

export const pageOf = (reads: WorkloadReads) => {
	const { service, keys, window, points } = reads
	const telemetry = gcpWorkloadTelemetry(service, keys)
	const tracedErrors =
		telemetry.traced && reads.overview !== null && window !== null
			? gcpTracedErrors(
					reads.overview,
					telemetry.serviceName,
					windowDurationSeconds(window.startTime, window.endTime),
				)
			: null
	const instances =
		reads.sqlInventory === null ? undefined : gcpCloudSqlInstances(reads.sqlInventory.resources)
	const instance = Option.getOrUndefined(
		Arr.findFirst(instances ?? [], (candidate) => candidate.id === reads.name),
	)
	const replicas =
		reads.fleet === null
			? []
			: Arr.findFirst(
					gcpDatabaseRows(reads.fleet, NO_GCP_SPARKS, instances),
					(row) => row.keys[0] === reads.name,
				).pipe(
					Option.flatMapNullishOr((found) => found.replicas),
					Option.getOrElse(() => []),
				)
	return workloadData({
		service,
		keys,
		points,
		bucketSeconds: bucketSecondsOf(window),
		resource:
			reads.resources === null ? undefined : gcpMatchResource(service, keys, reads.resources.resources),
		overviewLoaded: reads.overview !== null,
		tracedErrors,
		instance,
		traceSide: reads.traceSide ?? undefined,
		statements: reads.statements,
		replicas,
	})
}

export type WorkloadInputs = Readonly<{
	service: GcpInfraServiceId
	keys: ReadonlyArray<string>
	points: ReadonlyArray<GcpBucketPoint>
	bucketSeconds: number
	resource: GcpResource | undefined
	overviewLoaded: boolean
	/** Errors on the traced service's entry spans; null when nothing of this name sends spans. */
	tracedErrors: number | null
	instance: GcpCloudSqlInstance | undefined
	traceSide: TraceSide | undefined
	statements: ReadonlyArray<GcpStatement>
	replicas: ReadonlyArray<GcpReplica>
}>

export const workloadData = (input: WorkloadInputs) => {
	const { service, keys, points, bucketSeconds, resource, instance, traceSide, statements } = input
	const telemetry = gcpWorkloadTelemetry(service, keys)
	const tracedService = input.tracedErrors === null ? null : telemetry.serviceName
	const gap = gcpTraceGap(service, points, bucketSeconds, input.tracedErrors)
	const isCloudSql = service === "cloudSql"
	const sql = isCloudSql
		? gcpCloudSqlView({
				instance,
				statements,
				tracedQueries: traceSide?.tracedQueries ?? [],
				databases: traceSide?.databases,
				replicas: input.replicas,
				points,
				bucketSeconds,
			})
		: undefined
	const facts = sql?.facts ?? gcpRailFacts(service, points, bucketSeconds)
	const databaseVersion = isCloudSql ? (instance?.databaseVersion ?? gcpSqlEngineOf(points)) : undefined
	const health =
		points.length === 0 ? null : gcpWorkloadTone(gcpWorkload(service, keys, gcpWindowPoints(points)))
	return {
		keys,
		points,
		bucketSeconds,
		resource,
		telemetry,
		overviewLoaded: input.overviewLoaded,
		tracedService,
		gap,
		isCloudSql,
		instance,
		traceSide,
		statements,
		unavailableReason: gcpQueryInsightsUnavailable(instance),
		sql,
		facts,
		databaseVersion,
		health,
	}
}

export type PageData = ReturnType<typeof workloadData>
