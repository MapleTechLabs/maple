// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/services`' view pieces: the table, the mobile list, the filter rail, the row overlays. */
import { Mount, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { countLabel, formatErrorRate, formatPercent, formatThroughput, pluralize } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_COLOR } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import type * as Chart from "@maple/views/charts/chart"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { hoveredPointLabel, Sparkline } from "@maple/views/kit/charts/Sparkline"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { PresenceState } from "@maple/views/data/signal-presence"
import { Badge } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { FilterSection, type FilterSectionConfig } from "@maple/views/kit/filters/FilterSection"
import type { FilterSectionsMessage, FilterSectionsModel } from "@maple/views/kit/filters/FilterSections"
import {
	FilterSidebarBody,
	FilterSidebarEmpty,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "@maple/views/kit/filters/FilterSidebar"
import { PinnedNamespaceNotice } from "@maple/views/kit/filters/PinnedNamespaceNotice"
import { HoverCard, type HoverCardParts, HoverCardPortal } from "@maple/views/kit/HoverCard"
import { Meter } from "@maple/views/kit/Meter"
import { Pressable } from "@maple/views/kit/Pressable"
import { RollingNumber } from "@maple/views/kit/RollingNumber"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { SelectableRow } from "@maple/views/kit/SelectableRow"
import { serviceKey, type ResourceKind } from "../../kit/deployment-resources"
import { ResourceKindLabel } from "../../kit/ResourceKindLabel"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import {
	SortButton,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	ariaSort,
} from "@maple/views/kit/Table"
import { TableSkeleton } from "@maple/views/kit/TableSkeleton"
import { TextLink } from "@maple/views/kit/TextLink"
import { Tooltip, type TooltipParts, TooltipPortal } from "@maple/views/kit/Tooltip"
import { Typography } from "@maple/views/kit/Typography"
import { ErrorRateValue, LatencyValue } from "@maple/views/kit/Values"
import { rowFocusAttributes } from "@maple/views/kit/RowFocus"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Effect, Option, Queue, Stream, String as Str, Struct } from "effect"
import { HEALTH_TONE } from "../../kit/service-health-rollup"
import { isResolvableSha } from "../../kit/commit-card"
import { AppRoute, hrefOf } from "../../route"
import type { ServicesSortKey } from "../../route/search"
import { CommitCardBody, CommitCardBodyEvents } from "../../kit/CommitCard"
import { RelativeTime } from "../../kit/RelativeTime"
import { SetupPrompt } from "../../kit/SetupPrompt"
import { SignalEmptyState } from "../../kit/SignalEmptyState"
import type { CommitSummary, LatencyBaseline, ServiceRow, ServicesFacets, Sparklines } from "./list-data"
import {
	baselineDelta,
	baselineKey,
	baselineMapOf,
	deployInfo,
	displayedServices,
	groupServices,
	HEALTH_LEVELS,
	hasActiveServiceFilters,
	type HealthSummary,
	healthOf,
	isUnnamedService,
	NO_NAMESPACE,
	orderedServices,
	serviceSortOf,
	overlayTriggerId,
	releaseDescription,
	releaseIcon,
	releaseLabeler,
	releaseOptions,
	resolveGroupBy,
	rowIdOf,
	type Search,
	type ServiceHealth,
	sparklineHoverScope,
	tableLinkClick,
} from "./list-derive"
import { type Facet, ServicesListMessage as Msg } from "./list-messages"

type H = Html.H<Msg>

/** The Throughput chart's colour, so every calls sparkline across the service pages matches. */
export const THROUGHPUT_COLOR = "--chart-throughput"
const SERVICE_OVERVIEW_ROW_CAP = 500
const TEXT_HALO =
	"[text-shadow:0_0_6px_var(--background),0_0_12px_var(--background),0_0_18px_var(--background)]"

/** The keyboard-focused desktop row, which the list keys scroll into view. */
export const ServicesFocusedRow = Html.ref("ServicesFocusedRow", "tr")

// --- the table's link clicks ---------------------------------------------------------------------

/** A plain click on a service link navigates once; the row's own click never sees it. */
export const MountServicesTable = Mount.makeStream("MountServicesTable", {}, (element: HTMLElement) =>
	Stream.callback<Msg>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const onClick = (event: Event) => {
					if (!(event instanceof MouseEvent) || !(event.target instanceof Element)) return
					const href = event.target.closest("a[href]")?.getAttribute("href") ?? null
					const hasModifier = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
					const intent = tableLinkClick({ href, button: event.button, hasModifier })
					if (intent === "Row" || href === null) return
					event.stopPropagation()
					if (intent === "Browser") return
					event.preventDefault()
					Queue.offerUnsafe(queue, Msg.ClickedServiceLink({ url: href }))
				}
				element.addEventListener("click", onClick, true)
				return onClick
			}),
			(onClick) => Effect.sync(() => element.removeEventListener("click", onClick, true)),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

// --- the row overlays ----------------------------------------------------------------------------

type TooltipKind = "rollout" | "sampling" | "unnamed"

type TooltipTarget = Parameters<TooltipParts["trigger"]>[0]
type CardTarget = Parameters<HoverCardParts["trigger"]>[0]

/** Trigger wrappers for one row's overlays, by kind and row id. */
type Overlays = Readonly<{
	tooltip: <B extends TooltipTarget>(kind: TooltipKind, rowId: string, builder: B) => B
	commit: <B extends CardTarget>(rowId: string, sha: string, builder: B) => B
}>

type Entry = Readonly<{ id: string; service: ServiceRow }>

const entriesOf = (services: ReadonlyArray<ServiceRow>) => {
	const rows = Arr.flatMap(services, (service) => [
		{ rowId: rowIdOf(service), service, isMobile: false },
		{ rowId: rowIdOf(service, true), service, isMobile: true },
	])
	const of = (
		kind: TooltipKind,
		keep: (service: ServiceRow, isMobile: boolean) => boolean,
	): ReadonlyArray<Entry> =>
		Arr.map(
			Arr.filter(rows, (row) => keep(row.service, row.isMobile)),
			(row) => ({ id: overlayTriggerId(kind, row.rowId), service: row.service }),
		)
	const info = (service: ServiceRow) => deployInfo(service.commits)
	return {
		rollout: of(
			"rollout",
			(s, m) => !m && info(s)?.rollout !== undefined && info(s)?.errorsSince !== true,
		),
		sampling: of("sampling", (s, m) => !m && s.hasSampling),
		unnamed: of("unnamed", (s) => isUnnamedService(s.serviceName)),
		commit: Arr.flatMap(rows, (row) => {
			const sha = info(row.service)?.sha ?? ""
			return !row.isMobile && isResolvableSha(sha)
				? [{ id: overlayTriggerId("commit", row.rowId, sha), sha, service: row.service }]
				: []
		}),
	}
}

