// What the replay detail page asks for, how its loader and player move, and what its rail draws,
// ported from the Foldkit page's scene tests.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { OrgId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { DateTime, Array as Arr, Effect, Option, Record as Rec, Result, Schema, type Scope } from "effect"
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
import { clockWindowOf, isAwaitingFrames, playerStatus } from "./detail/derive"
import { subscribedRange } from "./detail/loader"
import { ReplayDetailMessage as Message } from "./detail/messages"
import type { EventRow, Manifest, Model, ReplayDetail } from "./detail/model"
import { MountReplayEngine, WatchReplayPlayer } from "./detail/mounts"
import { ReplayDetailPageNoDeps, replayDetailProbe } from "./detail/ReplayDetailPage"
import { init, update } from "./detail/update"
import { playheadOf } from "./detail/view-player"
import { replayShortcut } from "./detail/player-input"
import { replayDetailFixtureProps } from "./fixtures"
import { prepareParsedRange } from "./recording/replay-prepare"

/** What the range Command answers for these rows at the model's subscribed range. */
const preparedFor = (
	model: Model,
	rows: ReadonlyArray<{ readonly chunk_seq: number; readonly events: ReadonlyArray<unknown> }>,
) => Effect.runSync(prepareParsedRange(subscribedRange(model), rows))

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value, { exact: true })

