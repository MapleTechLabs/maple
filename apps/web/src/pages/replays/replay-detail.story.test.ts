// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What the replay detail page asks for, how its loader and player move, and what its rail draws,
// ported from the Foldkit page's scene tests.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import {
	DateTime,
	Array as Arr,
	Effect,
	Option,
	Record as Rec,
	Result,
	Schema,
	type Scope,
	String as Str,
} from "effect"
import { describe, expect, test } from "vitest"
import {
	FetchReplayDetail,
	FetchReplayManifest,
	FetchReplayRange,
	FetchReplayTraceSpans,
	FetchReplayTraceSummaries,
	FetchReplayTranscript,
	ResolveReplayClock,
} from "./detail/commands"
import { playerStatus } from "./detail/derive"
import { cacheRange, RANGE_CACHE_LIMIT, seedEvents, seedShiftMs, subscribedRange } from "./detail/loader"
import { ReplayDetailMessage as Message } from "./detail/messages"
import type { EventRow, Manifest, Model, ReplayDetail } from "./detail/model"
import { MountReplayEngine, WatchReplayPlayer } from "./detail/mounts"
import { ReplayDetailPageNoDeps, replayDetailProbe } from "./detail/ReplayDetailPage"
import { init, update } from "./detail/update"
import { playheadOf } from "./detail/view-player"
import { isFigureFullscreen, replayShortcut } from "./detail/player-input"
import { replayDetailFixtureProps } from "./fixtures"
import { prepareParsedRange } from "./recording/replay-prepare"

/** What the range Command answers for these rows at the model's subscribed range. */
const preparedFor = (
	model: Model,
	rows: ReadonlyArray<{ readonly chunk_seq: number; readonly events: ReadonlyArray<unknown> }>,
) => Effect.runSync(prepareParsedRange(subscribedRange(model), rows))

const EMPTY_RANGE = Effect.runSync(prepareParsedRange({ fromChunkSeq: 0, toChunkSeq: 0 }, []))

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value, { exact: true })

const orgId = Schema.decodeSync(OrgId)("org_acme")
const context = { orgId }
const SESSION = "a11ce5e55100c0ffee00000000000001"
const CLOCK = ResolveReplayClock.make({}).name

const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)

/** The page drawn on a fixed Model, its engine and key watcher mounted. */
const drawn = (model: Model) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(replayDetailProbe(model), replayDetailFixtureProps(SESSION))
		s.mounted(WatchReplayPlayer, Message.ChangedFullscreen({ isFullscreen: false }))
		s.mounted(MountReplayEngine, Message.ReadiedEngine({ seedVersion: 1, totalMs: 1000 }))
		return s
	})

const session: ReplayDetail = {
	sessionId: SESSION,
	startTime: "2026-10-01 11:18:00",
	durationMs: 240_000,
	status: "ended",
	lastActivityAt: "2026-10-01 11:22:00",
	userId: "user_maria",
	userName: "Maria Garcia",
	userEmail: "maria@example.test",
	groupId: "",
	groupName: "",
	visitorId: "",
	utmSource: "",
	entryPath: "/",
	urlInitial: "https://shop.acme.test/",
	browserName: "Chrome",
	osName: "macOS",
	deviceType: "desktop",
	country: "US",
	serviceName: "storefront",
	pageViews: 4,
	clickCount: 11,
	errorCount: 1,
	visitorIsNew: false,
	userTraits: "{}",
	referrerHost: "",
	utmMedium: "",
	utmCampaign: "",
	exitPath: "/checkout",
	userAgent: "",
	traceIds: [],
	resourceAttributes: "{}",
	activeTimeMs: null,
	idleTimeMs: null,
}

const chunk = (seq: number, isCheckpoint: boolean) => ({
	chunk_seq: seq,
	timestamp: `2026-10-01T11:18:0${seq}.000Z`,
	duration_ms: 1000,
	event_count: 2,
	byte_size: 1000,
	is_checkpoint: isCheckpoint,
})

const manifest: Manifest = {
	chunks: [chunk(0, true), chunk(1, false)],
	maxBytesPerRequest: 6_000_000,
	maxChunksPerRequest: 16,
}

const event = (type: string, message: string): EventRow => ({
	timestamp: "2026-10-01 11:18:01",
	type,
	url: "",
	traceId: null,
	level: "",
	message,
	targetSelector: "",
	targetText: "",
	netMethod: "",
	netUrl: "",
	netStatus: 0,
	netDurationMs: 0,
	errorStack: "",
})

const entered = () => init({ sessionId: SESSION, search: {} }, context)

const loaded = (): Model => {
	const start = entered().model
	return Arr.reduce(
		[
			Message.CompletedFetchDetail({ key: start.detail.key ?? "", result: Result.succeed(session) }),
			Message.CompletedFetchManifest({
				key: start.manifest.key ?? "",
				result: Result.succeed(manifest),
			}),
			Message.CompletedFetchTranscript({
				key: start.transcript.key ?? "",
				result: Result.succeed([
					event("custom", "add_to_cart"),
					// Mobile SDKs send no URL on a screen view, only the screen name.
					event("navigation", "Saved Chats"),
					event("error", "PaymentError: declined"),
				]),
			}),
		],
		start,
		(model, message) => pageUpdate(model, message).model,
	)
}

