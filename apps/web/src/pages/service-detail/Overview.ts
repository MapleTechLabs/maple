// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { parseWarehouseDateTime } from "@maple/query-client"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Typography } from "@maple/views/kit/Typography"
import { Grid } from "@maple/views/kit/Grid"
import { BadgeLink } from "@maple/views/kit/Display"
import { AppRoute, hrefOf } from "../../route"
import { serviceRecords, recordedMarkers } from "./recorded-deploys"
import { RelativeTime } from "../../kit/RelativeTime"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Number as Num, Array as Arr, Option } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { commitMarkers } from "../../kit/service-metrics/markers"
import { CHART_TOKENS, ServiceMetricsGrid, type GridState } from "../../kit/ServiceMetricsGrid"
import { DeployPeek } from "./DeployPeek"
import { deploysPanel, issuesPanel } from "./Deploys"
import { environmentsOf, ISSUES_DETAIL_LIMIT_MS } from "./derive"
import { type DeployCheck, deployChecksOf, isFlagged } from "./derive-deploys"
import { footprintPanel } from "./Footprint"
import { deployCallout, healthStrip } from "./Health"
import { ServiceDetailMessage as Message } from "./messages"
import { SPARKLINE_TOKEN, topOperationsPanel } from "./panels"
import { runtimePanel } from "./Runtime"
import { SourceMapsPanel } from "./SourceMaps"
import { type Detail, mergedPoints } from "./state"
import { uptimePanel } from "./Uptime"

// The Overview tab, in triage order: the deploy that needs a look, the signals now, the charts,
// what broke and what shipped, the busiest operations, then uptime, source maps and where the
// service runs.

type H = Html.H<Message>

/** Every colour the tab's canvases read off the theme. */
export const THEME_TOKENS = [...CHART_TOKENS, SPARKLINE_TOKEN]

/** The page's resolved commits and clock, for the marker cards. */
export const markerCardOf = (model: Detail) => ({
	commits: model.commits,
	clock: { nowMs: model.nowMs ?? 0, timeZone: model.context.timeZone },
})

/** A flagged deploy's marker takes its verdict's tone; a commit flagged in two environments, the worse. */
const markerToneOf = (deploys: ReadonlyArray<DeployCheck>) => {
	const flagged = Arr.filter(deploys, (check) => isFlagged(check.verdict))
	return (sha: string): "crit" | "warn" | undefined => {
		const verdicts = Arr.map(
			Arr.filter(flagged, (check) => check.sha === sha),
			(check) => check.verdict,
		)
		return verdicts.includes("errors-up") ? "crit" : verdicts.length > 0 ? "warn" : undefined
	}
}

const recordsOf = (model: Detail) =>
	serviceRecords(
		AsyncData.getOrElse(model.recorded, () => []),
		model.serviceName,
		model.window,
		environmentsOf(model.search),
	)

const metricsGrid = (h: H, model: Detail, deploys: ReadonlyArray<DeployCheck>, state: GridState) => {
	const points = mergedPoints(model)
	const markers = Option.match(AsyncData.getData(model.overview), {
		onNone: () => [],
		onSome: (data) =>
			commitMarkers(
				data.releases,
				Arr.map(points, (point) => point.bucket),
				model.commits,
			),
	})
	return ServiceMetricsGrid(
		h,
		{
			charts: model.charts,
			rows: Arr.map(points, (point) => ({ ...point })),
			markers: recordedMarkers(recordsOf(model), markers),
			markerCard: markerCardOf(model),
			markerTone: markerToneOf(deploys),
			onChart: (chartId, message) => Message.GotChart({ chartId, message }),
			onLinkedCursor: (message) => Message.GotLinkedCursor({ message }),
		},
		state,
		model.context.timeZone,
	)
}

export const overviewTab = (h: H, model: Detail) => {
	const overview = model.overview
	if (AsyncData.isFailure(overview)) {
		return ErrorState(h, {
			failure: overview.error,
			title: "Couldn't load service overview",
			onRetry: Message.ClickedRetry({ target: "Overview" }),
		})
	}
	const timeZone = model.context.timeZone
	const isDetailLoading = AsyncData.isIdle(overview) || AsyncData.isLoading(overview)
	const nowMs = model.nowMs ?? 0
	const isChartReady = model.themeColors !== null && model.isChartRuntimeReady
	const envFilterActive = environmentsOf(model.search) !== undefined
	const window = model.window
	const isLimited =
		window !== null &&
		Num.subtract(parseWarehouseDateTime(window.endTime), parseWarehouseDateTime(window.startTime)) >
			ISSUES_DETAIL_LIMIT_MS
	const clock = { nowMs, timeZone }
	const recorded = recordsOf(model)
	const [visible, remaining] = Arr.splitAt(recorded, 5)
	const deployBadge = (d: (typeof recorded)[number]) =>
		BadgeLink(h, {
			variant: d.outcome === "failed" ? "crit" : "outline",
			href: hrefOf(AppRoute.Deployments({ search: { id: d.id } })),
		}).children(
			`${d.stack}/${d.stage}`,
			" · ",
			d.outcome,
			" · ",
			RelativeTime(h, {
				value: d.started_at ?? d.finished_at,
				...clock,
				variant: "short",
			}),
			" ↗",
		)
	const deploys = deployChecksOf(model)
	// The optional cards share one two-column row; alone, a card takes the full width.
	const sideCards = Arr.filter(
		[uptimePanel(h, model), SourceMapsPanel(h, model, clock), footprintPanel(h, model, envFilterActive)],
		(card) => card !== null,
	)
	return VStack(h, { gap: "3" }).children(
		deployCallout(h, model, deploys),
		healthStrip(h, model, isDetailLoading),
		AsyncData.isFailure(model.recorded) || AsyncData.isStale(model.recorded)
			? Typography(h, { size: "xs", tone: "muted" }).children(
					AsyncData.isStale(model.recorded)
						? "Couldn't refresh recorded deployments. Showing previous results."
						: "Couldn't load recorded deployments. Reload to try again.",
				)
			: AsyncData.isLoading(model.recorded)
				? Typography(h, { size: "xs", tone: "muted" }).children("Loading recorded deployments…")
				: null,
		recorded.length === 0
			? null
			: HStack(h, { gap: "2", wrap: true, className: "text-xs text-muted-foreground" }).children(
					"Recorded deploys",
					...Arr.map(visible, deployBadge),
					remaining.length > 0
						? h.details
								.class("open:basis-full")
								.children(
									h.summary
										.class("cursor-pointer hover:underline active:underline")
										.children("+" + remaining.length + " more"),
									HStack(h, { gap: "2", wrap: true, className: "mt-2" }).children(
										...Arr.map(remaining, deployBadge),
									),
								)
						: null,
				),
		metricsGrid(h, model, deploys, {
			isLoading: isDetailLoading || !isChartReady,
			isWaiting: AsyncData.isRefreshing(overview),
			context: model.themeColors === null ? null : { theme: model.themeColors, timeZone, nowMs },
		}),
		Grid(h, { lg: 2, gap: "3" }).children(
			issuesPanel(h, model, clock, isLimited, deploys),
			deploysPanel(h, model, clock),
		),
		topOperationsPanel(h, model, model.themeColors),
		// A row of its own: at half width a tile is too narrow for the rail to draw its trend.
		runtimePanel(h, model, envFilterActive),
		sideCards.length <= 1 ? (sideCards[0] ?? null) : Grid(h, { lg: 2, gap: "3" }).children(sideCards),
		DeployPeek(h, model, deploys),
	)
}
