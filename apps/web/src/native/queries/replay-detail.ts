// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A replay's three entry reads: the session row, the chunk manifest and the transcript. The page
 * reads them by its request key (which names the org), so a hovered link's preload and the page
 * share one entry each.
 */
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getReplay, getReplayManifest, getSessionTranscript } from "@maple/web-data/warehouse/replays"
import { Effect, Schema } from "effect"
import { EventRow, Manifest, ReplayDetail } from "../pages/replays/detail/model"
import { warehouseRead } from "./warehouse"

export const ReplayEntryArgs = Schema.Struct({
	/** The page's request key for this read: one entry per org, session and window. */
	key: Schema.String,
	sessionId: Schema.String,
	windowStart: Schema.optional(Schema.String),
	windowEnd: Schema.optional(Schema.String),
})
export type ReplayEntryArgs = typeof ReplayEntryArgs.Type

const dataOf = ({ sessionId, windowStart, windowEnd }: ReplayEntryArgs) => ({
	sessionId,
	windowStart,
	windowEnd,
})

export class GetReplayDetail extends Query.Service<GetReplayDetail>()("maple/GetReplayDetail", {
	args: ReplayEntryArgs,
	success: Schema.NullOr(ReplayDetail),
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(Effect.map(getReplay({ data: dataOf(args) }), (response) => response.data)),
	)
}

export class GetReplayManifest extends Query.Service<GetReplayManifest>()("maple/GetReplayManifest", {
	args: ReplayEntryArgs,
	success: Manifest,
	error: LoadFailure,
	staleTime: "4 minutes",
}) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(
			Effect.map(getReplayManifest({ data: dataOf(args) }), (manifest) => ({
				chunks: manifest.chunks,
				maxBytesPerRequest: manifest.max_bytes_per_request,
				maxChunksPerRequest: manifest.max_chunks_per_request,
			})),
		),
	)
}

export class GetReplayTranscript extends Query.Service<GetReplayTranscript>()("maple/GetReplayTranscript", {
	args: ReplayEntryArgs,
	success: Schema.Array(EventRow),
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(Effect.map(getSessionTranscript({ data: dataOf(args) }), (response) => response.data)),
	)
}
