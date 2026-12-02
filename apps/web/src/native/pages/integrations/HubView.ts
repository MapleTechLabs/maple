// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The integrations hub's body: what is connected (filtered), then a shelf per category to add more. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { CardButton } from "@maple/views/kit/CardButton"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { FilterChip } from "@maple/views/kit/FilterChip"
import { Icon } from "@maple/views/kit/Icon"
import { PageDescription, PageTitle } from "@maple/views/kit/PageLayout"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr } from "effect"
import { CAPABILITY_LABEL, type CatalogEntry, type HubFilter } from "../../../page/integrations/catalog"
import { type AvailableOverview, HEALTH_TONE, lastSyncText } from "../../../page/integrations/derive"
import {
	activeFilter,
	type ConnectedRow,
	filterCounts,
	type HubState,
	hubRowsOf,
	matchesFilter,
	offeredFilters,
} from "../../../page/integrations/hub-rows"
import type { Statuses } from "../../../page/integrations/model"
import { statusNamesOf } from "../../../page/integrations/update-status"
import { DATA_SOURCE_KIND_ENTRY, type DataSourceKindEntry } from "../../../page/kit/providers"
import { AppRoute, hrefOf } from "../../../route"
import { IntegrationIconPlate } from "../../kit/IntegrationEmpty"
import { EntryPlate } from "../../kit/IntegrationEntry"
import { IntegrationsHubMessage as Msg } from "./hub-messages"

type H = Html.H<Msg>

/** "N connected", once every status answered and something is. */
export const IntegrationsSummary = (h: H, state: HubState) => {
	const rows = hubRowsOf(state)
	const connected = Arr.filter(rows.connected, (row) => row.overview.kind === "connected").length
	if (rows.loading > 0 || connected === 0) return undefined
	return Badge(h, { variant: "meta", pill: true, weight: "normal", className: "gap-1.5 px-2.5" }).children(
		StatusDot(h, { tone: "ok" }),
		`${connected} connected`,
	)
}

const kindPlate = (
	h: H,
	entry: DataSourceKindEntry,
	options: Readonly<{ size: number; plateClassName: string }>,
) => IntegrationIconPlate(h, { icon: entry.icon, accent: entry.accent }, options)

const rowMessage = (row: ConnectedRow): Msg =>
	row._tag === "DataSource"
		? Msg.ClickedDataSource({ source: row.source.id, connect: null })
		: row.sourcesQuery !== null
			? Msg.ClickedConnectedSources({ query: row.sourcesQuery })
			: Msg.ClickedIntegration({ integration: row.entry.id })

const rowStatus = (h: H, row: ConnectedRow) => {
	const overview = row.overview
	const connected = overview.kind === "connected" ? overview : null
	// A failed read says so once above the list; the row keeps a muted "Unknown".
	return connected === null && overview.kind === "unavailable" && overview.reason === "failed"
		? [
				StatusDot(h, { tone: "neutral" }),
				Typography(h, { size: "xs", tone: "muted" }).children("Unknown"),
			]
		: [
				StatusDot(h, { tone: connected !== null ? HEALTH_TONE[connected.health] : "neutral" }),
				Typography(h, { size: "xs", truncate: true }).children(
					connected?.stateLabel ?? "Not configured",
				),
			]
}

const ConnectedRowView = (h: H, row: ConnectedRow, nowMs: number) => {
	const overview = row.overview
	const plateOptions = { plateClassName: "size-8 rounded-lg", size: 18 }
	const plate =
		row._tag === "Integration"
			? EntryPlate(h, row.entry, plateOptions)
			: kindPlate(h, DATA_SOURCE_KIND_ENTRY[row.source.kind], plateOptions)
	const name = row._tag === "Integration" ? row.entry.name : row.source.name
	const connected = overview.kind === "connected" ? overview : null
	return Pressable(h, {
		className:
			"group flex w-full items-center gap-4 px-4 py-3 text-left outline-none hover:bg-surface-sunken active:bg-surface-sunken focus-visible:bg-surface-sunken focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
	})
		.on("click", rowMessage(row))
		.children(
			plate,
			VStack(h, {
				gap: "0.5",
				shrink: true,
				grow: true,
				as: "span",
				className: "sm:w-44 sm:flex-none 2xl:w-52",
			}).children(
				Typography(h, { size: "sm", weight: "medium", truncate: true }).children(name),
				connected?.context
					? Typography(h, { size: "xs", tone: "muted", truncate: true }).children(connected.context)
					: undefined,
			),
			// With no stat beside it the status takes the free width, so long labels read in full.
			h.span
				.class(
					cn(
						hstackClass({ gap: "2" }),
						connected?.stat ? "w-36 shrink-0" : "min-w-36 flex-1 justify-end",
					),
				)
				.children(rowStatus(h, row)),
			connected?.stat
				? h.span
						.class("hidden min-w-0 flex-1 truncate text-sm text-foreground-soft md:block")
						.children(connected.stat)
				: undefined,
			HStack(h, { gap: "3", align: "center", as: "span", className: "ml-auto shrink-0" }).children(
				connected !== null && connected.lastSync !== null
					? h.span
							.class("hidden w-28 text-right text-xs text-muted-foreground 2xl:block")
							.children(lastSyncText(connected.lastSync, nowMs))
					: undefined,
				connected?.issue
					? Badge(h, {
							variant:
								connected.health === "pending" ? "outline" : HEALTH_TONE[connected.health],
							size: "sm",
							className: "hidden sm:inline-flex",
						}).children(connected.issue)
					: undefined,
				Badge(h, { variant: "meta", size: "sm", className: "hidden sm:inline-flex" }).children(
					CAPABILITY_LABEL[row.capability].chip,
				),
				Icon(h, "ChevronRightIcon", {
					size: 14,
					className: "text-foreground-subtle group-hover:text-foreground",
				}),
			),
		)
}

