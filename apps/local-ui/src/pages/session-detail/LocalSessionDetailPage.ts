/**
 * `/sessions/<id>` in Maple Local: one browser session's hero, stats, client, correlated traces
 * and event transcript. Its Model, messages and reads are in `def.ts`.
 */
import { Command, Component } from "effect/ui"
import type { Html } from "effect/ui/html"
import { countLabel } from "@maple/ui/lib/format"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { WaitCopyStatus, WriteClipboard } from "@maple/views/kit/CopyButton"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { ScrollRegion } from "@maple/views/kit/ScrollRegion"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { hrefFor, queryOf } from "../../route"
import { hasNewDataSince, type NativePageProps } from "../../context"
import { RefreshButton } from "../../kit/Toolbar"
import { GoBack, localRequestsLayer, onRefreshRequested, RefetchedInPlace } from "../../requests"
import {
	CompleteSessionDetailReloadSpin,
	initialLocalSessionDetailModel,
	LocalSessionDetailDef,
	type LocalSessionDetailModel,
	LocalSessionDetailMessage,
	localSessionDetailDataLayers,
	RefreshSessionDetail,
	type SessionDetail,
	sessionIdOf,
	TRANSCRIPT_LIMIT,
} from "./def"
import { ClientCard, TracesCard, Transcript } from "./view-cards"
import { Card, Hero, StatTiles } from "./view-hero"

type Queries = Parameters<Parameters<typeof LocalSessionDetailDef.view>[0]>[0]["queries"]
type H = Html.H<LocalSessionDetailMessage>

/** Detail-page params that must not leak back into the list's filters. */
const DETAIL_ONLY_PARAMS = ["spanId", "view"]

const isFirstLoad = <A, E>(result: AsyncResult.AsyncResult<A, E>) =>
	AsyncResult.isInitial(result) || (result.waiting && Option.isNone(AsyncResult.value(result)))

const TranscriptBody = (h: H, queries: Queries, session: SessionDetail) => {
	const transcript = queries.transcript
	if (isFirstLoad(transcript)) return Spinner(h, "size-4")
	if (AsyncResult.isFailure(transcript) && Option.isNone(AsyncResult.value(transcript)))
		return ErrorState(h, {
			failure: Option.getOrElse(AsyncResult.error(transcript), () => toLoadFailure(transcript.cause)),
			title: "Couldn't load transcript",
		})
	const events = Option.getOrElse(AsyncResult.value(transcript), () => [])
	if (events.length === 0)
		return Typography(h, { as: "p", size: "sm", tone: "muted" }).children(
			"No distilled events for this session",
		)
	return VStack(h, { gap: "3" }).children(
		Transcript(h, events, session.startTime),
		events.length >= TRANSCRIPT_LIMIT &&
			Typography(h, { as: "p", size: "xs", tone: "muted" }).children(
				`Only the first ${countLabel(TRANSCRIPT_LIMIT, "event")} are shown.`,
			),
	)
}

const SessionBody = (
	h: H,
	model: LocalSessionDetailModel,
	props: NativePageProps,
	queries: Queries,
	session: SessionDetail,
	nowMs: number,
) => {
	const label = session.userName || session.userEmail || session.userId || "Anonymous"
	return h.div.class("mx-auto max-w-5xl px-4 py-5").children(
		Hero(h, session, {
			sessionId: sessionIdOf(props),
			label,
			nowMs,
			timeZone: props.context.timeFormat.timeZone,
			copyStatus: model.copy.status,
		}),
		StatTiles(h, session),
		h.div
			.class("mt-5 grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]")
			.children(
				VStack(h, { gap: "5" }).children(
					ClientCard(h, session, label),
					TracesCard(h, queries.traces, session.traceIds),
				),
				Card(h, "Event transcript", TranscriptBody(h, queries, session)),
			),
	)
}

