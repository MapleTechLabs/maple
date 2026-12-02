// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "Needs attention": advisors, recurring error logs and saturation, one list. */
import type { Html } from "@effect/ui/html"
import type { SupabaseLogIssuesResponse, SupabaseProjectInsights } from "@maple/domain/http"
import { formatClockInTimezone } from "@maple/ui/lib/timezone-format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	type AttentionItem,
	MAX_ATTENTION_ITEMS,
	needsAttention,
} from "../../../../page/infra-integrations/supabase/project/attention"
import type { HealthStrip } from "../../../../page/infra-integrations/supabase/project/derive"
import { valueOf } from "../../infra/kit/results"
import { PanelEmpty, PanelError, PanelMeta, RowsLoading } from "../supabase-kit/parts"

const ItemRow = <M>(h: Html.H<M>, item: AttentionItem, timeZone: string) =>
	VStack(h, {
		gap: "1",
		as: "li",
		className: "border-t border-border-subtle px-4 py-3 first:border-t-0",
	})
		.key(item.key)
		.children(
			Eyebrow(h, { className: TONE_TEXT[item.tone] }, [item.label]),
			h.span
				.class("line-clamp-2 text-xs text-foreground [overflow-wrap:anywhere]")
				.children(item.title),
			Typography(h, { size: "2xs", tone: "muted", className: "line-clamp-1" })
				.attr("title", item.detail)
				.children(
					...(item.lastSeen === null
						? [item.detail]
						: [
								`${item.detail} · last `,
								Timestamp(h, {
									value: item.lastSeen,
									timeZone,
									label: Str.slice(
										0,
										5,
									)(formatClockInTimezone(item.lastSeen, { timeZone })),
								}),
							]),
				),
		)

/** The read's failure, when its latest attempt failed (kept beside stale data, as Foldkit's slot did). */
const latestFailureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.matchWithError(result, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

export type AttentionPanelOptions<M> = Readonly<{
	insights: AsyncResult.AsyncResult<SupabaseProjectInsights, LoadFailure>
	issues: AsyncResult.AsyncResult<SupabaseLogIssuesResponse, LoadFailure>
	strip: HealthStrip | null
	timeZone: string
	onRetryInsights: M
	onRetryIssues: M
}>

export const AttentionPanel = <M>(h: Html.H<M>, options: AttentionPanelOptions<M>) => {
	const isSettled = !AsyncResult.isInitial(options.insights) && !AsyncResult.isInitial(options.issues)
	const strip = options.strip
	const items = needsAttention({
		insights: valueOf(options.insights),
		issues: valueOf(options.issues)?.issues ?? [],
		connections: strip === null ? null : { peak: strip.connections.peak, limit: strip.connections.limit },
	})
	const insightsFailure = latestFailureOf(options.insights)
	const issuesFailure = latestFailureOf(options.issues)
	const failures = [
		...(insightsFailure === null
			? []
			: [PanelError(h, insightsFailure, "Couldn't load advisors", options.onRetryInsights)]),
		...(issuesFailure === null
			? []
			: [PanelError(h, issuesFailure, "Couldn't load log issues", options.onRetryIssues)]),
	]
	return Panel(h).children(
		PanelHeader(h, {
			title: "Needs attention",
			action: isSettled && items.length > 0 ? PanelMeta(h, `${items.length} open`) : undefined,
		}),
		...(!isSettled
			? [RowsLoading(h, 4)]
			: [
					...failures,
					// After a failed read "nothing" is unknown, so the failure banner stands alone.
					...(items.length > 0
						? [
								h.ul
									.attr("aria-label", "Needs attention")
									.children(
										...Arr.map(items.slice(0, MAX_ATTENTION_ITEMS), (item) =>
											ItemRow(h, item, options.timeZone),
										),
									),
							]
						: failures.length > 0
							? []
							: [PanelEmpty(h, ["Nothing needs attention"])]),
				]),
	)
}
