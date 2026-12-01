// Foldkit kit helpers and their Effect UI ports, read from the port files in
// `packages/views/src/kit` and `apps/web/src/native/kit` (each port names its Foldkit original).
import { lookup } from "./ast"

/** How the Foldkit call's arguments move onto the port. */
export type Lowering =
	/** `x(h, opts, kids)` to `X(h, opts, kids)`: the port takes children as its last argument. */
	| "optsKidsArg"
	/** `x(h, opts, kids)` to `X(h, opts).children(...kids)`. */
	| "optsChain"
	/** `x(h, kids, className?)` to `X(h, className?).children(...kids)`. */
	| "kidsClass"
	/** `x(h, className, kids)` to `X(h, className).children(...kids)`. */
	| "classKids"
	/** `x(h, label, kids, className?)` to `X(h, label, className?).children(...kids)`. */
	| "labelKidsClass"
	/** Same arguments. */
	| "same"
	/** `skeleton(h, className?, style?, element?)` to `Skeleton(h, { className, style, as })`. */
	| "skeleton"
	/** `badge(h, opts, kids)` to `Badge` / `BadgeButton` (`onClick`) / `BadgeLink` (`href`). */
	| "badge"
	/** `trigger(h, ...args)` spread into attributes, to `.attrs(Trigger(...args))`. */
	| "trigger"

export type KitEntry = Readonly<{
	port: string
	module: string
	lowering: Lowering
	/** The port returns the element's builder, so attributes can be chained on it. */
	builder: boolean
}>

const VIEWS = "@maple/views/kit/"
const WEB = "@/native/kit/"

const entry = (port: string, module: string, lowering: Lowering, builder = true): KitEntry => ({
	port,
	module,
	lowering,
	builder,
})

