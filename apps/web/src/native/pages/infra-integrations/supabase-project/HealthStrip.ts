// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The health strip: six tiles, each value over a line spark of the window and a caption. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { EMPTY_VALUE, formatBytes, formatPercent } from "@maple/ui/lib/format"
import { formatClockInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, String as Str } from "effect"
import { SATURATION } from "../../../../page/infra-integrations/supabase/health"
import { PROVIDERS } from "../../../../page/kit/providers"
import { VALUE_TONE } from "../../../../page/kit/severity-tokens"
import { type SparkPoint, type SparkWindow, WindowSparkline } from "../../../kit/WindowSparkline"
import type { HealthStrip as Strip } from "../../../../page/infra-integrations/supabase/project/derive"

const ofTotal = (fraction: number, total: number): string | undefined =>
	total > 0 ? `${formatBytes(fraction * total)} of ${formatBytes(total)}` : undefined

const signedBytes = (bytes: number): string =>
	bytes >= 0 ? `+${formatBytes(bytes)}` : `-${formatBytes(Math.abs(bytes))}`

type TileOptions<M> = Readonly<{
	label: string
	value: string
	isWarn?: boolean
	spark: ReadonlyArray<SparkPoint>
	caption: View.Content<M> | string | undefined
}>

const Tile = <M>(h: Html.H<M>, window: SparkWindow, options: TileOptions<M>) =>
	VStack(h, { gap: "2", shrink: true, className: "rounded-md border bg-card p-4" }).children(
		Typography(h, { size: "2xs", tone: "muted", weight: "medium", truncate: true }).children(
			options.label,
		),
		h.span
			.class(
				cn(
					"text-xl font-semibold tabular-nums",
					VALUE_TONE[options.isWarn === true ? "warn" : "neutral"],
				),
			)
			.children(options.value),
		WindowSparkline(h, { points: options.spark, window, color: PROVIDERS.supabase.accent }),
		Typography(h, { size: "2xs", tone: "muted", mono: true, truncate: true }).children(
			options.caption ?? "",
		),
	)

export const HEALTH_STRIP_GRID = "grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6"

export const HealthStripLoading = <M>(h: Html.H<M>) =>
	h.div
		.attrs({ class: HEALTH_STRIP_GRID, "aria-busy": "true" })
		.children(...Arr.makeBy(6, () => Skeleton(h, { className: "h-[118px] rounded-md" })))

export const HealthStrip = <M>(h: Html.H<M>, strip: Strip, window: SparkWindow, timeZone: string) => {
	const { cpu, memory, disk, connections, cacheHit, dbSize } = strip
	const limit = connections.limit
	return h.div.class(HEALTH_STRIP_GRID).children(
		Tile(h, window, {
			label: "CPU",
			value: cpu.avg === null ? EMPTY_VALUE : formatPercent(cpu.avg),
			spark: cpu.spark,
			caption:
				cpu.peak === null
					? ""
					: h.span.children(
							`peak ${formatPercent(cpu.peak.cpu)} at `,
							Timestamp(h, {
								value: cpu.peak.bucket,
								timeZone,
								label: Str.slice(0, 5)(formatClockInTimezone(cpu.peak.bucket, { timeZone })),
							}),
						),
		}),
		Tile(h, window, {
			label: "Memory",
			value: memory.total > 0 ? formatPercent(memory.used) : EMPTY_VALUE,
			spark: memory.spark,
			caption: ofTotal(memory.used, memory.total),
		}),
		Tile(h, window, {
			label: "Disk",
			value: disk.size > 0 ? formatPercent(disk.used) : EMPTY_VALUE,
			spark: disk.spark,
			caption: ofTotal(disk.used, disk.size),
		}),
		Tile(h, window, {
			label: "Connections",
			value: `${Math.round(connections.current)}${limit === null ? "" : ` / ${limit}`}`,
			isWarn: limit !== null && connections.peak >= limit * SATURATION,
			spark: connections.spark,
			caption: `peak ${Math.round(connections.peak)} · pooler ${Math.round(connections.pooler)} clients`,
		}),
		Tile(h, window, {
			label: "Cache hit",
			value: cacheHit.ratio === null ? EMPTY_VALUE : formatPercent(cacheHit.ratio),
			spark: cacheHit.spark,
			caption: "buffer cache",
		}),
		Tile(h, window, {
			label: "Database size",
			value: dbSize.bytes === null ? EMPTY_VALUE : formatBytes(dbSize.bytes),
			spark: dbSize.spark,
			caption: dbSize.growth === null ? undefined : `${signedBytes(dbSize.growth)} in this window`,
		}),
	)
}