const serviceOf = (entries: ReadonlyArray<Entry>, triggerId: string): ServiceRow | undefined =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(entries, (entry) => entry.id === triggerId),
			(e) => e.service,
		),
	)

const RolloutContent = (h: H, service: ServiceRow) =>
	VStack(h, { gap: "1" }).children(
		...Arr.map(deployInfo(service.commits)?.rollout?.others ?? [], (commit) =>
			HStack(h, {
				gap: "3",
				align: "center",
				justify: "between",
				className: typographyClass({ mono: true, size: "xs" }),
			})
				.key(commit.commitSha)
				.children(
					h.span.children(shortId(commit.commitSha, "sha")),
					Typography(h, { tone: "muted", numeric: true }).children(`${commit.percentage}%`),
				),
		),
	)

// Text runs are kept apart: a run boundary changes how the line is shaped.
const SamplingContent = (h: H, service: ServiceRow) =>
	h.p.children(
		"Estimated from ",
		formatPercent(Num.divideUnsafe(1, service.samplingWeight)),
		" sampled traces (x",
		service.samplingWeight.toFixed(0),
		" extrapolation)",
	)

const UnnamedContent = (h: H) => [
	"This SDK never set ",
	h.code.class("font-mono").children("service.name"),
	", so OpenTelemetry fell back to its default. Set ",
	h.code.class("font-mono").children("OTEL_SERVICE_NAME"),
	" (or",
	" ",
	h.code.class("font-mono").children("serviceName"),
	" in your SDK config) and the service will appear under its real name.",
]

const TOOLTIPS = {
	rollout: { side: "left", className: "p-2" },
	sampling: { side: "bottom", className: undefined },
	unnamed: { side: "bottom", className: "max-w-xs" },
} as const

/** One node of the overlay layers (its requirements are the commit card's reads). */
type OverlayNode = Exclude<View.Children<Msg>[number], string | false | null | undefined>

export type OverlayClock = Readonly<{ orgId: string; nowMs: number; timeZone: string }>

type DesktopNode = ReturnType<typeof DesktopTable>
type MobileNode = ReturnType<typeof MobileList>

/**
 * One page instance's rows, kept between renders (keyed by its id: `h` is new each render; a remount
 * reads a new `search`, so it never matches the old rows). The rows are built inside the
 * overlays' views, where `h.lazy` keeps nothing, so this holds them: a re-render whose inputs are
 * all the same (a reload's busy state) reuses both nodes. They call the overlays through
 * `forwarding`, which reaches the render under way's; a trigger draws only from its overlay's open
 * state and anchor, which `overlayKey` holds.
 */
type RowsMemo = {
	current: Overlays
	readonly forwarding: Overlays
	built: Readonly<{
		ctx: TableContext
		services: ReadonlyArray<ServiceRow>
		mode: "namespace" | "environment"
		overlayKey: string
		desktop: DesktopNode
		mobile: MobileNode
	}> | null
	/** The last context up to its hover and focus: rows built under it are still right for it. */
	base: TableContext | null
	/** Desktop rows by key, each with what it was drawn from; a sparkline hover redraws one row. */
	rows: ReadonlyMap<string, RowEntry>
	mobile: Readonly<{
		base: TableContext
		focusedIndex: number | null
		services: ReadonlyArray<ServiceRow>
		mode: "namespace" | "environment"
		overlayKey: string
		node: MobileNode
	}> | null
}

type RowNode = ReturnType<typeof ServiceRowView>
type RowEntry = Readonly<{
	base: TableContext
	service: ServiceRow
	subtitle: string
	groupPath: string
	isFocused: boolean
	hover: string
	overlay: string
	node: RowNode
}>

/** What a row reads from the context besides its own hover: every field but the hover and focus. */
const baseOf = (memo: RowsMemo, ctx: TableContext): TableContext => {
	const base = memo.base
	if (
		base !== null &&
		Arr.every(
			Struct.keys(ctx),
			(key) => key === "hoveredSparkline" || key === "focusedIndex" || base[key] === ctx[key],
		)
	)
		return base
	memo.base = ctx
	return ctx
}
const rowsMemos = new Map<string, RowsMemo>()

const rowsMemoOf = (h: H): RowsMemo => {
	const id = h.id("services-rows")
	const known = rowsMemos.get(id)
	if (known !== undefined) return known
	const memo: RowsMemo = {
		current: { tooltip: (_kind, _rowId, builder) => builder, commit: (_rowId, _sha, builder) => builder },
		forwarding: {
			tooltip: (kind, rowId, builder) => memo.current.tooltip(kind, rowId, builder),
			commit: (rowId, sha, builder) => memo.current.commit(rowId, sha, builder),
		},
		built: null,
		base: null,
		rows: new Map(),
		mobile: null,
	}
	rowsMemos.set(id, memo)
	return memo
}

/** The desktop table and the mobile list, built again only when what they show changes. */
const memoRows = (
	h: H,
	ctx: TableContext,
	services: ReadonlyArray<ServiceRow>,
	mode: "namespace" | "environment",
	overlayKey: string,
): readonly [DesktopNode, MobileNode] => {
	const memo = rowsMemoOf(h)
	const built = memo.built
	if (
		built !== null &&
		built.ctx === ctx &&
		built.services === services &&
		built.mode === mode &&
		built.overlayKey === overlayKey
	) {
		return [built.desktop, built.mobile]
	}
	const base = baseOf(memo, ctx)
	const desktop = DesktopTable(
		h,
		ctx,
		memo.forwarding,
		services,
		mode,
		memoRowView(memo, base, openTriggersOf(overlayKey)),
	)
	const knownMobile = memo.mobile
	const mobile =
		knownMobile !== null &&
		knownMobile.base === base &&
		knownMobile.focusedIndex === ctx.focusedIndex &&
		knownMobile.services === services &&
		knownMobile.mode === mode &&
		knownMobile.overlayKey === overlayKey
			? knownMobile.node
			: MobileList(h, ctx, memo.forwarding, services, mode)
	memo.mobile = { base, focusedIndex: ctx.focusedIndex, services, mode, overlayKey, node: mobile }
	memo.built = { ctx, services, mode, overlayKey, desktop, mobile }
	return [desktop, mobile]
}

