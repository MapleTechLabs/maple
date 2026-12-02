// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Vercel project page's title block, its links and the tab strip (Effect UI). */
import type { Html } from "@effect/ui/html"
import type { VercelDeploymentSummary, VercelProjectStatus } from "@maple/domain/http"
import { LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { deployLabel } from "../../../../page/infra-integrations/vercel/deploy-signals"
import {
	type VercelProjectRow,
	vercelProjectTracesWhere,
} from "../../../../page/infra-integrations/vercel/list-model"
import type { Clock } from "../../../../page/infra-integrations/vercel/view-parts"
import type { TimeSearch } from "../../../../page/kit/view-tabs"
import { AppRoute, hrefOf } from "../../../../route"
import type { VercelProjectTab } from "../../../../route/search"
import { HeroChip, PageHeroParts } from "../../../kit/InfraDetailParts"
import { LinkTabStrip } from "../../../kit/LinkTabStrip"
import { RelativeTime } from "../../../kit/RelativeTime"
import { errorLogsHref } from "./TrafficTables"

type H<M> = Html.H<M>

/** `production · main · 71bd04f "message" · deployed 1h ago by maya`. */
const ProductionLine = <M>(h: H<M>, production: VercelDeploymentSummary, clock: Clock) =>
	Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true, className: "min-w-0" }).children(
		Arr.join(
			[
				"production",
				...(production.branch === null || production.branch === "" ? [] : [production.branch]),
				production.commitMessage === null
					? deployLabel(production)
					: `${deployLabel(production)} "${production.commitMessage}"`,
				"deployed ",
			],
			" · ",
		),
		RelativeTime(h, { value: production.createdAt, ...clock, mono: true }),
		production.creator === null ? "" : ` by ${production.creator}`,
	)

export type HeaderOptions = Readonly<{
	projectId: string
	title: string
	project: VercelProjectStatus | null
	row: VercelProjectRow | null
	/** The service ingest names the project's runtime spans after; null until its row arrives. */
	serviceName: string | null
	time: TimeSearch
	clock: Clock
}>

export const Header = <M>(h: H<M>, options: HeaderOptions) => {
	const { project, row, serviceName, time } = options
	const production = project?.productionDeployment ?? null
	const hero = PageHeroParts(h, {
		kind: "Project",
		leading:
			row === null
				? undefined
				: StatusDot(h, {
						tone: row.errorPercent !== null && row.errorPercent >= 1 ? "crit" : "ok",
						size: "lg",
					}),
		title: options.title,
		trailing: project === null || project.framework === null ? undefined : HeroChip(h, project.framework),
		meta: [
			production === null
				? Typography(h, { size: "2xs", tone: "muted" }).children("No production deployment recorded")
				: ProductionLine(h, production, options.clock),
			...(production === null
				? []
				: [
						Typography(h, { size: "2xs" }).children(
							TextLink(h, { href: `https://${production.url}`, tone: "muted", isMono: true })
								.attrs({ target: "_blank", rel: "noopener noreferrer" })
								.children(production.url, Icon(h, "ExternalLinkIcon", { size: 10 })),
						),
					]),
			...(serviceName === null
				? []
				: [
						h.a
							.attr("href", hrefOf(AppRoute.Service({ serviceName, search: time })))
							.children(HeroChip(h, ["service ", serviceName])),
					]),
		],
	})
	const links = [
		LinkButton(h, { size: "sm", variant: "outline", href: errorLogsHref(options.projectId, time) }, [
			Icon(h, "FileIcon"),
			"Logs",
		]),
		LinkButton(
			h,
			{
				size: "sm",
				variant: "outline",
				href: hrefOf(
					AppRoute.Traces({
						search: { ...time, whereClause: vercelProjectTracesWhere(options.projectId) },
					}),
				),
			},
			[Icon(h, "PulseIcon"), "Traces"],
		),
	]
	return { title: hero.title, links, body: hero.body }
}

const TABS: ReadonlyArray<Readonly<{ id: VercelProjectTab; title: string }>> = [
	{ id: "traffic", title: "Traffic" },
	{ id: "functions", title: "Functions" },
	{ id: "builds", title: "Builds" },
	{ id: "users", title: "Real users" },
	{ id: "aiGateway", title: "AI Gateway" },
]

export const TabStrip = <M>(
	h: H<M>,
	options: Readonly<{
		projectId: string
		tab: VercelProjectTab
		time: TimeSearch
		/** The tally beside a tab, from a read the page already holds. */
		countOf: (tab: VercelProjectTab) => number | string | undefined
	}>,
) =>
	LinkTabStrip(
		h,
		"Project views",
		Arr.map(TABS, (tab) => ({
			key: tab.id,
			label: tab.title,
			count: options.countOf(tab.id),
			href: hrefOf(
				AppRoute.InfraVercelProject({
					projectId: options.projectId,
					search: tab.id === "traffic" ? options.time : { ...options.time, tab: tab.id },
				}),
			),
			isCurrent: tab.id === options.tab,
			isRouteActive: tab.id === options.tab,
		})),
	)
