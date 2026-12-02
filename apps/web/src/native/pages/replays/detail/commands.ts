// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The detail page's reads, each carrying its request key back, and its DOM Commands. */
import { Command } from "@effect/ui"
import { TraceId } from "@maple/domain/http"
import { settleTo } from "@maple/views/data/load-failure"
import type { RequestKey } from "@maple/views/data/request-key"
import {
	getReplay,
	getReplayEvents,
	getReplayManifest,
	getSessionTranscript,
	getSessionTraceSummaries,
} from "@maple/web-data/warehouse/replays"
import { getSpanHierarchy } from "@maple/web-data/warehouse/traces"
import type { WarehouseServices } from "@maple/web-data/warehouse/warehouse-services"
import { Array as Arr, Clock, Effect, Option, Result, Schema } from "effect"
import { IdleTtl } from "../../../../data/idle-ttl"
import { ReadCache, readThrough } from "../../../../data/read-cache"
import type { NativePreload } from "../../../queries/define"
import { ReplayDetailMessage as Msg } from "./messages"
import { EventRow, Manifest, ReplayDetail } from "./model"

const Window = {
	windowStart: Schema.optional(Schema.String),
	windowEnd: Schema.optional(Schema.String),
}
type SessionData = Readonly<{
	sessionId: string
	windowStart?: string | undefined
	windowEnd?: string | undefined
}>

const EntryArgs = { key: Schema.String, refresh: Schema.Boolean, sessionId: Schema.String, ...Window }
type Services = ReadCache | WarehouseServices

/** A body that reads the app's services, run on the ones its Layer was built with. */
const withServices = <A extends object, B>(body: (args: A) => Effect.Effect<B, never, Services>) =>
	Effect.map(
		Effect.context<Services>(),
		(context) => (args: A) => Effect.provideContext(body(args), context),
	)

/** The three entry reads, shared with the route's preload so a hovered link warms them. */
export const entryReads = {
	detail: (data: SessionData) => ({
		spec: { idleTtlMs: IdleTtl.replay, schema: Schema.NullOr(ReplayDetail) },
		load: Effect.map(getReplay({ data }), (response) => response.data),
	}),
	manifest: (data: SessionData) => ({
		spec: { idleTtlMs: IdleTtl.replayManifest, schema: Manifest },
		load: Effect.map(getReplayManifest({ data }), (manifest) => ({
			chunks: manifest.chunks,
			maxBytesPerRequest: manifest.max_bytes_per_request,
			maxChunksPerRequest: manifest.max_chunks_per_request,
		})),
	}),
	transcript: (data: SessionData) => ({
		spec: { idleTtlMs: IdleTtl.sessionTranscript, schema: Schema.Array(EventRow) },
		load: Effect.map(getSessionTranscript({ data }), (response) => response.data),
	}),
}

/** One entry read warmed on link intent, under the key the page will read it by. */
export const preloadEntry = <S extends Schema.Top, E, R>(
	key: RequestKey,
	entry: Readonly<{
		spec: Readonly<{ idleTtlMs: number; schema: S }>
		load: Effect.Effect<S["Type"], E, R>
	}>,
): NativePreload<R | ReadCache> => ({
	key,
	run: Effect.ignore(readThrough({ ...entry.spec, key, refresh: false }, entry.load)),
})

const dataOf = ({ sessionId, windowStart, windowEnd }: SessionData) => ({ sessionId, windowStart, windowEnd })

export class FetchReplayDetail extends Command.Service<FetchReplayDetail>()("replay/FetchDetail", {
	args: EntryArgs,
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		withServices(
			({
				key,
				refresh,
				...data
			}: { readonly key: string; readonly refresh: boolean } & SessionData) => {
				const { spec, load } = entryReads.detail(dataOf(data))
				return readThrough({ ...spec, key, refresh }, load).pipe(
					settleTo((result) => Msg.CompletedFetchDetail({ key, result })),
				)
			},
		),
	)
}

export class FetchReplayManifest extends Command.Service<FetchReplayManifest>()("replay/FetchManifest", {
	args: EntryArgs,
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		withServices(
			({
				key,
				refresh,
				...data
			}: { readonly key: string; readonly refresh: boolean } & SessionData) => {
				const { spec, load } = entryReads.manifest(dataOf(data))
				return readThrough({ ...spec, key, refresh }, load).pipe(
					settleTo((result) => Msg.CompletedFetchManifest({ key, result })),
				)
			},
		),
	)
}

export class FetchReplayTranscript extends Command.Service<FetchReplayTranscript>()(
	"replay/FetchTranscript",
	{
		args: EntryArgs,
		success: Msg,
	},
) {
	static readonly layer = this.toLayer(
		withServices(
			({
				key,
				refresh,
				...data
			}: { readonly key: string; readonly refresh: boolean } & SessionData) => {
				const { spec, load } = entryReads.transcript(dataOf(data))
				return readThrough({ ...spec, key, refresh }, load).pipe(
					settleTo((result) => Msg.CompletedFetchTranscript({ key, result })),
				)
			},
		),
	)
}

