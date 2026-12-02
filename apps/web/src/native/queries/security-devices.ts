// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What the org's device management tools report, merged across sources, as a query keyed by org. */
import { DevicesResponse } from "@maple/domain/http"
import { Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { cachedRead } from "./define"

/** The device findings and the clock they are read at; Try again invalidates both. */
export const DevicesTag = Query.Tag("securityDevices")

/** The findings as a `ReadCache` read, under the key the Foldkit page built. */
export const devicesRead = cachedRead({
	operation: "deviceSecurity.devices",
	idleTtlMs: 30_000,
	schema: DevicesResponse,
	orgId: ({ orgId }: { readonly orgId: string }) => orgId,
	input: () => ({}),
	load: () =>
		Effect.flatMap(MapleInternalApiClient, (api) => api.deviceSecurity.devices()).pipe(
			Effect.mapError(toLoadFailure),
		),
})

export class ListDevices extends Query.Service<ListDevices>()("maple/ListSecurityDevices", {
	args: { orgId: Schema.String },
	success: DevicesResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [DevicesTag],
}) {
	static readonly layer = this.toLayer(devicesRead.fetcher)
}

/** The clock "synced 4m ago" reads at, read again every minute so it moves. */
export class ReadDevicesClock extends Query.Service<ReadDevicesClock>()("maple/ReadSecurityDevicesClock", {
	args: { orgId: Schema.String },
	success: Schema.Number,
	staleTime: "Infinity",
	refetchInterval: "1 minute",
	tags: [DevicesTag],
}) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}
