// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** "Errors and warnings": the project's recurring WARN+ log messages. */
import type { Html } from "@effect/ui/html"
import type { SupabaseLogIssue, SupabaseLogIssuesResponse } from "@maple/domain/http"
import { formatNumber } from "@maple/ui/lib/format"
import { formatClockInTimezone } from "@maple/ui/lib/timezone-format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { logSourceLabel, severityOf } from "../../../../page/infra-integrations/supabase/health"
import { MANAGE_HREF } from "../../../../page/infra-integrations/supabase/panel"
import { PanelEmpty, PanelLink, ResultBody } from "../supabase-kit/parts"

const IssueRow = <M>(h: Html.H<M>, issue: SupabaseLogIssue, timeZone: string, nowMs: number) => {
	const severity = severityOf(issue.maxSeverity)
	return HStack(h, {
		gap: "4",
		align: "center",
		as: "li",
		className: "border-t border-border-subtle px-4 py-2 text-xs first:border-t-0",
	})
		.key(`${issue.source}:${issue.message}`)
		.children(
			Timestamp(h, {
				value: issue.lastSeen,
				timeZone,
				nowMs,
				label: formatClockInTimezone(issue.lastSeen, { timeZone }),
				mono: true,
				className: typographyClass({ size: "2xs", tone: "muted", className: "w-16 shrink-0" }),
			}),
			h.span
				.class(cn("w-12 shrink-0 font-mono text-2xs font-medium", TONE_TEXT[severity.tone]))
				.children(severity.label),
			h.span
				.class("w-20 shrink-0")
				.children(Badge(h, { variant: "meta", mono: true }).children(logSourceLabel(issue.source))),
			h.span
				.attrs({ class: "min-w-0 flex-1 truncate font-mono text-foreground", title: issue.message })
				.children(issue.message),
			Typography(h, { size: "2xs", tone: "muted", numeric: true, className: "shrink-0" }).children(
				`${formatNumber(issue.count)}×`,
			),
		)
}

export type IssuesPanelOptions<M> = Readonly<{
	issues: AsyncResult.AsyncResult<SupabaseLogIssuesResponse, LoadFailure>
	timeZone: string
	nowMs: number
	isLogsEnabled: boolean
	logsHref: string
	onRetry: M
}>

export const IssuesPanel = <M>(h: Html.H<M>, options: IssuesPanelOptions<M>) =>
	Panel(h).children(
		PanelHeader(h, {
			title: "Errors and warnings",
			description: "Postgres, Auth, REST, Storage and Realtime logs",
			action: PanelLink(h, options.logsHref, "All logs"),
		}),
		ResultBody(h, options.issues, {
			rows: 4,
			failureTitle: "Couldn't load errors and warnings",
			onRetry: options.onRetry,
			render: (response) =>
				response.issues.length > 0
					? h.ul
							.attr("aria-label", "Errors and warnings")
							.children(
								...Arr.map(response.issues, (issue) =>
									IssueRow(h, issue, options.timeZone, options.nowMs),
								),
							)
					: options.isLogsEnabled
						? PanelEmpty(h, ["No warnings or errors in this window"])
						: PanelEmpty(h, [
								"Turn on Logs for this project to see its warnings and errors here. ",
								PanelLink(h, MANAGE_HREF, "Manage projects"),
							]),
		}),
	)