const orgId = Schema.decodeSync(OrgId)("org_acme")
const context = { orgId }
const SESSION = "a11ce5e55100c0ffee00000000000001"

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
	test("a loaded session subscribes to 0–0, then the planned opening range, and its traces", async () => {
		{
			const start = entered().model
			const detailed = pageUpdate(
				start,
				Message.CompletedFetchDetail({
					key: start.detail.key ?? "",
					result: Result.succeed(session),
				}),
			)
			expect
				.soft(names(detailed.commands))
				.toEqual(expect.arrayContaining([FetchReplayRange.key, FetchReplayTraceSummaries.key]))
			const planned = pageUpdate(
				detailed.model,
				Message.CompletedFetchManifest({
					key: start.manifest.key ?? "",
					result: Result.succeed(manifest),
				}),
			)
			expect.soft(names(planned.commands)).toEqual([FetchReplayRange.key])
			expect.soft(planned.model.loader.queue).toEqual([{ fromChunkSeq: 0, toChunkSeq: 1 }])
		}
		{
			// trace summaries read the session's own span with slack, not the day-wide `t` window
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
			expect.soft(Option.getOrUndefined(summaries)?.args).toMatchObject({
				windowStart: "2026-10-01 11:03:00",
				windowEnd: "2026-10-01 11:37:00",
			})
		}
		{
			// a live session with no frames yet reads itself again until there are some
			const start = init({ sessionId: SESSION, search: {} }, context).model
			const live = { ...session, status: "active", durationMs: null }
			const waiting = Arr.reduce(
				[
					Message.CompletedResolveClock({ nowMs: Date.parse("2026-10-01T11:22:30Z") }),
					Message.CompletedFetchDetail({
						key: start.detail.key ?? "",
						result: Result.succeed(live),
					}),
					Message.CompletedFetchManifest({
						key: start.manifest.key ?? "",
						result: Result.succeed({ ...manifest, chunks: [] }),
					}),
				],
				start,
				(model, message) => pageUpdate(model, message).model,
			)
			expect.soft(isAwaitingFrames(waiting)).toBe(true)
			const polled = pageUpdate(waiting, Message.TickedLivePoll())
			expect
				.soft(names(polled.commands))
				.toEqual(expect.arrayContaining([ResolveReplayClock.make({}).name, FetchReplayManifest.key]))
			const uploaded = pageUpdate(
				polled.model,
				Message.CompletedFetchManifest({
					key: polled.model.manifest.key ?? "",
					result: Result.succeed(manifest),
				}),
			)
			expect.soft(names(uploaded.commands)).toContain(FetchReplayRange.key)
			expect.soft(isAwaitingFrames(uploaded.model)).toBe(false)
			expect.soft(isAwaitingFrames(loaded())).toBe(false)

			// a first upload of one chunk names the range already answered: empty is asked again, events play
			const firstUpload = (events: ReadonlyArray<unknown>) => {
				const answered = pageUpdate(
					polled.model,
					Message.CompletedFetchRange({
						key: polled.model.loader.range.key ?? "",
						result: Result.succeed(preparedFor(polled.model, [{ chunk_seq: 0, events }])),
					}),
				).model
				return pageUpdate(
					answered,
					Message.CompletedFetchManifest({
						key: answered.manifest.key ?? "",
						result: Result.succeed({ ...manifest, chunks: [chunk(0, true)] }),
					}),
				)
			}
			const empty = firstUpload([])
			expect.soft(names(empty.commands)).toContain(FetchReplayRange.key)
			const frames = [
				{
					type: 4,
					timestamp: 1,
					data: { width: 1280, height: 720, href: "https://shop.acme.test/" },
				},
				{ type: 2, timestamp: 2, data: {} },
			]
			const played = pageUpdate(
				empty.model,
				Message.CompletedFetchRange({
					key: empty.model.loader.range.key ?? "",
					result: Result.succeed(preparedFor(empty.model, [{ chunk_seq: 0, events: frames }])),
				}),
			).model
			expect.soft(playerStatus(played, live).status).toBe("ready")
			const early = firstUpload(frames)
			expect.soft(names(early.commands)).not.toContain(FetchReplayRange.key)
			expect.soft(playerStatus(early.model, live).status).toBe("ready")
		}
		{
			// play, pause and a finished replay instruct the engine with fresh nonces
			const ready = pageUpdate(seeded(), Message.ReadiedEngine({ seedVersion: 1, totalMs: 1000 })).model
			const playing = pageUpdate(ready, Message.ClickedPlay()).model
			expect.soft(playing.player.playback._tag).toBe("Playing")
			expect.soft(playing.player.control).toBe("1|resume|")
			const paused = pageUpdate(playing, Message.ClickedPlay()).model
			expect.soft(paused.player.control).toBe("2|pause|")
			const finished = pageUpdate(paused, Message.FinishedEngine({ seedVersion: 1 })).model
			expect.soft(pageUpdate(finished, Message.ClickedPlay()).model.player.control).toBe("3|replay|")
		}

		// the rail filters events by kind and switches to the session tab
		await expect(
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
					tab.expect(Locator.attr("href", "/replays?userId=user_maria&timePreset=1mo")).toExist()

					// a group known only by its id still links to its sessions
					const grouped = pageUpdate(
						pageUpdate(seeded(), Message.PickedRailTab({ tab: "session" })).model,
						Message.CompletedFetchDetail({
							key: seeded().detail.key ?? "",
							result: Result.succeed({ ...session, groupId: "org_acme_1" }),
						}),
					).model
					const group = yield* drawn(grouped)
					group.expect(Locator.attr("href", "/replays?groupId=org_acme_1&timePreset=1mo")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// the Traces tab counts the traces it lists, and says how many linked ones it leaves out
		await expect(
			run(
				Effect.gen(function* () {
					const start = seeded()
					const traced = pageUpdate(
						start,
						Message.CompletedFetchDetail({
							key: start.detail.key ?? "",
							result: Result.succeed({ ...session, traceIds: ["a", "b", "c"] }),
						}),
					).model
					const read = pageUpdate(
						traced,
						Message.CompletedFetchTraceSummaries({
							key: traced.traceSummaries.key ?? "",
							result: Result.succeed([
								{
									traceId: "a",
									startTime: "2026-10-01 11:18:05",
									durationMs: 12,
									rootSpanName: "GET /cart",
									rootServiceName: "storefront",
									rootSpanKind: "Client",
									rootSpanAttributes: "{}",
									spanCount: 3,
									hasError: 0,
								},
							]),
						}),
					).model
					const s = yield* drawn(pageUpdate(read, Message.PickedRailTab({ tab: "traces" })).model)
					s.expect(HtmlLocator.role("button", { name: "Traces1" })).toExist()
					s.expect(text("2 more linked traces not shown.")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		{
			// a trace whose spans failed asks again when it is reopened; loaded spans are kept
			const traceId = "0af7651916cd43dd8448eb211c80319c"
			const toggle = Message.ToggledTraceSpans({ traceId, startTime: "2026-10-01 12:00:00" })
			const opened = pageUpdate(loaded(), toggle)
			expect.soft(names(opened.commands)).toEqual([FetchReplayTraceSpans.key])
			const failed = pageUpdate(
				opened.model,
				Message.CompletedFetchSpans({
					traceId,
					result: Result.fail(toLoadFailure(new Error("down"))),
				}),
			).model
			const reopened = pageUpdate(pageUpdate(failed, toggle).model, toggle)
			expect.soft(names(reopened.commands)).toEqual([FetchReplayTraceSpans.key])
			const succeeded = pageUpdate(
				reopened.model,
				Message.CompletedFetchSpans({ traceId, result: Result.succeed([]) }),
			).model
			expect.soft(names(pageUpdate(pageUpdate(succeeded, toggle).model, toggle).commands)).toEqual([])
		}
	})

	test("a playing drag owns the clock, then resumes from the committed or cancelled position", () => {
		const ready = pageUpdate(seeded(), Message.ReadiedEngine({ seedVersion: 1, totalMs: 1000 })).model
		const playing = pageUpdate(ready, Message.ClickedPlay()).model
		const tick = Message.TickedEngine({ seedVersion: 1, currentMs: 400 })
		const drag = pageUpdate(pageUpdate(playing, tick).model, Message.StartedScrub({ ratio: 0.5 })).model
		expect.soft(drag.player.control).toBe("2|pause|")
		for (const message of [
			Message.TickedEngine({ seedVersion: 1, currentMs: 450 }),
			Message.StarvedEngine({ seedVersion: 1, currentMs: 450 }),
			Message.FinishedEngine({ seedVersion: 1 }),
			Message.StartedScrub({ ratio: 0.9 }),
			Message.ClickedPlay(),
			Message.RequestedSeekBy({ deltaMs: 1000 }),
		])
			expect.soft(pageUpdate(drag, message).model).toBe(drag)
		const cancelled = pageUpdate(drag, Message.CancelledScrub()).model
		expect.soft(cancelled.player.control).toBe("3|resume|")
		expect.soft(playheadOf(cancelled).currentMs).toBe(400)
		const released = pageUpdate(drag, Message.CommittedScrub({ ratio: 0.6 })).model
		expect.soft(released.player.control).toBe("3|play|1200")
		expect.soft(released.player.playback._tag).toBe("Playing")

		// replay shortcuts use the recording clock, and vertical arrows require slider focus
		expect.soft(replayShortcut(" ", false, false)).toEqual(Message.ClickedPlay())
		expect.soft(replayShortcut("k", false, false)).toEqual(Message.ClickedPlay())
		expect.soft(replayShortcut("j", false, false)).toEqual(Message.RequestedSeekBy({ deltaMs: -10000 }))
		expect.soft(replayShortcut("l", false, false)).toEqual(Message.RequestedSeekBy({ deltaMs: 10000 }))
		expect
			.soft(replayShortcut("ArrowLeft", false, false))
			.toEqual(Message.RequestedSeekBy({ deltaMs: -5000 }))
		expect
			.soft(replayShortcut("ArrowRight", true, false))
			.toEqual(Message.RequestedSeekBy({ deltaMs: 1000 }))
		expect.soft(replayShortcut("ArrowDown", false, false)).toBeUndefined()
		expect
			.soft(replayShortcut("ArrowUp", false, true))
			.toEqual(Message.RequestedSeekBy({ deltaMs: 5000 }))
		expect.soft(replayShortcut("Home", false, true)).toEqual(Message.RequestedSeekRatio({ ratio: 0 }))
		expect.soft(replayShortcut("End", false, true)).toEqual(Message.RequestedSeekRatio({ ratio: 1 }))
		expect.soft(replayShortcut("7", false, false)).toEqual(Message.RequestedSeekRatio({ ratio: 0.7 }))
		expect.soft(replayShortcut("f", false, false)).toEqual(Message.ClickedFullscreen())
		expect.soft(replayShortcut("F", true, false)).toBeUndefined()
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

	test("past the memory cap the rest downloads for its markers, and the window slides at its end", () => {
		{
			const manifest = spread([
				{ seconds: 0, bytes: 30_000_000, isCheckpoint: true },
				{ seconds: 60, bytes: 30_000_000, isCheckpoint: true },
				{ seconds: 120, bytes: 1_000, isCheckpoint: false },
			])
			const seeded = answerWith(openWith(manifest), chunkRows(0, 0)).model
			const metaOnly = answerWith(seeded, chunkRows(1, 60)).model
			const done = answerWith(metaOnly, chunkRows(2, 120)).model
			expect.soft(Arr.map(done.loader.loaded, (entry) => entry.range.fromChunkSeq)).toEqual([0])
			expect.soft(Arr.map(done.meta.actionMarkers, (marker) => marker.ms)).toEqual([5, 60_005, 120_005])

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
			expect.soft(Arr.map(early.loader.loaded, (entry) => entry.range.fromChunkSeq)).toEqual([0])
			const dry = pageUpdate(
				playing,
				Message.StarvedEngine({ seedVersion: playing.loader.seedVersion, currentMs: 5_000 }),
			).model
			expect.soft(dry.loader.queue).toEqual([{ fromChunkSeq: 1, toChunkSeq: 1 }])
			const slid = pageUpdate(
				playing,
				Message.TickedEngine({ seedVersion: playing.loader.seedVersion, currentMs: 9_500 }),
			).model
			// Chunk 1 was fetched for its markers only and not kept, so the new window fetches it again.
			expect.soft(slid.loader.queue).toEqual([{ fromChunkSeq: 1, toChunkSeq: 1 }])
			// The window being left is not cached past the cap either.
			expect.soft(Rec.keys(slid.loader.rangeCache)).toEqual([])
			const rebuilt = answerWith(answerWith(slid, chunkRows(1, 60)).model, chunkRows(2, 120)).model
			expect.soft(Arr.map(rebuilt.loader.loaded, (entry) => entry.range.fromChunkSeq)).toEqual([1, 2])
			const resumed = pageUpdate(
				rebuilt,
				Message.ReadiedEngine({ seedVersion: rebuilt.loader.seedVersion, totalMs: 1 }),
			).model
			expect.soft(resumed.player.playback._tag).toBe("Playing")
			expect.soft(resumed.player.control).toContain("|play|9500")
		}
		{
			// a failed background range is skipped, and only errors once the playhead reaches it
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
			expect.soft(failed.model.loader.queue).toEqual([{ fromChunkSeq: 2, toChunkSeq: 2 }])
			expect.soft(names(failed.commands)).toEqual([FetchReplayRange.key])
			const rest = answerWith(failed.model, chunkRows(2, 120)).model
			expect.soft(playerStatus(rest, session).status).toBe("ready")

			const ready = pageUpdate(
				rest,
				Message.ReadiedEngine({ seedVersion: rest.loader.seedVersion, totalMs: 1 }),
			).model
			const inside = pageUpdate(
				ready,
				Message.TickedEngine({ seedVersion: ready.loader.seedVersion, currentMs: 5_000 }),
			).model
			expect.soft(playerStatus(inside, session).status).toBe("ready")
			// The engine running dry before the manifest's estimate of the window end counts as reaching it.
			const dry = pageUpdate(
				inside,
				Message.StarvedEngine({ seedVersion: ready.loader.seedVersion, currentMs: 5_000 }),
			).model
			expect.soft(playerStatus(dry, session).status).toBe("error")
			const atEdge = pageUpdate(
				ready,
				Message.TickedEngine({ seedVersion: ready.loader.seedVersion, currentMs: 9_500 }),
			).model
			expect.soft(playerStatus(atEdge, session).status).toBe("error")
			const retried = pageUpdate(atEdge, Message.ClickedRetryPlayer())
			expect.soft(names(retried.commands)).toContain(FetchReplayRange.key)
			expect.soft(playerStatus(retried.model, session).status).not.toBe("error")
		}
	})

	test("search.at seeks on load, clamps out-of-range timestamps, respects URL changes, and never re-seeks after scrub", () => {
		const threeChunkManifest = spread([
			{ seconds: 0, bytes: 4_000_000, isCheckpoint: true },
			{ seconds: 60, bytes: 4_000_000, isCheckpoint: true },
			{ seconds: 120, bytes: 4_000_000, isCheckpoint: true },
		])
		const openAt = (search: Model["search"], m: Manifest = threeChunkManifest) => {
			const start = init({ sessionId: SESSION, search }, context)
			const model = Arr.reduce(
				[
					Message.CompletedFetchDetail({
						key: start.model.detail.key ?? "",
						result: Result.succeed(session),
					}),
					Message.CompletedFetchManifest({
						key: start.model.manifest.key ?? "",
						result: Result.succeed(m),
					}),
				],
				start.model,
				(current, message) => pageUpdate(current, message).model,
			)
			return { start, model }
		}

		// 1. search.at alone does not set a partition window; search.t stays strictly for session-start windowing
		{
			const atOnly = init({ sessionId: SESSION, search: { at: "2026-10-01 12:30:00" } }, context)
			const detailCmd = Arr.findFirst(
				atOnly.commands ?? [],
				(command) => command.name === FetchReplayDetail.key,
			)
			expect.soft(Option.getOrUndefined(detailCmd)?.args).not.toHaveProperty("windowStart")

			const both = init(
				{
					sessionId: SESSION,
					search: { t: "2026-10-01 11:18:00", at: "2026-10-01 12:30:00" },
				},
				context,
			)
			const bothDetailCmd = Arr.findFirst(
				both.commands ?? [],
				(command) => command.name === FetchReplayDetail.key,
			)
			expect.soft(Option.getOrUndefined(bothDetailCmd)?.args).toMatchObject({
				windowStart: "2026-10-01 10:18:00",
			})
		}

		// 2. Initial seek within the opening range positions the seed directly and never re-seeks after manual scrub
		{
			const { model } = openAt({ at: "2026-10-01 11:18:04.500" })
			const committed = answerWith(model, chunkRows(0, 0)).model
			expect.soft(committed.pendingSeekAt).toBeNull()
			expect.soft(committed.loader.seek).toEqual({ targetMs: 4_500, isLoading: false })
			expect.soft(committed.player.currentMs).toBe(4_500)

			const ready = pageUpdate(
				committed,
				Message.ReadiedEngine({ seedVersion: committed.loader.seedVersion, totalMs: 1 }),
			).model
			expect.soft(playheadOf(ready).currentMs).toBe(4_500)
			expect.soft(ready.player.playback._tag).toBe("Paused")

			// User scrubs to ~10% (13_000 ms, still in chunk 0's range 0..60s) -> must not re-seek back to 4_500
			const dragged = pageUpdate(ready, Message.StartedScrub({ ratio: 0.1 })).model
			const scrubbed = pageUpdate(dragged, Message.CommittedScrub({ ratio: 0.05 })).model
			expect.soft(playheadOf(scrubbed).currentMs).toBe(6_500)

			// Subsequent background chunk arrival, engine tick, or same-URL ReadRoute must not re-seek
			const afterBg = answerWith(scrubbed, chunkRows(1, 60)).model
			expect.soft(playheadOf(afterBg).currentMs).toBe(6_500)
			const afterSameRoute = pageUpdate(
				afterBg,
				Message.ReadRoute({ search: { at: "2026-10-01 11:18:04.500" } }),
			).model
			expect.soft(afterSameRoute).toBe(afterBg)

			// A URL change to a new `at` seeks the ready player
			const moved = pageUpdate(
				afterBg,
				Message.ReadRoute({ search: { at: "2026-10-01 11:19:05.000" } }),
			).model
			expect.soft(playheadOf(moved).currentMs).toBe(65_000)
			expect.soft(moved.player.control).toContain("|pause|65000")
		}

		// 3. Initial seek outside the opening range triggers requestSeek rebuild to the target checkpoint
		{
			const { model } = openAt({ at: "2026-10-01 11:20:05.000" })
			const rebuilt = answerWith(model, chunkRows(0, 0))
			expect.soft(rebuilt.model.pendingSeekAt).toBeNull()
			expect.soft(rebuilt.model.loader.originMs).toBe(epochAt(0))
			expect.soft(rebuilt.model.loader.seek).toEqual({ targetMs: 125_000, isLoading: true })
			expect.soft(rebuilt.model.loader.queue).toEqual([{ fromChunkSeq: 2, toChunkSeq: 2 }])
			expect.soft(names(rebuilt.commands)).toEqual([FetchReplayRange.key])

			const loadedTarget = answerWith(rebuilt.model, chunkRows(2, 120)).model
			expect.soft(loadedTarget.loader.seek).toEqual({ targetMs: 125_000, isLoading: false })
			const ready = pageUpdate(
				loadedTarget,
				Message.ReadiedEngine({ seedVersion: loadedTarget.loader.seedVersion, totalMs: 1 }),
			).model
			expect.soft(playheadOf(ready).currentMs).toBe(125_000)
			expect.soft(ready.player.playback._tag).toBe("Paused")
		}

		// 4. Out-of-range and unparseable timestamps clamp cleanly to [0, totalMs]
		{
			const before = answerWith(openAt({ at: "2026-10-01 11:17:00" }).model, chunkRows(0, 0)).model
			const beforeReady = pageUpdate(
				before,
				Message.ReadiedEngine({ seedVersion: before.loader.seedVersion, totalMs: 1 }),
			).model
			expect.soft(playheadOf(beforeReady).currentMs).toBe(0)
			expect.soft(beforeReady.player.playback._tag).toBe("Paused")

			const after = answerWith(openAt({ at: "2026-10-01 11:25:00" }).model, chunkRows(0, 0)).model
			expect.soft(after.loader.seek).toEqual({ targetMs: 130_000, isLoading: true })
			expect.soft(after.loader.queue).toEqual([{ fromChunkSeq: 2, toChunkSeq: 2 }])
			const afterLoaded = answerWith(after, chunkRows(2, 120)).model
			const afterReady = pageUpdate(
				afterLoaded,
				Message.ReadiedEngine({ seedVersion: afterLoaded.loader.seedVersion, totalMs: 1 }),
			).model
			expect.soft(playheadOf(afterReady).currentMs).toBe(130_000)
			expect.soft(afterReady.player.playback._tag).toBe("Finished")

			const invalid = answerWith(openAt({ at: "not-a-timestamp" }).model, chunkRows(0, 0)).model
			expect.soft(invalid.pendingSeekAt).toBeNull()
			expect.soft(invalid.loader.seek).toBeNull()
			expect.soft(invalid.player.currentMs).toBe(0)
		}

		// 5. A multi-range seek rebuild whose first range hits rangeCache keeps draining instead of stalling
		{
			const multiRangeManifest: Manifest = {
				...spread([
					{ seconds: 0, bytes: 1_000_000, isCheckpoint: true },
					{ seconds: 60, bytes: 1_000_000, isCheckpoint: false },
					{ seconds: 120, bytes: 1_000_000, isCheckpoint: false },
				]),
				maxBytesPerRequest: 1_500_000,
			}
			// Opening seed requires both [0..0] and [1..1] (2 MB budget); chunk 2 has no newer checkpoint.
			const { model } = openAt({ at: "2026-10-01 11:20:05.000" }, multiRangeManifest)
			const after0 = answerWith(model, chunkRows(0, 0)).model
			expect.soft(after0.loader.seedCount).toBe(0)
			// Completing [1..1] cuts the opening seed, triggers requestSeek from checkpoint 0, and drains
			// both cached ranges [0..0] and [1..1] synchronously before queueing [2..2].
			const after1 = answerWith(after0, chunkRows(1, 60))
			expect.soft(after1.model.pendingSeekAt).toBeNull()
			expect.soft(after1.model.loader.seek).toEqual({ targetMs: 125_000, isLoading: false })
			expect.soft(after1.model.loader.seedCount).toBe(2)
			expect.soft(after1.model.loader.queue).toEqual([{ fromChunkSeq: 2, toChunkSeq: 2 }])
			expect.soft(names(after1.commands)).toEqual([FetchReplayRange.key])
		}

		// 6. A buffered error-triggered replay whose chunks share receipt timestamps seeks to the real event offset
		{
			const bufferedManifest: Manifest = {
				chunks: [
					{
						chunk_seq: 0,
						timestamp: "2026-10-01T11:18:42.000Z",
						duration_ms: 20_000,
						event_count: 2,
						byte_size: 1_000,
						is_checkpoint: true,
					},
					{
						chunk_seq: 1,
						timestamp: "2026-10-01T11:18:42.050Z",
						duration_ms: 12_000,
						event_count: 2,
						byte_size: 1_000,
						is_checkpoint: true,
					},
				],
				maxBytesPerRequest: 6_000_000,
				maxChunksPerRequest: 16,
			}
			const { model } = openAt({ at: "2026-10-01 11:18:40.000" }, bufferedManifest)
			expect.soft(model.player.totalMs).toBe(32_000)
			const rows = [
				{
					chunk_seq: 0,
					events: [
						{ type: 4, timestamp: epochAt(0), data: {} },
						{ type: 3, timestamp: epochAt(20), data: { source: 2, type: 2 } },
					],
				},
				{
					chunk_seq: 1,
					events: [
						{ type: 4, timestamp: epochAt(30), data: {} },
						{ type: 3, timestamp: epochAt(42), data: { source: 2, type: 2 } },
					],
				},
			]
			const committed = answerWith(model, rows).model
			expect.soft(committed.player.totalMs).toBe(42_000)
			expect.soft(committed.player.currentMs).toBe(40_000)
			const ready = pageUpdate(
				committed,
				Message.ReadiedEngine({ seedVersion: committed.loader.seedVersion, totalMs: 42_000 }),
			).model
			expect.soft(playheadOf(ready)).toEqual({ currentMs: 40_000, totalMs: 42_000 })
			expect.soft(ready.player.playback._tag).toBe("Paused")
		}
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

	test("the event icon legend popover opens from the info trigger and closes on tab switch", () =>
		expect(
			run(
				Effect.gen(function* () {
					const ready = seeded()
					const closed = yield* drawn(ready)
					closed.expect(HtmlLocator.role("button", { name: "What the event icons mean" })).toExist()
					closed.expect(Locator.text("Event icons")).toBeAbsent()

					const opened = pageUpdate(ready, Message.ChangedEventLegendOpen({ open: true })).model
					expect(opened.isEventLegendOpen).toBe(true)
					const s = yield* drawn(opened)
					s.expect(Locator.text("Event icons")).toExist()
					s.expect(Locator.text("Page navigation")).toExist()
					s.expect(Locator.text("Product event")).toExist()

					const switched = pageUpdate(opened, Message.PickedRailTab({ tab: "session" })).model
					expect(switched.isEventLegendOpen).toBe(false)
				}),
			),
		).resolves.toBeUndefined())

	test("a session without a recording times its events from its own start", () =>
		expect(
			run(
				Effect.gen(function* () {
					const start = loaded()
					const model = pageUpdate(
						{ ...start, player: { ...start.player, totalMs: 0 } },
						Message.PickedRailTab({ tab: "events" }),
					).model
					expect(clockWindowOf(model)).toEqual({
						startTime: Date.parse("2026-10-01T11:18:00.000Z"),
						totalMs: 240_000,
					})
				}),
			),
		).resolves.toBeUndefined())

	test("a session without a recording draws no playhead on its timeline", () =>
		expect(
			run(
				Effect.gen(function* () {
					const start = loaded()
					const handle = Locator.inside(
						HtmlLocator.role("slider", { name: "Seek on timeline" }),
						Locator.attr("data-replay-handle", ""),
					)
					const s = yield* drawn(seeded())
					s.expect(handle).toExist()
					const t = yield* HtmlScene.make(
						replayDetailProbe({ ...start, player: { ...start.player, totalMs: 0 } }),
						replayDetailFixtureProps(SESSION),
					)
					t.mounted(WatchReplayPlayer, Message.ChangedFullscreen({ isFullscreen: false }))
					t.expect(handle).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	test("changing search.at on props re-keys the replay-route subscription without refetching entry reads", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						ReplayDetailPageNoDeps,
						replayDetailFixtureProps(SESSION, { at: "2026-10-01 11:18:05" }),
					)
					s.resolve(ResolveReplayClock, Message.CompletedResolveClock({ nowMs: 0 }))
					s.keepPending(FetchReplayDetail)
						.keepPending(FetchReplayManifest)
						.keepPending(FetchReplayTranscript)
					const before = s.subscriptions
					s.props((props) => ({ ...props, search: { at: "2026-10-01 11:19:05" } }))
					expect(s.subscriptions).not.toEqual(before)
					// Still only the 3 initial entry reads — changing `at` alone does not re-fetch entry reads.
					s.expectExact(FetchReplayDetail, FetchReplayManifest, FetchReplayTranscript)
					settleAll(s)
				}),
			),
		).resolves.toBeUndefined())
})
