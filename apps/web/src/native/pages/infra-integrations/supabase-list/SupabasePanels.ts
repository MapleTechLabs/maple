// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Supabase overview's bottom row (Effect UI), as `supabase/list/view-bottom`: log issues and advisors. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { SupabaseLogIssue, SupabaseLogIssuesResponse } from "@maple/domain/http"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { FLEET_INSIGHTS_LIMIT } from "../../../../page/infra-integrations/supabase/data"
import { logSourceLabel, severityOf } from "../../../../page/infra-integrations/supabase/health"
import { supabaseLogsHref } from "../../../../page/infra-integrations/supabase/links"
import {
	type AdvisorFinding,
	advisorFindings,
	advisorsChecked,
} from "../../../../page/infra-integrations/supabase/list/derive"
import type { SupabaseFleetInsights } from "../../../../page/infra-integrations/supabase/model"
import { MANAGE_HREF } from "../../../../page/infra-integrations/supabase/panel"
import type { TimeSearch } from "../../../../page/kit/time-controls"
import { AppRoute, hrefOf } from "../../../../route"
import { PanelEmpty, PanelLink, PanelMeta, ResultBody } from "../supabase-kit/parts"

const MAX_ROWS = 6

const ListRow = <M>(
	h: Html.H<M>,
	key: string,
	href: string | null,
	children: ReadonlyArray<View.Content<M>>,
) => {
	const className = "flex items-center gap-4 border-t border-border-subtle px-4 py-2.5 first:border-t-0"
	return h.li
		.key(key)
		.children(
			href === null
				? h.div.class(className).children(...children)
				: h.a
						.attrs({
							href,
							class: cn(className, "hover:bg-surface-sunken active:bg-surface-sunken"),
						})
						.children(...children),
		)
}

const IssueRow = <M>(
	h: Html.H<M>,
	issue: SupabaseLogIssue,
	names: ReadonlyMap<string, string>,
	search: TimeSearch,
) => {
	const severity = severityOf(issue.maxSeverity)
	return ListRow(
		h,
		`${issue.projectRef}:${issue.source}:${issue.message}`,
		supabaseLogsHref(search, issue.projectRef),
		[
			VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
				Typography(h, { size: "xs", tone: "foreground", mono: true, truncate: true })
					.attr("title", issue.message)
					.children(issue.message),
				Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true }).children(
					h.span.class(TONE_TEXT[severity.tone]).children(severity.label),
					` · ${names.get(issue.projectRef) ?? issue.projectRef} · ${logSourceLabel(issue.source)}`,
				),
			),
			PanelMeta(h, `${formatNumber(issue.count)}×`, "shrink-0"),
		],
	)
}

export type IssuesPanelInputs<M> = Readonly<{
	issues: AsyncResult.AsyncResult<SupabaseLogIssuesResponse, LoadFailure>
	search: TimeSearch
	names: ReadonlyMap<string, string>
	hasLogs: boolean
	onRetry: M
}>

export const IssuesPanel = <M>(h: Html.H<M>, inputs: IssuesPanelInputs<M>) =>
	Panel(h).children(
		PanelHeader(h, {
			title: "Top errors across projects",
			action: PanelLink(h, supabaseLogsHref(inputs.search), "All logs"),
		}),
		ResultBody(h, inputs.issues, {
			rows: 4,
			failureTitle: "Couldn't load errors and warnings",
			onRetry: inputs.onRetry,
			render: (response) =>
				response.issues.length > 0
					? h.ul
							.attr("aria-label", "Top errors across projects")
							.children(
								...Arr.map(response.issues.slice(0, MAX_ROWS), (issue) =>
									IssueRow(h, issue, inputs.names, inputs.search),
								),
							)
					: inputs.hasLogs
						? PanelEmpty(h, ["No warnings or errors in this window"])
						: PanelEmpty(h, [
								"Turn on Logs for a project to see its warnings and errors here. ",
								PanelLink(h, MANAGE_HREF, "Manage projects"),
							]),
		}),
	)

const FindingRow = <M>(h: Html.H<M>, finding: AdvisorFinding) =>
	ListRow(
		h,
		`${finding.projectRef}:${finding.lint.cacheKey}`,
		hrefOf(AppRoute.InfraSupabaseProject({ projectRef: finding.projectRef, search: {} })),
		[
			Eyebrow(
				h,
				{
					className: cn(
						"w-24 shrink-0",
						TONE_TEXT[finding.lint.level === "ERROR" ? "crit" : "warn"],
					),
				},
				[finding.lint.advisor === "security" ? "Security" : "Performance"],
			),
			h.span
				.attrs({
					class: "min-w-0 flex-1 truncate text-xs text-foreground",
					title: finding.lint.title,
				})
				.children(finding.lint.title),
			h.span
				.class("max-w-40 shrink-0 truncate font-mono text-2xs text-muted-foreground")
				.children(finding.projectName),
		],
	)

const FindingsBody = <M>(
	h: Html.H<M>,
	fleet: SupabaseFleetInsights,
	names: ReadonlyMap<string, string>,
	total: number,
) => {
	const findings = advisorFindings(fleet, names)
	const notes = [
		...(fleet.failedRefs.length > 0
			? [`Advisors could not be read for ${countLabel(fleet.failedRefs.length, "project")}.`]
			: []),
		...(total > FLEET_INSIGHTS_LIMIT ? [`Showing the first ${FLEET_INSIGHTS_LIMIT} projects.`] : []),
	]
	const body =
		findings.length > 0
			? h.ul
					.attr("aria-label", "Advisor findings")
					.children(...Arr.map(findings.slice(0, MAX_ROWS), (finding) => FindingRow(h, finding)))
			: advisorsChecked(fleet)
				? PanelEmpty(h, ["No security or performance findings"])
				: fleet.insights.length === 0 && fleet.failedRefs.length > 0
					? PanelEmpty(h, ["Advisors could not be read"])
					: PanelEmpty(h, ["Advisors are checked every hour. The first check has not run yet."])
	return h.div.children(
		body,
		...Arr.map(notes, (note) =>
			h.p
				.key(note)
				.class("border-t border-border-subtle px-4 py-2 text-2xs text-muted-foreground")
				.children(note),
		),
	)
}

export type AdvisorsPanelInputs<M> = Readonly<{
	insights: AsyncResult.AsyncResult<SupabaseFleetInsights, LoadFailure>
	names: ReadonlyMap<string, string>
	total: number
	onRetry: M
}>

export const AdvisorsPanel = <M>(h: Html.H<M>, inputs: AdvisorsPanelInputs<M>) =>
	Panel(h).children(
		PanelHeader(h, { title: "Advisor findings", action: PanelMeta(h, "security and performance lints") }),
		ResultBody(h, inputs.insights, {
			rows: 4,
			failureTitle: "Couldn't load advisor findings",
			onRetry: inputs.onRetry,
			render: (fleet) => FindingsBody(h, fleet, inputs.names, inputs.total),
		}),
	)
