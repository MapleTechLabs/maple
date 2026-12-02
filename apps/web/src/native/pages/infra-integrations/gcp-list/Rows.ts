// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** A Google Cloud row's shared parts (Effect UI), as the Foldkit `gcp/list/view-rows`. */
import type { View } from "@effect/ui"
import type { GcpInfraServiceId } from "@maple/domain/gcp-infra"
import { formatNumber } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { resolveColor, type ThemeColors } from "@maple/views/charts/theme-colors"
import { Sparkline } from "@maple/views/kit/charts/Sparkline"
import { Spaced } from "@maple/views/kit/Spaced"
import { HStack } from "@maple/views/kit/Stack"
import { DivTableHead } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { columnClass } from "@maple/views/ui/column.helpers"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import { rowHealth, type RowRules } from "../../../../page/infra-integrations/gcp/list-model"
import { gcpWorkloadId, gcpWorkloadSearch } from "../../../../page/infra-integrations/gcp/tabs"
import { AppRoute, hrefOf } from "../../../../route"
import { ROW_LINK_CLASS } from "../../../kit/DataTable"
import { MetaLine, type MetaItem as KitMetaItem } from "../../../kit/InfraRowParts"
import { GcpServiceIcon } from "../gcp-kit/ServiceIcon"
import { type GcpBandSpec, healthDot } from "./Band"
import { type GcpListMessage, GcpListMessage as Msg, type H } from "./def"

export type MetaItem = KitMetaItem<GcpListMessage>

export type TimeSearch = Readonly<{
	startTime?: string | undefined
	endTime?: string | undefined
	timePreset?: string | undefined
}>

export type RowsContext = Readonly<{
	timeSearch: TimeSearch
	showProject: boolean
	/** Sparklines draw once the theme and the chart runtime are in. */
	theme: ThemeColors | null
	isChartReady: boolean
	/** The browser's locale, read with the window. */
	locale: string
}>

export const NAME = columnClass({ min: "56" })
export const SUB = typographyClass({ size: "3xs", tone: "muted", mono: true })

/** The workload's page: the name, its identity params and the list's own time params. */
export const workloadHref = (
	service: GcpInfraServiceId,
	keys: ReadonlyArray<string>,
	timeSearch: TimeSearch,
) =>
	hrefOf(
		AppRoute.InfraGcpResource({
			service,
			name: keys[0] ?? "",
			search: { ...timeSearch, ...gcpWorkloadSearch(service, keys) },
		}),
	)

type RowBase = Readonly<{
	service: GcpInfraServiceId
	keys: ReadonlyArray<string>
	name: string
	engine?: string | undefined
}>

/** The health dot, the service glyph, the name with its sub-line, then the cells. */
export const workloadRow = <R extends RowBase, S extends string>(
	h: H,
	options: Readonly<{
		row: R
		rules: RowRules<R, S>
		spec: GcpBandSpec<S>
		meta: ReadonlyArray<MetaItem>
		timeSearch: TimeSearch
	}>,
	cells: ReadonlyArray<View.Content<GcpListMessage>>,
) => {
	const { row } = options
	return h.a
		.attrs({ class: ROW_LINK_CLASS, href: workloadHref(row.service, row.keys, options.timeSearch) })
		.children(
			healthDot(h, options.spec, rowHealth(options.rules, row)),
			h.div.class(cn(NAME, hstackClass({ gap: "3" }))).children(
				GcpServiceIcon(h, { service: row.service, databaseVersion: row.engine }),
				Spaced(h, { space: "0.5", fill: true }).children(
					Typography(h, {
						size: "xs",
						tone: "foreground",
						weight: "medium",
						mono: true,
						truncate: true,
						as: "div",
						className: "group-hover:text-primary",
					})
						.attr("title", row.name)
						.children(row.name),
					MetaLine(h, options.meta),
				),
			),
			...cells,
		)
}

/** A monotone sparkline, or the reserved box under two values. */
export const spark = (
	h: H,
	ctx: RowsContext,
	slotId: string,
	values: ReadonlyArray<number> | undefined,
	color: string,
) =>
	values === undefined || values.length < 2 || ctx.theme === null || !ctx.isChartReady
		? h.div.class("h-5 min-w-0 flex-1")
		: Arr.every(values, (value) => value === 0)
			? // All zeros is no traffic, not a flat line of data: a muted dash keeps the slot.
				HStack(h, { align: "center", shrink: true, grow: true, className: "h-5" }).children(
					h.span.attrs({ class: "h-px w-3 bg-foreground-subtle", "aria-hidden": "true" }),
				)
			: h.div.class("h-5 min-w-0 flex-1").children(
					Sparkline(h, {
						chartId: slotId,
						values,
						color: resolveColor(ctx.theme, color),
						className: "h-full w-full",
						revision: 0,
						animatesEntrance: false,
						curve: "monotone",
						fillOpacity: [0.35, 0],
						onMessage: (message) => Msg.GotSparklineMessage({ chartId: slotId, message }),
					}),
				)

/** "880K" over "880.0K": a trailing ".0" carries nothing, so the column drops it. */
const formatVolume = (value: number): string => Str.replace(/\.0(?=[KMBT]$)/, "")(formatNumber(value))

const VOLUME_CELL = "flex w-44 items-center gap-3"
const VOLUME_NUMBER_SLOT = "w-[56px] shrink-0"

/** The head over a `volumeCell` column: its label ends where the right-aligned counts end. */
export const volumeHead = (h: H, label: string, hidden?: string) =>
	DivTableHead(h, { className: cn(VOLUME_CELL, hidden) }).children(
		h.span.class(cn(VOLUME_NUMBER_SLOT, "flex justify-end whitespace-nowrap")).children(label),
	)

export const volumeCell = (
	h: H,
	ctx: RowsContext,
	slotId: string,
	value: number,
	values: ReadonlyArray<number> | undefined,
	color = "--chart-2",
) =>
	h.div
		.class(VOLUME_CELL)
		.children(
			h.span
				.class(cn(VOLUME_NUMBER_SLOT, "text-right text-xs tabular-nums text-foreground-soft"))
				.children(formatVolume(value)),
			spark(h, ctx, slotId, values, color),
		)

export const rowSlot = (prefix: string, keys: ReadonlyArray<string>) =>
	`${prefix}-${Str.replaceAll("\u0000", "~")(gcpWorkloadId(keys))}`
