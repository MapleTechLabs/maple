// Service Map — hourly edge rollup
//
// `service_map_edges_hourly` cannot be filled by a materialized view: the
// downstream service of an edge is only known by joining a Client/Producer
// span to its child Server/Consumer span, a cross-span join no MV can express.
// Instead, `ServiceMapRollupService` runs this query once per completed hour
// and ingests the result into `service_map_edges_hourly`.
//
// The query is `serviceMapEdgeJoinQuery` (sharing its join source verbatim with
// the in-progress branch of `serviceDependenciesSQL`) bounded to a single hour.
// Its output columns match the `service_map_edges_hourly` table exactly — a
// test in `service-map.test.ts` asserts the alias set — so rows flow straight
// into `ingest` with no reshaping.

import { Number as Num, Schema, Effect, Array as Arr } from "effect"
import type { CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import { compile } from "@maple-dev/effect-orm/clickhouse"
import { utcAsWireString } from "./utc-bridge"
import * as CH from "@maple-dev/effect-orm/expr"
import { param } from "@maple-dev/effect-orm/clickhouse"
import { from, fromQuery } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/primitives"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { orgIdParam, utcSecondsParam } from "../tables"
import { deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import {
	EXTERNAL_TARGET_HOST_PRESENT_SQL,
	EXTERNAL_TARGET_HOST_SQL,
} from "@maple/domain/tinybird/external-edge-sql"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { serviceMapEdgeJoinQuery } from "./service-map"
import { CHNumber } from "../schema"
import type { QueryBuilderError } from "@maple-dev/effect-orm/clickhouse"
import { formatWarehouseDateTime } from "../../datetime"

// Hour planning shared by the cloud rollup service and the local server's
// rollup, so both decide which hours to seal the same way.

export const SERVICE_MAP_ROLLUP_HOUR_MS = 3_600_000

/** Completed hours the rollup re-checks on every run; older unsealed hours age out. */
export const SERVICE_MAP_ROLLUP_LOOKBACK_HOURS = 6

/** Completed hour starts (epoch ms) in `[oldestHourMs, currentHourMs)`, oldest first. */
export const serviceMapRollupCandidateHours = (
	oldestHourMs: number,
	currentHourMs: number,
): ReadonlyArray<number> => {
	const hours: number[] = []
	for (let h = oldestHourMs; h < currentHourMs; h = Num.sum(h, SERVICE_MAP_ROLLUP_HOUR_MS)) hours.push(h)
	return hours
}

/** Unix-second hour starts returned by an existing-hours probe. */
export const serviceMapHourSet = (rows: ReadonlyArray<ServiceMapEdgesExistingHour>): ReadonlySet<number> =>
	new Set(Arr.map(rows, (row) => row.hourTs))

const hasHour = (hours: ReadonlySet<number>, hourMs: number): boolean =>
	hours.has(Math.floor(Num.divideUnsafe(hourMs, 1000)))

/** Candidates not yet sealed in `service_map_edges_hourly`. */
export const serviceMapRollupMissingHours = (
	candidates: ReadonlyArray<number>,
	sealed: ReadonlySet<number>,
): ReadonlyArray<number> => Arr.filter(candidates, (hourMs) => !hasHour(sealed, hourMs))

/** Sealed candidates with no address-resolution rows yet. */
export const serviceMapResolutionRepairHours = (
	candidates: ReadonlyArray<number>,
	sealed: ReadonlySet<number>,
	resolved: ReadonlySet<number>,
): ReadonlyArray<number> =>
	Arr.filter(candidates, (hourMs) => hasHour(sealed, hourMs) && !hasHour(resolved, hourMs))

/** Params for the per-hour edge and resolution rollups of the hour starting at `hourMs`. */
export const serviceMapRollupHourParams = (orgId: OrgId, hourMs: number): ServiceMapEdgesRollupParams => ({
	orgId,
	hourStart: formatWarehouseDateTime(hourMs),
	hourEnd: formatWarehouseDateTime(Num.sum(hourMs, SERVICE_MAP_ROLLUP_HOUR_MS)),
})

/** Params for the existing-hours probes over `[oldestHourMs, currentHourMs)`. */
export const serviceMapRollupWindowParams = (orgId: OrgId, oldestHourMs: number, currentHourMs: number) => ({
	orgId,
	startTime: formatWarehouseDateTime(oldestHourMs),
	endTime: formatWarehouseDateTime(currentHourMs),
})

const ServiceMapEdgesHourlyOutputSchema = Schema.Struct({
	// The tables' OrgId column is branded, so the derived output is too — a
	// declared schema may only narrow, so it has to say the brand as well.
	OrgId,
	Hour: Schema.String,
	SourceService: Schema.String,
	TargetService: Schema.String,
	DeploymentEnv: Schema.String,
	CallCount: CHNumber,
	ErrorCount: CHNumber,
	DurationSumMs: CHNumber,
	MaxDurationMs: CHNumber,
	SampledSpanCount: CHNumber,
	UnsampledSpanCount: CHNumber,
	SampleRateSum: CHNumber,
})

/** One pre-aggregated service-to-service edge bucket — mirrors the columns of
 * the `service_map_edges_hourly` ClickHouse table. */
export type ServiceMapEdgesHourlyOutput = typeof ServiceMapEdgesHourlyOutputSchema.Type

export interface ServiceMapEdgesRollupParams {
	readonly orgId: OrgId
	/** Tinybird datetime string — start of the completed hour (inclusive). */
	readonly hourStart: string
	/** Tinybird datetime string — `hourStart` + 1 hour (exclusive). */
	readonly hourEnd: string
}

/** One already-rolled-up hour bucket — the Unix-second start of the hour. */
export interface ServiceMapEdgesExistingHour {
	readonly hourTs: number
}

/**
 * SQL listing the distinct hours already present in `service_map_edges_hourly`
 * for an org within `[startTime, endTime)`. The rollup uses this to skip hours
 * it has already sealed — re-rolling an hour would double-count it because the
 * target is an AggregatingMergeTree.
 */
export function serviceMapEdgesExistingHoursSQL(params: {
	orgId: OrgId
	startTime: string
	endTime: string
}): Effect.Effect<CompiledQuery<ServiceMapEdgesExistingHour>, QueryBuilderError> {
	// `GROUP BY hourTs` collapses identical hour values across edge rows — the
	// rollup only cares about which hour starts have been sealed, not which
	// edges live in them. Same semantics as SELECT DISTINCT, with the DSL.
	const query = from(Datasources.serviceMapEdgesHourly)
		.select(($) => ({ hourTs: CH.toUnixTimestamp($.Hour) }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Hour.gte(utcSecondsParam("startTime")),
			$.Hour.lt(utcSecondsParam("endTime")),
		])
		.groupBy("hourTs")
		.format("JSON")
		// The seal probe must read the backend the rollup WRITES (`ingest` is
		// Tinybird-pinned). Resolved as a read for a BYO-ClickHouse org, it saw
		// that org's never-written table, judged every hour missing, and re-rolled
		// + re-ingested the same additive rows into Tinybird on every tick.
		.route("ingest")

	return compile(query, {
		orgId: params.orgId,
		startTime: params.startTime,
		endTime: params.endTime,
	})
}

/**
 * SQL listing the distinct hours already present in
 * `service_address_resolutions_hourly` for an org within `[startTime, endTime)`.
 *
 * The companion resolutions write can fail independently of the edges write, so
 * the rollup runs a repair pass over sealed hours. Without this probe that pass
 * was unconditional: it re-ran the resolutions join — a raw-`traces` self-join,
 * the most expensive query in the tick — for every sealed hour on every tick,
 * forever. Asking which hours already resolved costs one cheap sorted-prefix
 * read and skips nearly all of them.
 */
export function serviceMapResolutionsExistingHoursSQL(params: {
	orgId: OrgId
	startTime: string
	endTime: string
}): Effect.Effect<CompiledQuery<ServiceMapEdgesExistingHour>, QueryBuilderError> {
	const query = from(Datasources.serviceAddressResolutionsHourly)
		.select(($) => ({ hourTs: CH.toUnixTimestamp($.Hour) }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.Hour.gte(utcSecondsParam("startTime")),
			$.Hour.lt(utcSecondsParam("endTime")),
		])
		.groupBy("hourTs")
		.format("JSON")
		// Same backend-consistency rule as the edges probe: resolutions are
		// written via `ingest`, so "which hours already resolved" must ask the
		// ingest backend, not a BYO read override.
		.route("ingest")

	return compile(query, {
		orgId: params.orgId,
		startTime: params.startTime,
		endTime: params.endTime,
	})
}

/**
 * SQL that computes the service-to-service edges for one completed hour
 * `[hourStart, hourEnd)`. Output rows are ready to `ingest` into
 * `service_map_edges_hourly` unchanged.
 */
export function serviceMapEdgesRollupSQL(
	params: ServiceMapEdgesRollupParams,
): Effect.Effect<CompiledQuery<ServiceMapEdgesHourlyOutput>, QueryBuilderError> {
	const query = serviceMapEdgeJoinQuery({
		rangeStart: CH.toDateTime(utcSecondsParam("hourStart")),
		rangeEnd: CH.toDateTime(utcSecondsParam("hourEnd")),
	}).format("JSON")

	// Scope is derived from both join sources filtering OrgId — see
	// `serviceMapEdgeJoinQuery`, which used to hand it over as an assertion.
	return compile(
		query,
		{
			orgId: params.orgId,
			hourStart: params.hourStart,
			hourEnd: params.hourEnd,
		},
		{ rowSchema: ServiceMapEdgesHourlyOutputSchema },
	)
}

// Emits one row per resolved `(SourceService, parent host) → child.ServiceName`
// triple per hour. Used by `serviceExternalEdgesSQL`'s anti-join to suppress
// internal-service HTTP overlap from the Dependencies tab's "external" view.
//
// The parent host is `EXTERNAL_TARGET_HOST_SQL`, the text the external edge
// view names an `http` target with: a call named by `net.peer.name` or a URL
// resolves under the same string it is listed under. `ParentServerAddress`
// keeps its column name; it holds that host.
//
// The parent side reads raw `traces` (not `service_map_spans`) because the projection MV
// doesn't carry SpanAttributes; the host is derived from them. Runs once per
// completed hour from `ServiceMapRollupService.processOrg`.

/** One resolved address-to-service mapping bucket — mirrors the columns of
 * `service_address_resolutions_hourly`. */
export interface ServiceAddressResolutionsHourlyOutput {
	readonly OrgId: OrgId
	readonly Hour: string
	readonly SourceService: string
	readonly ParentServerAddress: string
	readonly ResolvedTargetService: string
	readonly DeploymentEnv: string
}

export function serviceMapResolutionsRollupSQL(
	params: ServiceMapEdgesRollupParams,
): Effect.Effect<CompiledQuery<ServiceAddressResolutionsHourlyOutput>, QueryBuilderError> {
	// Child side: Server/Consumer spans with a parent, from their narrow projection. Only the columns
	// needed to JOIN on (TraceId, ParentSpanId) and to project the resolved target ServiceName.
	const children = from(Datasources.serviceMapChildren)
		.select(($) => ({
			TraceId: $.TraceId,
			ParentSpanId: $.ParentSpanId,
			ServiceName: $.ServiceName,
		}))
		.where(($) => [
			$.Timestamp.gte(utcSecondsParam("hourStart")),
			$.Timestamp.lt(utcSecondsParam("hourEnd")),
			$.OrgId.eq(orgIdParam),
		])

	// Parent side: Client/Producer spans, projecting just what the join + outer
	// SELECT needs. The map lookups (the host, `deployment.environment`)
	// happen here so the outer query reads them as plain columns instead of
	// re-evaluating the map per output row.
	const parents = from(Datasources.traces)
		.select(($) => ({
			OrgId: $.OrgId,
			Timestamp: $.Timestamp,
			TraceId: $.TraceId,
			SpanId: $.SpanId,
			ServiceName: $.ServiceName,
			ServerAddress: CH.rawExpr(EXTERNAL_TARGET_HOST_SQL, T.string),
			DeploymentEnv: deploymentEnvExpr($.ResourceAttributes),
		}))
		.where(($) => [
			CH.inList($.SpanKind, ["Client", "Producer"]),
			$.Timestamp.gte(param.dateTime("hourStart")),
			$.Timestamp.lt(param.dateTime("hourEnd")),
			$.OrgId.eq(orgIdParam),
			// Key presence first: the URL patterns then run only on spans that can name a host.
			CH.rawCond(EXTERNAL_TARGET_HOST_PRESENT_SQL),
			CH.rawCond(`${EXTERNAL_TARGET_HOST_SQL} != ''`),
		])

	const query = fromQuery(parents, "p")
		.innerJoinQuery(children, "c", (p, c) => p.SpanId.eq(c.ParentSpanId).and(p.TraceId.eq(c.TraceId)))
		.select(($) => ({
			OrgId: $.OrgId,
			// Rows go to `ingest` as they are, so `Hour` stays the wire string.
			Hour: utcAsWireString(CH.toStartOfHour($.Timestamp)),
			SourceService: $.ServiceName,
			ParentServerAddress: $.ServerAddress,
			ResolvedTargetService: $.c.ServiceName,
			DeploymentEnv: $.DeploymentEnv,
		}))
		.where(($) => [$.ServiceName.neq($.c.ServiceName)])
		.groupBy(
			"OrgId",
			"Hour",
			"SourceService",
			"ParentServerAddress",
			"ResolvedTargetService",
			"DeploymentEnv",
		)
		.format("JSON")

	// No top-level `OrgId` predicate here on purpose: the scope is derived from
	// the sources, both of which filter `OrgId` themselves.
	return compile(query, {
		orgId: params.orgId,
		hourStart: params.hourStart,
		hourEnd: params.hourEnd,
	})
}