/** The row's own slice of the hover: which of its two sparklines is hovered, and at which point. */
const rowHoverOf = (ctx: TableContext, rowKey: string): string => {
	const hovered = ctx.hoveredSparkline
	return hovered !== null && (hovered.slotId === `err-${rowKey}` || hovered.slotId === `thr-${rowKey}`)
		? `${hovered.slotId}@${hovered.index}`
		: ""
}

type RowView = (
	h: H,
	ctx: TableContext,
	overlays: Overlays,
	service: ServiceRow,
	subtitle: string,
	baselines: ReturnType<typeof baselineMapOf> | undefined,
	groupPath: string,
	isFocused: boolean,
) => RowNode

/** The open overlays' trigger ids, read back from `overlayKeyOf`'s key. */
const openTriggersOf = (overlayKey: string): ReadonlyArray<string> =>
	Arr.flatMap(Str.split(overlayKey, "|"), (part) =>
		Str.startsWith("open:")(part) ? [Str.slice(5)(part)] : [],
	)

/** The row's own slice of the overlays: which of its triggers are open, so a trigger's open state is redrawn. */
const rowOverlayOf = (openTriggers: ReadonlyArray<string>, service: ServiceRow): string => {
	const rowId = rowIdOf(service)
	const tooltips = Arr.map(["rollout", "sampling", "unnamed"] as const, (kind) =>
		overlayTriggerId(kind, rowId),
	)
	const commitPrefix = `${overlayTriggerId("commit", rowId)}-`
	return Arr.join(
		Arr.filter(openTriggers, (id) => tooltips.includes(id) || Str.startsWith(commitPrefix)(id)),
		",",
	)
}

/**
 * `ServiceRowView` through the memo: a row whose service, place, focus, own hover and own open
 * overlays are as last drawn, under the same context, is reused. The baselines map is derived from
 * the context, so it is covered.
 */
const memoRowView = (memo: RowsMemo, base: TableContext, openTriggers: ReadonlyArray<string>): RowView => {
	const previous = memo.rows
	const next = new Map<string, RowEntry>()
	memo.rows = next
	return (h, ctx, overlays, service, subtitle, baselines, groupPath, isFocused) => {
		const key = rowKeyOf(groupPath, service)
		const hover = rowHoverOf(ctx, key)
		const overlay = rowOverlayOf(openTriggers, service)
		const known = previous.get(key)
		const node =
			known !== undefined &&
			known.base === base &&
			known.service === service &&
			known.subtitle === subtitle &&
			known.groupPath === groupPath &&
			known.isFocused === isFocused &&
			known.hover === hover &&
			known.overlay === overlay
				? known.node
				: ServiceRowView(h, ctx, overlays, service, subtitle, baselines, groupPath, isFocused)
		next.set(key, { base, service, subtitle, groupPath, isFocused, hover, overlay, node })
		return node
	}
}

const overlayKeyOf = (parts: ReadonlyArray<Readonly<{ isOpen: boolean; triggerId: string }>>): string =>
	Arr.join(
		Arr.map(parts, (part) => `${part.isOpen ? "open" : "closed"}:${part.triggerId}`),
		"|",
	)

/**
 * Wraps the table in its overlays: three tooltips and the commit hover card, each serving every
 * row's triggers; their portals go after the table, as the Foldkit page placed them.
 */
const WithOverlays = (
	h: H,
	clock: OverlayClock,
	services: ReadonlyArray<ServiceRow>,
	inner: (overlayKey: string) => View.Children<Msg>,
	wrap: (children: View.Children<Msg>) => OverlayNode,
) => {
	const entries = entriesOf(services)
	const layer = (
		kind: TooltipKind,
		list: ReadonlyArray<Entry>,
		content: (service: ServiceRow) => View.Children<Msg>,
		next: (tooltip: TooltipParts, portals: View.Children<Msg>) => OverlayNode,
		portals: View.Children<Msg>,
	) =>
		Tooltip(h, {
			key: `services-${kind}-tooltip`,
			props: { id: `services-${kind}-tooltip`, side: TOOLTIPS[kind].side },
			view: (tooltip) => {
				const service = serviceOf(list, tooltip.triggerId)
				const portal =
					service === undefined
						? null
						: (TooltipPortal(h, tooltip, { className: TOOLTIPS[kind].className })?.children(
								...content(service),
							) ?? null)
				return next(tooltip, [...portals, portal])
			},
		})
	return layer(
		"rollout",
		entries.rollout,
		(service) => [RolloutContent(h, service)],
		(rollout, p1) =>
			layer(
				"sampling",
				entries.sampling,
				(service) => [SamplingContent(h, service)],
				(sampling, p2) =>
					layer(
						"unnamed",
						entries.unnamed,
						() => UnnamedContent(h),
						(unnamed, p3) =>
							HoverCard(h, {
								key: "services-commit-card",
								props: {
									id: "services-commit-card",
									openDelayMs: 200,
									side: "bottom",
									align: "start",
									sideOffset: 6,
								},
								view: (card) => {
									const owner = Arr.findFirst(
										entries.commit,
										(entry) => entry.id === card.triggerId,
									)
									const portal = Option.match(owner, {
										onNone: () => null,
										onSome: ({ sha, service }) =>
											HoverCardPortal(h, card, "w-80 p-0")?.children(
												CommitCardBody(h, {
													key: sha,
													props: {
														orgId: clock.orgId,
														sha,
														nowMs: clock.nowMs,
														timeZone: clock.timeZone,
													},
													onEmit: (event) =>
														CommitCardBodyEvents.match(event, {
															ClickedCopySha: ({ sha: copied }) =>
																Msg.ClickedCopyCommitSha({
																	sha: copied,
																	serviceName: service.serviceName,
																	environment: service.environment,
																}),
														}),
												}),
											) ?? null,
									})
									const byKind = { rollout, sampling, unnamed }
									const overlays: Overlays = {
										tooltip: (kind, rowId, builder) =>
											byKind[kind].trigger(builder, overlayTriggerId(kind, rowId)),
										commit: (rowId, sha, builder) =>
											card.trigger(builder, overlayTriggerId("commit", rowId, sha)),
									}
									rowsMemoOf(h).current = overlays
									return wrap([
										...inner(overlayKeyOf([rollout, sampling, unnamed, card])),
										...p3,
										portal,
									])
								},
							}),
						p2,
					),
				p1,
			),
		[],
	)
}

