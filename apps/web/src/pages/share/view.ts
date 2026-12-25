/** The share page's view: the public frame or an embed, the cards for every refusal, and the board. */
import { containerKeyFor, containerKeyOf, ROOT_CONTAINER_KEY } from "@maple/domain/http"
import { normalizeLayout } from "@maple/grid-engine"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { ChartRuntime } from "@maple/views/charts/chart-runtime"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { ScrollRegion } from "@maple/views/kit/ScrollRegion"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr } from "effect"
import { GRID_ROW_HEIGHT, projectLayout, tierForWidth } from "../dashboards/kit/grid-breakpoints"
import { resolveSectionView } from "../dashboards/kit/section-view-state"
import { RefreshControls } from "../../kit/RefreshControls"
import { type ShareError, ShareMessage, type ShareModel, type SharedDashboard, type ShareWidget } from "./def"
import type { ShareWindow } from "./def"
import { MeasureGrid } from "./messages"
import { ShareTile } from "./ShareTile"
import { SharedSection } from "./view-sections"

type H = Html.H<ShareMessage>

export const Shell = <C extends View.Children<ShareMessage>>(h: H, children: C, title?: string) =>
	VStack(h, { className: "min-h-dvh bg-background" }).children(
		HStack(h, {
			gap: "4",
			align: "center",
			justify: "between",
			as: "header",
			className: "border-b px-6 py-3",
		}).children(
			title === undefined
				? h.span
				: Heading(h, { level: 1, variant: "subsection", className: "min-w-0 truncate" })
						.attr("title", title)
						.children(title),
			TextLink(h, {
				href: "https://maple.dev",
				tone: "muted",
				size: "xs",
				className: "flex shrink-0 gap-1.5 whitespace-nowrap",
			})
				.attrs({ target: "_blank", rel: "noopener noreferrer" })
				.children(
					h.span.class("hidden sm:inline").children("Shared via"),
					Icon(h, "MapleMark", { size: 14, className: "shrink-0" }).attr("aria-hidden", "true"),
					Typography(h, { weight: "medium" }).children("Maple"),
				),
		),
		h.main.class("flex-1 p-6").children(children),
	)

export const EmbedShell = <C extends View.Children<ShareMessage>>(
	h: H,
	children: C,
	scope: SharedDashboard["scope"],
) => h.div.class(`${scope === "dashboard" ? "min-h-dvh" : "h-dvh"} w-full p-2`).children(children)

const CenteredCard = (h: H, title: string, body: string, action?: View.Content<ShareMessage>) =>
	Empty(h, "min-h-[60vh]").children(
		EmptyHeader(h).children(EmptyTitle(h).children(title), EmptyDescription(h).children(body)),
		action !== undefined && EmptyContent(h).children(action),
	)

export const ErrorCard = (h: H, error: ShareError) => {
	switch (error._tag) {
		case "SignInRequired":
			return CenteredCard(
				h,
				"Sign in to view this dashboard",
				"This dashboard is shared with its organization only.",
				Button(h, {}, ["Sign in"]).on("click", ShareMessage.ClickedSignIn()),
			)
		case "WrongOrg":
			return CenteredCard(
				h,
				"You don't have access to this dashboard",
				"It's shared with a different organization. Switch to it in Maple, then open this link again.",
				LinkButton(h, { variant: "outline", href: "/" }, ["Open Maple"]),
			)
		case "Forbidden":
			return CenteredCard(h, "Your role can't view this dashboard", error.message)
		case "RateLimited":
			return CenteredCard(
				h,
				"Too many requests",
				"This shared dashboard is busy right now. Try again in a moment.",
				Button(h, { variant: "outline" }, ["Try again"]).on(
					"click",
					ShareMessage.ClickedRetryResolve(),
				),
			)
		case "Unavailable":
			return CenteredCard(
				h,
				"This link isn't available",
				error.message,
				Button(h, { variant: "outline" }, ["Try again"]).on(
					"click",
					ShareMessage.ClickedRetryResolve(),
				),
			)
		case "NotFound":
			return CenteredCard(
				h,
				"This link isn't available",
				"The link may have expired or been revoked, or it never existed.",
			)
	}
}

/** Only a public single-chart link may be framed, and the API decides which. */
export const NotEmbeddableCard = (h: H) =>
	CenteredCard(
		h,
		"This link can't be embedded",
		"Only a shared chart set to public can be displayed inside another site. Open the link directly instead.",
	)

export const ShareSkeleton = (h: H) =>
	h.div
		.class("grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3")
		.children(...Arr.map([0, 1, 2, 3], () => Skeleton(h, { className: "h-64 rounded-md border" })))

/** What every tile reads from the page besides its widget. */
export type BoardInputs = Readonly<{
	model: ShareModel
	timeZone: string
	themeColors: ThemeColors | null
	chartRuntime: ChartRuntime
}>

/** The board's tile from the page's batched state, no actions. */
const SharedTile = (h: H, inputs: BoardInputs, widget: ShareWidget) =>
	ShareTile(h, {
		key: widget.id,
		props: {
			widget,
			state: inputs.model.states[widget.id] ?? null,
			nowMs: inputs.model.nowMs,
			timeZone: inputs.timeZone,
			themeColors: inputs.themeColors,
			chartRuntime: inputs.chartRuntime,
			variables: inputs.model.variables,
		},
		onEmit: {
			Measured: ({ maxDataPoints }) =>
				ShareMessage.MeasuredTile({ widgetId: widget.id, maxDataPoints }),
			RequestedReload: () => ShareMessage.ClickedReload(),
		},
	})