/** Keyed by the Foldkit module (`ui/<file>` or `page/kit/<file>`), then the helper's name. */
export const KIT = {
	"ui/button": {
		button: entry("Button", `${VIEWS}Button`, "optsKidsArg"),
		linkButton: entry("LinkButton", `${VIEWS}Button`, "optsKidsArg"),
	},
	"ui/display": {
		kbd: entry("Kbd", `${VIEWS}Display`, "classKids"),
		kbdGroup: entry("KbdGroup", `${VIEWS}Display`, "classKids"),
		badge: entry("Badge", `${VIEWS}Display`, "badge"),
		separator: entry("Separator", `${VIEWS}Display`, "same"),
		subtleSeparator: entry("SubtleSeparator", `${VIEWS}Display`, "same"),
		avatarFallback: entry("AvatarFallback", `${VIEWS}Display`, "same"),
	},
	"ui/detail-rail": {
		detailRailGroup: entry("DetailRailGroup", `${VIEWS}DetailRail`, "labelKidsClass"),
		detailRailRow: entry("DetailRailRow", `${VIEWS}DetailRail`, "optsChain"),
	},
	"ui/empty": {
		empty: entry("Empty", `${VIEWS}Empty`, "kidsClass"),
		emptyHeader: entry("EmptyHeader", `${VIEWS}Empty`, "kidsClass"),
		emptyTitle: entry("EmptyTitle", `${VIEWS}Empty`, "kidsClass"),
		emptyDescription: entry("EmptyDescription", `${VIEWS}Empty`, "kidsClass"),
		emptyContent: entry("EmptyContent", `${VIEWS}Empty`, "kidsClass"),
		emptyMedia: entry("EmptyMedia", `${VIEWS}Empty`, "optsChain"),
	},
	"ui/error-state": { errorState: entry("ErrorState", `${VIEWS}ErrorState`, "same") },
	"ui/eyebrow": { eyebrow: entry("Eyebrow", `${VIEWS}Eyebrow`, "optsKidsArg") },
	"ui/icon": { icon: entry("Icon", `${VIEWS}Icon`, "same") },
	"ui/inline-code": { inlineCode: entry("InlineCode", `${VIEWS}InlineCode`, "optsChain") },
	"ui/locked-control": { lockedControl: entry("LockedControl", `${VIEWS}LockedControl`, "same") },
	"ui/page-layout": {
		pageTitle: entry("PageTitle", `${VIEWS}PageLayout`, "optsChain"),
		pageDescription: entry("PageDescription", `${VIEWS}PageLayout`, "kidsClass"),
		pageHeader: entry("PageHeader", `${VIEWS}PageLayout`, "same", false),
		pageHeaderActions: entry("PageHeaderActions", `${VIEWS}PageLayout`, "kidsClass"),
	},
	"ui/panel": {
		panel: entry("Panel", `${VIEWS}Panel`, "optsChain"),
		panelTitle: entry("PanelTitle", `${VIEWS}Panel`, "kidsClass"),
		panelHeader: entry("PanelHeader", `${VIEWS}Panel`, "same"),
		panelBody: entry("PanelBody", `${VIEWS}Panel`, "kidsClass"),
		panelChartBody: entry("PanelChartBody", `${VIEWS}Panel`, "kidsClass"),
	},
	"ui/skeleton": {
		skeleton: entry("Skeleton", `${VIEWS}Skeleton`, "skeleton"),
		skeletonSlowNote: entry("SkeletonSlowNote", `${VIEWS}Skeleton`, "same"),
		skeletonList: entry("SkeletonList", `${VIEWS}Skeleton`, "same"),
		skeletonBlock: entry("SkeletonBlock", `${VIEWS}Skeleton`, "same"),
		skeletonMeter: entry("SkeletonMeter", `${VIEWS}Skeleton`, "same"),
		skeletonSwitch: entry("SkeletonSwitch", `${VIEWS}Skeleton`, "same"),
		skeletonLine: entry("SkeletonLine", `${VIEWS}Skeleton`, "same"),
	},
	"ui/stack": {
		hstack: entry("HStack", `${VIEWS}Stack`, "optsChain"),
		vstack: entry("VStack", `${VIEWS}Stack`, "optsChain"),
	},
	"ui/timestamp": {
		timestamp: entry("Timestamp", `${VIEWS}Timestamp`, "same"),
		timestampTrigger: entry("timestampTrigger", `${VIEWS}TooltipTrigger`, "trigger"),
	},
	"ui/tooltip-host": { tooltipTrigger: entry("tooltipTrigger", `${VIEWS}TooltipTrigger`, "trigger") },
	"ui/person-avatar": { personTrigger: entry("personTrigger", `${VIEWS}TooltipTrigger`, "trigger") },
	"ui/typography": { typography: entry("Typography", `${VIEWS}Typography`, "optsChain") },
	"ui/copy-button": { copyIndicator: entry("CopyIndicator", `${VIEWS}CopyButton`, "same") },
	"ui/alert": {
		alert: entry("Alert", `${VIEWS}Alert`, "optsChain"),
		alertTitle: entry("AlertTitle", `${VIEWS}Alert`, "kidsClass"),
		alertDescription: entry("AlertDescription", `${VIEWS}Alert`, "kidsClass"),
		alertAction: entry("AlertAction", `${VIEWS}Alert`, "kidsClass"),
	},
	"ui/message": {
		messageGroup: entry("MessageGroup", `${VIEWS}Message`, "kidsClass"),
		message: entry("Message", `${VIEWS}Message`, "optsChain"),
		messageAvatar: entry("MessageAvatar", `${VIEWS}Message`, "kidsClass"),
		messageContent: entry("MessageContent", `${VIEWS}Message`, "kidsClass"),
		messageFooter: entry("MessageFooter", `${VIEWS}Message`, "kidsClass"),
		messageHeader: entry("MessageHeader", `${VIEWS}Message`, "kidsClass"),
	},
	"ui/info-hint": { infoHint: entry("InfoHint", `${VIEWS}InfoHint`, "same") },
	"ui/spinner": { spinner: entry("Spinner", `${VIEWS}Spinner`, "same") },
	"ui/status-dot": { statusDot: entry("StatusDot", `${VIEWS}StatusDot`, "same") },
	"ui/status-label": { statusLabel: entry("StatusLabel", `${VIEWS}StatusLabel`, "same") },
	"ui/reveal-icon": { revealIcon: entry("RevealIcon", `${VIEWS}RevealIcon`, "same") },
	"ui/chart-frame": {
		chartNoData: entry("ChartNoData", `${VIEWS}ChartFrame`, "same"),
		chartFrameClass: entry("chartFrameClass", `${VIEWS}ChartFrame`, "same", false),
	},
	"ui/error-count-pill": { errorCountPill: entry("ErrorCountPill", `${VIEWS}ErrorCountPill`, "same") },
	"ui/crossfade": { crossfade: entry("Crossfade", `${VIEWS}Crossfade`, "same") },
	"ui/rolling-number": { rollingNumber: entry("RollingNumber", `${VIEWS}RollingNumber`, "same") },
	"ui/meter": {
		meter: entry("Meter", `${VIEWS}Meter`, "same"),
		segmentedBar: entry("SegmentedBar", `${VIEWS}Meter`, "same"),
		backdropBar: entry("BackdropBar", `${VIEWS}Meter`, "same", false),
		barFillClass: entry("barFillClass", `${VIEWS}Meter`, "same", false),
		levelMeter: entry("LevelMeter", `${VIEWS}Meter`, "same"),
	},
	"ui/chart-skeleton": { chartSkeleton: entry("ChartSkeleton", `${VIEWS}ChartSkeleton`, "same") },
	"ui/chart-skeleton-shapes": {
		heatmapGhost: entry("HeatmapGhost", `${VIEWS}ChartSkeletonShapes`, "same"),
		hbarGhost: entry("HbarGhost", `${VIEWS}ChartSkeletonShapes`, "same"),
		funnelGhost: entry("FunnelGhost", `${VIEWS}ChartSkeletonShapes`, "same"),
		dropoffGhost: entry("DropoffGhost", `${VIEWS}ChartSkeletonShapes`, "same"),
		pathsGhost: entry("PathsGhost", `${VIEWS}ChartSkeletonShapes`, "same"),
		pieGhost: entry("PieGhost", `${VIEWS}ChartSkeletonShapes`, "same"),
		gaugeGhost: entry("GaugeGhost", `${VIEWS}ChartSkeletonShapes`, "same"),
		statGhost: entry("StatGhost", `${VIEWS}ChartSkeletonShapes`, "same"),
	},
	"ui/chart-state": {
		chartEmpty: entry("ChartEmpty", `${VIEWS}ChartState`, "optsKidsArg"),
		chartError: entry("ChartError", `${VIEWS}ChartState`, "optsChain"),
		chartLoading: entry("ChartLoading", `${VIEWS}ChartState`, "same"),
		chartPlotArea: entry("ChartPlotArea", `${VIEWS}ChartState`, "labelKidsClass"),
	},
	"ui/error-section": { errorSectionView: entry("ErrorSection", `${VIEWS}ErrorSection`, "same") },
	"ui/signal-empty-state": {
		emptyActions: entry("EmptyActions", `${VIEWS}SignalEmptyState`, "kidsClass"),
		filteredEmpty: entry("FilteredEmpty", `${VIEWS}SignalEmptyState`, "same"),
		presenceLoading: entry("PresenceLoading", `${VIEWS}SignalEmptyState`, "same"),
		signalEmptyState: entry("SignalEmptyState", `${VIEWS}SignalEmptyState`, "same"),
	},
	"ui/toast-view": { regions: entry("ToastRegions", `${VIEWS}ToastView`, "same", false) },
	"page/kit/dashboard-page": {
		dashboardPage: entry("DashboardPage", `${WEB}DashboardPage`, "optsKidsArg"),
	},
	"page/kit/detail-header": {
		detailTitle: entry("DetailTitle", `${WEB}DetailHeader`, "same"),
		detailTitleSkeleton: entry("DetailTitleSkeleton", `${WEB}DetailHeader`, "same"),
	},
	"page/kit/session-grants": { gatedControl: entry("GatedControl", `${WEB}GatedControl`, "same", false) },
	"page/kit/relative-time": {
		relativeTime: entry("RelativeTime", `${WEB}RelativeTime`, "same"),
		listRelativeTime: entry("ListRelativeTime", `${WEB}RelativeTime`, "same"),
	},
	"page/kit/resource-not-found": {
		resourceNotFound: entry("ResourceNotFound", `${WEB}ResourceNotFound`, "same"),
	},
	"page/kit/section-heading": { sectionHeading: entry("SectionHeading", `${WEB}SectionHeading`, "same") },
} satisfies Readonly<Record<string, Readonly<Record<string, KitEntry>>>>

