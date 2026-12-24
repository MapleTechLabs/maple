// A migration's rows in the warehouse: when live data began, and how much of the import arrived
//
// An import of old data ends where a service's own data begins, so Maple has to know when that was.
// Two steps, because the question is asked every minute until every service has arrived:
// `migrationArrivedQuery` reads the hourly usage rollup and says which services sent anything at all;
// only for those does `migrationFirstLiveQuery` read raw rows for the exact first moment, per
// environment and without the rows the import itself wrote.

import * as CH from "@maple-dev/effect-orm/expr"
import { from, param, unionAll, type CHUnionQuery } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import { orgIdParam, utcSecondsParam } from "../tables"
import { resolveMetricTable, utcHourFloor } from "./query-helpers"

/** On every imported row, so live rows can be told from them. */
export const MIGRATION_ID_ATTRIBUTE = "maple.migration.id"
/** On every imported row: the tool it comes from. */
export const MIGRATION_TOOL_ATTRIBUTE = "maple.migration.tool"
/** The scope of every imported log, span and metric point. A plain column, so cheaper to look at first. */
export const MIGRATION_SCOPE = "maple.migration"

/** Rows per service and signal since the hour of `startTime`, imported ones included. */
export function migrationArrivedQuery(services: ReadonlyArray<string>) {
	return from(Datasources.serviceUsage)
		.select(($) => ({
			service: $.ServiceName,
			traces: CH.sum($.TraceCount),
			logs: CH.sum($.LogCount),
			metrics: CH.sum(
				$.SumMetricCount.add($.GaugeMetricCount)
					.add($.HistogramMetricCount)
					.add($.ExpHistogramMetricCount),
			),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.in_(...services),
			$.Hour.gte(utcHourFloor("startTime")),
			$.Hour.lte(utcHourFloor("endTime")),
		])
		.groupBy("service")
		.format("JSON")
}

export interface MigrationFirstLiveOutput {
	readonly signal: string
	readonly service: string
	readonly environment: string
	/** ClickHouse datetime literal, UTC. */
	readonly firstSeen: string
}

/** The first row of each service per signal and environment since `startTime`. */
export function migrationFirstLiveQuery(
	services: ReadonlyArray<string>,
): CHUnionQuery<MigrationFirstLiveOutput> {
	const traces = from(Datasources.traces)
		.select(($) => ({
			signal: CH.lit("traces"),
			service: $.ServiceName,
			environment: deploymentEnvExpr($.ResourceAttributes),
			firstSeen: CH.toString_(CH.min_($.Timestamp)),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.in_(...services),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get(MIGRATION_ID_ATTRIBUTE).eq(""),
		])
		.groupBy("service", "environment")
	const logs = from(Datasources.logs)
		.select(($) => ({
			signal: CH.lit("logs"),
			service: $.ServiceName,
			environment: deploymentEnvExpr($.ResourceAttributes),
			firstSeen: CH.toString_(CH.min_($.Timestamp)),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.in_(...services),
			$.TimestampTime.gte(utcSecondsParam("startTime")),
			$.TimestampTime.lte(utcSecondsParam("endTime")),
			$.Timestamp.gte(param.dateTime("startTime")),
			$.Timestamp.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get(MIGRATION_ID_ATTRIBUTE).eq(""),
		])
		.groupBy("service", "environment")
	// Every metric table has these columns.
	const metrics = (type: Parameters<typeof resolveMetricTable>[0]) =>
		from(resolveMetricTable(type).tbl as typeof Datasources.metricsGauge)
			.select(($) => ({
				signal: CH.lit("metrics"),
				service: $.ServiceName,
				environment: deploymentEnvExpr($.ResourceAttributes),
				firstSeen: CH.toString_(CH.min_($.TimeUnix)),
			}))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				$.ServiceName.in_(...services),
				$.TimeUnix.gte(param.dateTime("startTime")),
				$.TimeUnix.lte(param.dateTime("endTime")),
				$.ResourceAttributes.get(MIGRATION_ID_ATTRIBUTE).eq(""),
			])
			.groupBy("service", "environment")
	return unionAll(
		traces,
		logs,
		metrics("sum"),
		metrics("gauge"),
		metrics("histogram"),
		metrics("exponential_histogram"),
	).format("JSON")
}

const DAY_FORMAT = "%Y-%m-%d"

export interface MigrationKnownDaysOutput {
	readonly service: string
	readonly environment: string
	/** UTC day, YYYY-MM-DD. */
	readonly day: string
	/** ClickHouse datetime literal, UTC. For logs and traces the hour it is in. */
	readonly firstSeen: string
}

/**
 * The UTC days each service has logs or spans of, per environment, from their hourly rollups. Imported
 * rows are in them too.
 */
export function migrationKnownDaysQuery(
	signal: "logs" | "traces",
	services: ReadonlyArray<string>,
): CHUnionQuery<MigrationKnownDaysOutput> {
	// Both rollups have these columns.
	const rollup = (
		signal === "logs" ? Datasources.logsAggregatesHourly : Datasources.tracesAggregatesHourly
	) as typeof Datasources.logsAggregatesHourly
	return unionAll(
		from(rollup)
			.select(($) => ({
				service: $.ServiceName,
				environment: $.DeploymentEnv,
				day: CH.formatDateTime($.Hour, DAY_FORMAT),
				firstSeen: CH.toString_(CH.min_($.Hour)),
			}))
			.where(($) => [
				$.OrgId.eq(orgIdParam),
				$.Hour.gte(utcHourFloor("startTime")),
				$.Hour.lte(utcHourFloor("endTime")),
				$.ServiceName.in_(...services),
			])
			.groupBy("service", "environment", "day"),
	).format("JSON")
}

/**
 * The same from the raw rows, without imported ones, up to but not including `endTime`. Ask only for
 * the days that need it: metrics, whose rollup has no environment, and days a migration imported.
 */
export function migrationOwnDaysQuery(
	signal: "logs" | "traces" | "metrics",
	services: ReadonlyArray<string>,
): CHUnionQuery<MigrationKnownDaysOutput> {
	switch (signal) {
		case "logs":
			return unionAll(
				from(Datasources.logs)
					.select(($) => ({
						service: $.ServiceName,
						environment: deploymentEnvExpr($.ResourceAttributes),
						day: CH.formatDateTime($.TimestampTime, DAY_FORMAT),
						firstSeen: CH.toString_(CH.min_($.TimestampTime)),
					}))
					.where(($) => [
						$.OrgId.eq(orgIdParam),
						$.ServiceName.in_(...services),
						$.TimestampTime.gte(utcSecondsParam("startTime")),
						$.TimestampTime.lt(utcSecondsParam("endTime")),
						$.ScopeName.neq(MIGRATION_SCOPE),
					])
					.groupBy("service", "environment", "day"),
			).format("JSON")
		case "traces":
			return unionAll(
				from(Datasources.traces)
					.select(($) => ({
						service: $.ServiceName,
						environment: deploymentEnvExpr($.ResourceAttributes),
						day: CH.formatDateTime($.Timestamp, DAY_FORMAT),
						firstSeen: CH.toString_(CH.min_($.Timestamp)),
					}))
					.where(($) => [
						$.OrgId.eq(orgIdParam),
						$.ServiceName.in_(...services),
						$.Timestamp.gte(param.dateTime("startTime")),
						$.Timestamp.lt(param.dateTime("endTime")),
						$.ScopeName.neq(MIGRATION_SCOPE),
					])
					.groupBy("service", "environment", "day"),
			).format("JSON")
		case "metrics": {
			const points = (type: Parameters<typeof resolveMetricTable>[0]) =>
				from(resolveMetricTable(type).tbl as typeof Datasources.metricsGauge)
					.select(($) => ({
						service: $.ServiceName,
						environment: deploymentEnvExpr($.ResourceAttributes),
						day: CH.formatDateTime($.TimeUnix, DAY_FORMAT),
						firstSeen: CH.toString_(CH.min_($.TimeUnix)),
					}))
					.where(($) => [
						$.OrgId.eq(orgIdParam),
						$.ServiceName.in_(...services),
						$.TimeUnix.gte(param.dateTime("startTime")),
						$.TimeUnix.lt(param.dateTime("endTime")),
						$.ScopeName.neq(MIGRATION_SCOPE),
					])
					.groupBy("service", "environment", "day")
			return unionAll(
				points("sum"),
				points("gauge"),
				points("histogram"),
				points("exponential_histogram"),
			).format("JSON")
		}
	}
}

/** The UTC days these services have metric points of, from the hourly usage rollup. */
export function migrationMetricDaysQuery(services: ReadonlyArray<string>) {
	return from(Datasources.serviceUsage)
		.select(($) => ({ day: CH.formatDateTime($.Hour, DAY_FORMAT) }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.ServiceName.in_(...services),
			$.Hour.gte(utcHourFloor("startTime")),
			$.Hour.lte(utcHourFloor("endTime")),
			$.SumMetricCount.add($.GaugeMetricCount)
				.add($.HistogramMetricCount)
				.add($.ExpHistogramMetricCount)
				.gt(0),
		])
		.groupBy("day")
		.format("JSON")
}

export interface MigrationImportedCountOutput {
	readonly tool: string
	/** UTC day, YYYY-MM-DD. */
	readonly day: string
	readonly records: number
}

/**
 * Imported rows of one signal per tool and day, from `startTime` up to but not including `endTime`.
 * Metric points come as one row per metric table.
 */
export function migrationImportedCountQuery(
	signal: "logs" | "traces" | "metrics" | "events",
): CHUnionQuery<MigrationImportedCountOutput> {
	switch (signal) {
		case "logs":
			return unionAll(
				from(Datasources.logs)
					.select(($) => ({
						tool: $.ResourceAttributes.get(MIGRATION_TOOL_ATTRIBUTE),
						day: CH.formatDateTime($.TimestampTime, DAY_FORMAT),
						records: CH.count(),
					}))
					.where(($) => [
						$.OrgId.eq(orgIdParam),
						$.TimestampTime.gte(utcSecondsParam("startTime")),
						$.TimestampTime.lt(utcSecondsParam("endTime")),
						$.ScopeName.eq(MIGRATION_SCOPE),
						$.ResourceAttributes.get(MIGRATION_ID_ATTRIBUTE).eq(param.string("migrationId")),
					])
					.groupBy("tool", "day"),
			).format("JSON")
		case "traces":
			return unionAll(
				from(Datasources.traces)
					.select(($) => ({
						tool: $.ResourceAttributes.get(MIGRATION_TOOL_ATTRIBUTE),
						day: CH.formatDateTime($.Timestamp, DAY_FORMAT),
						records: CH.count(),
					}))
					.where(($) => [
						$.OrgId.eq(orgIdParam),
						$.Timestamp.gte(param.dateTime("startTime")),
						$.Timestamp.lt(param.dateTime("endTime")),
						$.ScopeName.eq(MIGRATION_SCOPE),
						$.ResourceAttributes.get(MIGRATION_ID_ATTRIBUTE).eq(param.string("migrationId")),
					])
					.groupBy("tool", "day"),
			).format("JSON")
		case "metrics": {
			const points = (type: Parameters<typeof resolveMetricTable>[0]) =>
				from(resolveMetricTable(type).tbl as typeof Datasources.metricsGauge)
					.select(($) => ({
						tool: $.ResourceAttributes.get(MIGRATION_TOOL_ATTRIBUTE),
						day: CH.formatDateTime($.TimeUnix, DAY_FORMAT),
						records: CH.count(),
					}))
					.where(($) => [
						$.OrgId.eq(orgIdParam),
						$.TimeUnix.gte(param.dateTime("startTime")),
						$.TimeUnix.lt(param.dateTime("endTime")),
						$.ScopeName.eq(MIGRATION_SCOPE),
						$.ResourceAttributes.get(MIGRATION_ID_ATTRIBUTE).eq(param.string("migrationId")),
					])
					.groupBy("tool", "day")
			// The importer sends gauges and sums only.
			return unionAll(points("sum"), points("gauge")).format("JSON")
		}
		case "events":
			return unionAll(
				from(Datasources.productEvents)
					.select(($) => ({
						tool: $.Attributes.get(MIGRATION_TOOL_ATTRIBUTE),
						day: CH.formatDateTime($.Timestamp, DAY_FORMAT),
						records: CH.count(),
					}))
					.where(($) => [
						$.OrgId.eq(orgIdParam),
						$.Timestamp.gte(param.dateTime("startTime")),
						$.Timestamp.lt(param.dateTime("endTime")),
						$.Attributes.get(MIGRATION_ID_ATTRIBUTE).eq(param.string("migrationId")),
					])
					.groupBy("tool", "day"),
			).format("JSON")
	}
}