export const NewBadge = (h: H) => Badge(h, { variant: "info", size: "sm" }).children("New")

const AvailableCard = (
	h: H,
	options: Readonly<{
		plate: View.Content<Msg>
		name: string
		description: string
		isNew: boolean
		cta: AvailableOverview["cta"]
		onClick: Msg
	}>,
) =>
	CardButton(h, { className: "flex items-center gap-4 p-4" })
		.on("click", options.onClick)
		.children(
			options.plate,
			VStack(h, { gap: "0.5", shrink: true, grow: true, as: "span" }).children(
				HStack(h, { gap: "2", shrink: true, as: "span" }).children(
					Typography(h, { size: "sm", weight: "medium", truncate: true }).children(options.name),
					options.isNew ? NewBadge(h) : undefined,
				),
				h.span
					.class("line-clamp-2 font-prose text-xs text-muted-foreground")
					.children(options.description),
			),
			h.span
				.class(
					cn(
						"shrink-0 rounded-md border border-input px-3 py-1.5 text-xs font-medium group-hover:border-border-strong",
						options.cta === "Connect" ? "text-primary" : "text-foreground",
					),
				)
				.children(options.cta, " →"),
		)

const EntryCard = (h: H, entry: CatalogEntry, cta: AvailableOverview["cta"]) =>
	AvailableCard(h, {
		plate: EntryPlate(h, entry, { plateClassName: "size-9 rounded-lg", size: 20 }),
		name: entry.name,
		description: entry.description,
		isNew: entry.isNew === true,
		cta,
		onClick: Msg.ClickedIntegration({ integration: entry.id }),
	})

const KindCard = (h: H, entry: DataSourceKindEntry) =>
	AvailableCard(h, {
		plate: kindPlate(h, entry, { plateClassName: "size-9 rounded-lg", size: 20 }),
		name: entry.name,
		description: entry.description,
		isNew: true,
		cta: "Connect",
		onClick: Msg.ClickedDataSource({ source: null, connect: entry.kind }),
	})

const SkeletonRow = (h: H) =>
	HStack(h, { gap: "4", align: "center", className: "w-full px-4 py-3" }).children(
		Skeleton(h, { className: "size-8 shrink-0 rounded-lg" }),
		VStack(h, { gap: "1.5", as: "span", className: "w-52 shrink-0" }).children(
			Skeleton(h, { className: "h-3.5 w-24" }),
			Skeleton(h, { className: "h-3 w-32" }),
		),
		Skeleton(h, { className: "h-3 w-20" }),
	)

/** The status reads that failed (a failed refresh over shown data included). */
export const failedStatusNames = (state: HubState): ReadonlyArray<keyof Statuses> =>
	Arr.filter(statusNamesOf(state), (name) => {
		const tag = state.statuses[name].data._tag
		return tag === "Failure" || tag === "Stale"
	})

/** The first failed status read, for the one error line above the connected list. */
const firstStatusFailure = (state: HubState): LoadFailure | null =>
	Arr.reduce<keyof Statuses, LoadFailure | null>(statusNamesOf(state), null, (found, name) => {
		const { data } = state.statuses[name]
		return found ?? (data._tag === "Failure" || data._tag === "Stale" ? data.error : null)
	})

/** The hub's title and its one-line description, tight under the `<h1>` like every page header. */
export const HubTitle = (h: H) =>
	VStack(h, { gap: "1" }).children(
		PageTitle(h, { leading: "row" }).children("Integrations"),
		PageDescription(h, "text-sm").children(
			"Systems Maple collects telemetry from, queries in place, and sends alerts to. Volume and caps per source are under ",
			h.a
				.attrs({
					href: hrefOf(AppRoute.Sources({ search: {} })),
					class: typographyClass({ tone: "foreground", className: "underline underline-offset-2" }),
				})
				.children("Sources"),
			".",
		),
	)

