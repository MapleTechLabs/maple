// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Overview view: the checks, the tool ledger and the rail, once the agent's spans are all in. */
import type { Html } from "@effect/ui/html"
import { buildSessionChecks } from "@maple/agent-sessions"
import type { AiEvaluationScore } from "@maple/domain/http"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Separator } from "@maple/views/kit/Display"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import type { DetectedModel } from "../../../../page/agent-sessions/kit/detected-models"
import type { SessionTotals } from "../../../queries/agent-session"
import { SessionChecks } from "./Checks"
import type { LoadProgress, SessionData } from "./data"
import { LoadIndicator } from "./Frames"
import { ToolLedger } from "./Ledger"
import { SessionMessage as Msg, type SessionModel } from "./messages"
import { OverviewRail } from "./Rail"

type H = Html.H<Msg>

const Waiting = (h: H, progress: LoadProgress, totals: SessionTotals | undefined) =>
	VStack(h, { gap: "3", align: "center", justify: "center", className: "grow py-16 text-center" })
		.attr("data-testid", "overview-waiting")
		.children(
			Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
				"The overview reads the whole session, and this one is still arriving.",
			),
			LoadIndicator(h, {
				progress,
				totals,
				onRetry: Msg.ClickedRetryLoad(),
				className: "items-center",
			}),
			Typography(h, { size: "xs", tone: "subtle", as: "p" }).children(
				"The Traces, Flow and Transcript views already show what has loaded.",
			),
		)

export type OverviewOptions = Readonly<{
	model: SessionModel
	data: SessionData
	openSpanId: string | undefined
	totals: SessionTotals | undefined
	scores: Readonly<{ failure: LoadFailure | undefined; scores: ReadonlyArray<AiEvaluationScore> }>
	detect: (model: string) => DetectedModel
}>

export const Overview = (h: H, options: OverviewOptions) => {
	const { data, model, openSpanId } = options
	if (data.progress !== undefined && !data.progress.agentSpansComplete)
		return Waiting(h, data.progress, options.totals)
	const report = buildSessionChecks(data.turns, data.summary)
	return VStack(h, { className: "@container grow pt-5 pb-10" }).children(
		h.div
			.class("flex flex-col gap-8 @4xl:flex-row @4xl:gap-8")
			.children(
				VStack(h, { gap: "6", shrink: true, className: "grow" }).children(
					SessionChecks(h, { model, report, openSpanId, scores: options.scores }),
					Separator(h, "horizontal", undefined),
					ToolLedger(h, { openSpanId, ledgerOpen: model.ledgerOpen }, data.summary),
				),
				OverviewRail(h, data.summary, options.detect),
			),
	)
}
