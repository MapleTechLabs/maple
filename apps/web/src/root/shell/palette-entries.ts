import type { ChatConnectorManifest } from "@maple/chat-platform/manifests"
import { formatDuration } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { isClerkAuthEnabled } from "../../platform/auth-mode"
import type { LastApiTrace } from "../../platform/last-api-trace"
import { WEB_SERVICE_NAME } from "../../platform/service-identity"
import { Array as Arr, Option, Record as Rec, Schema, String as Str } from "effect"
import { DashboardId } from "@maple/domain/http"
import { CATALOG } from "../../pages/integrations/model/catalog"
import { type SettingsTab, visibleSections } from "../../pages/settings/page/nav"
import { AppRoute, hrefOf } from "../../route"
import type { IconName } from "@maple/views/kit/icon.helpers"
import type { PaletteResource } from "../../queries/palette"
import type { PinnedDashboardRow } from "./dashboards-shape"
import type { Theme } from "./storage"
import { APP } from "@/app"
import type { NavAudience, NavGroup } from "./nav"

// The palette's entries.

export const GROUP_ORDER = [
	"Navigation",
	"Services",
	"Dashboards",
	"Alerts",
	"Status pages",
	"Integrations",
	"Actions",
] as const
export type Group = (typeof GROUP_ORDER)[number]

export const PaletteAction = Schema.Literals(["ToggleTheme", "ShowShortcuts"])
export type PaletteAction = typeof PaletteAction.Type

export type Glyph =
	| Readonly<{ _tag: "Icon"; name: IconName }>
	| Readonly<{ _tag: "Manifest"; icon: ChatConnectorManifest["icon"] }>
	| Readonly<{ _tag: "Service"; serviceName: string }>

export type Target =
	| Readonly<{ _tag: "Href"; href: string }>
	| Readonly<{ _tag: "Action"; action: PaletteAction }>

export type PaletteEntryMeta = Readonly<{
	path: string
	duration: string
	status: number | null
}>

export type PaletteEntry = Readonly<{
	id: string
	title: string
	group: Group
	keywords: string
	glyph: Glyph
	target: Target
	meta?: PaletteEntryMeta
	shortcut?: string
	/** False keeps the row out of browse mode: a settings page, an alert rule, a provider that is not new. */
	isAdvertised?: boolean
	/** Left out for an analyst and a role limited to namespaces, whose app has no such page. */
	isOperatorOnly?: boolean
	/** The flagged nav row it opens (such as Status pages): listed only while the org's flag shows that row. */
	flaggedBy?: string
}>

/** What the entries are built from: the palette's own services read and the shell's state. */
export type EntryInputs = Readonly<{
	serviceNames: ReadonlyArray<string>
	/** The org's alert rules, monitors, SLOs and status pages, once read. */
	resources?: ReadonlyArray<PaletteResource> | undefined
	dashboards: ReadonlyArray<PinnedDashboardRow>
	favorites: ReadonlyArray<string>
	theme: Theme
	lastApiTrace?: LastApiTrace | null | undefined
}>

/** What fuse indexes (`FUSE_OPTIONS.keys`), sent to the search Command. */
export const SearchEntry = Schema.Struct({ id: Schema.String, title: Schema.String, keywords: Schema.String })
export type SearchEntry = typeof SearchEntry.Type

/** Nav rows an org rollout flag can hide; the shell passes the ones it shows. */
export const FLAGGED_HREFS: ReadonlySet<string> = new Set([
	"/alerts/flows",
	"/alerts/smart",
	"/code-review/deployments",
	"/product-analytics",
	"/security",
	"/status-pages",
	"/users",
])

const icon = (name: IconName): Glyph => ({ _tag: "Icon", name })
const href = (url: string): Target => ({ _tag: "Href", href: url })

const EVERY_FLAG = { security: true, alertFlows: true, smartAlerts: true, onCall: true, deployments: true }

