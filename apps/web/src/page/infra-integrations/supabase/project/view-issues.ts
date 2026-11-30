import type { SupabaseLogIssue } from "@maple/domain/http"
import { formatNumber } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { formatClockInTimezone } from "@maple/ui/lib/timezone-format"
import { panel, panelHeader } from "@maple/views/ui/panel"
import type { Html, HtmlBuilder } from "foldkit/html"
import { badge } from "@maple/views/ui/display"
import { logSourceLabel, severityOf } from "../health"
import { Message } from "./message"
import type { Model } from "./model"
import { keyedBody, MANAGE_HREF, panelEmpty, panelLink } from "../panel"
import { timestamp } from "@maple/views/ui/timestamp"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { hstack } from "@maple/views/ui/stack"

// "Errors and warnings": the project's recurring WARN+ log messages.

type H = HtmlBuilder<Message>

const issueRow = (h: H, issue: SupabaseLogIssue, timeZone: string, nowMs: number): Html => {
	const severity = severityOf(issue.maxSeverity)
	return hstack(
		h,
		{
			gap: "4",
			align: "center",
			as: "li",
			className: "border-t border-border-subtle px-4 py-2 text-xs first:border-t-0",
			attributes: [h.Key(`${issue.source}:${issue.message}`)],
		},
		[
			timestamp(h, {
				value: issue.lastSeen,
				timeZone,
				nowMs,
				label: formatClockInTimezone(issue.lastSeen, { timeZone }),
				mono: true,
				className: typographyClass({ size: "2xs", tone: "muted", className: "w-16 shrink-0" }),
			}),
			h.span(
				[h.Class(cn("w-12 shrink-0 font-mono text-2xs font-medium", TONE_TEXT[severity.tone]))],
				[severity.label],
			),
			h.span(
				[h.Class("w-20 shrink-0")],
				[badge(h, { variant: "meta", mono: true }, [logSourceLabel(issue.source)])],
			),
			h.span(
				[h.Class("min-w-0 flex-1 truncate font-mono text-foreground"), h.Title(issue.message)],
				[issue.message],
			),
			typography(h, { size: "2xs", tone: "muted", mono: true, numeric: true, className: "shrink-0" }, [
				`${formatNumber(issue.count)}×`,
			]),
		],
	)
}

export const issuesPanel = (
	h: H,
	model: Model,
	options: Readonly<{ timeZone: string; isLogsEnabled: boolean; logsHref: string }>,
): Html =>
	panel(h, {}, [
		panelHeader(h, {
			title: "Errors and warnings",
			description: "Postgres, Auth, REST, Storage and Realtime logs",
			action: panelLink(h, options.logsHref, "All logs"),
		}),
		keyedBody(h, model.issues, {
			rows: 4,
			failureTitle: "Couldn't load errors and warnings",
			onRetry: Message.ClickedRetry({ section: "issues" }),
			render: (response) =>
				response.issues.length > 0
					? h.ul(
							[h.AriaLabel("Errors and warnings")],
							Arr.map(response.issues, (issue) =>
								issueRow(h, issue, options.timeZone, model.nowMs),
							),
						)
					: options.isLogsEnabled
						? panelEmpty(h, ["No warnings or errors in this window"])
						: panelEmpty(h, [
								"Turn on Logs for this project to see its warnings and errors here. ",
								panelLink(h, MANAGE_HREF, "Manage projects"),
							]),
		}),
	])
