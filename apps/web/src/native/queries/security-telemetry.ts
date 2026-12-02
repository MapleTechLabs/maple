// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Exposure and Runtimes tabs' reads, over the last 7 days at the moment they run, and their clock. */
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getSecurityExposure, getSecurityRuntimes } from "@maple/web-data/warehouse/security-telemetry"
import { Clock, Effect, Schema } from "effect"
import { currentWindow } from "../../data/time-range"
import { Exposure, Runtimes } from "../pages/security/telemetry/derive"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

export const WINDOW_PRESET = "7d"
/** Six-hour buckets: 28 bars over the week, the stat rail's spark length. */
export const TIMELINE_BUCKET_SECONDS = 6 * 3600

/** Both tabs' reads and their clock; Try again invalidates them together. */
export const SecurityTelemetryTag = Query.Tag("securityTelemetry")

type Args = { readonly orgId: string; readonly timeZone: string }

const lastWeek = (timeZone: string) => currentWindow({ preset: WINDOW_PRESET, snap: true, timeZone })

/** The week's scanner traffic, under the key the Foldkit page built. */
export const exposureRead = cachedRead({
	operation: "securityTelemetry.exposure",
	idleTtlMs: 30_000,
	schema: Exposure,
	orgId: ({ orgId }: Args) => orgId,
	input: () => ({}),
	load: ({ timeZone }: Args) =>
		warehouseRead(
			Effect.flatMap(lastWeek(timeZone), (window) =>
				getSecurityExposure({ data: { ...window, bucketSeconds: TIMELINE_BUCKET_SECONDS } }),
			),
		),
})

/** The week's service runtimes, under the key the Foldkit page built. */
export const runtimesRead = cachedRead({
	operation: "securityTelemetry.runtimes",
	idleTtlMs: 30_000,
	schema: Runtimes,
	orgId: ({ orgId }: Args) => orgId,
	input: () => ({}),
	load: ({ timeZone }: Args) =>
		warehouseRead(Effect.flatMap(lastWeek(timeZone), (window) => getSecurityRuntimes({ data: window }))),
})

export class SecurityExposure extends Query.Service<SecurityExposure>()("maple/SecurityExposure", {
	args: { orgId: Schema.String, timeZone: Schema.String },
	success: Exposure,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SecurityTelemetryTag],
}) {
	static readonly layer = this.toLayer(exposureRead.fetcher)
}

export class SecurityRuntimes extends Query.Service<SecurityRuntimes>()("maple/SecurityRuntimes", {
	args: { orgId: Schema.String, timeZone: Schema.String },
	success: Runtimes,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SecurityTelemetryTag],
}) {
	static readonly layer = this.toLayer(runtimesRead.fetcher)
}

/** The clock "last seen" reads at, read again every minute so it moves. */
export class ReadTelemetryClock extends Query.Service<ReadTelemetryClock>()(
	"maple/ReadSecurityTelemetryClock",
	{
		args: { orgId: Schema.String },
		success: Schema.Number,
		staleTime: "Infinity",
		refetchInterval: "1 minute",
		tags: [SecurityTelemetryTag],
	},
) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}
