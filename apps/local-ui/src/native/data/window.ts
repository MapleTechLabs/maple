// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The window a Local list page reads: its range around the clock, re-read on each Refresh. */
import { Query } from "@effect/ui"
import { Clock, Effect, Schema } from "effect"
import { boundsForRange, snapToMinute } from "../../lib/time"

export const ResolvedWindow = Schema.Struct({
	window: Schema.Struct({ startTime: Schema.String, endTime: Schema.String }),
	/** The anchor: the clock snapped to its minute, so reads seconds apart share one key. */
	anchorMs: Schema.Number,
	/** The clock at the read, for live-ness and relative times. */
	nowMs: Schema.Number,
})
export type ResolvedWindow = typeof ResolvedWindow.Type

/** The range around the clock, snapped to the minute; `refreshVersion` reads it again. */
export class ResolveLocalWindow extends Query.Service<ResolveLocalWindow>()("local/ResolveWindow", {
	args: { range: Schema.String, refreshVersion: Schema.Number },
	success: ResolvedWindow,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ range }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => {
			const anchorMs = snapToMinute(nowMs)
			return { window: boundsForRange(range, anchorMs), anchorMs, nowMs }
		}),
	)

	/** A fixture window at `nowMs`, for tests. */
	static readonly fixedAt = (nowMs: number) =>
		ResolveLocalWindow.toLayer(({ range }) => {
			const anchorMs = snapToMinute(nowMs)
			return Effect.succeed({ window: boundsForRange(range, anchorMs), anchorMs, nowMs })
		})
}
