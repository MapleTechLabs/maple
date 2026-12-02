// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The open view's panel. */
import type { Html } from "@effect/ui/html"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { INITIAL_LOCALE } from "@maple/views/lib/locale"
import { AsyncResult } from "effect/reactivity"
import { detectLookup } from "../../../../page/agent-sessions/kit/detected-models"
import type { SessionMessage as Msg, SessionView } from "./messages"
import { landed, listsOf, waterfallLanding } from "./navigation"
import { Overview } from "./Overview"
import { Waterfall } from "./Waterfall"
import { waterfallRowsOf } from "./waterfall-rows"
import type { SessionCtx } from "./SessionView"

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
	return undefined
}

/** The open view's lists as drawn: a pending landing already applied, so the first paint lands. */
const drawnLists = (ctx: SessionCtx, view: SessionView) =>
	landed(listsOf(ctx.model.lists, view), landingOf(ctx, view), view === "trace")