/** A page's palette row under each title the nav gives it: the section, its children, their views. */
const navRowsOf = (groups: ReadonlyArray<NavGroup>) =>
	Arr.flatMap(groups, (group) =>
		Arr.flatMap(group.items, (item) => [
			{
				id: `nav:${item.title}`,
				title: item.title,
				href: item.href,
				icon: item.icon,
			},
			...Arr.flatMap(item.subItems ?? [], (sub) => [
				{
					id: `nav:${item.title}:${sub.title}`,
					title: sub.paletteTitle ?? sub.title,
					href: sub.href,
					icon: sub.icon ?? item.icon,
				},
				...Arr.map(sub.views ?? [], (view) => ({
					id: `nav:${item.title}:${sub.title}:${view.title}`,
					title: view.paletteTitle ?? `${sub.title} ${view.title}`,
					href: view.href,
					icon: view.paletteIcon ?? sub.icon ?? item.icon,
				})),
			]),
		]),
	)

/** What a narrower audience's sidebar calls each of its pages (an analyst's `/alerts` is "Incidents"), plus their account. */
const titlesFor = (audience: Exclude<NavAudience, "operator">): ReadonlyMap<string, string> =>
	new Map([
		...Arr.map(navRowsOf(APP.nav(EVERY_FLAG, audience)), (row) => [row.href, row.title] as const),
		["/account", "Account"] as const,
	])

const AUDIENCE_TITLES = {
	analyst: titlesFor("analyst"),
	scoped: titlesFor("scoped"),
} as const satisfies Record<Exclude<NavAudience, "operator">, ReadonlyMap<string, string>>

/**
 * The entries as the viewer's palette lists them. An analyst gets their own pages under their
 * sidebar's names, dashboards and the app actions; a role limited to namespaces its own pages and
 * the actions, no dashboards. The ids stay, so a pick resolves either way.
 */
export const entriesFor = (
	entries: ReadonlyArray<PaletteEntry>,
	audience: NavAudience,
): ReadonlyArray<PaletteEntry> =>
	audience === "operator"
		? entries
		: Arr.flatMap(entries, (entry): ReadonlyArray<PaletteEntry> => {
				if (entry.isOperatorOnly === true) return []
				if (entry.group === "Actions") return [entry]
				if (entry.group === "Dashboards") return audience === "analyst" ? [entry] : []
				if (entry.group !== "Navigation" || entry.target._tag !== "Href") return []
				const title = AUDIENCE_TITLES[audience].get(entry.target.href)
				return title === undefined
					? []
					: [{ ...entry, title, keywords: `${entry.keywords} ${title}` }]
			})

/** Other words people search a page by, beside its titles. */
const PAGE_KEYWORDS: ReadonlyMap<string, string> = new Map([["/alerts/uptime", "uptime checks monitors"]])

/** Every section, its children and their views, deduplicated by title and href. */
const navigationEntries = (): ReadonlyArray<PaletteEntry> => {
	const rows = navRowsOf(APP.nav(EVERY_FLAG, "operator"))
	// One row per page, titled by its most specific row ("Traces", not its "Explore" parent);
	// every title that opens the same page stays searchable as a keyword.
	const unique = Arr.reverse(Arr.dedupeWith(Arr.reverse(rows), (a, b) => a.href === b.href))
	const titlesByHref = (target: string) =>
		Arr.map(
			Arr.filter(rows, (row) => row.href === target),
			(row) => row.title,
		)
	return Arr.map(unique, (row) => {
		const entry: PaletteEntry = {
			id: row.id,
			title: row.title,
			group: "Navigation",
			keywords: Arr.join(
				["go to", ...titlesByHref(row.href), ...Arr.fromNullishOr(PAGE_KEYWORDS.get(row.href))],
				" ",
			),
			glyph: icon(row.icon),
			target: href(row.href),
		}
		// A flagged page is behind its own flag.
		return FLAGGED_HREFS.has(row.href) ? { ...entry, flaggedBy: row.href } : entry
	})
}

/** Pages the sidebar has no row for. */
const unlistedEntries: ReadonlyArray<PaletteEntry> = [
	{
		id: "nav:/investigations",
		title: "Investigations",
		group: "Navigation",
		keywords: "go to investigations maple ai root cause diagnosis ask",
		glyph: icon("PulseIcon"),
		target: href("/investigations"),
	},
]

