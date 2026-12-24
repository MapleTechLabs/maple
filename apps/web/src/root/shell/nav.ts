import { KUBERNETES_ROOT, KUBERNETES_VIEWS } from "../../pages/infra/model/kubernetes/views"
import { Number as Num, Schema, Array as Arr, String as Str, Option } from "effect"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { PROVIDERS } from "../../kit/providers"

// The sidebar's nav tree and helpers, with generated icon names.

export const NavSurface = Schema.Literals([
	"hosts",
	"containers",
	"k8sPods",
	"k8sNodes",
	"k8sWorkloads",
	"cloudflare",
	"planetscale",
	"railway",
	"vercel",
	"supabase",
	"gcp",
	"aws",
])
export type NavSurface = typeof NavSurface.Type

export interface NavSubItem {
	readonly title: string
	readonly href: string
	readonly icon?: IconName
	readonly iconColor?: string
	readonly surfaces?: ReadonlyArray<NavSurface>
	readonly views?: ReadonlyArray<{
		readonly title: string
		readonly href: string
		readonly paletteTitle?: string
		/** The palette's glyph for a view whose parent's icon misnames it (Containers under Hosts). */
		readonly paletteIcon?: IconName
	}>
	/** The command palette's title, when the row's own reads ambiguously there. */
	readonly paletteTitle?: string
	/** Pages under another path that this row stands in for (schedules under On-call). */
	readonly alsoActive?: ReadonlyArray<string>
	/** A live count beside the title, read by the shell (the Inbox's unacknowledged incidents). */
	readonly count?: "alertsInbox"
	/** A tag beside the title ("New"); a live count wins when both are set. */
	readonly badge?: NavBadge
	/** Starts a group of rows: a small gap above it, no heading. */
	readonly startsGroup?: boolean
}

/** What a row reports beside its title: whose turn a migration is. */
export const NavStatus = Schema.Struct({
	label: Schema.String,
	tone: Schema.Literals(["live", "done", "warn", "muted", "ok"]),
})
export type NavStatus = typeof NavStatus.Type

export interface NavItem {
	readonly title: string
	readonly href: string
	readonly icon: IconName
	readonly subItems?: ReadonlyArray<NavSubItem>
	readonly badge?: NavBadge
	readonly status?: NavStatus
	/** Routes with no row of their own that this row stands in for (`/anomalies` under Alerts). */
	readonly alsoActive?: ReadonlyArray<string>
	/** Sets the row apart from the ones above it with a small gap, no heading. */
	readonly startsGroup?: boolean
}

export interface NavGroup {
	readonly id: string
	readonly label?: string
	readonly items: ReadonlyArray<NavItem>
}

/** "New" marks a page shipped in the last few weeks; drop it once the page has settled in. */
export type NavBadge = "Beta" | "New"

type InfraProvider = "cloudflare" | "planetscale" | "railway" | "vercel" | "supabase" | "gcp" | "aws"

/** A provider's `/infra` page row, named and marked by the provider registry. */
const providerItem = (id: InfraProvider, iconColor?: string): NavSubItem => ({
	title: PROVIDERS[id].name,
	href: PROVIDERS[id].infraHref,
	icon: PROVIDERS[id].icon,
	...Option.match(Option.fromUndefinedOr(iconColor), {
		onNone: () => undefined,
		onSome: (iconColor) => ({ iconColor }),
	}),
	surfaces: [id],
})

export const NAV_PREVIEW_MAX_GLYPHS = 7

const infrastructureItem: NavItem = {
	title: "Infrastructure",
	href: "/infra",
	icon: "ComputerIcon",
	subItems: [
		{ title: "Overview", href: "/infra", icon: "GridIcon", paletteTitle: "Infrastructure overview" },
		{
			title: "Hosts",
			href: "/infra/hosts",
			icon: "ServerIcon",
			surfaces: ["hosts", "containers"],
			views: [
				{
					title: "Containers",
					href: "/infra/containers",
					paletteTitle: "Containers",
					paletteIcon: "DockerIcon",
				},
			],
		},
		{
			title: "Kubernetes",
			href: KUBERNETES_ROOT,
			icon: "KubernetesIcon",
			surfaces: ["k8sPods", "k8sNodes", "k8sWorkloads"],
			views: KUBERNETES_VIEWS,
		},
		providerItem("cloudflare"),
		providerItem("planetscale", PROVIDERS.planetscale.accent),
		providerItem("railway"),
		providerItem("vercel"),
		providerItem("supabase"),
		providerItem("gcp"),
		providerItem("aws"),
	],
}