const Content = (
	h: H,
	model: LocalSessionDetailModel,
	props: NativePageProps,
	queries: Queries,
	nowMs: number,
) => {
	const detail = queries.detail
	if (isFirstLoad(detail)) return HStack(h, { justify: "center", className: "h-full" }).children(Spinner(h))
	if (AsyncResult.isFailure(detail) && Option.isNone(AsyncResult.value(detail)))
		return ErrorState(h, {
			failure: Option.getOrElse(AsyncResult.error(detail), () => toLoadFailure(detail.cause)),
			title: "Couldn't load session",
			onRetry: LocalSessionDetailMessage.ClickedRetryDetail(),
		})
	const session = Option.getOrNull(AsyncResult.value(detail))
	if (session === null)
		return HStack(h, { justify: "center", className: "h-full text-sm text-muted-foreground" }).children(
			"Session not found.",
		)
	return SessionBody(h, model, props, queries, session, nowMs)
}

export const LocalSessionDetailView = (
	h: H,
	model: LocalSessionDetailModel,
	props: NativePageProps,
	queries: Queries,
) => {
	const sessionId = sessionIdOf(props)
	const clockMs = AsyncResult.isSuccess(queries.clock) ? queries.clock.value.nowMs : 0
	// "Live" and "started 3m ago" follow the root's clock.
	const nowMs = Num.ReducerMax.combine(clockMs, props.context.clockMs)
	return VStack(h, { className: "h-full" }).children(
		HStack(h, { gap: "3", className: stripClass("head", "shrink-0") }).children(
			Button(h, { variant: "ghost", size: "sm", className: "gap-1.5" }, [
				Icon(h, "ArrowLeftIcon"),
				props.context.canGoBack ? "Back" : "Sessions",
			]).on("click", LocalSessionDetailMessage.ClickedBack()),
			TruncatedText(
				h,
				{ text: sessionId, mono: true, className: typographyClass({ size: "xs", tone: "muted" }) },
				[sessionId],
			),
			RefreshButton(h, {
				isSpinning: model.isReloading,
				hasNewData: hasNewDataSince(props.context, clockMs),
				onRefresh: LocalSessionDetailMessage.ClickedRefresh(),
				className: "ml-auto",
			}),
		),
		ScrollRegion(h).children(Content(h, model, props, queries, nowMs)),
	)
}

const toCopy = Command.map((message: Parameters<typeof LocalSessionDetailMessage.GotCopy>[0]["message"]) =>
	LocalSessionDetailMessage.GotCopy({ message }),
)

export const LocalSessionDetailPageNoDeps = LocalSessionDetailDef.make({
	init: () => initialLocalSessionDetailModel,
	update: {
		ClickedBack: ($) => {
			const fallback = queryOf($.props.context.location)
			Arr.forEach(DETAIL_ONLY_PARAMS, (key) => fallback.delete(key))
			return $.run(GoBack.make({ fallbackHash: hrefFor("/sessions", fallback) }))
		},
		ClickedRefresh: ($) => {
			if ($.model.isReloading) return $.model
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshSessionDetail.make({}))
				.run(RefetchedInPlace.make({}))
				.run(CompleteSessionDetailReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetryDetail: ($) => $.run(RefreshSessionDetail.make({})),
		GotCopy: ($, { message }) => {
			const copy = $.model.copy
			switch (message._tag) {
				case "ClickedCopy": {
					const generation = Num.increment(copy.generation)
					return $.evolve({ copy: { ...copy, generation } }).run(
						toCopy(WriteClipboard.make({ text: sessionIdOf($.props), generation })),
					)
				}
				case "SucceededWriteClipboard":
				case "FailedWriteClipboard":
					return message.generation === copy.generation
						? $.evolve({
								copy: {
									...copy,
									status: message._tag === "SucceededWriteClipboard" ? "copied" : "error",
								},
							}).run(toCopy(WaitCopyStatus.make({ generation: message.generation })))
						: $.model
				case "CompletedWaitCopyStatus":
					return message.generation === copy.generation
						? $.evolve({ copy: { ...copy, status: "idle" } })
						: $.model
			}
		},
	},
	// The stale-data notice's Try again refetches as Refresh does.
	subscriptions: () => [onRefreshRequested(LocalSessionDetailMessage.ClickedRefresh())],
	view: (h, model) => LocalSessionDetailView(h, model, h.props, h.queries),
})

export const LocalSessionDetailPage = LocalSessionDetailPageNoDeps.pipe(
	Component.provide([...localSessionDetailDataLayers, ...localRequestsLayer]),
)
