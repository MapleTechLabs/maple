// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The side panel for a selected database node on Local's service map, on the panel kit. */
import type { Html } from "effect/ui/html"
import { formatRate } from "@maple/ui/lib/format"
import { Separator } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { ScrollArea } from "@maple/views/kit/ScrollArea"
import {
	DetailPanelHeader,
	EdgeRow,
	MetricTile,
	MetricValue,
	sampled,
} from "@maple/views/kit/service-map/PanelParts"
import { SidePanelFrame } from "@maple/views/kit/SidePanel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { styleText } from "@maple/views/kit/style-text"
import { Typography } from "@maple/views/kit/Typography"
import { ErrorRateValue, LatencyValue } from "@maple/views/kit/Values"
import { resolveDbNodeStyle, withAlpha } from "@maple/views/service-map/graph/service-map-db-style"
import { DB_ICON } from "@maple/views/service-map/map/node-card"
import { healthTone } from "@maple/views/service-map/panel/kit"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { LocalServiceMapData } from "./data"

const sum = (values: ReadonlyArray<number>): number =>
	Arr.reduce(values, 0, (total, value) => Num.sum(total, value))

export const DatabasePanel = <M>(
	h: Html.H<M>,
	options: Readonly<{
		dbSystem: string
		dbNamespace: string
		data: LocalServiceMapData
		durationSeconds: number
		serviceHref: (service: string) => string
		onClose: M
	}>,
) => {
	const { durationSeconds } = options
	const callers = Arr.filter(
		options.data.dbEdges,
		(e) => e.dbSystem === options.dbSystem && e.dbNamespace === options.dbNamespace,
	)
	const totalCalls = sum(Arr.map(callers, (e) => e.callCount))
	const totalErrors = sum(Arr.map(callers, (e) => e.errorCount))
	const estimatedCalls = sum(Arr.map(callers, (e) => e.estimatedCallCount))
	const errorRate = totalCalls > 0 ? Num.divideUnsafe(totalErrors, totalCalls) : 0
	const avgLatencyMs =
		totalCalls > 0
			? Num.divideUnsafe(
					sum(Arr.map(callers, (e) => Num.multiply(e.avgDurationMs, e.callCount))),
					totalCalls,
				)
			: 0
	// The worst caller's p95 (a real p95); the max stands in, labelled as one, when no digest exists.
	const p95 = Arr.reduce(callers, 0, (worst, e) => Num.ReducerMax.combine(worst, e.p95DurationMs))
	const max = Arr.reduce(callers, 0, (worst, e) => Num.ReducerMax.combine(worst, e.maxDurationMs))
	const hasSampling = Arr.some(callers, (e) => e.hasSampling)
	const db = resolveDbNodeStyle(options.dbSystem, options.dbNamespace)
	const subtitle = HStack(h, {
		as: "span",
		gap: "1",
		className: typographyClass({ size: "3xs", tone: "muted" }),
	}).children(
		HStack(h, {
			align: "center",
			justify: "center",
			inline: true,
			as: "span",
			className: "size-3.5 rounded-sm",
		})
			.attr("style", styleText({ "background-color": withAlpha(db.color, 0.16), color: db.color }))
			.children(Icon(h, DB_ICON[db.icon], { size: 10 })),
		db.systemLabel,
	)
	const latencyTile =
		p95 > 0
			? MetricTile(
					h,
					"P95 latency",
					MetricValue(h, undefined, [LatencyValue(h, { ms: p95, scale: "p95" })]),
				)
			: MetricTile(
					h,
					"Max latency",
					MetricValue(h, undefined, [LatencyValue(h, { ms: max, scale: "p95" })]),
					["slowest call in this window"],
				)
	return SidePanelFrame(h).children(
		DetailPanelHeader(
			h,
			db.color,
			[
				StatusDot(h, { tone: healthTone(errorRate) }),
				VStack(h, { shrink: true }).children(
					Typography(h, {
						size: "sm",
						weight: "semibold",
						tone: "foreground",
						truncate: true,
					}).children(db.title),
					subtitle,
				),
			],
			[
				IconButton(h, { size: "icon-xs", label: "Close" }, [Icon(h, "XmarkIcon")]).on(
					"click",
					options.onClose,
				),
			],
		),
		ScrollArea(h, { idPrefix: "service-map-db-panel", className: "min-h-0 flex-1" }).children(
			h.div.class("p-4 space-y-5").children(
				h.div
					.class("space-y-3")
					.children(
						Eyebrow(h, { as: "h4" }, ["Metrics"]),
						Grid(h, { cols: 2, gapX: "6", gapY: "4" }).children(
							MetricTile(
								h,
								"Calls",
								MetricValue(
									h,
									undefined,
									sampled(
										hasSampling,
										formatRate(
											Num.divideUnsafe(
												estimatedCalls,
												Num.ReducerMax.combine(durationSeconds, 1),
											),
										),
									),
								),
								["calls/s"],
							),
							MetricTile(
								h,
								"Error rate",
								MetricValue(h, undefined, [ErrorRateValue(h, { rate: errorRate })]),
							),
							MetricTile(
								h,
								"Avg latency",
								MetricValue(h, undefined, [
									LatencyValue(h, { ms: avgLatencyMs, scale: "avg" }),
								]),
							),
							latencyTile,
						),
					),
				callers.length > 0 &&
					h.div.class("space-y-3").children(
						Separator(h, "horizontal"),
						Eyebrow(h, { as: "h4" }, ["Called by"]),
						h.div.class("space-y-1.5").children(
							Arr.map(callers, (edge) =>
								EdgeRow(h, {
									service: edge.sourceService,
									href: options.serviceHref(edge.sourceService),
									edge,
									durationSeconds,
									unit: "req/s",
									highlightError: true,
									explainSampling: true,
								}),
							),
						),
					),
			),
		),
	)
}