export class FetchReplayTraceSummaries extends Command.Service<FetchReplayTraceSummaries>()(
	"replay/FetchTraceSummaries",
	{ args: { key: Schema.String, traceIds: Schema.Array(Schema.String), ...Window }, success: Msg },
) {
	static readonly layer = this.toLayer(
		withServices(
			({
				key,
				traceIds,
				windowStart,
				windowEnd,
			}: {
				readonly key: string
				readonly traceIds: ReadonlyArray<string>
				readonly windowStart?: string | undefined
				readonly windowEnd?: string | undefined
			}) =>
				getSessionTraceSummaries({ data: { traceIds, windowStart, windowEnd } }).pipe(
					Effect.map((response) => response.data),
					settleTo((result) => Msg.CompletedFetchTraceSummaries({ key, result })),
				),
		),
	)
}

/** Per-chunk parse: a malformed chunk is skipped, not fatal. */
const decodeChunk = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.Unknown)))

export class FetchReplayRange extends Command.Service<FetchReplayRange>()("replay/FetchRange", {
	args: {
		key: Schema.String,
		sessionId: Schema.String,
		fromChunkSeq: Schema.Number,
		toChunkSeq: Schema.Number,
		...Window,
	},
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		withServices(
			({
				key,
				...data
			}: SessionData & {
				readonly key: string
				readonly fromChunkSeq: number
				readonly toChunkSeq: number
			}) =>
				getReplayEvents({ data }).pipe(
					Effect.map((response) =>
						Arr.map(response.chunks, (chunk) => ({
							chunk_seq: chunk.chunk_seq,
							events: Option.getOrElse(decodeChunk(chunk.events), () => []),
						})),
					),
					settleTo((result) => Msg.CompletedFetchRange({ key, result })),
				),
		),
	)
}

const decodeTraceId = Schema.decodeUnknownOption(TraceId)

/** An expanded trace row's spans, fetched when it opens. */
export class FetchReplayTraceSpans extends Command.Service<FetchReplayTraceSpans>()(
	"replay/FetchTraceSpans",
	{
		args: { traceId: Schema.String, timestamp: Schema.String },
		success: Msg,
	},
) {
	static readonly layer = this.toLayer(
		withServices(({ traceId, timestamp }: { traceId: string; timestamp: string }) =>
			Option.match(decodeTraceId(traceId), {
				onNone: () =>
					Effect.succeed(Msg.CompletedFetchSpans({ traceId, result: Result.succeed([]) })),
				onSome: (id) =>
					getSpanHierarchy({ data: { traceId: id, timestamp } }).pipe(
						Effect.map((response) =>
							Arr.map(response.spans, (span) => ({
								spanId: span.spanId,
								spanName: span.spanName,
								serviceName: span.serviceName,
								startTime: span.startTime,
								durationMs: span.durationMs,
								statusCode: span.statusCode,
								spanAttributes: span.spanAttributes,
								spanKind: span.spanKind,
							})),
						),
						settleTo((result) => Msg.CompletedFetchSpans({ traceId, result })),
					),
			}),
		),
	)
}

/** The page's clock, read once on entry for the live pill and relative times. */
export const ResolveReplayClock = Command.make("replay/ResolveClock", {}, () =>
	Effect.map(Clock.currentTimeMillis, (nowMs) => Msg.CompletedResolveClock({ nowMs })),
)

/** Where a press landed along a scrub surface, as a 0 to 1 share. */
export const MeasureReplayScrub = Command.make(
	"replay/MeasureScrub",
	{ args: { surface: Schema.String, clientX: Schema.Number } },
	({ surface, clientX }) =>
		Effect.sync(() => {
			const rect = document.querySelector(`[data-replay-scrub="${surface}"]`)?.getBoundingClientRect()
			const ratio = rect === undefined || rect.width <= 0 ? 0 : (clientX - rect.left) / rect.width
			return Msg.MeasuredScrub({ ratio: Math.max(0, Math.min(1, ratio)) })
		}),
)

/** The figure enters or leaves fullscreen; `fullscreenchange` reports the result. */
export const ToggleReplayFullscreen = Command.make("replay/ToggleFullscreen", {}, () =>
	Effect.sync(() => {
		if (document.fullscreenElement !== null) void document.exitFullscreen()
		else void document.querySelector<HTMLElement>("[data-replay-figure]")?.requestFullscreen()
		return Msg.CompletedFullscreenToggle()
	}),
)

/** Every read the page runs, for its component and the test and lab fakes. */
export const replayDetailReadLayers = [
	FetchReplayDetail.layer,
	FetchReplayManifest.layer,
	FetchReplayTranscript.layer,
	FetchReplayTraceSummaries.layer,
	FetchReplayRange.layer,
	FetchReplayTraceSpans.layer,
] as const

/** A Command `update` asks for. */
export type ReplayDetailCommand =
	| ReturnType<typeof FetchReplayDetail.make>
	| ReturnType<typeof FetchReplayManifest.make>
	| ReturnType<typeof FetchReplayTranscript.make>
	| ReturnType<typeof FetchReplayTraceSummaries.make>
	| ReturnType<typeof FetchReplayRange.make>
	| ReturnType<typeof FetchReplayTraceSpans.make>
	| ReturnType<typeof ResolveReplayClock.make>
	| ReturnType<typeof MeasureReplayScrub.make>
	| ReturnType<typeof ToggleReplayFullscreen.make>
