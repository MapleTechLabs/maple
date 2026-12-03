// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The share page's batched tile fetch, as the Foldkit `share/share.scene.test.ts` drove its update.
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Record as Rec, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import {
	ShareMessage,
	type SharedDashboard,
	type ShareProps,
	type ShareWidget,
	type WidgetState,
} from "./def"
import { resolveShareWindow } from "./logic"
import { FetchBatch, ReadFrame, ReadReloadClock, ReadShareClock, WaitFlushFrame } from "./messages"
import { SharePageNoDeps } from "./SharePage"

const NOW = Date.parse("2026-10-01T12:00:00Z")
const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const props: ShareProps = {
	token: "tok",
	search: {},
	context: fixtureNativeContext({ orgId: "public", timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
}

const widget = (id: string, extra: Partial<ShareWidget> = {}): ShareWidget => ({
	id,
	visualization: "stat",
	display: { title: id },
	layout: { x: 0, y: 0, w: 3, h: 4 },
	dataSource: { kind: "route" },
	...extra,
})

const share = (widgets: ReadonlyArray<ShareWidget>): SharedDashboard => ({
	mode: "public",
	scope: "dashboard",
	embeddable: false,
	dashboard: {
		id: "dash_1",
		name: "Platform overview",
		timeRange: { type: "relative", value: "6h" },
		widgets,
		sections: [],
	},
})

const widgets = (count: number) => Array.from({ length: count }, (_, i) => widget(`w${i}`))

type S = Effect.Success<ReturnType<typeof Story.make<typeof SharePageNoDeps>>>

/** The FetchBatch runs pending, oldest first. */
const fetches = (s: S) => Arr.filter(s.pending, (run) => run.command.name === FetchBatch.key)
const windowOf = (s: S, board: SharedDashboard) => resolveShareWindow(s.model, {}, board, "UTC")
const READY: WidgetState = { _tag: "Ready", data: { _tag: "Value", value: 1 } }
const answer = (batchId: number) => ShareMessage.CompletedFetchBatch({ batchId, keys: {}, states: {} })

/** Entered at `NOW`, outside a frame, the token resolved to `board`. */
const entered = (board: SharedDashboard) =>
	Effect.gen(function* () {
		const s = yield* Story.make(SharePageNoDeps, props)
		s.expectExact(ReadFrame, ReadShareClock)
			.resolve(ReadFrame, ShareMessage.CompletedReadFrame({ isFramed: false }))
			.resolve(ReadShareClock, ShareMessage.CompletedReadShareClock({ nowMs: NOW }))
			.loaded("share", { _tag: "Ready", share: board })
			.keepPending("themeColors")
			.keepPending("chartRuntime")
		return s
	})

/** Every tile measured in one frame, and the frame passed: the first batch is in flight. */
const flushed = (board: SharedDashboard) =>
	Effect.gen(function* () {
		const s = yield* entered(board)
		Arr.forEach(board.dashboard.widgets, (w, i) => {
			s.send(ShareMessage.MeasuredTile({ widgetId: w.id, maxDataPoints: 300 }))
			// The first report waits for the frame; the rest join it.
			if (i === 0) s.keepPending(WaitFlushFrame)
		})
		s.expectExact(WaitFlushFrame).resolve(WaitFlushFrame, ShareMessage.CompletedWaitFlushFrame())
		return s
	})

/** The clock a Reload or a tick resolves at. */
const reloadAt = (s: S, nowMs: number) =>
	s.resolve(ReadReloadClock, ShareMessage.CompletedReadReloadClock({ nowMs }))

const tickAt = (s: S, nowMs: number) => reloadAt(s.send(ShareMessage.TickedAutoRefresh()), nowMs)

/** The one batch in flight answered with every tile ready. */
const answerAll = (s: S) =>
	s.resolve(
		FetchBatch,
		ShareMessage.CompletedFetchBatch({
			batchId: s.model.sentBatchId,
			keys: s.model.requested,
			states: Rec.map(s.model.requested, () => READY),
		}),
	)

describe("share page", () => {
	it("entry reads the frame and the clock, and resolves the board's window", () =>
		story(
			Effect.gen(function* () {
				const board = share([])
				const s = yield* entered(board)
				expect(windowOf(s, board)?.label).toBe("Last 6 hours")
			}),
		))

	it("tiles reported in one frame are fetched in batches of four, one batch at a time", () =>
		story(
			Effect.gen(function* () {
				const s = yield* flushed(share(widgets(6)))
				expect(fetches(s)).toHaveLength(1)
				expect(s.model.queuedBatches).toHaveLength(1)
				s.resolve(FetchBatch, answer(s.model.sentBatchId))
				expect(fetches(s)).toHaveLength(1)
				expect(s.model.queuedBatches).toHaveLength(0)
				s.resolve(FetchBatch, answer(s.model.sentBatchId)).expectNone()
			}),
		))

	it("a reload drops batches queued for the old window, and the old answer sends nothing early", () =>
		story(
			Effect.gen(function* () {
				const s = yield* flushed(share(widgets(6)))
				const oldBatch = s.model.sentBatchId
				s.keepPending(FetchBatch).send(ShareMessage.ClickedReload())
				reloadAt(s, NOW + 5 * 60_000)
				const queuedKeys = Arr.flatMap(s.model.queuedBatches, (batch) =>
					Arr.map(batch.requests, (request) => request.key),
				)
				expect(Arr.every(queuedKeys, (key) => Str.includes("12:05:00")(key))).toBe(true)
				expect(fetches(s)).toHaveLength(2)
				// The old window's answer settles nothing live and sends nothing.
				s.resolve(FetchBatch, answer(oldBatch))
				expect(fetches(s)).toHaveLength(1)
				expect(s.model.queuedBatches).toHaveLength(1)
				s.resolve(FetchBatch, answer(s.model.sentBatchId))
				expect(fetches(s)).toHaveLength(1)
				s.resolve(FetchBatch, answer(s.model.sentBatchId)).expectNone()
			}),
		))

	it("a tile the answer left out settles as a failure, not loading", () =>
		story(
			Effect.gen(function* () {
				const s = yield* flushed(share(widgets(1)))
				s.resolve(
					FetchBatch,
					ShareMessage.CompletedFetchBatch({
						batchId: s.model.sentBatchId,
						keys: { w0: s.model.requested.w0 ?? "" },
						states: {},
					}),
				)
				expect(s.model.states.w0?._tag).toBe("Error")
			}),
		))

	it("a reload refetches every reported tile at the true time, even inside the same grid step", () =>
		story(
			Effect.gen(function* () {
				const board = share(widgets(2))
				const s = yield* flushed(board)
				answerAll(s)
				// Measuring again inside a frame changes nothing: no fetch.
				s.send(ShareMessage.MeasuredTile({ widgetId: "w0", maxDataPoints: 300 })).expectNone()
				s.send(ShareMessage.ClickedReload()).expectExact(ReadReloadClock)
				reloadAt(s, NOW + 30_000)
				expect(fetches(s)).toHaveLength(1)
				expect(windowOf(s, board)?.endTime).toBe("2026-10-01 12:00:30")
				answerAll(s)
			}),
		))

	it("a tick moves a relative window to the current time, but not inside the same grid step", () =>
		story(
			Effect.gen(function* () {
				const board = share(widgets(2))
				const s = yield* flushed(board)
				answerAll(s)
				const settledEnd = windowOf(s, board)?.endTime
				tickAt(s, NOW + 30_000).expectNone()
				expect(windowOf(s, board)?.endTime).toBe(settledEnd)
				tickAt(s, NOW + 60_000)
				expect(fetches(s)).toHaveLength(1)
				answerAll(s)
				tickAt(s, NOW + 5 * 60_000)
				expect(windowOf(s, board)?.endTime).toBe("2026-10-01 12:05:00")
				answerAll(s)
			}),
		))

	it("a tile pinned to its own range refetches on its grid step while the board window holds", () =>
		story(
			Effect.gen(function* () {
				const board = share([widget("w0", { timeRange: { type: "relative", value: "10m" } })])
				const s = yield* flushed(board)
				answerAll(s)
				const settledEnd = windowOf(s, board)?.endTime
				tickAt(s, NOW + 30_000)
				expect(windowOf(s, board)?.endTime).toBe(settledEnd)
				expect(fetches(s)).toHaveLength(1)
				answerAll(s)
			}),
		))

	it("a tick retries a failed tile once, not again while the retry is in flight", () =>
		story(
			Effect.gen(function* () {
				const s = yield* flushed(share(widgets(1)))
				s.resolve(
					FetchBatch,
					ShareMessage.CompletedFetchBatch({
						batchId: s.model.sentBatchId,
						keys: { w0: s.model.requested.w0 ?? "" },
						states: {},
					}),
				)
				expect(s.model.states.w0?._tag).toBe("Error")
				tickAt(s, NOW + 30_000)
				expect(fetches(s)).toHaveLength(1)
				s.keepPending(FetchBatch)
				tickAt(s, NOW + 40_000)
				expect(fetches(s)).toHaveLength(1)
				answerAll(s)
			}),
		))
})