const footerEntries: ReadonlyArray<PaletteEntry> = [
	{
		id: "nav:/sources",
		title: "Sources",
		group: "Navigation",
		keywords: "go to sources connect sdk collector ingest tokens",
		glyph: icon("ConnectionIcon"),
		target: href("/sources"),
	},
	{
		id: "nav:/integrations",
		title: "Integrations",
		group: "Navigation",
		keywords: "go to integrations connect providers sources add",
		glyph: icon("GridIcon"),
		target: href("/integrations"),
	},
	{
		id: "nav:/settings",
		title: "Settings",
		group: "Navigation",
		keywords: "go to settings preferences",
		glyph: icon("GearIcon"),
		target: href("/settings"),
	},
	// `/account` redirects away in self-hosted mode, where there is no user record to manage.
	...(isClerkAuthEnabled
		? [
				{
					id: "nav:/account",
					title: "Account",
					group: "Navigation" as const,
					keywords:
						"account profile picture name password two-factor 2fa mfa passkey email security sessions devices",
					glyph: icon("UserIcon"),
					target: href("/account"),
				},
			]
		: []),
]

/** What a settings page holds beyond its name. */
const SETTINGS_KEYWORDS = {
	general: "organization name",
	members: "invite team users",
	billing: "plan invoice subscription",
	keys: "api keys tokens",
	ingestion: "ingest keys endpoint attribute mappings rules",
	automation: "error notifications grouping escalation",
} as const satisfies { readonly [Tab in SettingsTab]?: string }

const settingsKeywords = (tab: SettingsTab): string =>
	Option.getOrElse(Rec.get<string, string>(SETTINGS_KEYWORDS, tab), () => "")

/** The settings pages every member's rail shows: the palette reads no grants or flags to confirm the others. */
const settingsEntries: ReadonlyArray<PaletteEntry> = Arr.flatMap(
	visibleSections({
		isClerk: isClerkAuthEnabled,
		grants: [],
		canAccessDataPlatform: false,
		hasDataSources: false,
	}),
	(section) =>
		Arr.flatMap(section.items, (row) =>
			row.kind === "link"
				? []
				: [
						{
							id: `settings:${row.id}`,
							title: `${row.label} settings`,
							group: "Navigation" as const,
							keywords: `go to settings ${settingsKeywords(row.id)}`,
							glyph: icon(row.icon),
							target: href(
								row.id === "mcp"
									? hrefOf(AppRoute.Mcp())
									: hrefOf(AppRoute.Settings({ search: { tab: row.id } })),
							),
							isAdvertised: false,
						},
					],
		),
)

/** `entry.monoIcon ?? entry.icon`: the chat marks and Google Cloud have a single-colour variant. */
const integrationGlyph = (entry: (typeof CATALOG)[number]): Glyph =>
	entry.icon._tag === "Manifest"
		? entry.icon
		: entry.id === "gcp"
			? icon("GoogleCloudMonoIcon")
			: icon(entry.icon.name)

// Every provider is typeable as "Connect <name>", so trying "railway" finds it from anywhere.
const integrationEntries = (): ReadonlyArray<PaletteEntry> =>
	Arr.map(CATALOG, (entry) => ({
		id: `integration:${entry.id}`,
		title: `Connect ${entry.name}`,
		group: "Integrations",
		keywords: `integration connect add source ${entry.name} ${entry.category}`,
		glyph: integrationGlyph(entry),
		target: href(hrefOf(AppRoute.Integrations({ search: { integration: entry.id } }))),
		isAdvertised: entry.isNew ?? false,
	}))

const decodeDashboardId = Schema.decodeUnknownOption(DashboardId)

