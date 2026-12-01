// Foldkit kit helpers and their Effect UI ports, read from the port files in
// `packages/views/src/kit` and `apps/web/src/native/kit` (each port names its Foldkit original).
import { lookup } from "./ast"

/** How the Foldkit call's arguments move onto the port. */
export type Lowering =
	/** `x(h, opts, kids)` to `X(h, opts, kids)`: the port takes children as its last argument. */
	| "optsKidsArg"
	/** `x(h, opts, kids)` to `X(h, opts).children(...kids)`. */
	| "optsChain"
	/** `x(h, kids, className?, attributes?)` to `X(h, className?)`, the attributes chained, `.children(...kids)`. */
	| "kidsClass"
	/** `x(h, kids, className?, attributes?)` to `X(h, kids, className?)`, the attributes chained. */
	| "kidsArgClass"
	/** `x(h, kids, ...args)` to `X(h, ...args).children(...kids)`. */
	| "kidsRest"
	/** `x(h, kids, opts?)` to `X(h, opts?).children(...kids)`. */
	| "kidsOpts"
	/** `x(h, opts, attributes?)` to `X(h, opts)`, the attributes chained. */
	| "optsAttrs"
	/** `x(h, className, kids)` to `X(h, className).children(...kids)`. */
	| "classKids"
	/** `x(h, label, kids, className?, attributes?)` to `X(h, label, className?).children(...kids)`. */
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
	/**
	 * The option that is the click (`key`, `onClick` by default) moves to `.on("click", ...)`; with a
	 * click, `port` replaces the port (a button form) and `set` adds an option (`as: "button"`).
	 */
	click?: Readonly<{ key?: string; port?: string; set?: string }> | undefined
}>

const VIEWS = "@maple/views/kit/"
const WEB = "@/native/kit/"

const entry = (port: string, module: string, lowering: Lowering, builder = true): KitEntry => ({
	port,
	module,
	lowering,
	builder,
})

/** A port whose Foldkit click option becomes `.on("click", ...)`. */
const clicked = (
	port: string,
	module: string,
	lowering: Lowering,
	click: NonNullable<KitEntry["click"]> = {},
): KitEntry => ({ port, module, lowering, builder: true, click })

