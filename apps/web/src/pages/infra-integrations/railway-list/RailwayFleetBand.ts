// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Railway fleet band (Effect UI), as `railway/list/view-band`: memory by service, then polling. */
import type { Html } from "effect/ui/html"
import type { RailwayEnvironmentStatus } from "@maple/domain/http"
import { formatBytes, pluralize } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { SegmentedBar } from "@maple/views/kit/Meter"
import { Skeleton, SkeletonMeter } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { fleetSync } from "../model/railway/list-model"
import type { RailwayServiceRow } from "../model/railway/model"
import { FLEET_BAND_BOXED } from "../../../kit/InfraListParts"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatRailItem } from "../../../kit/StatRail"

const STRIP_SLICES = 6
const STRIP_FILLS = [
	"bg-foreground/45",
	"bg-foreground/36",
	"bg-foreground/29",
	"bg-foreground/23",
	"bg-foreground/18",
	"bg-foreground/14",
]
const LEGEND_NAMES = 3

const BAND = "flex flex-col border-b bg-background md:flex-row md:items-stretch"
const LEAD = "w-full px-4 py-3 md:w-[26rem] md:shrink-0"

export type FleetBandInputs = Readonly<{
	services: ReadonlyArray<RailwayServiceRow>
	environments: ReadonlyArray<RailwayEnvironmentStatus>
	authFailed: boolean
	nowMs: number
	timeZone: string
}>

const nameOf = (row: RailwayServiceRow) => row.serviceName || row.serviceId

const pollingValue = (inputs: FleetBandInputs, failing: number): string => {
	const count = inputs.environments.length
	if (inputs.authFailed) return "Paused"
	if (failing > 0) return `${failing} of ${count} failing`
	return `${count} ${pluralize(count, "environment")}`
}

export const RailwayFleetBand = <M>(h: Html.H<M>, inputs: FleetBandInputs) => {
	const ranked = [...inputs.services].sort((a, b) => Num.subtract(b.memoryAvg, a.memoryAvg))
	const total = Arr.reduce(ranked, 0, (sum, row) => Num.sum(sum, row.memoryAvg))
	const rest = Arr.reduce(ranked.slice(STRIP_SLICES), 0, (sum, row) => Num.sum(sum, row.memoryAvg))
	const segments = [
		...Arr.map(ranked.slice(0, STRIP_SLICES), (row, index) => ({
			key: `${row.environmentId}:${row.serviceId}`,
			value: row.memoryAvg,
			className: STRIP_FILLS[index],
			title: `${nameOf(row)} ${formatBytes(row.memoryAvg)}`,
		})),
		{ key: "rest", value: rest, className: "bg-foreground/10", title: "the rest" },
	]
	const sync = fleetSync(inputs.environments, inputs.authFailed)
	const count = inputs.services.length
	const subline = inputs.authFailed
		? "Railway rejected the token"
		: sync.lastSyncedAt !== null
			? RelativeTime(h, {
					value: sync.lastSyncedAt,
					nowMs: inputs.nowMs,
					timeZone: inputs.timeZone,
					prefix: "synced",
				})
			: sync.pending > 0
				? "waiting on the first sync"
				: undefined
	return h.div.class(cn(BAND, FLEET_BAND_BOXED)).children(
		VStack(h, { gap: "2", justify: "center", className: LEAD }).children(
			HStack(h, { gap: "1.5", align: "baseline", as: "span" }).children(
				Typography(h, { size: "base", weight: "semibold", numeric: true }).children(
					formatBytes(total),
				),
				Typography(h, { size: "2xs", tone: "muted" }).children(
					"summed average memory across ",
					String(count),
					" ",
					pluralize(count, "service"),
				),
			),
			SegmentedBar(h, {
				className: "w-full gap-px bg-transparent",
				minVisible: 1,
				label: Arr.join(
					Arr.map(ranked, (row) => `${row.serviceName} ${formatBytes(row.memoryAvg)}`),
					", ",
				),
				segments,
			}),
			HStack(h, {
				gap: "3",
				align: "stretch",
				as: "span",
				className: typographyClass({ size: "3xs", tone: "muted" }),
			}).children(
				...Arr.map(ranked.slice(0, LEGEND_NAMES), (row) =>
					Typography(h, { mono: true, truncate: true }).children(
						nameOf(row),
						" ",
						formatBytes(row.memoryAvg),
					),
				),
				ranked.length > LEGEND_NAMES &&
					Typography(h, { mono: true }).children(
						"+",
						String(Num.subtract(ranked.length, LEGEND_NAMES)),
						" more",
					),
			),
		),
		StatRailItem(h, {
			size: "sm",
			eyebrow: "Polling",
			value: pollingValue(inputs, sync.failing),
			tone: inputs.authFailed || sync.failing > 0 ? "crit" : "neutral",
			subline,
			className: "flex flex-1 flex-col justify-center border-l",
		}),
	)
}

export const RailwayFleetBandLoading = <M>(h: Html.H<M>) =>
	h.div.class(cn(BAND, FLEET_BAND_BOXED)).children(
		VStack(h, { gap: "2", justify: "center", className: LEAD }).children(
			Skeleton(h, { className: "h-4 w-48" }),
			SkeletonMeter(h),
			Skeleton(h, { className: "h-2.5 w-56" }),
		),
		VStack(h, {
			gap: "1.5",
			justify: "center",
			grow: true,
			className: "border-l px-4 py-3",
		}).children(Skeleton(h, { className: "h-3 w-16" }), Skeleton(h, { className: "h-5 w-28" })),
	)
