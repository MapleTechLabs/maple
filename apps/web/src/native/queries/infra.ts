// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The infra pages' reads: the resolved window (the Foldkit `time-frame`), the lists and details, and
 * the install modal's ingest key. Try again and Reload invalidate `InfraTag`.
 */
import { ListHostsResponse } from "@maple/domain/http"
import { Command, Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { readLocale } from "@maple/views/lib/locale"
import { listHosts } from "@maple/web-data/warehouse/infra"
import { Clock, Effect, Schema } from "effect"
import { retrieveIngestKeys } from "../../data/ingest-keys"
import { SessionTenant } from "../../data/session-tenant"
import { resolveWindow, TimeWindow } from "../../data/time-range"
import { MapleApiV2Client } from "../../platform/api-clients"
import { warehouseRead } from "./warehouse"

/** Every infra read; Try again and Reload invalidate it. */
export const InfraTag = Query.Tag("infra")

/** Try again and Reload: every infra read refetches (a custom range keeps its window). */
export class RefreshInfra extends Command.Service<RefreshInfra>()("infra/Refresh", {
	invalidates: () => [InfraTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

// --- the window ---------------------------------------------------------------------------------

export const InfraWindowArgs = {
	startTime: Schema.optional(Schema.String),
	endTime: Schema.optional(Schema.String),
	preset: Schema.String,
	timeZone: Schema.String,
	/** Reload's count: `0` snaps the window to the minute, a reload reads up to now. */
	refreshVersion: Schema.Number,
}

/** The window, the clock it was read at, and the browser's locale for `toLocaleString` counts. */
export const InfraWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number, locale: Schema.String })
export type InfraWindow = typeof InfraWindow.Type

/** The URL's window resolved against the clock: a clock read that changes only with its inputs. */
export class ResolveInfraWindow extends Query.Service<ResolveInfraWindow>()("maple/ResolveInfraWindow", {
	args: InfraWindowArgs,
	success: InfraWindow,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.zipWith(Clock.currentTimeMillis, readLocale, (nowMs, locale) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
				nowMs,
			),
			nowMs,
			locale,
		})),
	)
}

const WindowFields = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }

// --- hosts --------------------------------------------------------------------------------------

/** `HOST_LIST_LIMIT`: the query orders by last seen, so past this the oldest hosts drop first. */
export const HOST_LIST_LIMIT = 1000

export const HostRows = ListHostsResponse.fields.data
export type HostRow = ListHostsResponse["data"][number]

export class ListInfraHosts extends Query.Service<ListInfraHosts>()("maple/ListInfraHosts", {
	args: WindowFields,
	success: HostRows,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(
				listHosts({ data: { startTime, endTime, limit: HOST_LIST_LIMIT } }),
				(response) => response.data,
			),
		),
	)
}

// --- the install modal's key --------------------------------------------------------------------

/** The org's private ingest key, for the collector commands; refused without `ingest_keys:view`. */
export class ReadInstallIngestKey extends Query.Service<ReadInstallIngestKey>()(
	"maple/ReadInstallIngestKey",
	{
		args: { orgId: Schema.String },
		success: Schema.String,
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const tenant = yield* SessionTenant
			const client = yield* MapleApiV2Client
			return () =>
				retrieveIngestKeys.pipe(
					Effect.mapBoth({
						onSuccess: (response) => response.private_key,
						onFailure: toLoadFailure,
					}),
					Effect.provideService(SessionTenant, tenant),
					Effect.provideService(MapleApiV2Client, client),
				)
		}),
	)
}
