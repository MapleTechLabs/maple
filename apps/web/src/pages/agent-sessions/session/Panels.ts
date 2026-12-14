// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The open view's panel. */
import type { Html } from "effect/ui/html"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { INITIAL_LOCALE } from "@maple/views/lib/locale"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { detectLookup } from "../model/kit/detected-models"
import type { SessionMessage as Msg, SessionView } from "./messages"
import { landed, listsOf, transcriptLanding, waterfallLanding } from "./navigation"
import { Transcript } from "./Transcript"
import { transcriptRows } from "./transcript-rows"
import { Flow } from "./Flow"
import { Overview } from "./Overview"
import { Waterfall } from "./Waterfall"
import { waterfallRowsOf } from "./waterfall-rows"
import type { SessionCtx } from "./SessionView"
import { type BodyHost, hostOf } from "./Bodies"
import { panelOf } from "./popover-update"
import { popoverSpanOf, SpanPopover, turnOrdinal } from "./SpanPopover"

/** The markdown parses in hand, by text. */
const markdownOf = (ctx: SessionCtx) => {
	const parsed = new Map(
		Arr.flatMap(ctx.queries.markdown, (entry) =>
			AsyncResult.isSuccess(entry.result) ? [[entry.args.text, entry.result.value] as const] : [],
		),
	)
	return (text: string) => parsed.get(text) ?? null
}

export const bodyHostOf = (ctx: SessionCtx): BodyHost => hostOf(ctx.model, markdownOf(ctx))

/** The overlay of the Overview, Traces and Flow views; only the Flow names the span's turn. */
const Popover = (h: Html.H<Msg>, ctx: SessionCtx, view: SessionView) => {
	const found = popoverSpanOf(ctx.props.search, ctx.data)
	return SpanPopover(
		h,
		bodyHostOf(ctx),
		Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(found), (found) => ({
				span: found.span,
				toolResults: ctx.data.toolResults,
				turnOrdinal: view === "flow" ? turnOrdinal(found.turn) : undefined,
				isTraceDoor: view !== "trace",
				timeZone: ctx.props.context.timeZone,
				nowMs: AsyncResult.isSuccess(ctx.queries.clock) ? ctx.queries.clock.value.nowMs : 0,
				spanTab: ctx.model.spanTab,
				panel: panelOf(ctx.model, found.span.spanId),
				detail: ctx.queries.spanDetail,
				logs: ctx.queries.spanLogs,
			})),
		),
	)
}

/** The scores read as the Overview draws it: a failure, or the scores in hand (none yet is none). */
const scoresOf = (ctx: SessionCtx) =>
	AsyncResult.matchWithError(ctx.queries.scores, {
		onInitial: () => ({ failure: undefined, scores: [] }),
		onError: (failure) => ({ failure, scores: [] }),
		onDefect: (defect) => ({ failure: toLoadFailure(defect), scores: [] }),
		onSuccess: ({ value }) => ({ failure: undefined, scores: value }),
	})

/** The catalog's answers so far; an unanswered model renders its last path segment. */
export const detectOf = (ctx: SessionCtx) =>
	detectLookup(AsyncResult.isSuccess(ctx.queries.detect) ? { answer: ctx.queries.detect.value } : {})

export const ViewPanel = (h: Html.H<Msg>, ctx: SessionCtx, view: SessionView) => {
	switch (view) {
		case "overview":
			return [
				Overview(h, {
					model: ctx.model,
					data: ctx.data,
					openSpanId: ctx.props.search.span,
					totals: AsyncResult.isSuccess(ctx.queries.totals) ? ctx.queries.totals.value : undefined,
					scores: scoresOf(ctx),
					detect: detectOf(ctx),
				}),
				Popover(h, ctx, view),
			]
		case "trace":
			return [
				Waterfall(h, {
					model: ctx.model,
					lists: drawnLists(ctx, view),
					data: ctx.data,
					openSpanId: ctx.props.search.span,
					detect: detectOf(ctx),
					locale: AsyncResult.isSuccess(ctx.queries.clock)
						? ctx.queries.clock.value.locale
						: INITIAL_LOCALE,
				}),
				Popover(h, ctx, view),
			]
		case "transcript":
			return [
				Transcript(h, {
					model: ctx.model,
					lists: drawnLists(ctx, view),
					data: ctx.data,
					host: bodyHostOf(ctx),
					openSpanId: ctx.props.search.span,
					timeZone: ctx.props.context.timeZone,
					nowMs: AsyncResult.isSuccess(ctx.queries.clock) ? ctx.queries.clock.value.nowMs : 0,
				}),
			]
		case "flow":
			return [
				Flow(h, { model: ctx.model, data: ctx.data, openSpanId: ctx.props.search.span }),
				Popover(h, ctx, view),
			]
		default:
			return [h.div.attr("data-session-view", view)]
	}
}

/** Where the open view's unspent `?span=` lands, if anywhere. */
export const landingOf = (ctx: Omit<SessionCtx, "queries">, view: SessionView) => {
	const lists = listsOf(ctx.model.lists, view)
	if (view === "trace")
		return waterfallLanding(
			lists,
			waterfallRowsOf(ctx.model, ctx.data),
			ctx.model.revealedSpanId ?? ctx.props.search.span,
		)
	if (view === "transcript")
		return transcriptLanding(lists, transcriptRows(ctx.model, ctx.data), ctx.props.search.span)
	return undefined
}

/** The open view's lists as drawn: a pending landing already applied, so the first paint lands. */
const drawnLists = (ctx: SessionCtx, view: SessionView) =>
	landed(listsOf(ctx.model.lists, view), landingOf(ctx, view), view === "trace")
