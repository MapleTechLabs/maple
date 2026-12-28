/** `/replays/$sessionId`'s messages. */
import { UiSchema } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import { ReplaySearch } from "../../../route/search"
import { EventFilter, EventRow, Manifest, RailTab, ReplayDetail, SpanRow, TraceSummary } from "./model"
import { PreparedRange } from "../recording/replay-prepare"

const result = <A extends Schema.Top>(schema: A) => ({
	key: Schema.String,
	result: Schema.Result(schema, LoadFailure),
})

export const ReplayDetailMessage = UiSchema.TaggedEnum({
	/** The URL's search now: a new `t` changes the partition window (and every key); `at` seeks the player. */
	ReadRoute: { search: ReplaySearch },
	CompletedResolveClock: { nowMs: Schema.Number },
	/** A live session with nothing to play yet: its reads again, every 15 s. */
	TickedLivePoll: {},
	CompletedFetchDetail: result(Schema.NullOr(ReplayDetail)),
	CompletedFetchManifest: result(Manifest),
	CompletedFetchTranscript: result(Schema.Array(EventRow)),
	CompletedFetchTraceSummaries: result(Schema.Array(TraceSummary)),
	CompletedFetchRange: result(PreparedRange),
	CompletedFetchSpans: {
		traceId: Schema.String,
		result: Schema.Result(Schema.Array(SpanRow), LoadFailure),
	},
	/** The engine Mount built its engine (`engine.totalTimeMs`). */
	ReadiedEngine: { seedVersion: Schema.Number, totalMs: Schema.Number },
	/** The engine clock while playing, or after a jump over an idle gap. */
	TickedEngine: { seedVersion: Schema.Number, currentMs: Schema.Number },
	FinishedEngine: { seedVersion: Schema.Number },
	/** The engine ran out of loaded events mid-recording. */
	StarvedEngine: { seedVersion: Schema.Number, currentMs: Schema.Number },
	ClickedPlay: {},
	StartedScrub: { ratio: Schema.Number },
	MovedScrub: { ratio: Schema.Number },
	CommittedScrub: { ratio: Schema.Number },
	CancelledScrub: {},
	RequestedSeekRatio: { ratio: Schema.Number },
	/** A timeline bar or a rail row asked for a display position. */
	RequestedSeek: { offsetMs: Schema.Number },
	/** Arrow keys: relative to the playhead, in display ms. */
	RequestedSeekBy: { deltaMs: Schema.Number },
	/** A rail row's warehouse timestamp. */
	RequestedSeekToTimestamp: { timestamp: Schema.String },
	PickedSpeed: { speed: Schema.Number },
	ToggledSkipIdle: {},
	ClickedFullscreen: {},
	ChangedFullscreen: { isFullscreen: Schema.Boolean },
	CompletedFullscreenToggle: {},
	/** A feed Mount handed its range to the live engine. */
	FedTrailingEvents: {},
	ClickedRetryPlayer: {},
	/** The page failure card's Try again: re-reads whichever entry read failed. */
	ClickedRetryDetail: {},
	/** Asks for the linked traces again after they failed. */
	ClickedRetryTraces: {},
	PickedRailTab: { tab: RailTab },
	PickedEventFilter: { filter: EventFilter },
	ChangedEventLegendOpen: { open: Schema.Boolean },
	ClickedEvent: { index: Schema.Number, timestamp: Schema.String },
	ToggledTraceSpans: { traceId: Schema.String, startTime: Schema.String },
})
export type ReplayDetailMessage = typeof ReplayDetailMessage.Type
