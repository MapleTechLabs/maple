// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Google Cloud card's usage band, as `view-gcp-band` and `view-gcp-workloads`: log, workload and
 * resource tiles over 24 hours, the workloads by health and the resource inventory by type. It shows
 * once a connection has delivered logs or metrics.
 */
import type { Html } from "effect/ui/html"
import type { GcpResourcesResponse } from "@maple/domain/http"
import type { V2GcpConnector } from "@maple/domain/http/v2"
import { countLabel, formatNumber } from "@maple/ui/lib/format"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import type { FleetRead } from "../../infra-integrations/model/gcp/data"
import type { LogVolume } from "../../infra-integrations/model/gcp/integration/gcp-schema"
import { gcpTitles } from "../../infra-integrations/model/gcp/integration/view-gcp-band"
import { type GcpFleetService, gcpFleet } from "../../infra-integrations/model/gcp/tabs"
import { gcpWorkloadCounts } from "../../infra-integrations/model/gcp/usage"
import { PROVIDERS } from "../../../kit/providers"
import { VStack } from "@maple/views/kit/Stack"
import { StatRail, StatRailItem, StatRailItemSkeleton } from "../../../kit/StatRail"
import { GcpResourcesPanel, GcpWorkloadsPanel } from "./gcp-band-panels"
import { GcpCardMessage as Msg } from "./gcp-model"

type H = Html.H<Msg>

/** A tile's read: null while it loads, "failed" when it failed. */
export type Loaded<A> = A | null | "failed"

const loaded = <A, B>(slot: Keyed<A, LoadFailure>, read: (value: A) => B): Loaded<B> =>
	AsyncData.isSuccess(slot.data) || AsyncData.isRefreshing(slot.data)
		? read(slot.data.data)
		: AsyncData.isFailure(slot.data) || AsyncData.isStale(slot.data)
			? "failed"
			: null

export type Inventory = Readonly<{
	total: number
	types: GcpResourcesResponse["types"]
	projects: number
}>

export type BandReads = Readonly<{
	logVolume: Keyed<LogVolume, LoadFailure>
	fleet: Keyed<ReadonlyArray<FleetRead>, LoadFailure>
	inventory: Keyed<GcpResourcesResponse, LoadFailure>
}>

export const fleetOf = (reads: BandReads): Loaded<ReadonlyArray<GcpFleetService>> =>
	loaded(reads.fleet, (services) => gcpFleet(services))

export const inventoryOf = (reads: BandReads): Loaded<Inventory> =>
	loaded(reads.inventory, (response) => ({
		total: Arr.reduce(response.types, 0, (sum, { count }) => Num.sum(sum, count)),
		types: response.types,
		projects: response.projects.length,
	}))

/** A number and a line, or what stands in while its read is out or failed. */
const Tile = <A>(
	h: H,
	options: Readonly<{
		eyebrow: string
		read: Loaded<A>
		value: (read: A) => number | null
		caption: (read: A) => string
		spark?: ((read: A) => ReadonlyArray<number>) | undefined
		className?: string | undefined
	}>,
) => {
	if (options.read === null) return StatRailItemSkeleton(h, options.className)
	const read = options.read
	const failed = read === "failed"
	const count = failed ? null : options.value(read)
	return StatRailItem(h, {
		compact: options.spark === undefined,
		className: options.className,
		eyebrow: options.eyebrow,
		value: count === null ? "–" : formatNumber(count),
		spark: failed || options.spark === undefined ? undefined : options.spark(read),
		sparkColor: PROVIDERS.gcp.accent,
		subline: h.span
			.class("block whitespace-normal")
			.children(failed ? "Not available right now" : options.caption(read)),
	})
}

const ROW_END = "border-r-0 @2xl/page:border-r"
const LAST_ROW = "border-b-0"
const FIRST_OF_THREE = "col-span-2 border-r-0 @md/page:col-span-1 @md/page:border-r"

