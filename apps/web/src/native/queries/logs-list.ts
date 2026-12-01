// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/logs`' own reads: its resolved window and the advanced filter's `resource.*` keys. */
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Clock, Effect, Schema } from "effect"
import { resolveWindow, TimeWindow } from "../../data/time-range"
import { autocompleteLookup, LookupNames } from "../../page/kit/autocomplete-lookups"
import { warehouseRead } from "./warehouse"

export const LogsWindowArgs = {
	startTime: Schema.optional(Schema.String),
	endTime: Schema.optional(Schema.String),
	preset: Schema.String,
	timeZone: Schema.String,
	/** Reload's count: `0` snaps the window, a reload (or live tick) reads up to now. */
	refreshVersion: Schema.Number,
}

export const ResolvedLogsWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number })
export type ResolvedLogsWindow = typeof ResolvedLogsWindow.Type

/** The URL's range against the clock; it reads again only when its inputs move. */
export class ResolveLogsWindow extends Query.Service<ResolveLogsWindow>()("maple/ResolveLogsWindow", {
	args: LogsWindowArgs,
	success: ResolvedLogsWindow,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, timeZone, snap: refreshVersion === 0 },
				nowMs,
			),
			nowMs,
		})),
	)
}

/** The `resource.*` keys over a window, read once the advanced filter opens. */
export class ReadResourceAttributeKeys extends Query.Service<ReadResourceAttributeKeys>()(
	"maple/ReadResourceAttributeKeys",
	{
		args: { orgId: Schema.String, window: TimeWindow },
		success: LookupNames,
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(({ window }) =>
		warehouseRead(autocompleteLookup("resourceAttributeKeys", window)),
	)
}
