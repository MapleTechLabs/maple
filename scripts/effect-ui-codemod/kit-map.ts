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
	/** `x(h, a, b, kids, className?)` to `X(h, a, b, className?).children(...kids)`. */
	| "pairKidsClass"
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
	click?:
		| Readonly<{
				key?: string
				port?: string
				set?: string
				/** The Foldkit click bubbled unless `stopPropagation: true`: a TODO marks every other call. */
				bubbledByDefault?: boolean
		  }>
		| undefined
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
		emptyMessage: entry("EmptyMessage", `${VIEWS}EmptyMessage`, "optsChain"),
	},
	"ui/rule": { dividedList: entry("DividedList", `${VIEWS}Rule`, "optsChain") },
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
	// Overlays: the stateful parts (Dialog, Popover, Tooltip, HoverCard) are components, below.
	"ui/dialog-view": {
		dialogHeader: entry("DialogHeader", `${VIEWS}DialogView`, "labelKidsClass"),
		dialogTitle: entry("DialogTitle", `${VIEWS}DialogView`, "pairKidsClass"),
		dialogDescription: entry("DialogDescription", `${VIEWS}DialogView`, "pairKidsClass"),
		dialogFooter: entry("DialogFooter", `${VIEWS}DialogView`, "labelKidsClass"),
		dialogFooterHint: entry("DialogFooterHint", `${VIEWS}DialogView`, "same"),
	},
	"ui/popover": {
		popoverTitle: entry("PopoverTitle", `${VIEWS}Popover`, "labelKidsClass"),
		popoverDescription: entry("PopoverDescription", `${VIEWS}Popover`, "labelKidsClass"),
	},
	"ui/form-dialog": { formDialogForm: entry("FormDialogForm", `${VIEWS}FormDialog`, "labelKidsClass") },
	// Menus: the stateful menus (`Menu`, `ContextMenu`, `NavigationMenu`) are components, below.
	"ui/dropdown-menu": {
		menuGroup: entry("MenuGroup", `${VIEWS}DropdownMenu`, "same"),
		menuItem: entry("MenuItem", `${VIEWS}DropdownMenu`, "optsKidsArg"),
		menuSeparator: entry("MenuSeparator", `${VIEWS}DropdownMenu`, "same"),
		menuShortcut: entry("MenuShortcut", `${VIEWS}DropdownMenu`, "same"),
		menuRadioGroup: entry("MenuRadioGroup", `${VIEWS}DropdownMenu`, "same"),
	},
	"ui/context-menu-view": {
		idleTrigger: entry("ContextMenuIdleTrigger", `${VIEWS}ContextMenuView`, "optsKidsArg"),
	},
	"ui/command": {
		commandGroup: entry("CommandGroup", `${VIEWS}Command`, "optsKidsArg"),
		commandHints: entry("CommandHints", `${VIEWS}Command`, "same", false),
		commandOption: entry("CommandOption", `${VIEWS}Command`, "optsKidsArg"),
		commandListbox: entry("CommandListbox", `${VIEWS}Command`, "optsKidsArg"),
		commandEmpty: entry("CommandEmpty", `${VIEWS}Command`, "optsKidsArg"),
	},
	// Select and combobox: the stateful views take a running `Select` / `Combobox`'s parts, below.
	"ui/native-select": { nativeSelect: entry("NativeSelect", `${VIEWS}NativeSelect`, "optsKidsArg") },
	"ui/combobox-view": {
		dismissButton: entry("DismissButton", `${VIEWS}ComboboxView`, "same"),
		chipsInput: entry("ComboboxChipsInput", `${VIEWS}ComboboxView`, "same"),
	},
	// Form controls.
	"ui/label": { label: entry("Label", `${VIEWS}Label`, "optsChain") },
	"ui/input": { input: entry("Input", `${VIEWS}Input`, "same") },
	"ui/textarea": { textarea: entry("Textarea", `${VIEWS}Textarea`, "same") },
	"ui/field": {
		field: entry("Field", `${VIEWS}Field`, "optsChain"),
		fieldLabel: entry("FieldLabel", `${VIEWS}Field`, "optsChain"),
		fieldGroupLabel: entry("FieldGroupLabel", `${VIEWS}Field`, "optsChain"),
		input: entry("FieldInput", `${VIEWS}Field`, "same"),
		fieldDescription: entry("FieldDescription", `${VIEWS}Field`, "optsChain"),
		fieldError: entry("FieldError", `${VIEWS}Field`, "optsChain"),
		fieldErrorText: entry("FieldErrorText", `${VIEWS}Field`, "optsChain"),
	},
	"ui/input-group": {
		inputGroup: entry("InputGroup", `${VIEWS}InputGroup`, "optsChain"),
		inputGroupAddon: entry("InputGroupAddon", `${VIEWS}InputGroup`, "optsChain"),
		inputGroupText: entry("InputGroupText", `${VIEWS}InputGroup`, "optsChain"),
		inputGroupButton: entry("InputGroupButton", `${VIEWS}InputGroup`, "optsKidsArg"),
		inputGroupInput: entry("InputGroupInput", `${VIEWS}InputGroup`, "same"),
	},
	"ui/file-input": { fileInput: entry("FileInput", `${VIEWS}FileInput`, "same") },
	"ui/search-input": { searchInput: entry("SearchInput", `${VIEWS}SearchInput`, "same") },
	"ui/compact-search-input": {
		compactSearchInput: entry("CompactSearchInput", `${VIEWS}CompactSearchInput`, "same"),
	},
	"ui/bare-input": { bareInput: entry("BareInput", `${VIEWS}BareInput`, "same") },
	"ui/inline-rename-input": {
		inlineRenameInput: entry("InlineRenameInput", `${VIEWS}InlineRenameInput`, "same"),
	},
	"ui/choice-card": { choiceCard: entry("ChoiceCard", `${VIEWS}ChoiceCard`, "optsKidsArg") },
	"ui/radio-group": { radioGroup: entry("RadioGroup", `${VIEWS}RadioGroup`, "optsChain") },
	"ui/switch": { switchControl: entry("SwitchControl", `${VIEWS}Switch`, "same", false) },
	"ui/toggle": {
		toggle: entry("Toggle", `${VIEWS}Toggle`, "optsKidsArg"),
		togglePrimitive: entry("TogglePrimitive", `${VIEWS}Toggle`, "optsKidsArg"),
	},
	"ui/toggle-group": {
		controlledView: entry("ControlledToggleGroup", `${VIEWS}ToggleGroup`, "same"),
	},
	"ui/segmented-select": {
		segmentedSelect: entry("SegmentedSelect", `${VIEWS}SegmentedSelect`, "same"),
		multiSegmentedSelect: entry("MultiSegmentedSelect", `${VIEWS}SegmentedSelect`, "same"),
	},
	"ui/otp-field": { otpFieldSeparator: entry("OtpFieldSeparator", `${VIEWS}OtpField`, "same") },
	"ui/attributes/attribute-row": {
		attributeFilterAction: clicked(
			"AttributeFilterAction",
			`${VIEWS}attributes/AttributeRow`,
			"optsAttrs",
			{
				bubbledByDefault: true,
			},
		),
	},
	"ui/filters/active-filter-chips": {
		activeFilterChips: entry("ActiveFilterChips", `${VIEWS}filters/ActiveFilterChips`, "same", false),
	},
	"ui/filters/excluded-empty-hint": {
		excludedEmptyHint: entry("ExcludedEmptyHint", `${VIEWS}filters/ExcludedEmptyHint`, "same", false),
	},
	"ui/filters/pinned-namespace-notice": {
		pinnedNamespaceNotice: entry(
			"PinnedNamespaceNotice",
			`${VIEWS}filters/PinnedNamespaceNotice`,
			"same",
		),
	},
	"ui/filters/filter-section": {
		filterSection: entry("FilterSection", `${VIEWS}filters/FilterSection`, "same", false),
		singleCheckboxFilter: entry("SingleCheckboxFilter", `${VIEWS}filters/FilterSection`, "same"),
		filterDescriptionMark: entry("FilterDescriptionMark", `${VIEWS}filters/FilterSection`, "same"),
	},
	"ui/filters/filter-sidebar": {
		filterSidebarFrame: entry("FilterSidebarFrame", `${VIEWS}filters/FilterSidebar`, "optsChain"),
		filterSidebarHeader: entry("FilterSidebarHeader", `${VIEWS}filters/FilterSidebar`, "same"),
		filterSidebarGroupLabel: entry("FilterSidebarGroupLabel", `${VIEWS}filters/FilterSidebar`, "same"),
		filterSidebarDivider: entry("FilterSidebarDivider", `${VIEWS}filters/FilterSidebar`, "same"),
		filterSidebarBody: entry("FilterSidebarBody", `${VIEWS}filters/FilterSidebar`, "same", false),
		filterSidebarLoading: entry("FilterSidebarLoading", `${VIEWS}filters/FilterSidebar`, "same"),
		filterSidebarEmpty: entry("FilterSidebarEmpty", `${VIEWS}filters/FilterSidebar`, "same"),
		filterSidebarError: entry("FilterSidebarError", `${VIEWS}filters/FilterSidebar`, "same"),
	},
	"ui/filters/range-filter-section": {
		rangeFilterSection: entry("RangeFilterSection", `${VIEWS}filters/RangeFilterSection`, "same"),
	},
	"ui/filters/range-histogram": {
		rangeHistogram: entry("RangeHistogram", `${VIEWS}filters/RangeHistogram`, "same", false),
	},
	"ui/logs/highlight": {
		highlightedText: entry("HighlightedText", `${VIEWS}logs/Highlight`, "same", false),
	},
	"ui/logs/log-message": {
		truncationNote: entry("TruncationNote", `${VIEWS}logs/LogMessage`, "same"),
		cappedCode: entry("CappedCode", `${VIEWS}logs/LogMessage`, "same", false),
		logMessageView: entry("LogMessageView", `${VIEWS}logs/LogMessage`, "same"),
	},
	"ui/logs/severity-badge": { severityBadge: entry("SeverityBadge", `${VIEWS}logs/SeverityBadge`, "same") },
	"charts/heatmap-legend": {
		heatmapLegend: entry("HeatmapLegend", `${VIEWS}charts/HeatmapLegend`, "same"),
	},
	"charts/linked-cursor": {
		linkedCursorOverlay: entry("LinkedCursorOverlay", `${VIEWS}charts/LinkedCursor`, "same"),
	},
	"charts/fixed-metric-legend": {
		fixedMetricLegend: entry("FixedMetricLegend", `${VIEWS}charts/FixedMetricLegend`, "same"),
	},
	"charts/exemplar-overlay": {
		exemplarOverlay: entry("ExemplarOverlay", `${VIEWS}charts/ExemplarOverlay`, "same"),
	},
	"charts/paths-tooltip": {
		pathsTooltip: entry("PathsTooltip", `${VIEWS}charts/PathsTooltip`, "same"),
	},
	// Trace views and profiles: `@maple/views/traces/<file>` and `@maple/views/profiles/<file>`.
	"traces/depth-controls": {
		depthControls: entry("DepthControls", `${VIEWS}traces/DepthControls`, "same"),
	},
	"traces/span-panel/error-section": {
		errorSection: entry("SpanErrorSection", `${VIEWS}traces/SpanPanelParts`, "same"),
	},
	"profiles/profile-flamegraph-view": {
		topFunctionsTable: entry("TopFunctionsTable", `${VIEWS}profiles/ProfileFlamegraph`, "same"),
	},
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
		"radioCard is `RadioCard(h, { config, value, tone }, children)` from @maple/views/kit/ControlCard now; `config` is the kit `RadioGroupConfig` (`value`, `items`, `onSelect`, `onMove`), not the Foldkit submodel's",
	checkboxCard:
		"checkboxCard is `CheckboxCard(h, { checkbox, tone }, children)` from @maple/views/kit/ControlCard now; `checkbox` is the kit `Checkbox`'s options (`id`, `inputId`, `isChecked`, `onToggle`)",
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
	// Overlays
	"ui/dialog.view":
		"Dialog.view is the `Dialog` component now: `Dialog(h, { key, props: { id, kind, open }, onEmit: { RequestedOpen, RequestedClose }, view: (dialog) => ... })` from @maple/views/kit/Dialog, drawn with `DialogPortal(h, dialog)` from @maple/views/kit/DialogView; the page owns `open`",
	"ui/dialog-view.view":
		"DialogView.view is `DialogPortal(h, dialog, options)?.children(content)` from @maple/views/kit/DialogView, inside the `Dialog` component's view",
	dialogPanel:
		"dialogPanel is `DialogPanel(h, kind, id, { className, ... }).children(kids)` from @maple/views/kit/DialogView now",
	"ui/popover.view":
		"Popover.view is the `Popover` component now: `Popover(h, { key, props: { id, open, side, align }, onEmit, view: (popover) => PopoverWithTrigger(h, popover, trigger, PopoverPortal(h, popover)) })` from @maple/views/kit/Popover; the page owns `open`",
	"ui/tooltip.view":
		"Tooltip.view is the `Tooltip` component now: `Tooltip(h, { key, props: { id }, view: (tooltip) => [tooltip.trigger(h.button), TooltipPortal(h, tooltip)?.children(content)] })` from @maple/views/kit/Tooltip; it owns its open state",
	"ui/hover-card.view":
		"HoverCard.view is the `HoverCard` component now (@maple/views/kit/HoverCard): `HoverCard(h, { key, props, view })`; it owns its open state",
	confirmDialog:
		"confirmDialog is `ConfirmDialog(h, { id, open, onClose, ... })` from @maple/views/kit/ConfirmDialog now: a `Dialog` component the page opens with `open`, not a Dialog submodel",
	formDialog:
		"formDialog is `FormDialog(h, { id, open, onClose, ... })` from @maple/views/kit/FormDialog now: a `Dialog` component the page opens with `open`, not a Dialog submodel",
	leftSheet:
		"leftSheet is `LeftSheet(h, options).children(...)` from @maple/views/kit/Sheet now, inside a `Dialog` component's portal",
	sidePanelSheet:
		"sidePanelSheet is `SidePanelSheet(h, { id, open, onClose, ... })` from @maple/views/kit/Sheet now: a `Dialog` component the page opens with `open`",
	// Menus
	"ui/menu-view.view":
		"MenuView.view is the `Menu` component now: `Menu(h, { key, props: { id }, onEmit, view: (menu) => MenuView(h, menu, { entries, toView }) })` from @maple/views/kit/Menu and kit/MenuView",
	"ui/context-menu-view.view":
		"ContextMenuView.view is the `ContextMenu` component now: `ContextMenu(h, { key, props: { id }, onEmit, view: (menu) => ContextMenuView(h, menu, options) })` from @maple/views/kit/ContextMenu and kit/ContextMenuView",
	"ui/navigation-menu.view":
		"NavigationMenu.view is the `NavigationMenu` component now: `NavigationMenu(h, { key, props: { id }, view: (nav) => NavigationMenuView(h, nav, options) })` from @maple/views/kit/NavigationMenu",
	rowActionsMenu:
		"rowActionsMenu is `RowActionsMenu(h, { key, id, entries, onEmit, label, className })` from @maple/views/kit/RowActionsMenu now: it mounts its own `Menu`, no submodel",
	menuPopup:
		"menuPopup is `MenuPopup(h, options, kids)` from @maple/views/kit/DropdownMenu now: `mount` is an Effect UI Mount and `onKeyDown` returns the message or `undefined`, not an `Option`",
	menuCheckableItem:
		"menuCheckableItem is `MenuCheckableItem(h, { id, isHighlighted, kind, isChecked }, kids)` from @maple/views/kit/DropdownMenu now: its `onHighlight` / `onSelect` are chained (or come from the `Menu`'s `item` part)",
	menuSubTrigger:
		"menuSubTrigger is `MenuSubTrigger(h, { id, isHighlighted, isSubmenuOpen }, kids)` from @maple/views/kit/DropdownMenu now: its `onHighlight` / `onSelect` are chained (or come from the `Menu`'s parts)",
	navigationMenuLink:
		"navigationMenuLink is `NavigationMenuLink(h, { href, className }, kids)` from @maple/views/kit/NavigationMenu now",
	hiddenInput:
		"hiddenInput from ui/choice is `HiddenInput(h, options)` (@maple/views/kit/Choice), its `onActivate` a message rather than an `Option`; from ui/combobox-view it is `ComboboxHiddenInput(h, combobox)` (@maple/views/kit/ComboboxView)",
	inputAttributes:
		"combobox inputAttributes is the `Combobox`'s `input` part now (`combobox.input(h.input, options)`, @maple/views/kit/Combobox); `comboboxInputAttributes(state, options)` gives the attributes alone",
	menuLabel: "menuLabel is `MenuLabel(h, { id, className }, kids)` from @maple/views/kit/DropdownMenu now",
	menuTriggerAttributes:
		'menuTriggerAttributes is `.attrs(menuTriggerAttributes({ id, isOpen }))` from @maple/views/kit/DropdownMenu now, its `onToggle` chained as `.on("click", onToggle)`',
	commandInput:
		"commandInput is `CommandInput(h, palette, { placeholder, ariaLabel, hasDismissButton })` from @maple/views/kit/Command now: `palette` is an autocomplete `Combobox`'s parts over `commandValues(groups)`",
	commandList:
		"commandList is `CommandList(h, palette, groups, options)` from @maple/views/kit/Command now (a `Combobox`'s parts); chain `.onMount(MeasureCommandList())` for `viewportAttributes`",
	commandItem:
		"commandItem is `CommandItem` / `CommandLinkItem(h, { listboxId, index, isHighlighted, item })` from @maple/views/kit/Command now, its events chained (or the `Combobox`'s `option` part)",
	commandHiddenInput:
		"commandHiddenInput is `CommandHiddenInput(h, palette)` from @maple/views/kit/Command now, over a `Combobox`'s parts",
	commandFooter:
		"commandFooter is `CommandFooter(h, { className }, kids)` from @maple/views/kit/Command now",
	// Select and combobox
	"ui/select-view.view":
		"SelectView.view is the `Select` component now: `Select(h, { key, props: { id, value, entries }, onEmit: { ChangedValue }, view: (select) => SelectView(h, select, options) })` from @maple/views/kit/Select",
	"ui/combobox-view.view":
		"ComboboxView.view is the `Combobox` component now: `Combobox(h, { key, props: { id, mode, items, selected }, onEmit, view: (combobox) => ComboboxView(h, combobox, inputs) })` from @maple/views/kit/Combobox and kit/ComboboxView",
	"ui/combobox-view.chipsView":
		"ComboboxView.chipsView is `ComboboxChipsView(h, combobox, inputs)` from @maple/views/kit/ComboboxView, inside a `Combobox` component (mode `multiple`)",
	"ui/autocomplete.view":
		"Autocomplete.view is `AutocompleteView(h, combobox, inputs)` from @maple/views/kit/Autocomplete, inside a `Combobox` component (mode `autocomplete`)",
	autocompleteField:
		"autocompleteField is `AutocompleteField(h, combobox, options)` from @maple/views/kit/Autocomplete now, over a `Combobox`'s parts",
	comboboxPicker:
		"comboboxPicker is `ComboboxPickerView(h, combobox, inputs)` from @maple/views/kit/ComboboxPicker now, inside a `Combobox` component",
	listPopup:
		"listPopup is `ComboboxListPopup(h, combobox, options)` from @maple/views/kit/ComboboxView now, over a `Combobox`'s parts",
	inputField:
		"inputField is `ComboboxInputField(h, combobox, inputs)` from @maple/views/kit/ComboboxView now, over a `Combobox`'s parts",
	// Form controls
	"ui/checkbox.view":
		"Checkbox.view is `Checkbox(h, { id, inputId, isChecked, onToggle })` from @maple/views/kit/Checkbox now: the page keeps `isChecked`, no submodel",
	"ui/switch.view":
		"Switch.view is `Switch(h, { id, inputId, isChecked, onToggle })` from @maple/views/kit/Switch now: the page keeps `isChecked`, no submodel",
	radio: "radio is `Radio(h, config, value, className?)` from @maple/views/kit/RadioGroup now; `config` is `{ value, items, onSelect, onMove }`, not the Foldkit submodel's",
	"ui/toggle-group.view":
		"ToggleGroup.view is `ToggleGroup(h, config)` from @maple/views/kit/ToggleGroup now: the page keeps the pressed values, no submodel",
	otpField:
		"otpField is `OtpField(h, config, kids)` from @maple/views/kit/OtpField now; its config holds the field's state (`applyOtpEdit`), not the Foldkit submodel",
	otpFieldInput:
		"otpFieldInput is `OtpFieldInput(h, config, index, className?)` from @maple/views/kit/OtpField now",
	controlAttributes:
		"field controlAttributes has no port: the Field state lives in the page's Model; draw `FieldInput(h, { ids, state })` and chain the control's handlers",
	copyableValue:
		"copyableValue is `CopyableValue(h, model, { id, value, label, className }).children(...)` from @maple/views/kit/attributes/AttributeRow, inside the `AttributesPanel` component; the span panel's (traces/span-panel/copy) is `CopyableValue(h, state, events, options, children)` from @maple/views/kit/traces/SpanPanelParts",
	attributeRow:
		"attributeRow is `AttributeRow(h, context, key, value, displayKey)` from @maple/views/kit/attributes/AttributeRow, inside the `AttributesPanel` component; mount that component instead",
	attributesSection:
		"attributesSection is drawn by the `AttributesPanel` component now: `AttributesPanel(h, { key, props: { id, logAttributes, resourceAttributes, canFilter }, onEmit })` from @maple/views/kit/attributes/AttributesPanel; the span panel's (traces/span-panel/attributes) is `AttributesSection(h, state, events, scope, attributes, title, options)` from @maple/views/kit/traces/SpanPanelParts",
	"ui/attributes/attributes-view.view":
		"AttributesView.view is the `AttributesPanel` component now: `AttributesPanel(h, { key, props: { id, logAttributes, resourceAttributes, canFilter }, onEmit: { ChoseAttributeFilter } })` from @maple/views/kit/attributes/AttributesPanel; its model leaves the page",
	logRow: "logRow is `LogRow(h, events, row, index, start, state)` from @maple/views/kit/logs/LogRow, drawn by the `LogsStream` component: its `RowState` takes `panelId` (not `panel`) and its `RowEvents` take `choseAttributeFilter` (not `gotPanelMessage`); mount `LogsStream` instead",
	logRowExpanded:
		"logRowExpanded is `LogRowExpanded(h, log, { panelId, highlight, jsonStatus, canFilter }, { clickedDetails, clickedCopyJson, toPanelEvent })` from @maple/views/kit/logs/LogRowExpanded; its attributes panel is a child component keyed by `panelId`",
	chipCard:
		"chipCard is drawn by the `LogsStream` component now (`ChipCardView` in @maple/views/kit/logs/ChipCard)",
	"ui/logs/logs-stream-view.view":
		"LogsStreamView.view is the `LogsStream` component now: `LogsStream(h, { key, props: { id, rows, wrap, density, pinnedColumns, timeZone, isWaiting, footerText, canFilter, rowsKey, latestKey }, onEmit: { OpenedLog, ChangedInspecting, ChoseAttributeFilter } })` from @maple/views/kit/logs/LogsStream; `replaceRows` is a new `rowsKey`, `jumpToLatest` a new `latestKey`",
	logsStreamToolbar:
		"logsStreamToolbar is `LogsStreamToolbar(h, { isColumnsOpen, onRequestOpenColumns, onRequestCloseColumns, ... })` from @maple/views/kit/logs/LogsStreamToolbar: the page keeps the Columns picker's `open`; the tooltip and popover models leave the page",
	// Charts: the page keeps the chart `Model` and folds the chart `Message`s with `update` (@maple/views/kit/charts/Chart)
	plotFrame:
		"plotFrame is `PlotFrame(h, { chartId, spec, ariaLabel, onMessage, tooltipBody, ... })` from @maple/views/kit/charts/PlotFrame now: `onMessage` maps the chart `Message`s, `tooltipBody` is an `Option` of the body (no portal argument)",
	bucketTooltipBody:
		"bucketTooltipBody is `BucketTooltipBody(h, tooltip)` from @maple/views/kit/charts/BucketTooltip now: no portal argument, the frame copies the body into the tooltip shell",
	countTooltipBody:
		"countTooltipBody is `CountTooltipBody(h, heading, count, color)` from @maple/views/kit/charts/HistogramChart now: no portal argument",
	legendRow:
		"legendRow is `LegendRow(h, state, onMessage, className?)` from @maple/views/kit/charts/PlotLegend now: `onMessage` maps the chart `Message`s",
	legendColumn:
		"legendColumn is `LegendColumn(h, state, onMessage, className?)` from @maple/views/kit/charts/PlotLegend now",
	statsLegend:
		"statsLegend is `StatsLegend(h, state, onMessage)` from @maple/views/kit/charts/PlotLegend now",
	timeseriesLegend:
		"timeseriesLegend is `TimeseriesLegend(h, model, inputs, onMessage)` from @maple/views/kit/charts/TimeseriesLegend now; it returns `null` where the Foldkit one returned `h.empty`",
	titledHeader:
		"titledHeader is `TitledHeader(h, title, (info) => legend)` from @maple/views/kit/charts/InfraMetricChart now",
	metricView:
		"InfraMetricChart.metricView is `MetricChart(h, { model, onMessage, rows, unit, ... })` from @maple/views/kit/charts/InfraMetricChart: the page keeps the chart `Model`, `header` is `(info) => content`",
	"charts/histogram-chart.view":
		"HistogramChart.view is `HistogramChart(h, { model, onMessage, ...inputs })` from @maple/views/kit/charts/HistogramChart: the page keeps the chart `Model` and folds its `Message`s with `update` (@maple/views/kit/charts/Chart)",
	"charts/hbar-chart.view":
		"HbarChart.view is `HbarChart(h, { model, onMessage, ...inputs })` from @maple/views/kit/charts/HbarChart: the page keeps the chart `Model` and folds its `Message`s with `update`",
	"charts/pie-chart.view":
		"PieChart.view is `PieChart(h, { model, onMessage, ...inputs })` from @maple/views/kit/charts/PieChart: the page keeps the chart `Model` and folds its `Message`s with `update`",
	"charts/heatmap-chart.view":
		"HeatmapChart.view is `HeatmapChart(h, { model, onMessage, ...inputs })` from @maple/views/kit/charts/HeatmapChart: the page keeps the chart `Model` and folds its `Message`s with `update`",
	"charts/infra-metric-chart.view":
		"InfraMetricChart.view is `InfraMetricChart(h, { model, onMessage, spec, header?, overlay?, ... })` from @maple/views/kit/charts/InfraMetricChart: the page keeps the chart `Model`",
	"charts/plot-box-chart.view":
		"PlotBoxChart.view is `PlotBoxChart(h, { model, onMessage, chartId, spec, ariaLabel, height })` from @maple/views/kit/charts/PlotBoxChart: the page keeps the chart `Model`",
	"charts/sparkline.view":
		"Sparkline.view is `Sparkline(h, { ...inputs, onMessage })` from @maple/views/kit/charts/Sparkline: the hover reaches the page's chart `Model` through `onMessage`",
	"charts/area-chart.view":
		"AreaChart.view is `AreaChart(h, { model, onMessage, ...inputs })` from @maple/views/kit/charts/AreaChart: the page keeps the chart `Model` and folds its `Message`s with `update`",
	"charts/bar-chart.view":
		"BarChart.view is `BarChart(h, { model, onMessage, ...inputs })` from @maple/views/kit/charts/BarChart: the page keeps the chart `Model` and folds its `Message`s with `update`",
	"charts/fixed-metric-chart.view":
		"FixedMetricChart.view is `FixedMetricChart(h, { model, onMessage, chartId, ariaLabel, spec, legend?, overlay?, ... })` from @maple/views/kit/charts/FixedMetricChart: the page keeps the chart `Model`; `legend` and `overlay` are Effect UI content",
	"charts/funnel-chart.view":
		"FunnelChart.view is `FunnelChart(h, { model, onMessage, ...inputs })` from @maple/views/kit/charts/FunnelChart: the page keeps the chart `Model` and folds its `Message`s with `update`",
	"charts/funnel-dropoff-chart.view":
		"FunnelDropoffChart.view is `FunnelDropoffChart(h, { model, onMessage, ...inputs })` from @maple/views/kit/charts/FunnelDropoffChart: the page keeps the chart `Model` and folds its `Message`s with `update`",
	"charts/paths-chart.view":
		"PathsChart.view is `PathsChart(h, { model, onMessage, ...inputs })` from @maple/views/kit/charts/PathsChart: the page keeps the chart `Model` and folds its `Message`s with `update`",
	// Trace views and profiles
	"traces/waterfall.view":
		"the Waterfall tab is the `Waterfall` component now: `Waterfall(h, { props: { rootSpans, totalDurationMs, traceStartTime, selectedSpanId }, onEmit: { SelectedSpan } })` from @maple/views/kit/traces/Waterfall; `setSelectedSpanId` is the `selectedSpanId` prop",
	"traces/timeline.view":
		"the Timeline tab is the `Timeline` component now: `Timeline(h, { props: { trace, traceStartTime, selectedSpanId, colorBy, spanEvents, idPrefix }, onEmit: { SelectedSpan, ChangedColorBy } })` from @maple/views/kit/traces/Timeline; `setSelectedSpanId`, `setColorBy` and `setSpanEvents` are props",
	"traces/span-panel.view":
		"the span panel is the `SpanPanel` component now: `SpanPanel(h, { key: span.spanId, props: { span, traceStartTime, totalDurationMs, timeZone, canFilterAttributes, hasInfrastructureTab, refreshKey }, onEmit: { RequestedClose, RequestedSpan, RequestedLog, RequestedAttributeFilter }, slots: { infrastructure } })` from @maple/views/kit/traces/SpanPanel; provide `SpanQueriesLayer` over the app's `TraceSource`; `refresh` is a new `refreshKey`",
	"profiles/profile-flamegraph-view.view":
		"the profile flame graph is the `ProfileFlamegraph` component now: `ProfileFlamegraph(h, { key, props: { id, input, unit, scope, maxRows, isCompact, profileKey }, onEmit: { RequestedScope } })` from @maple/views/kit/profiles/ProfileFlamegraph; the caller keeps `scope`, and `reset` is a new `profileKey`",
	spanRow:
		"spanRow is `WaterfallRow(h, row, ctx, { clickedToggle, clickedRow })` from @maple/views/kit/traces/WaterfallRow, drawn by the `Waterfall` component",
	timelineRow:
		"timelineRow is `TimelineRow(h, bar, state, { clickedRow, doubleClickedRow, enteredRow, leftRow, clickedToggle })` from @maple/views/kit/traces/TimelineRow, drawn by the `Timeline` component",
	spanEventsSection:
		"spanEventsSection is `SpanEventsSection(h, state, events, spanEvents)` from @maple/views/kit/traces/SpanPanelParts",
	selectableValue:
		"selectableValue is `SelectableValue(h, state, events, options, children)` from @maple/views/kit/traces/SpanPanelParts",
} as const satisfies Readonly<Record<string, string>>