// --- the table -----------------------------------------------------------------------------------

export type TableContext = Readonly<{
	runtimeKinds?: ReadonlyMap<string, readonly ResourceKind[]> | undefined
	search: Search
	orgId: string
	/** Below `md`, where the phone list replaces the table. */
	isMobile: boolean
	nowMs: number
	timeZone: string
	summary: HealthSummary | undefined
	theme: ThemeColors | null
	isChartReady: boolean
	isNamespacePinned: boolean
	/** Services with one row: only their sparkline series is the row's own (`sparklineHoverScope`). */
	singleRowServices: ReadonlySet<string>
	sparklines: Sparklines | undefined
	baselines: ReadonlyArray<LatencyBaseline> | undefined
	commitSummaries: Readonly<Record<string, CommitSummary>>
	focusedIndex: number | null
	hoveredSparkline: Readonly<{ slotId: string; index: number }> | null
	presence: PresenceState
}>

const serviceRuntime = (h: H, ctx: TableContext, row: ServiceRow) => {
	const kinds = ctx.runtimeKinds?.get(serviceKey(row.serviceName, row.environment))
	return kinds ? h.div.class("max-w-48").children(ResourceKindLabel(h, kinds)) : null
}
// Each row prints its link in the table and the mobile list on every render; one map per search object.
const serviceHrefs = new WeakMap<Search, Map<string, string>>()

/** The row's environment plus the list's window. */
export const serviceHref = (search: Search, serviceName: string, environment: string): string => {
	const hrefs = serviceHrefs.get(search) ?? new Map<string, string>()
	serviceHrefs.set(search, hrefs)
	const key = `${serviceName}\u0000${environment}`
	const known = hrefs.get(key)
	if (known !== undefined) return known
	const href = printServiceHref(search, serviceName, environment)
	hrefs.set(key, href)
	return href
}

const printServiceHref = (search: Search, serviceName: string, environment: string): string =>
	hrefOf(
		AppRoute.Service({
			serviceName,
			search: {
				startTime: search.startTime,
				endTime: search.endTime,
				timePreset: search.timePreset,
				environments: [environment],
			},
		}),
	)

/** When the hovered point of `slotId`'s sparkline was, while it is hovered. */
const hoveredTime = (
	ctx: TableContext,
	slotId: string,
	buckets: ReadonlyArray<string>,
): Option.Option<string> =>
	ctx.hoveredSparkline?.slotId === slotId
		? hoveredPointLabel(buckets, ctx.hoveredSparkline.index, ctx.timeZone)
		: Option.none()

/** The value under the pointer when `slotId`'s sparkline is hovered. */
const hoveredValue = (
	ctx: TableContext,
	slotId: string,
	values: ReadonlyArray<number>,
): Option.Option<number> =>
	ctx.hoveredSparkline?.slotId === slotId ? Arr.get(values, ctx.hoveredSparkline.index) : Option.none()

/** The hovered point's time under a cell's value. */
const HoveredTimeLine = (h: H, time: Option.Option<string>) =>
	Option.match(time, {
		onNone: () => [],
		onSome: (label) => [
			Typography(h, {
				size: "4xs",
				tone: "muted",
				mono: true,
				className: cn("whitespace-nowrap", TEXT_HALO),
			}).children(label),
		],
	})

const truncateCommitSha = (sha: string): string =>
	sha === "N/A" || sha === "unknown" || !sha ? "N/A" : shortId(sha, "sha")

const HealthDot = (h: H, health: ServiceHealth | undefined) =>
	health === undefined || health === "healthy"
		? null
		: StatusDot(h, { tone: HEALTH_TONE[health] }).attrs({
				"aria-hidden": "false",
				"aria-label": health,
				title: health,
			})

const EnvironmentBadge = (h: H, environment: string) => {
	const lower = Str.toLowerCase(environment)
	const variant =
		lower === "production"
			? "warn"
			: lower === "staging"
				? "chart-p50"
				: lower === "development"
					? "done"
					: "secondary"
	return Badge(h, { variant }).children(environment)
}

const NamespaceLabel = (h: H, namespace: string) =>
	namespace === NO_NAMESPACE
		? Badge(h, { variant: "muted" }).children("No namespace")
		: Badge(h, { variant: "secondary" }).children(namespace)

/** The unnamed-service warn badge that triggers the tooltip. */
const UnnamedServiceHint = (h: H) =>
	Badge(h, { variant: "warn", size: "sm", weight: "normal", className: "shrink-0" }).children(
		"no service.name",
	)

const SparklineCell = (
	h: H,
	ctx: TableContext,
	slotId: string,
	values: ReadonlyArray<number>,
	color: string,
) =>
	ctx.theme === null || !ctx.isChartReady
		? h.div.class("absolute inset-0 h-full w-full")
		: Sparkline(h, {
				chartId: slotId,
				values,
				color: resolveColor(ctx.theme, color),
				className: "absolute inset-0 h-full w-full",
				revision: 0,
				animatesEntrance: false,
				onMessage: (message: Chart.Message) => Msg.GotSparkline({ slotId, message }),
			}).key(slotId)