/** Favourites first, each half newest first. */
const dashboardEntries = (inputs: EntryInputs): ReadonlyArray<PaletteEntry> => {
	const favorites = Arr.filter(inputs.dashboards, (row) => inputs.favorites.includes(row.id))
	const others = Arr.filter(inputs.dashboards, (row) => !inputs.favorites.includes(row.id))
	return Arr.flatMap([...favorites, ...others], (row) =>
		Option.match(decodeDashboardId(row.id), {
			onNone: () => [],
			onSome: (dashboardId): ReadonlyArray<PaletteEntry> => [
				{
					id: `dashboard:${row.id}`,
					title: row.name,
					group: "Dashboards",
					keywords: "dashboard",
					glyph: icon("GridSquareCirclePlusIcon"),
					target: href(hrefOf(AppRoute.Dashboard({ dashboardId, search: {} }))),
				},
			],
		}),
	)
}

const RESOURCE_ROWS = {
	rule: { group: "Alerts", keywords: "alert rule", icon: "ChartLineIcon" },
	monitor: { group: "Alerts", keywords: "uptime monitor check", icon: "GlobeIcon" },
	slo: { group: "Alerts", keywords: "slo objective error budget", icon: "GaugeIcon" },
	"status-page": { group: "Status pages", keywords: "status page", icon: "WindowChartLineIcon" },
} as const satisfies Record<
	PaletteResource["kind"],
	Readonly<{ group: Group; keywords: string; icon: IconName }>
>

/** Each named alert object and status page, under its own page's icon. */
const resourceEntries = (resources: ReadonlyArray<PaletteResource>): ReadonlyArray<PaletteEntry> =>
	Arr.map(resources, ({ kind, id, title, href: url }) => {
		const row = RESOURCE_ROWS[kind]
		return {
			id: `${kind}:${id}`,
			title,
			group: row.group,
			keywords: row.keywords,
			glyph: icon(row.icon),
			target: href(url),
			isAdvertised: false,
			...(kind === "status-page" && { flaggedBy: "/status-pages" }),
		}
	})

/**
 * Services emitting Maple's own API/web telemetry. Only an org whose trace warehouse ingests these
 * (Maple's internal dogfood org, or a self-hosted org ingesting its own telemetry) can resolve
 * `/traces/:traceId` for a dashboard API call; customer orgs would only hit "Trace not found".
 */
const SELF_TRACE_SERVICES: ReadonlySet<string> = new Set([WEB_SERVICE_NAME, "maple-api", "maple-web-worker"])

const canInspectSelfTraces = (serviceNames: ReadonlyArray<string>): boolean =>
	Arr.some(serviceNames, (name) => SELF_TRACE_SERVICES.has(name))

const createEntry = (title: string, url: string, keywords: string): PaletteEntry => ({
	id: `action:new:${url}`,
	title,
	group: "Actions",
	keywords: `create add ${keywords}`,
	glyph: icon("PlusIcon"),
	target: href(url),
	isAdvertised: false,
	isOperatorOnly: true,
})

/** The create forms with a page of their own. A role that may not save is told so by the page. */
const createEntries: ReadonlyArray<PaletteEntry> = [
	createEntry("New alert rule", hrefOf(AppRoute.AlertsCreate({ search: {} })), "threshold"),
	createEntry(
		"New uptime monitor",
		hrefOf(AppRoute.AlertsUptimeNew({ search: {} })),
		"check cron heartbeat ping",
	),
	createEntry("New SLO", hrefOf(AppRoute.AlertsSloNew({ search: {} })), "objective error budget"),
	{
		...createEntry("New status page", hrefOf(AppRoute.StatusPageNew({ search: {} })), "public"),
		flaggedBy: "/status-pages",
	},
]