/** Keyed by the Foldkit module (`ui/<file>` or `page/kit/<file>`), then the helper's name. */
export const KIT = {
	"ui/accent-card": { accentCard: entry("AccentCard", `${VIEWS}AccentCard`, "optsChain") },
	"ui/action-bar": { actionBar: entry("ActionBar", `${VIEWS}ActionBar`, "same") },
	"ui/bordered-box": { borderedBox: entry("BorderedBox", `${VIEWS}BorderedBox`, "optsChain") },
	"ui/breadcrumb": {
		breadcrumb: entry("Breadcrumb", `${VIEWS}Breadcrumb`, "classKids"),
		breadcrumbList: entry("BreadcrumbList", `${VIEWS}Breadcrumb`, "classKids"),
		breadcrumbItem: entry("BreadcrumbItem", `${VIEWS}Breadcrumb`, "optsChain"),
		breadcrumbLink: entry("BreadcrumbLink", `${VIEWS}Breadcrumb`, "optsChain"),
		breadcrumbPage: entry("BreadcrumbPage", `${VIEWS}Breadcrumb`, "classKids"),
		breadcrumbSeparator: entry("BreadcrumbSeparator", `${VIEWS}Breadcrumb`, "same"),
		breadcrumbEllipsis: entry("BreadcrumbEllipsis", `${VIEWS}Breadcrumb`, "same"),
	},
	"ui/card": {
		card: entry("Card", `${VIEWS}Card`, "kidsClass"),
		cardHeader: entry("CardHeader", `${VIEWS}Card`, "kidsClass"),
		cardTitle: entry("CardTitle", `${VIEWS}Card`, "kidsClass"),
		cardDescription: entry("CardDescription", `${VIEWS}Card`, "kidsClass"),
		cardPanel: entry("CardPanel", `${VIEWS}Card`, "kidsClass"),
		cardFooter: entry("CardFooter", `${VIEWS}Card`, "kidsClass"),
		cardAction: entry("CardAction", `${VIEWS}Card`, "kidsClass"),
	},
	"ui/card-button": {
		cardButton: clicked("CardButton", `${VIEWS}CardButton`, "optsChain"),
		cardLink: entry("CardLink", `${VIEWS}CardButton`, "optsChain"),
	},
	"ui/collapsible": {
		collapsible: entry("CollapsibleView", `${VIEWS}Collapsible`, "optsKidsArg"),
		collapsibleTrigger: clicked("CollapsibleTrigger", `${VIEWS}Collapsible`, "optsChain", {
			key: "onToggle",
		}),
	},
	"ui/column": { column: entry("Column", `${VIEWS}Column`, "optsChain") },
	"ui/grid": { grid: entry("Grid", `${VIEWS}Grid`, "optsChain") },
	"ui/heading": { heading: entry("Heading", `${VIEWS}Heading`, "optsChain") },
	"ui/icon-button": { iconButton: entry("IconButton", `${VIEWS}IconButton`, "optsKidsArg") },
	"ui/item": {
		itemGroup: entry("ItemGroup", `${VIEWS}Item`, "kidsClass"),
		item: entry("Item", `${VIEWS}Item`, "optsChain"),
		itemMedia: entry("ItemMedia", `${VIEWS}Item`, "optsChain"),
		itemContent: entry("ItemContent", `${VIEWS}Item`, "kidsClass"),
		itemTitle: entry("ItemTitle", `${VIEWS}Item`, "kidsClass"),
		itemActions: entry("ItemActions", `${VIEWS}Item`, "kidsClass"),
		itemDescription: entry("ItemDescription", `${VIEWS}Item`, "kidsRest"),
		mediaCard: entry("MediaCard", `${VIEWS}Item`, "labelKidsClass"),
	},
	"ui/key-value": {
		keyValueList: entry("KeyValueList", `${VIEWS}KeyValue`, "optsChain"),
		keyValue: entry("KeyValue", `${VIEWS}KeyValue`, "optsKidsArg"),
	},
	"ui/lane-link": { laneLink: entry("LaneLink", `${VIEWS}LaneLink`, "optsChain") },
	"ui/list-footer": {
		listFooter: entry("ListFooter", `${VIEWS}ListFooter`, "same", false),
		loadingMoreRow: entry("LoadingMoreRow", `${VIEWS}ListFooter`, "same"),
	},
	"ui/list-row": {
		listRow: clicked("ListRow", `${VIEWS}ListRow`, "optsAttrs", { set: 'as: "button"' }),
	},
	"ui/pressable": { pressable: clicked("Pressable", `${VIEWS}Pressable`, "optsChain") },
	"ui/refresh-button": { refreshButton: entry("RefreshButton", `${VIEWS}RefreshButton`, "same") },
	"ui/row-focus": {
		rowFocusAttributes: entry("rowFocusAttributes", `${VIEWS}RowFocus`, "trigger"),
	},
	"ui/scroll-region": {
		scrollRegion: entry("ScrollRegion", `${VIEWS}ScrollRegion`, "optsChain"),
		fillRegion: entry("FillRegion", `${VIEWS}ScrollRegion`, "optsChain"),
	},
	"ui/selectable-row": {
		selectableRow: clicked("SelectableRow", `${VIEWS}SelectableRow`, "optsChain"),
	},
	"ui/setting-row": { settingRow: entry("SettingRow", `${VIEWS}SettingRow`, "optsChain") },
	"ui/spaced": { spaced: entry("Spaced", `${VIEWS}Spaced`, "optsChain") },
	"ui/table": {
		table: entry("Table", `${VIEWS}Table`, "optsChain"),
		tableHeader: entry("TableHeader", `${VIEWS}Table`, "kidsOpts"),
		tableBody: entry("TableBody", `${VIEWS}Table`, "kidsClass"),
		tableRow: entry("TableRow", `${VIEWS}Table`, "kidsClass"),
		tableGroupRow: entry("TableGroupRow", `${VIEWS}Table`, "optsKidsArg"),
		tableHead: entry("TableHead", `${VIEWS}Table`, "kidsArgClass"),
		tableCell: entry("TableCell", `${VIEWS}Table`, "kidsClass"),
		truncatedTableCell: entry("TruncatedTableCell", `${VIEWS}Table`, "kidsClass"),
		wrappingTableCell: entry("WrappingTableCell", `${VIEWS}Table`, "kidsClass"),
		numericTableCell: entry("NumericTableCell", `${VIEWS}Table`, "kidsClass"),
		laneTableCell: entry("LaneTableCell", `${VIEWS}Table`, "labelKidsClass"),
		divTableHead: entry("DivTableHead", `${VIEWS}Table`, "optsChain"),
		rowLink: entry("RowLink", `${VIEWS}Table`, "optsChain"),
		rowNameLink: entry("RowNameLink", `${VIEWS}Table`, "optsChain"),
		ariaSort: entry("ariaSort", `${VIEWS}Table`, "trigger"),
		sortButton: clicked("SortButton", `${VIEWS}Table`, "optsKidsArg"),
	},
	"ui/table-skeleton": { tableSkeleton: entry("TableSkeleton", `${VIEWS}TableSkeleton`, "same") },
	"ui/text-link": {
		textLink: clicked("TextLink", `${VIEWS}TextLink`, "optsChain", { port: "TextLinkButton" }),
	},
	"ui/values": {
		emptyValue: entry("EmptyValue", `${VIEWS}Values`, "same"),
		measure: entry("Measure", `${VIEWS}Values`, "same", false),
		latencyValue: entry("LatencyValue", `${VIEWS}Values`, "same"),
		errorRateValue: entry("ErrorRateValue", `${VIEWS}Values`, "same"),
		serviceDot: entry("ServiceDot", `${VIEWS}Values`, "same"),
	},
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
	"ui/person-avatar": {
		personTrigger: entry("personTrigger", `${VIEWS}TooltipTrigger`, "trigger"),
		personAvatar: entry("PersonAvatar", `${VIEWS}PersonAvatar`, "same"),
		personLabel: entry("PersonLabel", `${VIEWS}PersonAvatar`, "same"),
		personCard: entry("PersonCard", `${VIEWS}PersonAvatar`, "same"),
		personAvatarStack: entry("PersonAvatarStack", `${VIEWS}PersonAvatar`, "same"),
	},
	"ui/identity-label": { identityLabel: entry("IdentityLabel", `${VIEWS}IdentityLabel`, "kidsRest") },
	"ui/middle-truncate": { middleTruncate: entry("MiddleTruncate", `${VIEWS}MiddleTruncate`, "same") },
	"ui/service-label": { serviceLabel: entry("ServiceLabel", `${VIEWS}ServiceLabel`, "same") },
	"ui/http-method-badge": { httpMethodBadge: entry("HttpMethodBadge", `${VIEWS}HttpMethodBadge`, "same") },
	"ui/http-span-label": { httpSpanLabel: entry("HttpSpanLabel", `${VIEWS}HttpSpanLabel`, "same") },
	"ui/truncated-id": { truncatedId: entry("TruncatedId", `${VIEWS}TruncatedId`, "same") },
	"ui/truncated-text": { truncatedText: entry("TruncatedText", `${VIEWS}TruncatedText`, "same") },
	"ui/tone-glyph": { toneGlyph: entry("ToneGlyph", `${VIEWS}ToneGlyph`, "same") },
	"ui/manifest-glyph": { manifestGlyph: entry("ManifestGlyph", `${VIEWS}ManifestGlyph`, "same") },
	"ui/docs-link": { docsLink: entry("DocsLink", `${VIEWS}DocsLink`, "same") },
	"ui/nav-rail-row": {
		navRailRow: clicked("NavRailRow", `${VIEWS}NavRailRow`, "optsChain", { port: "NavRailButton" }),
	},
	"ui/trace": {
		trace: entry("Trace", `${VIEWS}Trace`, "kidsRest"),
		traceLine: entry("TraceLine", `${VIEWS}Trace`, "optsChain"),
		traceIcon: entry("TraceIcon", `${VIEWS}Trace`, "kidsClass"),
		traceTitle: entry("TraceTitle", `${VIEWS}Trace`, "kidsClass"),
		traceDescription: entry("TraceDescription", `${VIEWS}Trace`, "kidsClass"),
		traceCollapsible: entry("TraceCollapsible", `${VIEWS}Trace`, "same"),
	},
	"ui/trace-badges": {
		traceStatusBadge: entry("TraceStatusBadge", `${VIEWS}TraceBadges`, "same"),
		servicePills: entry("ServicePills", `${VIEWS}TraceBadges`, "same", false),
		traceIdBadge: entry("TraceIdBadge", `${VIEWS}TraceBadges`, "same"),
	},
	"ui/answer-trail": { answerTrail: entry("AnswerTrail", `${VIEWS}AnswerTrail`, "same") },
	"ui/message-scroller": {
		messageScroller: entry("MessageScroller", `${VIEWS}MessageScroller`, "optsChain"),
		messageScrollerViewport: entry("MessageScrollerViewport", `${VIEWS}MessageScroller`, "optsChain"),
		messageScrollerContent: entry("MessageScrollerContent", `${VIEWS}MessageScroller`, "optsChain"),
		messageScrollerButton: entry("MessageScrollerButton", `${VIEWS}MessageScroller`, "same"),
	},
	"ui/code-editor": { codeEditor: entry("CodeEditor", `${VIEWS}CodeEditor`, "same") },
	"ui/sql-editor": { sqlEditor: entry("SqlEditor", `${VIEWS}SqlEditor`, "same") },
	"ui/stack-frames": { stackFrameList: entry("StackFrameList", `${VIEWS}StackFrames`, "same") },
	"ui/sidebar": {
		sidebarHeader: entry("SidebarHeader", `${VIEWS}Sidebar`, "kidsClass"),
		sidebarFooter: entry("SidebarFooter", `${VIEWS}Sidebar`, "kidsClass"),
		sidebarGroup: entry("SidebarGroup", `${VIEWS}Sidebar`, "classKids"),
		sidebarGroupLabel: entry("SidebarGroupLabel", `${VIEWS}Sidebar`, "classKids"),
		sidebarGroupToggle: clicked("SidebarGroupToggle", `${VIEWS}Sidebar`, "optsAttrs", {
			key: "onToggle",
		}),
		sidebarGroupAction: entry("SidebarGroupAction", `${VIEWS}Sidebar`, "optsChain"),
		sidebarSeparator: entry("SidebarSeparator", `${VIEWS}Sidebar`, "same"),
		sidebarMenu: entry("SidebarMenu", `${VIEWS}Sidebar`, "classKids"),
		sidebarMenuItem: entry("SidebarMenuItem", `${VIEWS}Sidebar`, "classKids"),
		sidebarMenuBadge: entry("SidebarMenuBadge", `${VIEWS}Sidebar`, "kidsClass"),
		sidebarMenuSub: entry("SidebarMenuSub", `${VIEWS}Sidebar`, "same"),
		sidebarMenuButton: entry("SidebarMenuButton", `${VIEWS}Sidebar`, "optsChain"),
		sidebarMenuSubButton: entry("SidebarMenuSubButton", `${VIEWS}Sidebar`, "optsChain"),
		sidebarInset: entry("SidebarInset", `${VIEWS}Sidebar`, "kidsClass"),
		sidebarTrigger: entry("SidebarTrigger", `${VIEWS}Sidebar`, "same"),
		sidebarMobile: entry("SidebarMobile", `${VIEWS}Sidebar`, "optsKidsArg"),
	},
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
	"ui/mini-bars": { miniBars: entry("MiniBars", `${VIEWS}MiniBars`, "same") },
	"ui/tone-bars": { toneBars: entry("ToneBars", `${VIEWS}ToneBars`, "same") },
	"ui/delta": { delta: entry("Delta", `${VIEWS}Delta`, "same") },
	"ui/stat-figure": { statFigure: entry("StatFigure", `${VIEWS}StatFigure`, "same") },
	"ui/metric-type": { metricTypeBadge: entry("MetricTypeBadge", `${VIEWS}MetricType`, "same") },
	"ui/marker": {
		marker: entry("Marker", `${VIEWS}Marker`, "optsChain"),
		markerIcon: entry("MarkerIcon", `${VIEWS}Marker`, "kidsClass"),
		markerContent: entry("MarkerContent", `${VIEWS}Marker`, "kidsClass"),
	},
	"ui/swatch": { swatch: entry("Swatch", `${VIEWS}Swatch`, "same") },
	"ui/qr-code": { qrCode: entry("QrCode", `${VIEWS}QrCode`, "same") },
	"ui/drag-grip": { dragGrip: entry("DragGrip", `${VIEWS}DragGrip`, "same") },
	"ui/contribution-calendar": {
		contributionCalendar: entry("ContributionCalendar", `${VIEWS}ContributionCalendar`, "same"),
	},
	"ui/shift-timeline": { shiftTimeline: entry("ShiftTimeline", `${VIEWS}ShiftTimeline`, "same") },
	"ui/color-picker": { colorPicker: entry("ColorPicker", `${VIEWS}ColorPicker`, "same") },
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
	"ui/tabs-view.view":
		"TabsView.view is `TabsView(h, { idBase, values, selected, labels, panel, onSelect })` from @maple/views/kit/Tabs now: the page's Model keeps `selected` and sets it on `onSelect`; the Tabs submodel leaves the page",
	radioCard:
		"radioCard is `ControlCard(h, { inputId, isChecked, tone })` from @maple/views/kit/ControlCard now, with the ported radio as its first child",
	checkboxCard:
		"checkboxCard is `ControlCard(h, { inputId, isChecked, tone })` from @maple/views/kit/ControlCard now, with the ported checkbox as its first child",
	"ui/calendar-view.view":
		"calendar-view's view is the `Calendar` component now: `Calendar(h, { props: { today, selected, initialMonth }, onEmit: { Picked } })` from @maple/views/kit/Calendar; the page keeps the selected day, the month and focus leave its model",
	"ui/resizable.view":
		"Resizable.view is `Resizable(h, { model, onMessage, withHandle, className }, panels)` from @maple/views/kit/Resizable: the page keeps `Model` and folds each `Message` with `update`; panels are children, not `toPanels`",
	sidebarWrapper:
		"sidebarWrapper(h, kids, attributes, className) is `SidebarWrapper(h, className)` from @maple/views/kit/Sidebar: chain the attributes, then `.children(...kids)`",
	sidebarDesktop:
		"sidebarDesktop(h, state, kids, className, isInstant) is `SidebarDesktop(h, { state, className, isInstant }, kids)` from @maple/views/kit/Sidebar",
	sidebarRail:
		'sidebarRail(h, onToggle) is `SidebarRail(h).on("click", onToggle)` from @maple/views/kit/Sidebar',
	sidebarGroupContent:
		"sidebarGroupContent(h, kids, attributes) is `SidebarGroupContent(h)` from @maple/views/kit/Sidebar: chain the attributes, then `.children(...kids)`",
	sidebarContent:
		"sidebarContent(h, kids, viewportAttributes) is `SidebarContent(h, kids)` from @maple/views/kit/Sidebar: chain the viewport attributes (its measuring Mount) on what it returns",
	messageScrollerItem:
		"messageScrollerItem(h, key, options, kids) is `MessageScrollerItem(h, key, options).children(...kids)` from @maple/views/kit/MessageScroller",
	splitPageRails:
		"splitPageRails reads a Foldkit VNode tree; an Effect UI page hands its rails to the shell as their own views instead",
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
