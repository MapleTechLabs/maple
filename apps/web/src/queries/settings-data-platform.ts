// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Data platform tab's reads: the org's ClickHouse connection, its schema against Maple's, the
 * latest schema apply run, and the all-time totals stored in the org's warehouse.
 */
import { Query } from "effect/ui"
import {
	OrgClickHouseApplySchemaStatus,
	OrgClickHouseCollectorConfigResponse,
	OrgClickHouseSchemaDiffResponse,
	OrgClickHouseSettingsResponse,
} from "@maple/domain/http"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { snapTimestamp } from "@maple/web-data/lib/time-range"
import { getServiceUsage } from "@maple/web-data/warehouse/service-usage"
import { Number as Num, Array as Arr, Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../platform/api-clients"
import { warehouseRead } from "./warehouse"

export const ClickHouseSettingsTag = Query.Tag("clickHouseSettings")
export const ClickHouseDiffTag = Query.Tag("clickHouseDiff")
export const ClickHouseApplyStatusTag = Query.Tag("clickHouseApplyStatus")
export const ClickHouseCollectorConfigTag = Query.Tag("clickHouseCollectorConfig")

export const WarehouseTotals = Schema.Struct({
	logs: Schema.Number,
	traces: Schema.Number,
	metrics: Schema.Number,
	dataSize: Schema.Number,
})
export type WarehouseTotals = typeof WarehouseTotals.Type

const orgArgs = { orgId: Schema.String }

export class ReadClickHouseSettings extends Query.Service<ReadClickHouseSettings>()(
	"maple/ReadClickHouseSettings",
	{
		args: orgArgs,
		success: OrgClickHouseSettingsResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ClickHouseSettingsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => Effect.mapError(client.orgClickHouseSettings.get(), toLoadFailure),
		),
	)
}

export class ReadClickHouseSchemaDiff extends Query.Service<ReadClickHouseSchemaDiff>()(
	"maple/ReadClickHouseSchemaDiff",
	{
		args: orgArgs,
		success: OrgClickHouseSchemaDiffResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ClickHouseDiffTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => Effect.mapError(client.orgClickHouseSettings.schemaDiff(), toLoadFailure),
		),
	)
}

/** The latest schema apply run; read once the cluster is configured, and polled while one runs. */
export class ReadClickHouseApplyStatus extends Query.Service<ReadClickHouseApplyStatus>()(
	"maple/ReadClickHouseApplyStatus",
	{
		args: orgArgs,
		success: OrgClickHouseApplySchemaStatus,
		error: LoadFailure,
		staleTime: "0 seconds",
		tags: [ClickHouseApplyStatusTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				Effect.mapError(client.orgClickHouseSettings.applySchemaStatus(), toLoadFailure),
		),
	)
}

/** Pre-rendered OpenTelemetry Collector config for a configured BYO ClickHouse cluster. */
export class ReadClickHouseCollectorConfig extends Query.Service<ReadClickHouseCollectorConfig>()(
	"maple/ReadClickHouseCollectorConfig",
	{
		args: orgArgs,
		success: OrgClickHouseCollectorConfigResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ClickHouseCollectorConfigTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => Effect.mapError(client.orgClickHouseSettings.collectorConfig(), toLoadFailure),
		),
	)
}

/** "Total in the DB": fixed bounds keep the key stable and cover all stored data. */
const ALL_TIME = {
	startTime: snapTimestamp("2000-01-01 00:00:00"),
	// Both bounds snap to 15 s, and the request carries the snapped values.
	endTime: snapTimestamp("2099-12-31 23:59:59"),
}

const NO_TOTALS: WarehouseTotals = { logs: 0, traces: 0, metrics: 0, dataSize: 0 }

/** The org's all-time totals over every service. */
export class ReadWarehouseTotals extends Query.Service<ReadWarehouseTotals>()("maple/ReadWarehouseTotals", {
	args: orgArgs,
	success: WarehouseTotals,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(() =>
		warehouseRead(
			Effect.map(getServiceUsage({ data: ALL_TIME }), (response) =>
				Arr.reduce(response.data, NO_TOTALS, (acc, service) => ({
					logs: Num.sum(acc.logs, service.totalLogs),
					traces: Num.sum(acc.traces, service.totalTraces),
					metrics: Num.sum(acc.metrics, service.totalMetrics),
					dataSize: Num.sum(acc.dataSize, service.dataSizeBytes),
				})),
			),
		),
	)
}
