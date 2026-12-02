import { Effect, Option, Result, Schema } from "effect"
import { Command } from "foldkit"
import { writeClipboard } from "@maple/ui/lib/clipboard"
import { afterCopyStatusHold } from "../../../ui/copy-button"
import { TraceSource } from "../../trace-source"
import { DetailFetch, LogsFetch, ProfileFetch } from "../../span-panel/message"
import { Message } from "./message"

/** The Logs tab's page size; a full page reads "100+". */
export const LOG_LIMIT = 100

/** The span's full attribute maps and events; with `readsCache`, a cached answer comes first. */
export const FetchSpanDetail = /* @__PURE__ */ Command.define("FetchSpanDetail", {
	args: { ...DetailFetch.fields, readsCache: Schema.Boolean },
	messages: [Message.CompletedFetchDetail, Message.FoundCachedDetail],
	interrupt: { keyFields: ["key"], toKey: ({ key }) => key },
	execute: ({ readsCache, ...fetch }) =>
		Effect.gen(function* () {
			const source = yield* TraceSource
			const cached =
				readsCache && source.cachedSpanDetail
					? yield* source.cachedSpanDetail(fetch.request)
					: Option.none()
			if (Option.isSome(cached))
				return Message.FoundCachedDetail({
					fetch,
					detail: cached.value.data,
					isFresh: cached.value.isFresh,
				})
			const result = yield* Effect.result(source.spanDetail(fetch.request))
			return Message.CompletedFetchDetail({
				key: fetch.key,
				result: Result.map(
					result,
					Option.getOrElse(() => ({ ...fetch.fallback, events: [] })),
				),
			})
		}),
})

/** The logs carrying the span's context, up to `LOG_LIMIT`; with `readsCache`, a cached answer comes first. */
export const FetchSpanLogs = /* @__PURE__ */ Command.define("FetchSpanLogs", {
	args: { ...LogsFetch.fields, readsCache: Schema.Boolean },
	messages: [Message.CompletedFetchLogs, Message.FoundCachedLogs],
	interrupt: { keyFields: ["key"], toKey: ({ key }) => key },
	execute: ({ readsCache, ...fetch }) =>
		Effect.gen(function* () {
			const source = yield* TraceSource
			const cached =
				readsCache && source.cachedSpanLogs
					? yield* source.cachedSpanLogs(fetch.request)
					: Option.none()
			if (Option.isSome(cached))
				return Message.FoundCachedLogs({
					fetch,
					logs: cached.value.data,
					isFresh: cached.value.isFresh,
				})
			const result = yield* Effect.result(source.spanLogs(fetch.request))
			return Message.CompletedFetchLogs({ key: fetch.key, result })
		}),
})

/** The stacks sampled while the span and its descendants ran; null from a source without profiles. */
export const FetchSpanProfile = /* @__PURE__ */ Command.define("FetchSpanProfile", {
	args: ProfileFetch.fields,
	messages: [Message.CompletedFetchProfile],
	interrupt: { keyFields: ["key"], toKey: ({ key }) => key },
	execute: (fetch) =>
		Effect.gen(function* () {
			const source = yield* TraceSource
			if (source.spanProfile === undefined)
				return Message.CompletedFetchProfile({ key: fetch.key, result: Result.succeed(null) })
			const fetched = yield* Effect.result(source.spanProfile(fetch.request))
			return Message.CompletedFetchProfile({
				key: fetch.key,
				result: Result.map(fetched, Option.getOrNull),
			})
		}),
})

/** `useCopy`'s clipboard write, tagged with the target and generation it was for. */
export const WriteSpanClipboard = /* @__PURE__ */ Command.define("WriteSpanClipboard", {
	args: { id: Schema.String, text: Schema.String, generation: Schema.Number },
	messages: [Message.SucceededCopy, Message.FailedCopy],
	execute: ({ id, text, generation }) =>
		writeClipboard(text).pipe(
			Effect.map((isOk) =>
				isOk ? Message.SucceededCopy({ id, generation }) : Message.FailedCopy({ id, generation }),
			),
		),
})

export const WaitSpanCopyStatus = /* @__PURE__ */ Command.define("WaitSpanCopyStatus", {
	args: { id: Schema.String, generation: Schema.Number },
	messages: [Message.ElapsedCopyStatus],
	execute: ({ id, generation }) => afterCopyStatusHold(Message.ElapsedCopyStatus({ id, generation })),
})