const GridOf = (h: H, inputs: BoardInputs, widgets: ReadonlyArray<ShareWidget>) => {
	const { gridWidth } = inputs.model
	if (gridWidth <= 0 || widgets.length === 0) return null
	const tier = tierForWidth(gridWidth)
	const layout = normalizeLayout(
		projectLayout(widgets, tier),
		tier.cols,
		tier.canonical ? "vertical" : "none",
	)
	const byId = new Map(Arr.map(layout, (item) => [item.i, item]))
	return h.div
		.attrs({
			"data-dashboard-grid": "",
			style: styleText({
				display: "grid",
				position: "relative",
				"grid-template-columns": `repeat(${tier.cols}, minmax(0, 1fr))`,
				"grid-auto-rows": `${GRID_ROW_HEIGHT}px`,
				"column-gap": `${tier.margin[0]}px`,
				"row-gap": `${tier.margin[1]}px`,
				"padding-block": `${tier.margin[1]}px`,
			}),
		})
		.children(
			...Arr.flatMap(widgets, (widget) => {
				const item = byId.get(widget.id)
				return item === undefined
					? []
					: [
							h.div
								.key(widget.id)
								.attrs({
									"data-grid-item": widget.id,
									"data-grid-box": `${item.x},${item.y},${item.w},${item.h}`,
									class: "group/cell",
									style: styleText({
										position: "relative",
										"min-width": "0px",
										"grid-column": `${Num.increment(item.x)} / span ${item.w}`,
										"grid-row": `${Num.increment(item.y)} / span ${item.h}`,
									}),
								})
								.children(
									h.div.class("h-full w-full").children(SharedTile(h, inputs, widget)),
								),
						]
			}),
		)
}

/** The root grid, then each group with its active tab's grid. */
const Board = (h: H, inputs: BoardInputs, share: SharedDashboard) => {
	const { widgets, sections } = share.dashboard
	const root = Arr.filter(widgets, (widget) => containerKeyOf(widget) === ROOT_CONTAINER_KEY)
	const view = resolveSectionView(sections, widgets, inputs.model.sectionView)
	const rootGrid = GridOf(h, inputs, root)
	return VStack(h, { className: "h-full min-h-0 w-full" }).children(
		ScrollRegion(h).children(
			h.div
				.class("group/canvas is-layout-locked")
				.onMount(MeasureGrid())
				.children(
					...(rootGrid === null ? [] : [rootGrid]),
					...(inputs.model.gridWidth <= 0
						? []
						: Arr.map(sections, (section) => {
								const activeTabId =
									view.activeTabs.get(section.id) ?? section.tabs[0]?.id ?? section.id
								const key = containerKeyFor({ sectionId: section.id, tabId: activeTabId })
								const inTab = Arr.filter(widgets, (widget) => containerKeyOf(widget) === key)
								return SharedSection(h, {
									section,
									activeTabId,
									isCollapsed: view.collapsed.has(section.id),
									grid: GridOf(h, inputs, inTab),
								})
							})),
				),
		),
	)
}

/** One chart filling the page, no grid. */
const SingleWidget = (h: H, inputs: BoardInputs, share: SharedDashboard, isEmbed: boolean) =>
	h.div.class("h-full w-full").children(
		...Arr.map(share.dashboard.widgets, (widget) =>
			h.div
				.key(widget.id)
				.class(isEmbed ? "h-[calc(100dvh-1rem)] w-full" : "h-[calc(100dvh-9rem)] w-full")
				.children(SharedTile(h, inputs, widget)),
		),
	)

export type BodyInputs = BoardInputs &
	Readonly<{
		share: SharedDashboard
		window: ShareWindow | null
		isEmbed: boolean
		refreshSeconds: number
	}>

export const ShareBody = (h: H, inputs: BodyInputs) => {
	const { share, window } = inputs
	if (window === null)
		return CenteredCard(
			h,
			"This dashboard's time range couldn't be resolved",
			"Open the link with an explicit window (?from=…&to=…) instead.",
		)
	if (share.scope === "widget") return SingleWidget(h, inputs, share, inputs.isEmbed)
	if (share.dashboard.widgets.length === 0)
		return CenteredCard(
			h,
			"This dashboard has no charts yet",
			"Ask whoever shared it to add widgets, then reload.",
		)
	return VStack(h, { gap: "3" }).children(
		!inputs.isEmbed &&
			HStack(h, { gap: "2", justify: "between" }).children(
				Typography(h, { size: "xs", tone: "muted", as: "div" })
					.attr("data-testid", "share-time-range")
					.children(window.label),
				RefreshControls(h, {
					id: "share-refresh-menu",
					seconds: inputs.refreshSeconds,
					savedDefault: share.dashboard.refreshIntervalSeconds,
					// The share's controls are never pending: a reload shows each tile's own state.
					isReloading: false,
					onReload: ShareMessage.ClickedReload(),
					onPickedInterval: (seconds) => ShareMessage.PickedRefreshInterval({ seconds }),
				}),
			),
		Board(h, inputs, share),
	)
}