const logTiles = (h: H, reads: BandReads, alone: boolean) => {
	const volume = loaded(reads.logVolume, (value) => value)
	return [
		Tile(h, {
			eyebrow: "Log entries · 24h",
			read: volume,
			className: alone ? FIRST_OF_THREE : undefined,
			value: ({ total }) => total,
			spark: ({ hourly }) => hourly,
			caption: ({ total, hourly }) =>
				`About ${formatNumber(Num.round(Num.divideUnsafe(total, hourly.length), 0))} an hour`,
		}),
		Tile(h, {
			eyebrow: "Errors · 24h",
			read: volume,
			className: alone ? LAST_ROW : ROW_END,
			value: ({ errors }) => errors,
			caption: () => "Severity error and above",
		}),
		alone &&
			Tile(h, {
				eyebrow: "Warnings · 24h",
				read: volume,
				value: ({ warnings }) => warnings,
				caption: () => "Severity warning",
			}),
	]
}

const metricsTiles = (h: H, reads: BandReads, alone: boolean) => {
	const fleet = fleetOf(reads)
	const inventory = inventoryOf(reads)
	return [
		Tile(h, {
			eyebrow: "Workloads · 24h",
			read: fleet,
			className: alone ? FIRST_OF_THREE : LAST_ROW,
			value: (services) =>
				services.length > 0 && Arr.every(services, ({ failed }) => failed)
					? null
					: Arr.reduce(services, 0, (sum, { workloads }) => Num.sum(sum, workloads.length)),
			caption: (services) => {
				const unread = Arr.filter(services, ({ failed }) => failed)
				if (unread.length > 0) return `${gcpTitles(unread)} could not be read`
				const reporting = gcpWorkloadCounts(services).length
				return reporting === 0
					? "No metrics in 24 hours"
					: `In ${countLabel(reporting, "Google Cloud service")}`
			},
		}),
		Tile(h, {
			eyebrow: "Resources",
			read: inventory,
			className: alone ? LAST_ROW : undefined,
			value: ({ total }) => (total === 0 ? null : total),
			caption: ({ total, projects, types }) =>
				total === 0
					? "Listed within an hour of setup"
					: alone
						? `Of ${countLabel(types.length, "type")}`
						: `In ${countLabel(projects, "project")}`,
		}),
		alone &&
			Tile(h, {
				eyebrow: "Projects",
				read: inventory,
				value: ({ total, projects }) => (total === 0 ? null : projects),
				caption: ({ total }) =>
					total === 0 ? "Listed within an hour of setup" : "With a listed resource",
			}),
	]
}

/** Shown once a connection has delivered logs or metrics; null before. */
export const GcpUsageBand = (
	h: H,
	connectors: ReadonlyArray<V2GcpConnector>,
	reads: BandReads,
	workloadFilter: string,
) => {
	const logs = Arr.some(connectors, (connector) => connector.last_log_received_at !== null)
	const metrics = Arr.some(connectors, (connector) => connector.last_metrics_received_at !== null)
	if (!logs && !metrics) return null
	return VStack(h, { gap: "4" }).children(
		logs && metrics
			? StatRail(h, {
					className: "md:grid-cols-2 md:divide-y @2xl/page:grid-cols-4 @2xl/page:divide-y-0",
				}).children(...logTiles(h, reads, false), ...metricsTiles(h, reads, false))
			: StatRail(h, {
					className: "md:grid-cols-2 md:divide-y @md/page:grid-cols-3 @md/page:divide-y-0",
				}).children(...(logs ? logTiles(h, reads, true) : metricsTiles(h, reads, true))),
		metrics &&
			VStack(h, { gap: "4", className: "lg:flex-row lg:items-start" }).children(
				GcpWorkloadsPanel(h, fleetOf(reads), workloadFilter, "min-w-0 flex-1"),
				GcpResourcesPanel(h, inventoryOf(reads), "lg:w-72 lg:shrink-0 xl:w-80"),
			),
	)
}