/** The deploy cell's lines: commit subject (once resolved) over `sha · age`, or the state line. */
const DeployCell = (h: H, ctx: TableContext, service: ServiceRow, overlays: Overlays) => {
	const info = deployInfo(service.commits)
	if (info === undefined) return Typography(h, { size: "xs", tone: "muted" }).children("N/A")
	const age = () =>
		RelativeTime(h, {
			value: info.firstSeen,
			nowMs: ctx.nowMs,
			timeZone: ctx.timeZone,
			variant: "orDate",
		})
	const hasAge = info.firstSeen !== ""
	const message = isResolvableSha(info.sha) ? (ctx.commitSummaries[info.sha]?.subject ?? "") : ""
	const shortSha = truncateCommitSha(info.sha)
	const meta = !hasAge
		? message !== ""
			? [shortSha]
			: []
		: message !== ""
			? [shortSha, " · ", age()]
			: [age()]
	const stateLine = info.errorsSince
		? Typography(h, { size: "3xs", tone: "error", truncate: true }).children(
				...(hasAge ? [age(), " · "] : []),
				"errors ↑ since",
			)
		: info.rollout !== undefined
			? overlays
					.tooltip(
						"rollout",
						rowIdOf(service),
						Pressable(h, { className: "flex cursor-default items-center gap-1.5" }).attrs({
							"data-base-ui-tooltip-trigger": "",
							"data-slot": "tooltip-trigger",
						}),
					)
					.children(
						Meter(h, {
							value: info.rollout.percentage,
							max: 100,
							track: "muted",
							className: "h-[3px] w-10 shrink-0",
							fillClassName: "bg-primary",
						}),
						Typography(h, { size: "3xs", tone: "primary", mono: true }).children(
							String(info.rollout.percentage),
							"% · +",
							String(info.rollout.others.length),
						),
					)
			: null
	const trigger = isResolvableSha(info.sha)
		? overlays
				.commit(
					rowIdOf(service),
					info.sha,
					h.span.attrs({
						class: "cursor-default min-w-0 max-w-full truncate text-xs text-foreground",
						"data-slot": "hover-card-trigger",
					}),
				)
				.children(message !== "" ? message : shortSha)
		: h.span.class("min-w-0 max-w-full truncate text-xs text-foreground").children(shortSha)
	return VStack(h, { gap: "0.5", shrink: true }).children(
		trigger,
		stateLine ??
			(meta.length === 0
				? null
				: Typography(h, { size: "3xs", tone: "muted", mono: true, truncate: true }).children(
						...meta,
					)),
	)
}

const rowKeyOf = (groupPath: string, service: ServiceRow): string =>
	`${groupPath}/${service.serviceName}-${service.serviceNamespace}-${service.environment}`

const ServiceRowView = (
	h: H,
	ctx: TableContext,
	overlays: Overlays,
	service: ServiceRow,
	subtitle: string,
	baselines: ReturnType<typeof baselineMapOf> | undefined,
	groupPath: string,
	isFocused: boolean,
) => {
	const health = healthOf(ctx.summary, service)
	const series = ctx.sparklines?.[service.serviceName]
	const throughput = series?.throughput ?? []
	const errorRates = series?.errorRate ?? []
	const buckets = series?.buckets ?? []
	const delta = baselineDelta(
		service.p95LatencyMs,
		baselines?.get(baselineKey(service.serviceName, service.serviceNamespace, service.environment)),
	)
	// Rows are keyed inside their namespace and environment groups, so a regrouped row remounts.
	const rowKey = rowKeyOf(groupPath, service)
	const open = Msg.ClickedServiceRow({ serviceName: service.serviceName, environment: service.environment })
	const throughputText = formatThroughput(service.throughput, "/s")
	// A hovered point replaces a cell's value (and shows its time) only where the series is the row's own.
	const hoverScope = sparklineHoverScope(service, ctx.singleRowServices)
	const hoveredErrorRate = hoverScope.errorRate
		? hoveredValue(ctx, `err-${rowKey}`, errorRates)
		: Option.none()
	const hoveredThroughput = hoverScope.throughput
		? hoveredValue(ctx, `thr-${rowKey}`, throughput)
		: Option.none()
	const errorTime = hoverScope.errorRate ? hoveredTime(ctx, `err-${rowKey}`, buckets) : Option.none()
	const throughputTime = hoverScope.throughput ? hoveredTime(ctx, `thr-${rowKey}`, buckets) : Option.none()
	const throughputTrigger = Pressable(h, {
		label: `Throughput: ${throughputText}`,
		className: "relative block h-8 w-full max-w-[120px] cursor-default",
	}).attrs({ "data-base-ui-tooltip-trigger": "", "data-slot": "tooltip-trigger" })
	const row = TableRow(
		h,
		cn(
			"cursor-pointer border-l-2 border-l-transparent hover:bg-surface-sunken active:bg-surface-sunken focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
			health === "unhealthy" && "border-l-severity-error",
		),
	)
	return (isFocused ? row.ref(ServicesFocusedRow) : row)
		.key(rowKey)
		.attrs({ ...rowFocusAttributes(isFocused), tabindex: "0" })
		.on("click", open)
		.on("keydown", ({ key }) => (key === "Enter" || key === " " ? open : undefined), {
			preventDefault: true,
		})
		.children(
			TableCell(h).children(
				TextLink(h, {
					href: serviceHref(ctx.search, service.serviceName, service.environment),
					tone: "foreground",
					weight: "medium",
					className: "flex max-w-full gap-1.5",
				})
					.attr("title", service.serviceName)
					.children(
						ServiceLabel(h, { serviceName: service.serviceName }, [
							isUnnamedService(service.serviceName)
								? overlays.tooltip("unnamed", rowIdOf(service), UnnamedServiceHint(h))
								: null,
							HealthDot(h, health),
						]),
					),
				serviceRuntime(h, ctx, service),
				subtitle !== ""
					? Typography(h, { size: "xs", tone: "muted", truncate: true, as: "div" }).children(
							subtitle,
						)
					: null,
			),
			TableCell(h, "hidden lg:table-cell text-xs").children(
				LatencyValue(h, { ms: service.p50LatencyMs, scale: "p50" }),
			),
			TableCell(h, "text-xs").children(
				h.div.children(LatencyValue(h, { ms: service.p95LatencyMs, scale: "p95" })),
				delta === undefined
					? null
					: h.div.class(cn("text-3xs tabular-nums", delta.className)).children(delta.label),
			),
			TableCell(h, "hidden lg:table-cell text-xs").children(
				LatencyValue(h, { ms: service.p99LatencyMs, scale: "p99" }),
			),
			TableCell(h).children(
				h.div
					.attrs({
						"aria-label": `Error rate: ${formatErrorRate(service.errorRate)}`,
						class: "relative h-8 w-full max-w-[120px]",
						role: "img",
					})
					.children(
						SparklineCell(
							h,
							ctx,
							`err-${rowKey}`,
							errorRates,
							// Red for any error in the window, so a spike under a low average still reads.
							service.errorRate > 0 || Arr.some(errorRates, (rate) => rate > 0)
								? TONE_COLOR.crit
								: TONE_COLOR.neutral,
						),
						VStack(h, {
							align: "center",
							justify: "center",
							className: "pointer-events-none absolute inset-0",
						}).children(
							ErrorRateValue(h, {
								rate: Option.getOrElse(hoveredErrorRate, () => service.errorRate),
								isRolling: true,
								className: cn("text-xs font-semibold", TEXT_HALO),
							}),
							...HoveredTimeLine(h, errorTime),
						),
					),
			),
			TableCell(h, "hidden md:table-cell").children(
				(service.hasSampling
					? overlays.tooltip("sampling", rowIdOf(service), throughputTrigger)
					: throughputTrigger
				).children(
					SparklineCell(h, ctx, `thr-${rowKey}`, throughput, THROUGHPUT_COLOR),
					VStack(h, {
						align: "center",
						justify: "center",
						className: "pointer-events-none absolute inset-0",
					}).children(
						Typography(h, {
							size: "xs",
							weight: "semibold",
							mono: true,
							className: TEXT_HALO,
						}).children(
							service.hasSampling ? "~" : null,
							RollingNumber(h, {
								text: Option.match(hoveredThroughput, {
									onNone: () => throughputText,
									onSome: (value) => formatThroughput(value, "/s"),
								}),
							}),
						),
						...(Option.isSome(throughputTime)
							? HoveredTimeLine(h, throughputTime)
							: service.hasSampling
								? [
										Typography(h, {
											size: "4xs",
											tone: "muted",
											mono: true,
											className: TEXT_HALO,
										}).children(
											"~",
											formatThroughput(service.tracedThroughput, "/s"),
											" traced",
										),
									]
								: []),
					),
				),
			),
			TableCell(h, "hidden lg:table-cell").children(DeployCell(h, ctx, service, overlays)),
		)
}