const costItem: NavItem = {
	title: "Cloud cost",
	href: "/cost",
	icon: "CircleDollarIcon",
	badge: "Beta",
	subItems: [
		// Not "Explorer": the palette finds the Explore pages by that word.
		{ title: "Spend", href: "/cost", icon: "ChartBarHorizontalIcon", paletteTitle: "Cloud cost" },
		{
			title: "Budgets",
			href: "/cost/budgets",
			icon: "GaugeIcon",
			paletteTitle: "Cloud cost budgets",
			badge: "New",
		},
	],
}

const servicesItem: NavItem = {
	title: "Services",
	href: "/services",
	icon: "ServerIcon",
	subItems: [
		{ title: "All services", href: "/services", icon: "UnorderedListIcon", paletteTitle: "Services" },
		{ title: "Map", href: "/service-map", icon: "NetworkNodesIcon", paletteTitle: "Service map" },
	],
}

/** Explore's signals and the product analytics page. */
const exploreItem: NavItem = {
	title: "Explore",
	href: "/traces",
	icon: "LayersIcon",
	subItems: [
		{ title: "Traces", href: "/traces", icon: "PulseIcon" },
		{ title: "Logs", href: "/logs", icon: "FileIcon" },
		{ title: "Metrics", href: "/metrics", icon: "ChartLineIcon" },
		{ title: "Replays", href: "/replays", icon: "PlayRotateClockwiseIcon" },
		{ title: "Product analytics", href: "/product-analytics", icon: "ChartBarTrendUpIcon", badge: "New" },
		{ title: "Agent sessions", href: "/agent-sessions", icon: "SquareSparkleIcon" },
		{ title: "MCP servers", href: "/mcp-servers", icon: "PlugIcon" },
	],
}

const alertsItem: NavItem = {
	title: "Alerts",
	href: "/alerts",
	icon: "BellIcon",
	alsoActive: ["/anomalies"],
	subItems: [
		{
			title: "Inbox",
			href: "/alerts",
			icon: "BellIcon",
			paletteTitle: "Alerts",
			alsoActive: ["/anomalies"],
			count: "alertsInbox",
		},
		{
			title: "Rules",
			href: "/alerts/rules",
			icon: "ChartLineIcon",
			paletteTitle: "Alert rules",
			alsoActive: ["/alerts/create", "/alerts/smart"],
			startsGroup: true,
		},
		{ title: "Uptime", href: "/alerts/uptime", icon: "GlobeIcon", paletteTitle: "Uptime monitors" },
		{ title: "SLOs", href: "/alerts/slos", icon: "GaugeIcon", badge: "New" },
		{ title: "Silences", href: "/alerts/silences", icon: "BellSlashIcon", startsGroup: true },
		{
			title: "Maintenance",
			href: "/alerts/maintenance",
			icon: "CalendarIcon",
			paletteTitle: "Maintenance windows",
		},
		{
			title: "On-call",
			href: "/alerts/on-call",
			icon: "UsersIcon",
			alsoActive: ["/alerts/schedules"],
			startsGroup: true,
			badge: "New",
		},
		{
			title: "Routing",
			href: "/alerts/routing",
			icon: "BranchForkIcon",
			paletteTitle: "Alert routing",
			alsoActive: ["/alerts/escalation-chains"],
			badge: "New",
		},
	],
}

const flowsSubItem: NavSubItem = {
	title: "Flows",
	href: "/alerts/flows",
	icon: "SitemapIcon",
	paletteTitle: "Alert flows",
	badge: "Beta",
}

const mapleAiAlertsView = {
	title: "Maple AI Alerts",
	href: "/alerts/smart",
	paletteTitle: "Maple AI Alerts",
	paletteIcon: "SquareSparkleIcon",
} as const

/** The Alerts row; `alertFlows` adds Flows after Rules, and `smartAlerts` wires Maple AI Alerts under Rules. */
const alertsItemFor = (flags: Pick<NavFlags, "alertFlows" | "smartAlerts">): NavItem => ({
	...alertsItem,
	subItems: Arr.flatMap(alertsItem.subItems ?? [], (sub) =>
		sub.href === "/alerts/rules"
			? [
					flags.smartAlerts === true ? { ...sub, views: [mapleAiAlertsView] } : sub,
					...(flags.alertFlows ? [flowsSubItem] : []),
				]
			: [sub],
	),
})

/** The analyst's Alerts: what is wrong now and how reliable things are, without the setup pages. */
const analystIncidentsItem: NavItem = {
	title: "Incidents",
	href: "/alerts",
	icon: "BellIcon",
	alsoActive: ["/anomalies"],
	subItems: [
		{
			title: "Inbox",
			href: "/alerts",
			icon: "BellIcon",
			paletteTitle: "Incidents",
			alsoActive: ["/anomalies"],
			count: "alertsInbox",
		},
		{ title: "Uptime", href: "/alerts/uptime", icon: "GlobeIcon", paletteTitle: "Uptime monitors" },
		{ title: "SLOs", href: "/alerts/slos", icon: "GaugeIcon" },
	],
}

