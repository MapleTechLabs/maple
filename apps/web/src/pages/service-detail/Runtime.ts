// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { refreshingClass } from "@maple/ui/lib/refreshing"
import * as AsyncData from "@maple/views/data/async-data"
import { Panel, PanelBody, PanelHeader } from "@maple/views/kit/Panel"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import type { Html } from "effect/ui/html"
import { StatRail, StatRailItem, type StatRailColumns } from "../../kit/StatRail"
import { AppRoute, hrefOf } from "../../route"
import { type RuntimeCard, runtimeCardOf } from "./derive-runtime"
import type { ServiceDetailMessage as Message } from "./messages"
import type { Detail } from "./state"

// The Overview's Runtime card: the language runtime's own vital signs (memory, collection,
// concurrency), with the runtime's dashboard template one click away.

type H = Html.H<Message>

const lineOf = (card: Exclude<RuntimeCard, { kind: "series" }>, serviceName: string): string => {
	switch (card.kind) {
		case "on-ramp":
			return `No runtime metrics from ${serviceName} in this window. ${card.onRamp}`
		case "quiet":
			return `${serviceName} sends runtime metrics, but none has a point in this window.`
		case "uncharted":
			return `${serviceName} sends runtime metrics, but none that this card charts.`
	}
}

// One or two tiles share the two-column grid; three get a column each.
const columnsFor = (tiles: number): StatRailColumns => (tiles >= 3 ? 3 : 2)

/**
 * Nothing until the read answers and nothing for a service whose runtime is unknown. A known
 * runtime that sends no runtime metrics gets one line saying what would send them; one that sends
 * them with no point in the window, or sends none the card charts, gets a line saying so. A
 * failed reload keeps the last read on screen under a notice, as the page's other cards do.
 */
export const runtimePanel = (h: H, model: Detail, envFilterActive: boolean) => {
	const card = runtimeCardOf(Option.getOrUndefined(AsyncData.getData(model.runtimeMetrics)))
	if (card === null) return null
	const panel = Panel(h, { className: refreshingClass(AsyncData.isRefreshing(model.runtimeMetrics)) })
	// The read has no environment to filter on: under the page's filter the card says what it covers.
	const scope = envFilterActive ? `${card.scope} · all environments` : card.scope
	// A failed reload keeps the last read: say the numbers are the earlier ones.
	const stale = AsyncData.isStale(model.runtimeMetrics)
		? Typography(h, { size: "xs", tone: "muted", as: "p", className: "px-4 pt-3" }).children(
				"Couldn't refresh runtime metrics. Showing previous results.",
			)
		: null
	const header = PanelHeader(h, {
		title: "Runtime",
		scope: Typography(h, { size: "2xs", tone: "subtle" }).children(scope),
		action: TextLink(h, {
			size: "xs",
			href: hrefOf(AppRoute.DashboardsTemplates({ search: { template: card.templateId } })),
		}).children("Runtime dashboard"),
	})
	if (card.kind !== "series") {
		return panel.children(
			header,
			stale,
			PanelBody(h, "px-4 py-3").children(
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					lineOf(card, model.serviceName),
				),
			),
		)
	}
	return panel.children(
		header,
		stale,
		// The panel is the frame: the rail inside it drops its own border and corners.
		StatRail(h, {
			columns: columnsFor(card.tiles.length),
			className: "w-full rounded-none border-0 bg-transparent",
		}).children(
			Arr.map(card.tiles, (tile) =>
				StatRailItem(h, {
					eyebrow: tile.label,
					eyebrowTooltip: tile.hint,
					value: tile.value,
					subline: tile.subline,
					spark: tile.spark,
					size: "sm",
					className: "min-w-0",
				}),
			),
		),
	)
}