const seeded = (): Model => {
	const model = loaded()
	const rows = [
		{
			chunk_seq: 0,
			events: [
				{
					type: 4,
					timestamp: 1,
					data: { width: 1280, height: 720, href: "https://shop.acme.test/" },
				},
			],
		},
		{ chunk_seq: 1, events: [{ type: 2, timestamp: 2, data: {} }] },
	]
	return pageUpdate(
		model,
		Message.CompletedFetchRange({
			key: model.loader.range.key ?? "",
			result: Result.succeed(preparedFor(model, rows)),
		}),
	).model
}

describe("replay detail", () => {
	test("entry asks for the session, its manifest and its transcript", () => {
		expect(names(entered().commands)).toEqual(
			expect.arrayContaining([
				CLOCK,
				FetchReplayDetail.key,
				FetchReplayManifest.key,
				FetchReplayTranscript.key,
			]),
		)
	})

	test("Try again on a failed session asks for the session again, not the reads that answered", () => {
		const start = entered().model
		const failed = Arr.reduce(
			[
				Message.CompletedFetchDetail({
					key: start.detail.key ?? "",
					result: Result.fail(toLoadFailure(new Error("down"))),
				}),
				Message.CompletedFetchManifest({
					key: start.manifest.key ?? "",
					result: Result.succeed(manifest),
				}),
				Message.CompletedFetchTranscript({
					key: start.transcript.key ?? "",
					result: Result.succeed([]),
				}),
			],
			start,
			(model, message) => pageUpdate(model, message).model,
		)
		expect(names(pageUpdate(failed, Message.ClickedRetryDetail()).commands)).toEqual([
			FetchReplayDetail.key,
		])
	})

	test("a loaded session subscribes to 0–0, then the planned opening range, and its traces", () => {
		const start = entered().model
		const detailed = pageUpdate(
			start,
			Message.CompletedFetchDetail({ key: start.detail.key ?? "", result: Result.succeed(session) }),
		)
		expect(names(detailed.commands)).toEqual(
			expect.arrayContaining([FetchReplayRange.key, FetchReplayTraceSummaries.key]),
		)
		const planned = pageUpdate(
			detailed.model,
			Message.CompletedFetchManifest({
				key: start.manifest.key ?? "",
				result: Result.succeed(manifest),
			}),
		)
		expect(names(planned.commands)).toEqual([FetchReplayRange.key])
		expect(planned.model.loader.queue).toEqual([{ fromChunkSeq: 0, toChunkSeq: 1 }])
	})

	test("trace summaries read the session's own span with slack, not the day-wide `t` window", () => {
		const start = init({ sessionId: SESSION, search: { t: "2026-10-01 11:18:00" } }, context).model
		const traced = { ...session, traceIds: ["0af7651916cd43dd8448eb211c80319c"] }
		const detailed = pageUpdate(
			start,
			Message.CompletedFetchDetail({ key: start.detail.key ?? "", result: Result.succeed(traced) }),
		)
		const summaries = Arr.findFirst(
			detailed.commands ?? [],
			(command) => command.name === FetchReplayTraceSummaries.key,
		)
		expect(Option.getOrUndefined(summaries)?.args).toMatchObject({
			windowStart: "2026-10-01 11:03:00",
			windowEnd: "2026-10-01 11:37:00",
		})
	})

	test("the opening range becomes the seed, and an answer for a superseded range is dropped", () => {
		const model = loaded()
		const stale = pageUpdate(
			model,
			Message.CompletedFetchRange({ key: "stale", result: Result.succeed(preparedFor(model, [])) }),
		)
		expect(stale.model.loader.seedCount).toBe(0)
		expect(seeded().loader.seedCount).toBe(1)
		expect(seeded().loader.seedVersion).toBe(1)
	})

	test("an answer prepared for another range than the active one is not committed", () => {
		const model = loaded()
		const other = Effect.runSync(prepareParsedRange({ fromChunkSeq: 40, toChunkSeq: 41 }, []))
		const answered = pageUpdate(
			model,
			Message.CompletedFetchRange({ key: model.loader.range.key ?? "", result: Result.succeed(other) }),
		)
		expect(answered.model.loader.seedCount).toBe(0)
		expect(answered.model.loader.loaded).toEqual(model.loader.loaded)
		expect(answered.model.loader.fetchedRanges).toEqual(model.loader.fetchedRanges)
	})

	test("play, pause and a finished replay instruct the engine with fresh nonces", () => {
		const ready = pageUpdate(seeded(), Message.ReadiedEngine({ seedVersion: 1, totalMs: 1000 })).model
		const playing = pageUpdate(ready, Message.ClickedPlay()).model
		expect(playing.player.playback._tag).toBe("Playing")
		expect(playing.player.control).toBe("1|resume|")
		const paused = pageUpdate(playing, Message.ClickedPlay()).model
		expect(paused.player.control).toBe("2|pause|")
		const finished = pageUpdate(paused, Message.FinishedEngine({ seedVersion: 1 })).model
		expect(pageUpdate(finished, Message.ClickedPlay()).model.player.control).toBe("3|replay|")
	})

	test("the rail filters events by kind and switches to the session tab", () =>
		expect(
			run(
				Effect.gen(function* () {
					const all = yield* drawn(seeded())
					all.expect(text("add_to_cart")).toExist()
					all.expect(text("Saved Chats")).toExist()
					all.expect(HtmlLocator.role("button", { name: "Errors (1)" })).toExist()
					const errors = yield* drawn(
						pageUpdate(seeded(), Message.PickedEventFilter({ filter: "error" })).model,
					)
					errors.expect(text("add_to_cart")).toBeAbsent()
					errors.expect(text("PaymentError: declined")).toExist()
					const tab = yield* drawn(
						pageUpdate(seeded(), Message.PickedRailTab({ tab: "session" })).model,
					)
					tab.expect(text("Maria Garcia")).toExist()
					tab.expect(text("on the page")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	test("a trace whose spans failed asks again when it is reopened; loaded spans are kept", () => {
		const traceId = "0af7651916cd43dd8448eb211c80319c"
		const toggle = Message.ToggledTraceSpans({ traceId, startTime: "2026-10-01 12:00:00" })
		const opened = pageUpdate(loaded(), toggle)
		expect(names(opened.commands)).toEqual([FetchReplayTraceSpans.key])
		const failed = pageUpdate(
			opened.model,
			Message.CompletedFetchSpans({ traceId, result: Result.fail(toLoadFailure(new Error("down"))) }),
		).model
		const reopened = pageUpdate(pageUpdate(failed, toggle).model, toggle)
		expect(names(reopened.commands)).toEqual([FetchReplayTraceSpans.key])
		const succeeded = pageUpdate(
			reopened.model,
			Message.CompletedFetchSpans({ traceId, result: Result.succeed([]) }),
		).model
		expect(names(pageUpdate(pageUpdate(succeeded, toggle).model, toggle).commands)).toEqual([])
	})

	test("fullscreen counts the figure ToggleFullscreen fullscreens, not the studio", () => {
		const element = (attribute: string) => ({ hasAttribute: (name: string) => name === attribute })
		expect(isFigureFullscreen(element("data-replay-figure"))).toBe(true)
		expect(isFigureFullscreen(element("data-replay-studio"))).toBe(false)
		expect(isFigureFullscreen(null)).toBe(false)
	})

	test("the scrubber spans the whole recording, not just the loaded seed", () => {
		const ready = pageUpdate(seeded(), Message.ReadiedEngine({ seedVersion: 1, totalMs: 1000 })).model
		expect(ready.player.totalMs).toBe(2000)
	})

	test("a paused drag previews both playheads, then seeks once at the release position", () => {
		const ready = pageUpdate(seeded(), Message.ReadiedEngine({ seedVersion: 1, totalMs: 1000 })).model
		const drag = pageUpdate(ready, Message.StartedScrub({ ratio: 0.1 })).model
		const moved = pageUpdate(drag, Message.MovedScrub({ ratio: 0.75 })).model
		expect(playheadOf(moved).currentMs).toBe(1500)
		expect(moved.player.currentMs).toBe(0)
		expect(moved.player.controlNonce).toBe(0)
		expect(moved.loader).toBe(ready.loader)
		const released = pageUpdate(moved, Message.CommittedScrub({ ratio: 0.8 })).model
		expect(released.player.playback._tag).toBe("Paused")
		expect(released.player.control).toBe("1|pause|1600")
		expect(released.loader.playheadMs).toBe(1600)
		expect(pageUpdate(released, Message.CancelledScrub()).model).toBe(released)
		expect(pageUpdate(released, Message.MovedScrub({ ratio: 1 })).model).toBe(released)
	})

	test("a playing drag owns the clock, then resumes from the committed or cancelled position", () => {
		const ready = pageUpdate(seeded(), Message.ReadiedEngine({ seedVersion: 1, totalMs: 1000 })).model
		const playing = pageUpdate(ready, Message.ClickedPlay()).model
		const tick = Message.TickedEngine({ seedVersion: 1, currentMs: 400 })
		const drag = pageUpdate(pageUpdate(playing, tick).model, Message.StartedScrub({ ratio: 0.5 })).model
		expect(drag.player.control).toBe("2|pause|")
		for (const message of [
			Message.TickedEngine({ seedVersion: 1, currentMs: 450 }),
			Message.StarvedEngine({ seedVersion: 1, currentMs: 450 }),
			Message.FinishedEngine({ seedVersion: 1 }),
			Message.StartedScrub({ ratio: 0.9 }),
			Message.ClickedPlay(),
			Message.RequestedSeekBy({ deltaMs: 1000 }),
		])
			expect(pageUpdate(drag, message).model).toBe(drag)
		const cancelled = pageUpdate(drag, Message.CancelledScrub()).model
		expect(cancelled.player.control).toBe("3|resume|")
		expect(playheadOf(cancelled).currentMs).toBe(400)
		const released = pageUpdate(drag, Message.CommittedScrub({ ratio: 0.6 })).model
		expect(released.player.control).toBe("3|play|1200")
		expect(released.player.playback._tag).toBe("Playing")
	})

	test("dragging beyond the ends clamps the clock and preserves replay on cancellation", () => {
		const ready = pageUpdate(seeded(), Message.ReadiedEngine({ seedVersion: 1, totalMs: 1000 })).model
		const drag = pageUpdate(ready, Message.StartedScrub({ ratio: -1 })).model
		expect(playheadOf(drag).currentMs).toBe(0)
		const end = pageUpdate(drag, Message.CommittedScrub({ ratio: 1.5 })).model
		expect(end.player.playback._tag).toBe("Finished")
		expect(end.player.currentMs).toBe(2000)
		const next = pageUpdate(end, Message.StartedScrub({ ratio: 0.5 })).model
		expect(pageUpdate(next, Message.CancelledScrub()).model.player).toEqual(end.player)
		expect(pageUpdate(next, Message.CommittedScrub({ ratio: -1 })).model.player.control).toBe("2|pause|0")
	})

	test("replay shortcuts use the recording clock, and vertical arrows require slider focus", () => {
		expect(replayShortcut(" ", false, false)).toEqual(Message.ClickedPlay())
		expect(replayShortcut("k", false, false)).toEqual(Message.ClickedPlay())
		expect(replayShortcut("j", false, false)).toEqual(Message.RequestedSeekBy({ deltaMs: -10000 }))
		expect(replayShortcut("l", false, false)).toEqual(Message.RequestedSeekBy({ deltaMs: 10000 }))
		expect(replayShortcut("ArrowLeft", false, false)).toEqual(Message.RequestedSeekBy({ deltaMs: -5000 }))
		expect(replayShortcut("ArrowRight", true, false)).toEqual(Message.RequestedSeekBy({ deltaMs: 1000 }))
		expect(replayShortcut("ArrowDown", false, false)).toBeUndefined()
		expect(replayShortcut("ArrowUp", false, true)).toEqual(Message.RequestedSeekBy({ deltaMs: 5000 }))
		expect(replayShortcut("Home", false, true)).toEqual(Message.RequestedSeekRatio({ ratio: 0 }))
		expect(replayShortcut("End", false, true)).toEqual(Message.RequestedSeekRatio({ ratio: 1 }))
		expect(replayShortcut("7", false, false)).toEqual(Message.RequestedSeekRatio({ ratio: 0.7 }))
		expect(replayShortcut("f", false, false)).toEqual(Message.ClickedFullscreen())
		expect(replayShortcut("F", true, false)).toBeUndefined()
	})

	test("a seek past the loaded window plays the later checkpoint at its place in the recording", () => {
		const at = (seconds: number) =>
			DateTime.toDateUtc(DateTime.makeUnsafe(Date.UTC(2026, 9, 1, 11, 18, 0) + seconds * 1000))
		const big = (seq: number, seconds: number, isCheckpoint: boolean, bytes: number) => ({
			chunk_seq: seq,
			timestamp: at(seconds).toISOString(),
			duration_ms: 1000,
			event_count: 2,
			byte_size: bytes,
			is_checkpoint: isCheckpoint,
		})
		const long: Manifest = {
			chunks: [
				big(0, 0, true, 4_000_000),
				big(1, 10, false, 3_000_000),
				big(2, 300, true, 4_000_000),
				{ ...big(3, 301, false, 1_000), duration_ms: 4000 }, // The last click is at 305s.
			],
			maxBytesPerRequest: 6_000_000,
			maxChunksPerRequest: 16,
		}
		const page = (seconds: number) => ({
			type: 4,
			timestamp: at(seconds).getTime(),
			data: { width: 1280, height: 720, href: "https://shop.acme.test/" },
		})
		const snapshot = (seconds: number) => ({ type: 2, timestamp: at(seconds).getTime() + 1, data: {} })
		const click = (seconds: number) => ({
			type: 3,
			timestamp: at(seconds).getTime(),
			data: { source: 2, type: 2 },
		})
		const answer = (
			model: Model,
			rows: ReadonlyArray<{ chunk_seq: number; events: ReadonlyArray<unknown> }>,
		) =>
			pageUpdate(
				model,
				Message.CompletedFetchRange({
					key: model.loader.range.key ?? "",
					result: Result.succeed(preparedFor(model, rows)),
				}),
			).model

		const start = entered().model
		const opened = Arr.reduce(
			[
				Message.CompletedFetchDetail({
					key: start.detail.key ?? "",
					result: Result.succeed(session),
				}),
				Message.CompletedFetchManifest({
					key: start.manifest.key ?? "",
					result: Result.succeed(long),
				}),
			],
			start,
			(model, message) => pageUpdate(model, message).model,
		)
		const seeded = answer(opened, [{ chunk_seq: 0, events: [page(0), snapshot(0), click(1)] }])
		const ready = pageUpdate(
			seeded,
			Message.ReadiedEngine({ seedVersion: seeded.loader.seedVersion, totalMs: 1000 }),
		).model
		expect(seedShiftMs(ready.loader)).toBe(0)

		const seeking = pageUpdate(ready, Message.RequestedSeek({ offsetMs: 302_000 })).model
		const rebuilt = answer(seeking, [
			{ chunk_seq: 2, events: [page(300), snapshot(300)] },
			{ chunk_seq: 3, events: [click(305)] },
		])
		expect(seedShiftMs(rebuilt.loader)).toBe(300_000)
		expect(rebuilt.loader.seek?.targetMs).toBe(302_000)
		expect(rebuilt.player.playback).toEqual({ _tag: "Buffering", resumeAfter: false })
		expect(
			pageUpdate(
				rebuilt,
				Message.ReadiedEngine({ seedVersion: rebuilt.loader.seedVersion, totalMs: 1 }),
			).model.player.playback._tag,
		).toBe("Paused")

		// Seeking while playing: nothing plays until the new engine is ready, then playback resumes.
		const playing = pageUpdate(ready, Message.ClickedPlay()).model
		const seekingPlaying = pageUpdate(playing, Message.RequestedSeek({ offsetMs: 302_000 })).model
		expect(seekingPlaying.player.playback).toEqual({ _tag: "Buffering", resumeAfter: true })
		expect(pageUpdate(seekingPlaying, Message.ClickedPlay()).model.player).toEqual(seekingPlaying.player)
		// The old engine's ready, arriving late, is not the rebuild's.
		expect(
			pageUpdate(
				seekingPlaying,
				Message.ReadiedEngine({ seedVersion: ready.loader.seedVersion, totalMs: 1 }),
			).model.player.playback._tag,
		).toBe("Buffering")
		const rebuiltPlaying = answer(seekingPlaying, [
			{ chunk_seq: 2, events: [page(300), snapshot(300)] },
			{ chunk_seq: 3, events: [click(305)] },
		])
		const resumed = pageUpdate(
			rebuiltPlaying,
			Message.ReadiedEngine({ seedVersion: rebuiltPlaying.loader.seedVersion, totalMs: 1 }),
		).model
		expect(resumed.player.playback._tag).toBe("Playing")
		expect(resumed.player.control).toContain("|play|302000")
		// The clicks before the seek stay marked, and the new window's land at their real offsets.
		expect(Arr.map(rebuilt.meta.actionMarkers, (marker) => marker.ms)).toEqual([1_000, 305_000])
	})

	const spread = (
		sizes: ReadonlyArray<{ seconds: number; bytes: number; isCheckpoint: boolean }>,
	): Manifest => ({
		chunks: Arr.map(sizes, (chunk, seq) => ({
			chunk_seq: seq,
			timestamp: DateTime.formatIso(
				DateTime.makeUnsafe(Date.UTC(2026, 9, 1, 11, 18, 0) + chunk.seconds * 1000),
			),
			duration_ms: 10_000,
			event_count: 2,
			byte_size: chunk.bytes,
			is_checkpoint: chunk.isCheckpoint,
		})),
		maxBytesPerRequest: 6_000_000,
		maxChunksPerRequest: 16,
	})
	const epochAt = (seconds: number) => Date.UTC(2026, 9, 1, 11, 18, 0) + seconds * 1000
	const chunkRows = (seq: number, seconds: number) => [
		{
			chunk_seq: seq,
			events: [
				{ type: 4, timestamp: epochAt(seconds), data: {} },
				{ type: 3, timestamp: epochAt(seconds) + 5, data: { source: 2, type: 2 } },
			],
		},
	]
	const openWith = (manifest: Manifest): Model => {
		const start = entered().model
		return Arr.reduce(
			[
				Message.CompletedFetchDetail({
					key: start.detail.key ?? "",
					result: Result.succeed(session),
				}),
				Message.CompletedFetchManifest({
					key: start.manifest.key ?? "",
					result: Result.succeed(manifest),
				}),
			],
			start,
			(model, message) => pageUpdate(model, message).model,
		)
	}
	const answerWith = (model: Model, rows: ReturnType<typeof chunkRows>) =>
		pageUpdate(
			model,
			Message.CompletedFetchRange({
				key: model.loader.range.key ?? "",
				result: Result.succeed(preparedFor(model, rows)),
			}),
		)

	test("scrubbing across checkpoints defers the rebuild and preserves playback through buffering", () => {
		const manifest = spread([
			{ seconds: 0, bytes: 4_000_000, isCheckpoint: true },
			{ seconds: 60, bytes: 4_000_000, isCheckpoint: true },
			{ seconds: 120, bytes: 4_000_000, isCheckpoint: true },
		])
		const seed = answerWith(openWith(manifest), chunkRows(0, 0)).model
		const ready = pageUpdate(seed, Message.ReadiedEngine({ seedVersion: 1, totalMs: 5 })).model
		const playing = pageUpdate(ready, Message.ClickedPlay()).model
		const drag = pageUpdate(playing, Message.StartedScrub({ ratio: 0.5 })).model
		const moved = pageUpdate(drag, Message.MovedScrub({ ratio: 0.95 }))
		expect(names(moved.commands)).toEqual([])
		expect(moved.model.loader).toBe(playing.loader)
		const seek = pageUpdate(moved.model, Message.CommittedScrub({ ratio: 0.95 }))
		expect(names(seek.commands)).toEqual([FetchReplayRange.key])
		expect(seek.model.player.playback).toEqual({ _tag: "Buffering", resumeAfter: true })
		expect(pageUpdate(seek.model, Message.StartedScrub({ ratio: 0 })).model).toBe(seek.model)
		const rebuilt = answerWith(seek.model, chunkRows(2, 120)).model
		const resumed = pageUpdate(rebuilt, Message.ReadiedEngine({ seedVersion: 2, totalMs: 5 })).model
		expect(resumed.player.control).toContain("|play|123500")
		const finish = pageUpdate(resumed, Message.FinishedEngine({ seedVersion: 2 })).model
		const restart = pageUpdate(finish, Message.ClickedPlay()).model
		expect(restart.loader.seek?.targetMs).toBe(0)
		expect(restart.player.playback).toEqual({ _tag: "Buffering", resumeAfter: true })
	})

	test("the whole recording downloads after the opening window, without waiting for playback", () => {
		const manifest = spread([
			{ seconds: 0, bytes: 4_000_000, isCheckpoint: true },
			{ seconds: 60, bytes: 4_000_000, isCheckpoint: false },
			{ seconds: 120, bytes: 4_000_000, isCheckpoint: false },
		])
		const seeded = answerWith(openWith(manifest), chunkRows(0, 0))
		expect(names(seeded.commands)).toEqual([FetchReplayRange.key])
		const second = answerWith(seeded.model, chunkRows(1, 60))
		expect(names(second.commands)).toEqual([FetchReplayRange.key])
		const done = answerWith(second.model, chunkRows(2, 120)).model
		expect(Arr.map(done.loader.loaded, (entry) => entry.range.fromChunkSeq)).toEqual([0, 1, 2])
		expect(done.loader.queue).toEqual([])
		expect(Arr.map(done.meta.actionMarkers, (marker) => marker.ms)).toEqual([5, 60_005, 120_005])
	})

	test("past the memory cap the rest downloads for its markers, and the window slides at its end", () => {
		const manifest = spread([
			{ seconds: 0, bytes: 30_000_000, isCheckpoint: true },
			{ seconds: 60, bytes: 30_000_000, isCheckpoint: true },
			{ seconds: 120, bytes: 1_000, isCheckpoint: false },
		])
		const seeded = answerWith(openWith(manifest), chunkRows(0, 0)).model
		const metaOnly = answerWith(seeded, chunkRows(1, 60)).model
		const done = answerWith(metaOnly, chunkRows(2, 120)).model
		expect(Arr.map(done.loader.loaded, (entry) => entry.range.fromChunkSeq)).toEqual([0])
		expect(Arr.map(done.meta.actionMarkers, (marker) => marker.ms)).toEqual([5, 60_005, 120_005])

		const playing = pageUpdate(
			pageUpdate(done, Message.ReadiedEngine({ seedVersion: done.loader.seedVersion, totalMs: 1 }))
				.model,
			Message.ClickedPlay(),
		).model
		// Ticks well inside the window do not slide it; the engine running dry there does.
		const early = pageUpdate(
			playing,
			Message.TickedEngine({ seedVersion: playing.loader.seedVersion, currentMs: 5_000 }),
		).model
		expect(Arr.map(early.loader.loaded, (entry) => entry.range.fromChunkSeq)).toEqual([0])
		const dry = pageUpdate(
			playing,
			Message.StarvedEngine({ seedVersion: playing.loader.seedVersion, currentMs: 5_000 }),
		).model
		expect(dry.loader.queue).toEqual([{ fromChunkSeq: 1, toChunkSeq: 1 }])
		const slid = pageUpdate(
			playing,
			Message.TickedEngine({ seedVersion: playing.loader.seedVersion, currentMs: 9_500 }),
		).model
		// Chunk 1 was fetched for its markers only and not kept, so the new window fetches it again.
		expect(slid.loader.queue).toEqual([{ fromChunkSeq: 1, toChunkSeq: 1 }])
		// The window being left is not cached past the cap either.
		expect(Rec.keys(slid.loader.rangeCache)).toEqual([])
		const rebuilt = answerWith(answerWith(slid, chunkRows(1, 60)).model, chunkRows(2, 120)).model
		expect(Arr.map(rebuilt.loader.loaded, (entry) => entry.range.fromChunkSeq)).toEqual([1, 2])
		const resumed = pageUpdate(
			rebuilt,
			Message.ReadiedEngine({ seedVersion: rebuilt.loader.seedVersion, totalMs: 1 }),
		).model
		expect(resumed.player.playback._tag).toBe("Playing")
		expect(resumed.player.control).toContain("|play|9500")
	})

	test("past the cap with no later checkpoint to slide to, the window keeps growing instead of freezing", () => {
		const manifest = spread([
			{ seconds: 0, bytes: 30_000_000, isCheckpoint: true },
			{ seconds: 60, bytes: 30_000_000, isCheckpoint: false },
			{ seconds: 120, bytes: 1_000, isCheckpoint: false },
		])
		const seeded = answerWith(openWith(manifest), chunkRows(0, 0)).model
		const done = answerWith(answerWith(seeded, chunkRows(1, 60)).model, chunkRows(2, 120)).model
		expect(Arr.map(done.loader.loaded, (entry) => entry.range.fromChunkSeq)).toEqual([0, 1, 2])
	})

	test("a seek ahead of the download still fills in the markers it jumped over", () => {
		const manifest = spread([
			{ seconds: 0, bytes: 4_000_000, isCheckpoint: true },
			{ seconds: 60, bytes: 4_000_000, isCheckpoint: false },
			{ seconds: 120, bytes: 4_000_000, isCheckpoint: true },
			{ seconds: 180, bytes: 4_000_000, isCheckpoint: false },
		])
		const seeded = answerWith(openWith(manifest), chunkRows(0, 0)).model
		const ready = pageUpdate(
			seeded,
			Message.ReadiedEngine({ seedVersion: seeded.loader.seedVersion, totalMs: 1 }),
		).model
		// Chunk 1 is in flight when the seek lands on chunk 2; its answer is superseded.
		const seeking = pageUpdate(ready, Message.RequestedSeek({ offsetMs: 125_000 })).model
		const rebuilt = answerWith(seeking, chunkRows(2, 120)).model
		const ahead = answerWith(rebuilt, chunkRows(3, 180)).model
		expect(ahead.loader.queue).toEqual([{ fromChunkSeq: 1, toChunkSeq: 1 }])
		const filled = answerWith(ahead, chunkRows(1, 60)).model
		expect(Arr.map(filled.meta.actionMarkers, (marker) => marker.ms)).toEqual([
			5, 60_005, 120_005, 180_005,
		])
	})

	test("a chunk missing right at a range boundary does not stop the next range from playing", () => {
		const base = spread([
			{ seconds: 0, bytes: 4_000_000, isCheckpoint: true },
			{ seconds: 60, bytes: 4_000_000, isCheckpoint: false },
			{ seconds: 180, bytes: 4_000_000, isCheckpoint: false },
		])
		// Chunk 2 never arrived: ranges are 0, 1 and 3.
		const manifest: Manifest = {
			...base,
			chunks: Arr.map(base.chunks, (chunk) =>
				chunk.chunk_seq === 2 ? { ...chunk, chunk_seq: 3 } : chunk,
			),
		}
		const seeded = answerWith(openWith(manifest), chunkRows(0, 0)).model
		const second = answerWith(seeded, chunkRows(1, 60)).model
		const done = answerWith(second, chunkRows(3, 180)).model
		expect(Arr.map(done.loader.loaded, (entry) => entry.range.fromChunkSeq)).toEqual([0, 1, 3])
	})

	test("a failed background range is skipped, and only errors once the playhead reaches it", () => {
		const manifest = spread([
			{ seconds: 0, bytes: 4_000_000, isCheckpoint: true },
			{ seconds: 60, bytes: 4_000_000, isCheckpoint: false },
			{ seconds: 120, bytes: 4_000_000, isCheckpoint: false },
		])
		const seeded = answerWith(openWith(manifest), chunkRows(0, 0)).model
		const failed = pageUpdate(
			seeded,
			Message.CompletedFetchRange({
				key: seeded.loader.range.key ?? "",
				result: Result.fail(toLoadFailure(new Error("down"))),
			}),
		)
		expect(failed.model.loader.queue).toEqual([{ fromChunkSeq: 2, toChunkSeq: 2 }])
		expect(names(failed.commands)).toEqual([FetchReplayRange.key])
		const rest = answerWith(failed.model, chunkRows(2, 120)).model
		expect(playerStatus(rest, session).status).toBe("ready")

		const ready = pageUpdate(
			rest,
			Message.ReadiedEngine({ seedVersion: rest.loader.seedVersion, totalMs: 1 }),
		).model
		const inside = pageUpdate(
			ready,
			Message.TickedEngine({ seedVersion: ready.loader.seedVersion, currentMs: 5_000 }),
		).model
		expect(playerStatus(inside, session).status).toBe("ready")
		// The engine running dry before the manifest's estimate of the window end counts as reaching it.
		const dry = pageUpdate(
			inside,
			Message.StarvedEngine({ seedVersion: ready.loader.seedVersion, currentMs: 5_000 }),
		).model
		expect(playerStatus(dry, session).status).toBe("error")
		const atEdge = pageUpdate(
			ready,
			Message.TickedEngine({ seedVersion: ready.loader.seedVersion, currentMs: 9_500 }),
		).model
		expect(playerStatus(atEdge, session).status).toBe("error")
		const retried = pageUpdate(atEdge, Message.ClickedRetryPlayer())
		expect(names(retried.commands)).toContain(FetchReplayRange.key)
		expect(playerStatus(retried.model, session).status).not.toBe("error")
	})

	test("the seed is cut once per seed version, not re-flattened on every engine tick", () => {
		const ready = pageUpdate(seeded(), Message.ReadiedEngine({ seedVersion: 1, totalMs: 1000 })).model
		const ticked = pageUpdate(ready, Message.TickedEngine({ seedVersion: 1, currentMs: 100 })).model
		const again = pageUpdate(ticked, Message.TickedEngine({ seedVersion: 1, currentMs: 200 })).model
		expect(seedEvents(again.loader)).toHaveLength(2)
		expect(seedEvents(again.loader)).toBe(seedEvents(ready.loader))
	})

	test("a failed range is not asked again on engine ticks, only on retry", () => {
		const model = loaded()
		const failed = pageUpdate(
			model,
			Message.CompletedFetchRange({
				key: model.loader.range.key ?? "",
				result: Result.fail(toLoadFailure(new Error("down"))),
			}),
		).model
		const ticked = pageUpdate(failed, Message.TickedEngine({ seedVersion: 0, currentMs: 100 }))
		expect(names(ticked.commands)).toEqual([])
		expect(ticked.model.loader.range.data._tag).toBe("Failure")
		const retried = pageUpdate(ticked.model, Message.ClickedRetryPlayer())
		expect(names(retried.commands)).toContain(FetchReplayRange.key)
	})

	test("the range cache keeps the newest answers and evicts the oldest", () => {
		const cache = Arr.reduce(
			Arr.makeBy(RANGE_CACHE_LIMIT + 3, (i) => `range-${i}`),
			cacheRange({}, "range-0", EMPTY_RANGE),
			(acc, key) => cacheRange(acc, key, EMPTY_RANGE),
		)
		expect(Rec.keys(cache)).toHaveLength(RANGE_CACHE_LIMIT)
		expect(Rec.keys(cache)[0]).toBe("range-3")
		expect(Arr.last(Rec.keys(cacheRange(cache, "range-3", EMPTY_RANGE)))).toEqual(Option.some("range-3"))
	})
})

/** The key a pending read of `name` was asked under. */
const keyOf = (s: Story.Steps<typeof ReplayDetailPageNoDeps>, name: string): string => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (pending) => pending.command.name === name))
		?.command.args
	return typeof args === "object" && args !== null && "key" in args ? String(args.key) : ""
}

/** Settles every read still out with a message `update` ignores, so the test ends with nothing running. */
const settleAll = (s: Story.Steps<typeof ReplayDetailPageNoDeps>) =>
	Arr.forEach(s.pending, (pending) =>
		Arr.forEach(READS, (read) => {
			if (pending.command.name === read.key) s.resolve(read, Message.FedTrailingEvents())
		}),
	)
const READS = [
	FetchReplayDetail,
	FetchReplayManifest,
	FetchReplayTranscript,
	FetchReplayRange,
	FetchReplayTraceSummaries,
] as const

describe("replay detail component", () => {
	test("entry reads the clock, the session, its manifest and transcript; the session answering asks for the trace bars and range", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(ReplayDetailPageNoDeps, replayDetailFixtureProps(SESSION))
					s.expectExact(
						ResolveReplayClock,
						FetchReplayDetail,
						FetchReplayManifest,
						FetchReplayTranscript,
					)
					s.resolve(ResolveReplayClock, Message.CompletedResolveClock({ nowMs: 0 }))
					s.keepPending(FetchReplayManifest).keepPending(FetchReplayTranscript)
					s.resolve(
						FetchReplayDetail,
						Message.CompletedFetchDetail({
							key: keyOf(s, FetchReplayDetail.key),
							result: Result.succeed({
								...session,
								traceIds: ["0af7651916cd43dd8448eb211c80319c"],
							}),
						}),
					)
					s.expectExact(
						FetchReplayManifest,
						FetchReplayTranscript,
						FetchReplayRange,
						FetchReplayTraceSummaries,
					)
					settleAll(s)
				}),
			),
		).resolves.toBeUndefined())

	test("a new `t` reads the entry again under its window; the same `t` asks for nothing", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(ReplayDetailPageNoDeps, replayDetailFixtureProps(SESSION))
					s.resolve(ResolveReplayClock, Message.CompletedResolveClock({ nowMs: 0 }))
					s.keepPending(FetchReplayDetail)
						.keepPending(FetchReplayManifest)
						.keepPending(FetchReplayTranscript)
					const windowsOf = () =>
						Arr.map(
							Arr.filter(
								s.pending,
								(pending) => pending.command.name === FetchReplayDetail.key,
							),
							(pending) => JSON.stringify(pending.command.args),
						)
					const t = { t: "2026-10-01 11:18:00" }
					const keepEntry = () =>
						s
							.keepPending(FetchReplayDetail)
							.keepPending(FetchReplayManifest)
							.keepPending(FetchReplayTranscript)
					keepEntry().props(replayDetailFixtureProps(SESSION, t))
					keepEntry().subscription(
						`replay-route:${JSON.stringify(t.t)}`,
						Message.ReadRoute({ search: t }),
					)
					expect(Arr.some(windowsOf(), Str.includes(`"windowStart":"2026-10-01 10:18:00"`))).toBe(
						true,
					)
					const asked = windowsOf().length
					// The same `t` again changes no key, so nothing more is read.
					keepEntry().send(Message.ReadRoute({ search: t }))
					expect(windowsOf()).toHaveLength(asked)
					settleAll(s)
				}),
			),
		).resolves.toBeUndefined())

	test("the failure card's Try again reads the session again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(ReplayDetailPageNoDeps, replayDetailFixtureProps(SESSION))
					s.resolve(ResolveReplayClock, Message.CompletedResolveClock({ nowMs: 0 }))
					s.keepPending(FetchReplayManifest).keepPending(FetchReplayTranscript)
					s.resolve(
						FetchReplayDetail,
						Message.CompletedFetchDetail({
							key: keyOf(s, FetchReplayDetail.key),
							result: Result.fail(toLoadFailure(new Error("down"))),
						}),
					)
					s.send(Message.ClickedRetryDetail())
					s.expectExact(FetchReplayManifest, FetchReplayTranscript, FetchReplayDetail)
					settleAll(s)
				}),
			),
		).resolves.toBeUndefined())
})