const actionEntries = (
	theme: Theme,
	serviceNames: ReadonlyArray<string>,
	lastApiTrace?: LastApiTrace | null,
): ReadonlyArray<PaletteEntry> => {
	const isDark = theme === "dark"
	const traceRoute =
		lastApiTrace == null || !canInspectSelfTraces(serviceNames)
			? null
			: AppRoute.Trace({ traceId: lastApiTrace.traceId, search: {} })
	return [
		...(lastApiTrace == null || traceRoute === null || Option.isSome(APP.redirect(traceRoute))
			? []
			: [
					{
						id: "action:inspect-last-api-trace",
						title: "Inspect trace for last API request",
						group: "Actions" as const,
						keywords: `inspect trace last api request slow latency debug dogfood ${lastApiTrace.method} ${lastApiTrace.path} ${shortId(lastApiTrace.traceId, "trace")} ${lastApiTrace.traceId}`,
						glyph: icon("PulseIcon"),
						target: href(hrefOf(traceRoute)),
						meta: {
							path: lastApiTrace.path,
							duration: formatDuration(lastApiTrace.durationMs),
							status: lastApiTrace.status,
						},
					},
				]),
		{
			id: "action:toggle-theme",
			title: isDark ? "Switch to light mode" : "Switch to dark mode",
			group: "Actions",
			keywords: "theme dark light mode toggle appearance",
			glyph: icon(isDark ? "SunIcon" : "MoonIcon"),
			target: { _tag: "Action", action: "ToggleTheme" },
			shortcut: "T",
		},
		{
			id: "action:keyboard-shortcuts",
			title: "Keyboard shortcuts",
			group: "Actions",
			keywords: "help hotkeys keys bindings",
			glyph: icon("KeyboardIcon"),
			target: { _tag: "Action", action: "ShowShortcuts" },
			shortcut: "?",
		},
	]
}

const TRACE_ID = /^[0-9a-f]{32}$/u

/** The trace a pasted trace ID names, whatever its case and the space around it. */
export const traceEntryFor = (query: string): Option.Option<PaletteEntry> => {
	const traceId = Str.toLowerCase(Str.trim(query))
	const route = AppRoute.Trace({ traceId, search: {} })
	return TRACE_ID.test(traceId) && Option.isNone(APP.redirect(route))
		? Option.some({
				id: "action:open-trace",
				title: `Open trace ${shortId(traceId, "trace")}`,
				group: "Actions",
				keywords: traceId,
				glyph: icon("PulseIcon"),
				target: href(hrefOf(route)),
			})
		: Option.none()
}

export const MAX_RESULTS = 12

/** Every entry fuse searches, flagged rows included (the view drops those the org lacks). */
export const paletteEntries = (inputs: EntryInputs): ReadonlyArray<PaletteEntry> => [
	...navigationEntries(),
	...unlistedEntries,
	...footerEntries,
	...settingsEntries,
	...Arr.map(inputs.serviceNames, (name): PaletteEntry => ({
		id: `service:${name}`,
		title: name,
		group: "Services",
		keywords: `service ${name}`,
		glyph: { _tag: "Service", serviceName: name },
		target: href(hrefOf(AppRoute.Service({ serviceName: name, search: {} }))),
	})),
	...dashboardEntries(inputs),
	...resourceEntries(inputs.resources ?? []),
	...integrationEntries(),
	...createEntries,
	...actionEntries(inputs.theme, inputs.serviceNames, inputs.lastApiTrace),
]

export const searchEntriesOf = (entries: ReadonlyArray<PaletteEntry>): ReadonlyArray<SearchEntry> =>
	Arr.map(entries, ({ id, title, keywords }) => ({ id, title, keywords }))

/** Browse mode: five services, and only the new providers; the rest stay a search away. */
export const browseEntries = (entries: ReadonlyArray<PaletteEntry>): ReadonlyArray<PaletteEntry> => {
	const services = Arr.filter(entries, (entry) => entry.group === "Services").slice(0, 5)
	return Arr.filter(entries, (entry) =>
		entry.group === "Services" ? services.includes(entry) : entry.isAdvertised !== false,
	)
}

/** `groupEntries`: the groups in `GROUP_ORDER`, each keeping its entries' order. */
export const groupEntries = (
	entries: ReadonlyArray<PaletteEntry>,
): ReadonlyArray<Readonly<{ group: Group; entries: ReadonlyArray<PaletteEntry> }>> =>
	Arr.filter(
		Arr.map(GROUP_ORDER, (group) => ({
			group,
			entries: Arr.filter(entries, (entry) => entry.group === group),
		})),
		(section) => section.entries.length > 0,
	)