const FILTER_LABEL = {
	all: "All",
	telemetry: CAPABILITY_LABEL.telemetry.filter,
	query: CAPABILITY_LABEL.query.filter,
	alerts: CAPABILITY_LABEL.alerts.filter,
	analytics: CAPABILITY_LABEL.analytics.filter,
	security: CAPABILITY_LABEL.security.filter,
	attention: "Needs attention",
} as const satisfies Record<HubFilter, string>

/** All, one chip per capability, and "Needs attention" while something does. */
const FilterBar = (h: H, state: HubState, filter: HubFilter, rows: ReadonlyArray<ConnectedRow>) => {
	const counts = filterCounts(rows)
	const active = activeFilter({ hasDataSources: state.hasDataSources, filter }, rows)
	return HStack(h, { gap: "1.5", wrap: true })
		.attrs({ role: "group", "aria-label": "Filter integrations" })
		.children(
			Arr.map(offeredFilters({ hasDataSources: state.hasDataSources, filter }, rows), (chip) =>
				FilterChip(
					h,
					{
						isPressed: active === chip,
						onClick: Msg.SelectedFilter({ filter: active === chip ? "all" : chip }),
						size: "xs",
						count: String(counts[chip]),
						tone: chip === "attention" ? HEALTH_TONE.attention : "neutral",
						hasDot: chip === "attention",
					},
					[FILTER_LABEL[chip]],
				).key(chip),
			),
		)
}

/** The connected list under its filters, then a shelf per category of what can still be added. */
export const IntegrationCatalog = (h: H, state: HubState, filter: HubFilter) => {
	const { connected, loading, shelves, isDataSourcesFailed } = hubRowsOf(state)
	const active = activeFilter({ hasDataSources: state.hasDataSources, filter }, connected)
	const shown = Arr.filter(connected, (row) => matchesFilter(active, row))
	const shownShelves = Arr.filter(shelves, (shelf) => active === "all" || active === shelf.capability)
	const hasFailedRow = Arr.some(
		connected,
		(row) => row.overview.kind === "unavailable" && row.overview.reason === "failed",
	)
	const statusFailure = hasFailedRow || isDataSourcesFailed ? firstStatusFailure(state) : null
	return VStack(h, {
		gap: "6",
		className:
			"animate-in fade-in slide-in-from-bottom-1 [animation-duration:300ms] motion-reduce:animate-none",
	}).children(
		connected.length > 0 || loading > 0 || statusFailure !== null
			? VStack(h, { gap: "3", as: "section" }).children(
					connected.length > 0 ? FilterBar(h, state, filter, connected) : undefined,
					// Unknown status must not read as healthy, so the header goes neutral.
					HStack(h, { gap: "3", justify: "between" }).children(
						Eyebrow(h, { variant: "label" }, [
							statusFailure === null ? "Connected" : "Integrations",
						]),
						statusFailure === null
							? undefined
							: HStack(h, { gap: "2" }).children(
									ErrorState(h, {
										failure: statusFailure,
										title: "Couldn't check integration status",
										variant: "quiet",
										hidesRetryButton: true,
										onRetry: Msg.ClickedRetryFailedStatuses(),
									}),
									Button(h, { variant: "outline", size: "xs" }, ["Try again"]).on(
										"click",
										Msg.ClickedRetryFailedStatuses(),
									),
								),
					),
					shown.length === 0 && loading === 0
						? Typography(h, { size: "sm", tone: "muted" }).children(
								active === "attention"
									? "Nothing needs attention."
									: "Nothing connected here yet.",
							)
						: Panel(h, { edge: "subtle", divided: true }).children(
								...Arr.map(shown, (row) =>
									ConnectedRowView(h, row, state.nowMs).key(
										row._tag === "Integration" ? row.entry.id : row.source.id,
									),
								),
								// `makeBy` makes at least one, so no reads in flight must draw none.
								...(loading > 0
									? Arr.makeBy(loading, (index) => SkeletonRow(h).key(`loading-${index}`))
									: []),
							),
				)
			: undefined,
		...Arr.map(shownShelves, (shelf) =>
			VStack(h, { gap: "2", as: "section" })
				.key(shelf.label)
				.children(
					Eyebrow(h, { variant: "label" }, [shelf.label]),
					h.div
						.class("grid grid-cols-1 gap-3 lg:grid-cols-2")
						.children(
							shelf._tag === "DataSources"
								? Arr.map(shelf.kinds, (kind) => KindCard(h, kind).key(kind.kind))
								: Arr.map(shelf.entries, ({ entry, cta }) =>
										EntryCard(h, entry, cta).key(entry.id),
									),
						),
				),
		),
	)
}