const COLUMNS: ReadonlyArray<
	readonly [label: string, sortKey: ServicesSortKey, className: string | undefined]
> = [
	["Service", "serviceName", undefined],
	["P50", "p50LatencyMs", "hidden lg:table-cell w-[6%]"],
	["P95", "p95LatencyMs", "w-[9%]"],
	["P99", "p99LatencyMs", "hidden lg:table-cell w-[7%]"],
	["Error rate", "errorRate", "w-[12%]"],
	["Throughput", "throughput", "hidden md:table-cell w-[12%]"],
	["Last deploy", "lastDeploy", "hidden lg:table-cell w-[18%]"],
]

const SortableHead = (
	h: H,
	sort: ReturnType<typeof serviceSortOf>,
	[label, sortKey, className]: (typeof COLUMNS)[number],
) => {
	const isActive = sort.key === sortKey
	return TableHead(
		h,
		[
			SortButton(h, { isActive, direction: sort.dir }, [label]).on(
				"click",
				Msg.ClickedSort({ key: sortKey }),
			),
		],
		className,
	).attrs(ariaSort(isActive, sort.dir))
}

const GROUP_TINT = "bg-surface-sunken hover:bg-surface-strong active:bg-surface-strong"

const GroupHeaderRow = (h: H, key: string, children: View.Children<Msg>, className?: string) =>
	TableRow(h, GROUP_TINT)
		.key(key)
		.children(
			TableCell(h, "py-2")
				.attr("colspan", "7")
				.children(HStack(h, { gap: "2", className }).children(...children)),
		)

/** Drawn in the desktop table and the phone list; the one on screen (`hasPrompt`) carries the setup prompt. */
const EmptyStateView = (h: H, ctx: TableContext, hasPrompt: boolean) => {
	const isFiltered = hasActiveServiceFilters(ctx.search)
	return h.div.class("contents").children(
		SignalEmptyState(h, {
			signal: "traces",
			noun: "services",
			presence: ctx.presence,
			nowMs: ctx.nowMs,
			timeZone: ctx.timeZone,
			isFiltered,
			onClearFilters: isFiltered ? Msg.ClickedClearServiceFilters() : undefined,
			...(hasPrompt && {
				prompt: SetupPrompt(h, { key: "setup-prompt", props: { orgId: ctx.orgId } }),
			}),
		}),
	)
}

const serviceTally = (envGroups: ReadonlyArray<readonly [string, ReadonlyArray<ServiceRow>]>) =>
	countLabel(
		Arr.reduce(envGroups, 0, (sum, [, rows]) => Num.sum(sum, rows.length)),
		"service",
	)

const DesktopTable = (
	h: H,
	ctx: TableContext,
	overlays: Overlays,
	services: ReadonlyArray<ServiceRow>,
	mode: "namespace" | "environment",
	rowView: RowView = ServiceRowView,
) => {
	const baselines = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(ctx.baselines), baselineMapOf))
	const subtitleFor = (service: ServiceRow) => (mode === "namespace" ? "" : service.serviceNamespace)
	const sort = serviceSortOf(ctx.search)
	const focused =
		ctx.focusedIndex === null ? undefined : orderedServices(services, mode, sort)[ctx.focusedIndex]
	const body =
		services.length === 0
			? [
					TableRow(h).children(
						TableCell(h, "p-0")
							.attr("colspan", "7")
							.children(EmptyStateView(h, ctx, !ctx.isMobile)),
					),
				]
			: Arr.flatMap(groupServices(services, mode, sort), ([namespace, envGroups]) => [
					...(mode === "namespace"
						? [
								GroupHeaderRow(h, `ns-${namespace}`, [
									NamespaceLabel(h, namespace),
									Typography(h, { size: "xs", tone: "muted" }).children(
										serviceTally(envGroups),
									),
								]),
							]
						: []),
					...Arr.flatMap(envGroups, ([environment, rows]) => [
						GroupHeaderRow(
							h,
							`env-${namespace}-${environment}`,
							[
								EnvironmentBadge(h, environment),
								Typography(h, { size: "xs", tone: "muted" }).children(
									String(rows.length),
									" ",
									pluralize(rows.length, "service"),
								),
							],
							mode === "namespace" ? "pl-4" : undefined,
						),
						...Arr.map(rows, (service) =>
							rowView(
								h,
								ctx,
								overlays,
								service,
								subtitleFor(service),
								baselines,
								`${namespace}/${environment}`,
								service === focused,
							),
						),
					]),
				])
	return h.div
		.class("hidden md:block rounded-md border overflow-auto")
		.onMount(MountServicesTable())
		.children(
			Table(h, { className: "w-full table-fixed", ariaLabel: "Services" }).children(
				TableHeader(h).children(
					TableRow(h).children(...Arr.map(COLUMNS, (column) => SortableHead(h, sort, column))),
				),
				TableBody(h).children(...body),
			),
		)
}

