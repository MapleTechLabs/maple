// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option } from "effect"
import { Message } from "../../charts/chart"
import type { PlotLegendSeries, PlotLegendState } from "../../charts/plot-legend"
import { HStack } from "../Stack"
import { Swatch } from "../Swatch"
import { Typography } from "../Typography"

// The plot legend and its stats variant (Effect UI), as `../../charts/plot-legend`. Hover and
// click are chart `Message`s through `onMessage`; `active` and `highlighted` come from the chart Model.

export type { PlotLegendSeries, PlotLegendState } from "../../charts/plot-legend"

const LegendValue = <M>(h: Html.H<M>, value: string, secondary: string | undefined) =>
	HStack(h, {
		gap: "2",
		align: "baseline",
		as: "span",
		className: "ml-auto shrink-0 tabular-nums",
	}).children(
		Typography(h, { tone: "foreground" }).children(value),
		secondary !== undefined && h.span.class("w-11 text-right text-muted-foreground").children(secondary),
	)

const isKey = (maybeKey: Option.Option<string>, key: string): boolean =>
	Option.isSome(maybeKey) && maybeKey.value === key

/** A legend item, without a hide toggle. */
const LegendItem = <M>(
	h: Html.H<M>,
	state: PlotLegendState,
	entry: PlotLegendSeries,
	onMessage: (message: Message) => M,
) => {
	const isHighlighted = isKey(state.highlighted, entry.key)
	const hovering = Option.isSome(state.active)
	const isActive = isKey(state.active, entry.key)
	const isMuted = hovering ? !isActive : Option.isSome(state.highlighted) && !isHighlighted
	return h.button
		.key(entry.key)
		.attrs({
			type: "button",
			"aria-pressed": isHighlighted ? "true" : "false",
			class: cn(
				// Labels sit one step under the card title; the focused series reads full strength.
				"flex cursor-pointer items-center gap-1.5 rounded-sm px-1 py-0.5 text-muted-foreground transition-opacity duration-150 hover:bg-surface-sunken active:bg-surface-sunken hover:text-foreground active:text-foreground",
				isMuted && "opacity-40",
				(isActive || (!hovering && isHighlighted)) && "bg-surface-sunken text-foreground",
			),
		})
		.on("click", onMessage(Message.ClickedLegendItem({ key: entry.key })))
		.on("pointerenter", onMessage(Message.EnteredLegendItem({ key: entry.key })))
		.on("focus", onMessage(Message.EnteredLegendItem({ key: entry.key })))
		.children(
			Swatch(h, { color: entry.color, dashed: entry.dashed, round: true, className: "size-1.5" }),
			Typography(h, { truncate: true }).children(entry.label),
			entry.value !== undefined && LegendValue(h, entry.value, entry.secondary),
		)
}

const Legend = <M>(
	h: Html.H<M>,
	state: PlotLegendState,
	onMessage: (message: Message) => M,
	className: string,
) =>
	h.div
		.attrs({ "aria-label": state.label, class: className })
		.on("pointerleave", onMessage(Message.LeftLegend()))
		.children(Arr.map(state.series, (entry) => LegendItem(h, state, entry, onMessage)))

export const LegendRow = <M>(
	h: Html.H<M>,
	state: PlotLegendState,
	onMessage: (message: Message) => M,
	className?: string,
) => Legend(h, state, onMessage, cn("flex flex-wrap gap-x-4 gap-y-1 pt-2.5 text-2xs select-none", className))

export const LegendColumn = <M>(
	h: Html.H<M>,
	state: PlotLegendState,
	onMessage: (message: Message) => M,
	className?: string,
) => Legend(h, state, onMessage, cn("flex flex-col gap-0.5 pl-3 text-2xs select-none", className))

/** The column with value and share figures, or nothing for no series. */
export const StatsLegend = <M>(h: Html.H<M>, state: PlotLegendState, onMessage: (message: Message) => M) =>
	state.series.length === 0 ? Option.none() : Option.some(LegendColumn(h, state, onMessage, "pl-0"))