/**
 * Who the sidebar is drawn for. An analyst follows the product without operating it, so they get
 * the pages that answer "is it working and how is it doing", not the ones for digging or setup.
 * A role limited to namespaces gets the telemetry pages its reads are kept to them on.
 */
export const NavAudience = Schema.Literals(["operator", "analyst", "scoped"])
export type NavAudience = typeof NavAudience.Type

/** What gates a nav row each. */
export type NavFlags = Readonly<{
	/** The reader may open the Security hub (`security:manage`). */
	security: boolean
	/** Multi-step alert flows: the Flows row under Alerts. */
	alertFlows: boolean
	/** The reader holds `telemetry:read`: wires Maple AI Alerts under Alerts → Rules. */
	smartAlerts?: boolean | undefined
	/** The org is in the `deployments` rollout and the reader holds `deployments:read`. */
	deployments?: boolean | undefined
	/** An open or just finished migration: its row under Overview says whose turn it is. */
	migration?: NavStatus | null | undefined
}>

const migrationItem = (status: NavStatus): NavItem => ({
	title: "Migration",
	href: "/migration",
	icon: "DownloadIcon",
	status,
})

const analystNavGroups = (): ReadonlyArray<NavGroup> => [
	{ id: "overview", items: [{ title: "Overview", href: "/", icon: "HouseIcon" }] },
	{
		id: "reliability",
		label: "Reliability",
		items: [
			analystIncidentsItem,
			{ title: "Errors", href: "/errors", icon: "CircleWarningIcon" },
			{ title: "Status pages", href: "/status-pages", icon: "WindowChartLineIcon", badge: "New" },
		],
	},
	{
		id: "product",
		label: "Product",
		items: [
			{ title: "Web analytics", href: "/analytics", icon: "ChartBarHorizontalIcon" },
			{ title: "Users", href: "/users", icon: "UsersIcon" },
			{ title: "Replays", href: "/replays", icon: "PlayRotateClockwiseIcon" },
			{ title: "Dashboards", href: "/dashboards", icon: "GridSquareCirclePlusIcon" },
			costItem,
		],
	},
]

// The pages a role limited to namespaces can read (`scopedRoleRedirect` sends the rest to Services).
// Not Metrics: the metric list reads a catalog that carries no namespace yet.
const scopedNavGroups = (): ReadonlyArray<NavGroup> => [
	{
		id: "monitor",
		label: "Monitor",
		items: [{ title: "Services", href: "/services", icon: "ServerIcon" }],
	},
	{
		id: "analyze",
		label: "Analyze",
		items: [
			{
				title: "Explore",
				href: "/traces",
				icon: "LayersIcon",
				subItems: [
					{ title: "Traces", href: "/traces", icon: "PulseIcon" },
					{ title: "Logs", href: "/logs", icon: "FileIcon" },
				],
			},
		],
	},
]

/** Review & CI's pages; Deployments only with the `deployments` rollout and `deployments:read`. */
const reviewItemFor = (flags: NavFlags): NavItem => ({
	title: "Review & CI",
	href: "/code-review",
	icon: "PullRequestIcon",
	alsoActive: flags.security ? [] : ["/security"],
	subItems: [
		{ title: "Analytics", href: "/code-review", icon: "ChartBarIcon", paletteTitle: "Review analytics" },
		{ title: "Pull requests", href: "/code-review/pull-requests", icon: "PullRequestIcon" },
		{
			title: "Issues",
			href: "/code-review/issues",
			icon: "CircleWarningIcon",
			paletteTitle: "Review issues",
		},
		{ title: "Team", href: "/code-review/team", icon: "UsersIcon", paletteTitle: "Review team" },
		{
			title: "CI",
			href: "/code-review/ci",
			icon: "PlayRotateClockwiseIcon",
			paletteTitle: "CI runs",
			startsGroup: true,
		},
		...(flags.deployments === true
			? [
					{
						title: "Deployments",
						href: "/code-review/deployments",
						icon: "RocketIcon",
						badge: "Beta",
					} as const,
				]
			: []),
		{
			title: "Settings",
			href: "/code-review/settings",
			icon: "GearIcon",
			paletteTitle: "Review settings",
			startsGroup: true,
		},
	],
})