/** Below `md`: the stacked tap-to-drill list. */
const MobileList = (
	h: H,
	ctx: TableContext,
	overlays: Overlays,
	services: ReadonlyArray<ServiceRow>,
	mode: "namespace" | "environment",
) => {
	const sort = serviceSortOf(ctx.search)
	const focused =
		ctx.focusedIndex === null ? undefined : orderedServices(services, mode, sort)[ctx.focusedIndex]
	const row = (service: ServiceRow) =>
		SelectableRow(h, {
			isSelected: false,
			isFocused: service === focused,
			href: serviceHref(ctx.search, service.serviceName, service.environment),
			className:
				"flex min-h-11 items-center justify-between gap-3 border-b px-3 py-2.5 last:border-b-0 hover:bg-surface-sunken active:bg-surface-sunken focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
		})
			.key(`m-${service.serviceName}-${service.serviceNamespace}-${service.environment}`)
			.children(
				h.div.class("min-w-0 flex-1").children(
					ServiceLabel(
						h,
						{
							serviceName: service.serviceName,
							size: "sm",
							tone: "foreground",
							weight: "medium",
							truncate: "middle",
						},
						[
							isUnnamedService(service.serviceName)
								? overlays.tooltip("unnamed", rowIdOf(service, true), UnnamedServiceHint(h))
								: null,
							HealthDot(h, healthOf(ctx.summary, service)),
						],
					),
					serviceRuntime(h, ctx, service),
					mode === "environment" && service.serviceNamespace !== ""
						? Typography(h, { size: "xs", tone: "muted", truncate: true, as: "div" }).children(
								service.serviceNamespace,
							)
						: null,
					HStack(h, {
						gap: "3",
						align: "center",
						className: typographyClass({ size: "xs", numeric: true }),
					}).children(
						h.span.children(
							Typography(h, { tone: "subtle" }).children("P99", " "),
							LatencyValue(h, { ms: service.p99LatencyMs, scale: "p99" }),
						),
						h.span.children(
							Typography(h, { tone: "subtle" }).children("Thru", " "),
							Typography(h, { tone: "foreground" }).children(
								service.hasSampling ? "~" : null,
								formatThroughput(service.throughput, "/s"),
							),
						),
					),
				),
				h.div.class("shrink-0 text-right").children(
					ErrorRateValue(h, {
						rate: service.errorRate,
						className: typographyClass({ size: "sm", weight: "semibold", className: "block" }),
					}),
					Eyebrow(h, { as: "div" }, ["Errors"]),
				),
			)
	return h.div.class("overflow-hidden rounded-md border md:hidden").children(
		...(services.length === 0
			? [EmptyStateView(h, ctx, ctx.isMobile)]
			: Arr.map(groupServices(services, mode, sort), ([namespace, envGroups]) =>
					h.div.key(`m-${namespace}`).children(
						mode === "namespace"
							? HStack(h, {
									gap: "2",
									align: "center",
									className: stripClass("bar"),
								}).children(
									NamespaceLabel(h, namespace),
									Typography(h, { size: "xs", tone: "muted" }).children(
										serviceTally(envGroups),
									),
								)
							: null,
						...Arr.map(envGroups, ([environment, rows]) =>
							h.div.key(`m-${namespace}-${environment}`).children(
								HStack(h, {
									gap: "2",
									className: cn(
										"border-b bg-surface-sunken px-3 py-2",
										mode === "namespace" && "pl-6",
									),
								}).children(
									EnvironmentBadge(h, environment),
									Typography(h, { size: "xs", tone: "muted" }).children(
										countLabel(rows.length, "service"),
									),
								),
								...Arr.map(rows, row),
							),
						),
					),
				)),
	)
}

const SKELETON_COLUMNS = [
	{ header: "Service", skeleton: "w-32" },
	{ header: "P50", headClassName: "w-[6%]", skeleton: "w-12" },
	{ header: "P95", headClassName: "w-[9%]", skeleton: "w-14" },
	{ header: "P99", headClassName: "w-[7%]", skeleton: "w-12" },
	{ header: "Error rate", headClassName: "w-[12%]", skeleton: "h-8 w-full" },
	{ header: "Throughput", headClassName: "w-[12%]", skeleton: "h-8 w-full" },
	{ header: "Last deploy", headClassName: "w-[18%]", skeleton: "w-24" },
]

export const LoadingState = (h: H) =>
	h.div.class("space-y-4").children(
		TableSkeleton(h, {
			columns: SKELETON_COLUMNS,
			rows: 5,
			tableClassName: "w-full table-fixed",
			className: "hidden overflow-auto md:block",
		}),
		h.div
			.attrs({
				"aria-busy": "true",
				class: "flex flex-col gap-0 overflow-hidden rounded-md border md:hidden",
				"data-slot": "skeleton-list",
			})
			.children(
				...Arr.makeBy(5, () =>
					HStack(h, {
						gap: "3",
						align: "center",
						justify: "between",
						className: "border-b px-3 py-2.5 last:border-b-0",
					}).children(
						h.div
							.class("min-w-0 flex-1 space-y-1.5")
							.children(
								Skeleton(h, { className: "h-4 w-32" }),
								Skeleton(h, { className: "h-3 w-24" }),
							),
						Skeleton(h, { className: "h-4 w-12" }),
					),
				),
			),
	)

/** The shown rows, kept as one array while the overview, the health summary and the search are. */
const displayedOf = (() => {
	let last: Readonly<{
		overview: ReadonlyArray<ServiceRow>
		summary: HealthSummary | undefined
		search: Search
		services: ReadonlyArray<ServiceRow>
	}> | null = null
	return (overview: ReadonlyArray<ServiceRow>, ctx: TableContext): ReadonlyArray<ServiceRow> => {
		if (
			last !== null &&
			last.overview === overview &&
			last.summary === ctx.summary &&
			last.search === ctx.search
		)
			return last.services
		const services = displayedServices(overview, ctx.summary, ctx.search)
		last = { overview, summary: ctx.summary, search: ctx.search, services }
		return services
	}
})()

