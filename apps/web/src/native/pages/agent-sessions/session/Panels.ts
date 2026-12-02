// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The open view's panel. */
import type { Html } from "@effect/ui/html"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { AsyncResult } from "effect/reactivity"
import { detectLookup } from "../../../../page/agent-sessions/kit/detected-models"
import type { SessionMessage as Msg, SessionView } from "./messages"
import { Overview } from "./Overview"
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
		default:
			return [h.div.attr("data-session-view", view)]
	}
}