const operatorNavGroups = (flags: NavFlags): ReadonlyArray<NavGroup> => [
	{
		id: "overview",
		items: [
			{ title: "Overview", href: "/", icon: "HouseIcon" },
			...Option.match(Option.fromNullishOr(flags.migration), {
				onNone: () => [],
				onSome: (status) => [migrationItem(status)],
			}),
		],
	},
	{
		id: "monitor",
		label: "Monitor",
		items: [servicesItem, infrastructureItem, costItem],
	},
	{
		id: "analyze",
		label: "Analyze",
		items: [
			exploreItem,
			{ title: "Web analytics", href: "/analytics", icon: "ChartBarHorizontalIcon" },
			{ title: "Users", href: "/users", icon: "UsersIcon" },
			{ title: "Dashboards", href: "/dashboards", icon: "GridSquareCirclePlusIcon" },
		],
	},
	{
		id: "triage",
		label: "Triage",
		items: [
			{ title: "Errors", href: "/errors", icon: "CircleWarningIcon" },
			alertsItemFor(flags),
			reviewItemFor(flags),
			...(flags.security
				? [{ title: "Security", href: "/security", icon: "ShieldCheckIcon", badge: "Beta" } as const]
				: []),
			{
				title: "Status pages",
				href: "/status-pages",
				icon: "WindowChartLineIcon",
				startsGroup: true,
				badge: "New",
			},
		],
	},
]

/**
 * `navGroups(flags, audience)`; `security` gates the Security row and `alertFlows` the Flows row,
 * an analyst gets {@link analystNavGroups} and a role limited to namespaces {@link scopedNavGroups}.
 */
export const navGroups = (flags: NavFlags, audience: NavAudience = "operator"): ReadonlyArray<NavGroup> =>
	audience === "operator"
		? operatorNavGroups(flags)
		: audience === "analyst"
			? analystNavGroups()
			: scopedNavGroups()

/** Segment-aware prefix match: `/services` must not claim `/service-map`. */
export const isPathActive = (currentPath: string, href: string): boolean =>
	href === "/"
		? currentPath === "/" || currentPath === ""
		: currentPath === href || Str.startsWith(`${href}/`)(currentPath)

export const matchSubItem = (currentPath: string, sub: NavSubItem): string | undefined =>
	Arr.reduce<string, string | undefined>(
		Arr.filter(
			[sub.href, ...Arr.map(sub.views ?? [], (view) => view.href), ...(sub.alsoActive ?? [])],
			(href) => isPathActive(currentPath, href),
		),
		undefined,
		(best, href) => (best === undefined || href.length > best.length ? href : best),
	)

export const isNavItemActive = (currentPath: string, item: NavItem): boolean =>
	isPathActive(currentPath, item.href) ||
	Arr.some(item.alsoActive ?? [], (href) => isPathActive(currentPath, href)) ||
	Arr.some(item.subItems ?? [], (sub) => matchSubItem(currentPath, sub) !== undefined)

/** The Alerts row is open here, so its Inbox count is shown (and worth reading). */
export const isAlertsOpenAt = (currentPath: string): boolean => isNavItemActive(currentPath, alertsItem)

export interface NavPreview {
	readonly glyphs: ReadonlyArray<NavSubItem>
	/** Marks past the cap, drawn as `+N`. */
	readonly overflow: number
}

/**
 * Brand marks of a closed section: what the org reports (every mark when nothing does), deduplicated,
 * the section's own page left out, capped at `NAV_PREVIEW_MAX_GLYPHS` with the rest as a count.
 */
export const navPreview = (item: NavItem, shown: ReadonlyArray<NavSubItem>): NavPreview | undefined => {
	const subItems = item.subItems
	if (subItems === undefined || !Arr.some(subItems, (sub) => sub.iconColor !== undefined)) return undefined
	const marked = (list: ReadonlyArray<NavSubItem>) =>
		Arr.filter(list, (sub) => sub.href !== item.href && sub.icon !== undefined)
	const reporting = marked(shown)
	const candidates = reporting.length > 0 ? reporting : marked(subItems)
	const unique = Arr.dedupeWith(candidates, (a, b) => a.icon === b.icon)
	if (unique.length <= NAV_PREVIEW_MAX_GLYPHS) return { glyphs: unique, overflow: 0 }
	const glyphs = unique.slice(0, Num.decrement(NAV_PREVIEW_MAX_GLYPHS))
	return { glyphs, overflow: Num.subtract(unique.length, glyphs.length) }
}

/** What the org reports shows; the rest only in the collapsed rail's menu. `null`: everything shows. */
export const partitionSubItems = (
	subItems: ReadonlyArray<NavSubItem>,
	present: ReadonlySet<NavSurface> | null,
	currentPath: string,
): { readonly shown: ReadonlyArray<NavSubItem>; readonly hidden: ReadonlyArray<NavSubItem> } => {
	if (present === null) return { shown: subItems, hidden: [] }
	const keep = (sub: NavSubItem) =>
		sub.surfaces === undefined ||
		Arr.some(sub.surfaces, (surface) => present.has(surface)) ||
		matchSubItem(currentPath, sub) !== undefined
	return { shown: Arr.filter(subItems, keep), hidden: Arr.filter(subItems, (sub) => !keep(sub)) }
}

/** A sidebar group heading's classes. */
export const GROUP_LABEL = "h-6 text-muted-foreground"