/** The loaded table: grouping control, desktop table, mobile list and the footer tally. */
export const ServicesTable = (
	h: H,
	ctx: TableContext,
	overview: ReadonlyArray<ServiceRow>,
	isWaiting: boolean,
) => {
	const services = displayedOf(overview, ctx)
	const hasNamespaces = Arr.some(services, (service) => service.serviceNamespace !== "")
	const mode = resolveGroupBy(ctx.search.groupBy, services, ctx.isNamespacePinned)
	const unhealthy = Arr.filter(services, (s) => healthOf(ctx.summary, s) === "unhealthy").length
	const degraded = Arr.filter(services, (s) => healthOf(ctx.summary, s) === "degraded").length
	const healthFilter = ctx.search.health
	return WithOverlays(
		h,
		{ orgId: ctx.orgId, nowMs: ctx.nowMs, timeZone: ctx.timeZone },
		services,
		(overlayKey) => [
			hasNamespaces
				? HStack(h, { align: "center", justify: "end" }).children(
						SegmentedSelect<"namespace" | "environment", Msg>(h, {
							options: [
								{ value: "namespace", label: "Namespace" },
								{ value: "environment", label: "Environment" },
							],
							value: mode,
							onChange: (groupBy) => Msg.ClickedGroupBy({ groupBy }),
							size: "sm",
							ariaLabel: "Group services by",
							className: "shrink-0",
						}),
					)
				: null,
			// A re-render that leaves the rows' inputs alone (a reload's busy state) reuses every row.
			...memoRows(h, ctx, services, mode, overlayKey),
			HStack(h, {
				align: "center",
				justify: "between",
				className: typographyClass({ size: "sm", tone: "muted" }),
			}).children(
				h.span.children(
					overview.length >= SERVICE_OVERVIEW_ROW_CAP
						? `Showing first ${SERVICE_OVERVIEW_ROW_CAP} services`
						: `Showing ${Arr.join(
								Arr.filter(
									[
										String(services.length),
										healthFilter,
										pluralize(services.length, "service"),
									],
									(part): part is string => part !== undefined && part !== "",
								),
								" ",
							)}`,
				),
				unhealthy > 0 || degraded > 0
					? Typography(h, { size: "xs" }).children(
							...(unhealthy > 0 ? [`${unhealthy} unhealthy`] : []),
							...(unhealthy > 0 && degraded > 0 ? [" · "] : []),
							...(degraded > 0 ? [`${degraded} degraded`] : []),
						)
					: null,
			),
		],
		(children) =>
			h.div
				.attrs({
					class: cn("space-y-4", refreshingClass(isWaiting)),
					"aria-busy": isWaiting ? "true" : undefined,
				})
				.children(...children),
	)
}

// --- the filter rail -----------------------------------------------------------------------------

export type RailState = Readonly<{
	search: Search
	sections: FilterSectionsModel
	summary: HealthSummary | undefined
	pinnedNamespace: string | null
	commitSummaries: Readonly<Record<string, CommitSummary>>
	isCommitLookupSettled: boolean
	isWaiting: boolean
}>

const toSections = (message: FilterSectionsMessage) => Msg.GotFilterSections({ message })

const FacetSection = (
	h: H,
	state: RailState,
	title: string,
	facet: Facet,
	options: ServicesFacets[Facet],
	excluded: ReadonlyArray<string> | undefined,
	isSearchable = false,
	labels: Pick<FilterSectionConfig<Msg>, "getOptionLabel" | "getOptionDescription" | "getOptionIcon"> = {},
) =>
	FilterSection(h, {
		title,
		options,
		selected: state.search[facet] ?? [],
		excluded: excluded ?? [],
		isSearchable,
		...labels,
		sections: state.sections,
		toSectionsMessage: toSections,
		onToggle: (name) => Msg.ToggledFacetOption({ facet, name }),
		onOnly: (name) => Msg.ClickedOnlyFacetOption({ facet, name }),
		onExclude: (name) => Msg.ClickedExcludeFacetOption({ facet, name }),
	})

const LoadedRail = (h: H, state: RailState, facets: ServicesFacets) => {
	const { search, summary } = state
	const hasFilters = hasActiveServiceFilters(search)
	if (
		!hasFilters &&
		summary === undefined &&
		facets.environments.length === 0 &&
		facets.namespaces.length === 0 &&
		facets.commitShas.length === 0
	)
		return FilterSidebarEmpty(h)
	const summaries = state.commitSummaries
	return FilterSidebarFrame(h, { isWaiting: state.isWaiting }).children(
		FilterSidebarHeader(h, hasFilters ? { onClear: Msg.ClickedClearAllFilters() } : {}),
		FilterSidebarBody(h, "services-filters", [
			summary === undefined
				? null
				: FilterSection(h, {
						title: "Health",
						options: Arr.map(HEALTH_LEVELS, (level) => ({
							name: level,
							count: summary.counts[level],
						})),
						selected: search.health === undefined ? [] : [search.health],
						sections: state.sections,
						toSectionsMessage: toSections,
						onToggle: (name) => Msg.ToggledHealthOption({ name }),
					}),
			FacetSection(
				h,
				state,
				"Environment",
				"environments",
				facets.environments,
				search.excludedEnvironments,
			),
			state.pinnedNamespace !== null
				? PinnedNamespaceNotice(h, state.pinnedNamespace, Msg.ClickedClearNamespacePin())
				: facets.namespaces.length > 0
					? FacetSection(
							h,
							state,
							"Namespace",
							"namespaces",
							facets.namespaces,
							search.excludedNamespaces,
							true,
						)
					: null,
			FacetSection(
				h,
				state,
				"Release",
				"commitShas",
				releaseOptions(facets.commitShas, summaries),
				search.excludedCommitShas,
				true,
				{
					getOptionLabel: releaseLabeler(summaries),
					getOptionIcon: (value) => releaseIcon(value, summaries),
					getOptionDescription: (value) =>
						releaseDescription(value, summaries, state.isCommitLookupSettled),
				},
			),
		]),
	)
}

export type FacetsRead =
	| Readonly<{ _tag: "Loading" }>
	| Readonly<{ _tag: "Failed"; failure: LoadFailure; overviewFailure: LoadFailure | undefined }>
	| Readonly<{ _tag: "Loaded"; facets: ServicesFacets }>

export const FiltersRail = (h: H, state: RailState, facets: FacetsRead) =>
	facets._tag === "Loading"
		? FilterSidebarLoading(h, 3)
		: facets._tag === "Failed"
			? FilterSidebarError(h, facets.failure, Msg.ClickedRetryFacets(), facets.overviewFailure)
			: LoadedRail(h, state, facets.facets)