/**
 * The kit module key of an import source: `@maple/views/ui/button` is `ui/button` (a family's
 * `@maple/views/ui/logs/log-row` is `ui/logs/log-row`; `@maple/views/traces/depth-controls` is
 * `traces/depth-controls`), and any path
 * ending in `page/kit/<file>` or a relative `kit/<file>` from a page is `page/kit/<file>`, and a chart
 * module (`@maple/views/charts/pie-chart`, `../charts/pie-chart`) is `charts/pie-chart`.
 */
export const kitModuleOf = (source: string): string | undefined => {
	const views = /^@maple\/views\/ui\/([\w-]+(?:\/[\w-]+)?)$/.exec(source)
	if (views !== null) return `ui/${views[1]}`
	const shared = /^@maple\/views\/(traces|profiles)\/([\w-]+(?:\/[\w-]+)?)$/.exec(source)
	if (shared !== null) return `${shared[1]}/${shared[2]}`
	const relativeUi = /(?:^|\/)ui\/([\w-]+(?:\/[\w-]+)?)$/.exec(source)
	if (relativeUi !== null && source.startsWith(".")) return `ui/${relativeUi[1]}`
	const charts = /^@maple\/views\/charts\/([\w-]+)$/.exec(source)
	if (charts !== null) return `charts/${charts[1]}`
	const relativeCharts = /(?:^|\/)charts\/([\w-]+)$/.exec(source)
	if (relativeCharts !== null && source.startsWith(".") && !source.includes("/kit/"))
		return `charts/${relativeCharts[1]}`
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