/** Known stateful Foldkit pieces whose port is a component, not a helper (by name, or `module.view`). */
export const COMPONENT_PORTS = {
	"ui/copy-button.view":
		"CopyButton.view is the `CopyButton` component now: `CopyButton(h, { props: { value, label, ... }, onEmit: { Copied, FailedCopy } })` from @maple/views/kit/CopyButton; its model leaves the page",
	copyButton:
		"copyButton is the `CopyButton` component now: `CopyButton(h, { props, onEmit })` (@maple/views/kit/CopyButton)",
} as const satisfies Readonly<Record<string, string>>

/**
 * The kit module key of an import source: `@maple/views/ui/button` is `ui/button`, and any path
 * ending in `page/kit/<file>` or a relative `kit/<file>` from a page is `page/kit/<file>`.
 */
export const kitModuleOf = (source: string): string | undefined => {
	const views = /^@maple\/views\/ui\/([\w-]+)$/.exec(source)
	if (views !== null) return `ui/${views[1]}`
	const relativeUi = /(?:^|\/)ui\/([\w-]+)$/.exec(source)
	if (relativeUi !== null && source.startsWith(".")) return `ui/${relativeUi[1]}`
	const page = /(?:^|\/)(?:page\/)?kit\/([\w-]+)$/.exec(source)
	if (page !== null && (source.startsWith(".") || source.startsWith("@/page/")))
		return `page/kit/${page[1]}`
	return undefined
}

/** The port of a Foldkit helper, by its kit module and name. */
export const kitEntry = (module: string, name: string): KitEntry | undefined => {
	const helpers: Readonly<Record<string, KitEntry>> | undefined = lookup(KIT, module)
	return helpers === undefined ? undefined : lookup(helpers, name)
}
