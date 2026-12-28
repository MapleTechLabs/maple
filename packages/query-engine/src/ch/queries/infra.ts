// Typed Infrastructure Queries
//
// Host-centric aggregations built on top of OTel hostmetrics data that lands
// in metrics_gauge. Conventions (OTel semantic-conventions for hostmetrics):
//
//   - system.cpu.utilization           gauge, 0..1, attributes: cpu, state
//                                      (semconv: cpu.logical_number, cpu.mode; formerly system.cpu.*)
//   - system.memory.utilization        gauge, 0..1, attributes: state (semconv: system.memory.state)
//   - system.filesystem.usage          sum,   bytes, attributes: device, mode, mountpoint, type, state
//                                      (state used/free/reserved; semconv: system.filesystem.*, system.device.name)
//   - system.filesystem.utilization    gauge, 0..1, attributes: device, mode, mountpoint, type
//                                      (off by default in the hostmetrics receiver, which sets no state;
//                                      some shippers add state=used)
//   - system.cpu.load_average.1m|5m|15m  gauge, absolute, no attributes
//   - system.network.io                cumulative sum, bytes, attributes: device, direction
//                                      (semconv: network.interface.name, network.io.direction)
//   - system.cpu.logical.count         cores; a sum on some senders, a gauge on others
//   - system.memory.usage              bytes by state (used/free/cached/buffered/slab_*); no `total`
//                                      state, and the states do not sum to it (cached includes
//                                      slab_reclaimable), so the total is used bytes ÷ used share
//
// Host identity is carried on the ResourceAttributes map under `host.name`.

import type { DateTime } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import { defineUntypedFn, param } from "@maple-dev/effect-orm/clickhouse"
import { from, fromQuery, fromUnion, type ColumnAccessor } from "@maple-dev/effect-orm/clickhouse"
import { unionAll, type CHUnionQuery } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import {
	CPU_CORE_POINT_ATTRIBUTES,
	INFRA_POINT_ATTRIBUTES,
	NETWORK_POINT_ATTRIBUTES,
	type InfraPointAttribute,
	type NetworkPointAttribute,
	infraMetricVariants,
} from "@maple/domain/infra-rollup"
import { orgIdParam } from "../tables"
import { containerRuntimeExpr, deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import { avgIfOrZero, facetAttrExpr, maxIfOrZero, type FacetOutput } from "./query-helpers"
import { finiteOrZero } from "./format"
import { metricDeltaExpr } from "./metrics"
import {
	infraPartials,
	infraPoints,
	type InfraPoint,
	meanIf,
	peakIf,
	rawInfraSeries,
	type InfraMetric,
	type InfraResourceKey,
	type InfraSeries,
	type InfraTier,
	type KeyedMap,
	type PartialColumns,
} from "./infra-partials"
import { Number as Num, Array as Arr, Option } from "effect"

const HOSTMETRIC_NAMES = [
	"system.cpu.utilization",
	"system.memory.utilization",
	"system.filesystem.utilization",
	"system.cpu.load_average.15m",
] as const

// Read-only and virtual mounts (snap squashfs, container overlays, macOS devfs, optical
// drives) always report ~100%.
const PSEUDO_FS_TYPES = [
	"squashfs",
	"overlay",
	"tmpfs",
	"devtmpfs",
	"iso9660",
	"ramfs",
	"erofs",
	"devfs",
	"autofs",
	"CDFS",
	"UDF",
] as const

type Spellings = readonly [string, ...ReadonlyArray<string>]

/**
 * A point attribute from the first of its spellings the sender wrote. Map get returns '' for a missing
 * key, so `nullIf` falls through to the next spelling and a point carrying none reads ''.
 */
const spelled = <S extends Spellings>(attributes: KeyedMap<S[number]>, spellings: S): CH.Expr<string> =>
	Arr.reduceRight(
		Arr.initNonEmpty(spellings),
		attributes.get(Arr.lastNonEmpty(spellings)),
		(fallback, key) => CH.coalesce(CH.nullIf(attributes.get(key), ""), fallback),
	)

type PointKeys<A extends InfraPointAttribute> = (typeof INFRA_POINT_ATTRIBUTES)[A][number]

/** A host point attribute in any of its spellings (`INFRA_POINT_ATTRIBUTES`). */
const pointAttr = <A extends InfraPointAttribute>(attributes: KeyedMap<PointKeys<A>>, attribute: A) =>
	spelled(attributes, INFRA_POINT_ATTRIBUTES[attribute])

const networkAttr = (attributes: KeyedMap<string>, attribute: NetworkPointAttribute) =>
	spelled(attributes, NETWORK_POINT_ATTRIBUTES[attribute])

/** The CPU and memory point keys a host read takes, every spelling. */
const HOST_STATE_KEYS = [...INFRA_POINT_ATTRIBUTES.cpuState, ...INFRA_POINT_ATTRIBUTES.memoryState] as const
type HostStateKey = (typeof HOST_STATE_KEYS)[number]

// Utilization rows carry no state from the receiver; shippers that split them by state keep `used`.
const FILESYSTEM_USED_STATES = ["used", ""] as const
// `reserved` (root-only blocks) is left out: the receiver's utilization and `df` Use% are
// used / (used + free), so a disk full for normal users reads 100%.
const FILESYSTEM_USAGE_STATES = ["used", "free"] as const

/** The filesystem point keys a disk read groups by, every spelling. */
const MOUNT_POINT_KEYS = [
	...INFRA_POINT_ATTRIBUTES.filesystemState,
	...INFRA_POINT_ATTRIBUTES.filesystemMountpoint,
	...INFRA_POINT_ATTRIBUTES.filesystemDevice,
] as const

/** Which hosts to read, given the host.name expression. */
type HostFilter = (hostName: CH.Expr<string>) => CH.Condition

type SumColumns = ColumnAccessor<typeof Datasources.metricsSum.columns>
type GaugeColumns = ColumnAccessor<typeof Datasources.metricsGauge.columns>

/** The filesystem series the disk reads take: real mounts in `states` (usage bytes, or the utilization share). */
const mountSeries = (states: ReadonlyArray<string>) => (series: InfraSeries, hosts: HostFilter) => [
	series.resource.get("host.name").neq(""),
	CH.inList(pointAttr(series.point, "filesystemState"), states),
	CH.notInList(pointAttr(series.point, "filesystemType"), PSEUDO_FS_TYPES),
	hosts(series.resource.get("host.name")),
]
const usageSeries = mountSeries(FILESYSTEM_USAGE_STATES)
const utilizationSeries = mountSeries(FILESYSTEM_USED_STATES)

const windowFilters = ($: SumColumns | GaugeColumns, metric: string) => [
	$.OrgId.eq(orgIdParam),
	$.TimeUnix.gte(param.dateTime("startTime")),
	$.TimeUnix.lte(param.dateTime("endTime")),
	$.MetricName.eq(metric),
]

const usageFilters = ($: SumColumns, hosts: HostFilter) => [
	...windowFilters($, "system.filesystem.usage"),
	...usageSeries(rawInfraSeries($), hosts),
]

const utilizationFilters = ($: GaugeColumns, hosts: HostFilter) => [
	...windowFilters($, "system.filesystem.utilization"),
	...utilizationSeries(rawInfraSeries($), hosts),
]

const mountKey = (series: InfraSeries<"host.name", (typeof MOUNT_POINT_KEYS)[number]>) => ({
	hostName: series.resource.get("host.name"),
	mountpoint: pointAttr(series.point, "filesystemMountpoint"),
	device: pointAttr(series.point, "filesystemDevice"),
})

/**
 * Used fraction per (host, mountpoint, device, sample time), from whichever metric the host
 * sends. `system.filesystem.usage` is on by default and splits bytes by state, so its fraction
 * is used / (used + free) over the rows of one scrape. `system.filesystem.utilization` is
 * opt-in and is that same fraction. A host sending both yields matching points twice, which
 * leaves averages and maxima unchanged.
 */
function filesystemUsedFractionPoints(hosts: HostFilter) {
	const fromUsage = from(Datasources.metricsSum)
		.select(($) => ({
			...mountKey(rawInfraSeries($)),
			sampleTime: $.TimeUnix,
			usedFraction: finiteOrZero(
				CH.sumIf($.Value, pointAttr($.Attributes, "filesystemState").eq("used")).div(CH.sum($.Value)),
			),
		}))
		.where(($) => usageFilters($, hosts))
		.groupBy("hostName", "mountpoint", "device", "sampleTime")
		// A scrape with one state alone (used without free) is no fraction: it would read 100%.
		.having(($) => [
			CH.uniqExact(pointAttr($.Attributes, "filesystemState")).eq(FILESYSTEM_USAGE_STATES.length),
		])

	const fromUtilization = from(Datasources.metricsGauge)
		.select(($) => ({ ...mountKey(rawInfraSeries($)), sampleTime: $.TimeUnix, usedFraction: $.Value }))
		.where(($) => utilizationFilters($, hosts))

	return fromUnion(unionAll(fromUsage, fromUtilization), "filesystem_points")
}

// A host's mounts are scraped together, so a mount whose newest reading is older than the
// host's newest by more than this stopped reporting (detached, unmounted, a second shipper).
const STALE_MOUNT_SECONDS = 60

/** `argMaxIf(value, orderBy, cond)`: the `value` on the row with the largest `orderBy` matching `cond`. */
export const argMaxIf = <T>(value: CH.Expr<T>, orderBy: CH.Expr<unknown>, cond: CH.Condition): CH.Expr<T> =>
	CH.compileTypedFnCall("argMaxIf", CH.schemaOf<T>(value), value, orderBy, cond)

/**
 * Headline disk %: the fullest real mount per host, at its latest reading. Each mount keeps
 * only its newest reading across both metrics, so the cost stays at hosts × mounts however
 * wide the window, and mounts that stopped reporting before the host's last scrape drop out.
 * That mount's used and total bytes ride along: total is used + free, the base of
 * the percent (reserved root blocks left out, as `df` Use%), and both are 0 for a host that sends
 * only `system.filesystem.utilization`, which carries no bytes.
 */
function hostDiskPctQuery(hosts: HostFilter, tier: InfraTier) {
	const usage = infraPartials(
		{
			tier,
			tables: "sum",
			metrics: ["system.filesystem.usage"],
			resourceKeys: ["host.name"],
			pointKeys: MOUNT_POINT_KEYS,
			where: (series) => usageSeries(series, hosts),
		},
		"usage_partials",
	)
	const latestUsage = usage.query
		.select(($) => ({
			...mountKey(usage.series($)),
			state: pointAttr(usage.series($).point, "filesystemState"),
			bytes: CH.argMax($.Latest, $.LastSeen),
			sampleTime: CH.max_($.LastSeen),
		}))
		.groupBy("hostName", "mountpoint", "device", "state")

	const fromUsage = fromQuery(latestUsage, "latest_usage")
		.select(($) => {
			// Used and free from one scrape: both states present, at one time (a state that stopped
			// reporting leaves a pair of two readings, or no pair at all).
			const paired = CH.min_($.sampleTime)
				.eq(CH.max_($.sampleTime))
				.and(CH.count().eq(FILESYSTEM_USAGE_STATES.length))
			const pairedBytes = (value: CH.Expr<number>) => CH.if_(paired, finiteOrZero(value), CH.lit(0))
			return {
				hostName: $.hostName,
				mountpoint: $.mountpoint,
				device: $.device,
				sampleTime: CH.max_($.sampleTime),
				usedFraction: finiteOrZero(CH.sumIf($.bytes, $.state.eq("used")).div(CH.sum($.bytes))),
				usedBytes: pairedBytes(CH.sumIf($.bytes, $.state.eq("used"))),
				totalBytes: pairedBytes(CH.sum($.bytes)),
			}
		})
		.groupBy("hostName", "mountpoint", "device")

	const utilization = infraPartials(
		{
			tier,
			tables: "gauge",
			metrics: ["system.filesystem.utilization"],
			resourceKeys: ["host.name"],
			pointKeys: MOUNT_POINT_KEYS,
			where: (series) => utilizationSeries(series, hosts),
		},
		"utilization_partials",
	)
	const fromUtilization = utilization.query
		.select(($) => ({
			...mountKey(utilization.series($)),
			sampleTime: CH.max_($.LastSeen),
			usedFraction: CH.argMax($.Latest, $.LastSeen),
			// `system.filesystem.utilization` is a share: no bytes.
			usedBytes: CH.lit(0),
			totalBytes: CH.lit(0),
		}))
		.groupBy("hostName", "mountpoint", "device")

	const latestMounts = fromUnion(unionAll(fromUsage, fromUtilization), "mount_readings")
		.select(($) => ({
			hostName: $.hostName,
			mountpoint: $.mountpoint,
			device: $.device,
			sampleTime: CH.max_($.sampleTime),
			// On a tie the reading with bytes wins (`totalBytes` breaks it), so the percent and the bytes
			// beside it come from one reading.
			usedFraction: CH.argMax(
				$.usedFraction,
				CH.compileFnCall<unknown>("tuple", $.sampleTime, $.totalBytes),
			),
			// A mount sent by both metrics: the bytes come from the usage branch (utilization's are 0),
			// stamped with that branch's time, so they can be matched to the reading the percent comes from.
			usedBytes: CH.max_($.usedBytes),
			totalBytes: CH.max_($.totalBytes),
			bytesTime: argMaxIf($.sampleTime, $.sampleTime, $.totalBytes.gt(0)),
		}))
		.groupBy("hostName", "mountpoint", "device")

	const withHostLatest = fromQuery(latestMounts, "latest_mounts").select(($) => ({
		hostName: $.hostName,
		usedFraction: $.usedFraction,
		usedBytes: $.usedBytes,
		totalBytes: $.totalBytes,
		sampleTime: $.sampleTime,
		bytesTime: $.bytesTime,
		hostLatest: CH.over(CH.max_($.sampleTime), CH.windowSpec({ partitionBy: [$.hostName] })),
	}))

	return fromQuery(withHostLatest, "current_mounts")
		.select(($) => {
			const current = $.sampleTime.gte(CH.intervalSub($.hostLatest, STALE_MOUNT_SECONDS))
			// The bytes of the reading the percent comes from, else none: a usage reading older than
			// the mount's newest (a newer utilization one) does not stand beside its percent.
			const bytes = (value: CH.Expr<number>) =>
				finiteOrZero(
					argMaxIf(CH.if_($.bytesTime.eq($.sampleTime), value, CH.lit(0)), $.usedFraction, current),
				)
			return {
				hostName: $.hostName,
				diskPct: finiteOrZero(CH.maxIf($.usedFraction, current)),
				diskUsedBytes: bytes($.usedBytes),
				diskTotalBytes: bytes($.totalBytes),
			}
		})
		.groupBy("hostName")
}

const HOST_ABSOLUTE_METRIC_NAMES = [
	"system.cpu.logical.count",
	"system.memory.usage",
	"system.memory.utilization",
] as const

/**
 * Per host, as window averages: logical CPUs, `used` memory bytes, and the memory total as average used
 * bytes ÷ average used share (exact while the total holds still). Both tables are read: senders differ
 * in datapoint type.
 */
function hostAbsoluteQuery(tier: InfraTier, hosts?: HostFilter) {
	const absolute = infraPartials(
		{
			tier,
			tables: "both",
			metrics: HOST_ABSOLUTE_METRIC_NAMES,
			resourceKeys: ["host.name"],
			pointKeys: HOST_STATE_KEYS,
			where: (series) => [
				series.resource.get("host.name").neq(""),
				hosts?.(series.resource.get("host.name")),
			],
		},
		"absolute_partials",
	)
	return absolute.query
		.select(($) => {
			const series = absolute.series($)
			const used = pointAttr(series.point, "memoryState").eq("used")
			const usedBytes = meanIf($, series.metricName.eq("system.memory.usage").and(used))
			const usedShare = meanIf($, series.metricName.eq("system.memory.utilization").and(used))
			return {
				hostName: series.resource.get("host.name"),
				cpuCores: meanIf($, series.metricName.eq("system.cpu.logical.count")),
				memoryUsedBytes: usedBytes,
				memoryTotalBytes: CH.if_(
					usedBytes.gt(0).and(usedShare.gt(0)),
					finiteOrZero(usedBytes.div(usedShare)),
					CH.lit(0),
				),
			}
		})
		.groupBy("hostName")
}

// Cores change rarely, so the newest hour of the window is enough and keeps the raw scan small.
const CORE_COUNT_SECONDS = 3_600

const coreWindowFilters = ($: SumColumns | GaugeColumns, metric: string, hosts?: HostFilter) => [
	$.OrgId.eq(orgIdParam),
	$.TimeUnix.gte(param.dateTime("startTime")),
	$.TimeUnix.gte(CH.intervalSub(param.dateTime("endTime"), CORE_COUNT_SECONDS)),
	$.TimeUnix.lte(param.dateTime("endTime")),
	$.MetricName.eq(metric),
	$.ResourceAttributes.get("host.name").neq(""),
	hosts?.($.ResourceAttributes.get("host.name")),
]

/**
 * Per host, its distinct per-core CPU labels in the window's newest hour: the core count for a host that
 * sends no `system.cpu.logical.count` (off by default in the Collector's receiver and the SDK packages).
 */
function hostCoresQuery(hosts?: HostFilter) {
	const core = ($: SumColumns | GaugeColumns) => ({
		hostName: $.ResourceAttributes.get("host.name"),
		// The receiver writes `cpu0`, semconv `0`: one core either way.
		core: CH.compileTypedFnCall(
			"replaceRegexpOne",
			CH.schemaOf<string>(CH.lit("")),
			spelled($.Attributes, CPU_CORE_POINT_ATTRIBUTES.cpuCore),
			CH.lit("^cpu"),
			CH.lit(""),
		),
	})
	const fromUtilization = from(Datasources.metricsGauge)
		.select(core)
		.where(($) => coreWindowFilters($, "system.cpu.utilization", hosts))
	const fromTime = from(Datasources.metricsSum)
		.select(core)
		.where(($) => coreWindowFilters($, "system.cpu.time", hosts))
	return fromUnion(unionAll(fromUtilization, fromTime), "core_points")
		.select(($) => ({ hostName: $.hostName, cpuCores: CH.toFloat64(CH.uniqExact($.core)) }))
		.where(($) => [$.core.neq("")])
		.groupBy("hostName")
}

/** The host's `system.cpu.logical.count`, else its counted per-core labels. */
const cpuCoresOf = (reported: CH.Expr<number | null>, counted: CH.Expr<number | null>) =>
	CH.if_(finiteOrZero(reported).gt(0), finiteOrZero(reported), finiteOrZero(counted))

export interface ListHostsOpts {
	search?: string | undefined
	limit?: number | undefined
	offset?: number | undefined
	/** `raw` on a cluster without `infra_metrics_hourly` (migration 0078). */
	tier?: InfraTier | undefined
}

const HOST_RESOURCE_KEYS = ["host.name", "os.type", "host.arch", "cloud.provider"] as const

/** A host's headline from its host-metric partials: CPU busy share, memory used share, 15m load. */
const hostHeadline = (
	$: PartialColumns,
	series: InfraSeries<(typeof HOST_RESOURCE_KEYS)[number], HostStateKey>,
) => {
	// Per-state CPU values sum to 1 per core, so busy share is 1 - mean(idle); no idle reads as 0% busy.
	const idle = series.metricName
		.eq("system.cpu.utilization")
		.and(pointAttr(series.point, "cpuState").eq("idle"))
	return {
		osType: CH.any_(series.resource.get("os.type")),
		hostArch: CH.any_(series.resource.get("host.arch")),
		cloudProvider: CH.any_(series.resource.get("cloud.provider")),
		lastSeen: CH.max_($.LastSeen),
		cpuPct: CH.greatest_(
			CH.lit(1).sub(CH.ifNotFinite(CH.sumIf($.Total, idle).div(CH.sumIf($.Samples, idle)), 1)),
			CH.lit(0),
		),
		memoryPct: meanIf(
			$,
			series.metricName
				.eq("system.memory.utilization")
				.and(pointAttr(series.point, "memoryState").eq("used")),
		),
		load15: meanIf($, series.metricName.eq("system.cpu.load_average.15m")),
	}
}

export interface ListHostsOutput {
	readonly hostName: string
	readonly osType: string
	readonly hostArch: string
	readonly cloudProvider: string
	readonly lastSeen: DateTime.Utc
	readonly cpuPct: number
	readonly memoryPct: number
	readonly diskPct: number
	readonly load15: number
	/** `system.cpu.logical.count` (window average), else the host's per-core labels in the newest hour; 0 for neither. */
	readonly cpuCores: number
	/** `system.memory.usage` state=used, window average; 0 when the host sent none. */
	readonly memoryUsedBytes: number
	/** Average used bytes ÷ average used share; 0 when the host sent only one of them. */
	readonly memoryTotalBytes: number
	/** The `diskPct` mount's used bytes and used + free; 0 when the host sent no filesystem bytes. */
	readonly diskUsedBytes: number
	readonly diskTotalBytes: number
}

export function listHostsQuery(opts: ListHostsOpts = {}) {
	const tier = opts.tier ?? "hourly"
	const hostPartials = infraPartials(
		{
			tier,
			tables: "gauge",
			metrics: HOSTMETRIC_NAMES,
			resourceKeys: HOST_RESOURCE_KEYS,
			pointKeys: HOST_STATE_KEYS,
			where: (series) => [
				series.resource.get("host.name").neq(""),
				CH.when(opts.search, (v: string) =>
					CH.positionCaseInsensitive(series.resource.get("host.name"), CH.lit(v)).gt(0),
				),
			],
		},
		"host_partials",
	)
	const hosts = hostPartials.query
		.select(($) => {
			const series = hostPartials.series($)
			return { hostName: series.resource.get("host.name"), ...hostHeadline($, series) }
		})
		.groupBy("hostName")
		.orderBy(["lastSeen", "desc"], ["hostName", "asc"])
		.limit(opts.limit ?? 200)
		.offset(opts.offset ?? 0)

	// Every host, not the page's: `host.name` is a map key, so a filter on it prunes nothing, and one on
	// the page's hosts reruns the whole `hosts` read inside every branch. The joins keep the page.
	const disk = hostDiskPctQuery((hostName) => hostName.neq(""), tier)
	const absolute = hostAbsoluteQuery(tier)
	const cores = hostCoresQuery()

	return fromQuery(hosts, "hosts")
		.leftJoinQuery(disk, "disk", (host, disk) => host.hostName.eq(disk.hostName))
		.leftJoinQuery(absolute, "absolute", (host, absolute) => host.hostName.eq(absolute.hostName))
		.leftJoinQuery(cores, "cores", (host, cores) => host.hostName.eq(cores.hostName))
		.select(($) => {
			const memoryUsedBytes = finiteOrZero($.absolute.memoryUsedBytes)
			return {
				hostName: $.hostName,
				osType: $.osType,
				hostArch: $.hostArch,
				cloudProvider: $.cloudProvider,
				lastSeen: $.lastSeen,
				cpuPct: $.cpuPct,
				memoryPct: $.memoryPct,
				diskPct: finiteOrZero($.disk.diskPct),
				load15: $.load15,
				cpuCores: cpuCoresOf($.absolute.cpuCores, $.cores.cpuCores),
				memoryUsedBytes,
				memoryTotalBytes: finiteOrZero($.absolute.memoryTotalBytes),
				diskUsedBytes: finiteOrZero($.disk.diskUsedBytes),
				diskTotalBytes: finiteOrZero($.disk.diskTotalBytes),
			}
		})
		.orderBy(["lastSeen", "desc"], ["hostName", "asc"])
		.format("JSON")
}

export interface HostDetailSummaryOpts {
	hostName: string
	/** `raw` on a cluster without `infra_metrics_hourly` (migration 0078). */
	tier?: InfraTier | undefined
}

export function hostDetailSummaryQuery(opts: HostDetailSummaryOpts) {
	const tier = opts.tier ?? "hourly"
	const hostPartials = infraPartials(
		{
			tier,
			tables: "gauge",
			metrics: HOSTMETRIC_NAMES,
			resourceKeys: [...HOST_RESOURCE_KEYS, "cloud.region", "maple_source_id"],
			pointKeys: HOST_STATE_KEYS,
			where: (series) => [series.resource.get("host.name").eq(opts.hostName)],
		},
		"host_partials",
	)
	const host = hostPartials.query
		.select(($) => {
			const series = hostPartials.series($)
			return {
				hostName: series.resource.get("host.name"),
				cloudRegion: CH.any_(series.resource.get("cloud.region")),
				sourceId: CH.argMax(series.resource.get("maple_source_id"), $.LastSeen),
				firstSeen: CH.min_($.FirstSeen),
				...hostHeadline($, series),
			}
		})
		.groupBy("hostName")

	return fromQuery(host, "host")
		.leftJoinQuery(
			hostDiskPctQuery((hostName) => hostName.eq(opts.hostName), tier),
			"disk",
			(h, disk) => h.hostName.eq(disk.hostName),
		)
		.leftJoinQuery(
			hostAbsoluteQuery(tier, (hostName) => hostName.eq(opts.hostName)),
			"absolute",
			(h, absolute) => h.hostName.eq(absolute.hostName),
		)
		.leftJoinQuery(
			hostCoresQuery((hostName) => hostName.eq(opts.hostName)),
			"cores",
			(h, cores) => h.hostName.eq(cores.hostName),
		)
		.select(($) => {
			const memoryUsedBytes = finiteOrZero($.absolute.memoryUsedBytes)
			return {
				hostName: $.hostName,
				osType: $.osType,
				hostArch: $.hostArch,
				cloudProvider: $.cloudProvider,
				cloudRegion: $.cloudRegion,
				sourceId: $.sourceId,
				firstSeen: $.firstSeen,
				lastSeen: $.lastSeen,
				cpuPct: $.cpuPct,
				memoryPct: $.memoryPct,
				diskPct: finiteOrZero($.disk.diskPct),
				load15: $.load15,
				cpuCores: cpuCoresOf($.absolute.cpuCores, $.cores.cpuCores),
				memoryUsedBytes,
				memoryTotalBytes: finiteOrZero($.absolute.memoryTotalBytes),
				diskUsedBytes: finiteOrZero($.disk.diskUsedBytes),
				diskTotalBytes: finiteOrZero($.disk.diskTotalBytes),
			}
		})
		.format("JSON")
}

// Host infra time-series — gauge metric broken down by a single attribute key
// (e.g. CPU by state). Always filtered to one host.

export interface HostGaugeTimeseriesOpts {
	hostName: string
	metricName: string
	groupByAttributeKey?: string
}

/** Every spelling of a metric's `state`, read when a chart groups by `state`. */
const stateSpellings = (metricName: string): Spellings | undefined => {
	switch (metricName) {
		case "system.cpu.utilization":
			return INFRA_POINT_ATTRIBUTES.cpuState
		case "system.memory.utilization":
			return INFRA_POINT_ATTRIBUTES.memoryState
		default:
			return undefined
	}
}

export function hostGaugeTimeseriesQuery(opts: HostGaugeTimeseriesOpts) {
	const groupKey = opts.groupByAttributeKey
	const stateKeys = groupKey === "state" ? stateSpellings(opts.metricName) : undefined
	const q = from(Datasources.metricsGauge)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.TimeUnix, param.int("bucketSeconds")),
			attributeValue:
				groupKey === undefined
					? CH.lit("")
					: stateKeys === undefined
						? $.Attributes.get(groupKey)
						: spelled($.Attributes, stateKeys),
			avgValue: CH.avg($.Value),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get("host.name").eq(opts.hostName),
			$.MetricName.eq(opts.metricName),
		])

	return (groupKey ? q.groupBy("bucket", "attributeValue") : q.groupBy("bucket"))
		.orderBy(["bucket", "asc"])
		.format("JSON")
}

// Host filesystem time-series — used fraction per mountpoint, same row shape as the gauge series.

export interface HostFilesystemTimeseriesOpts {
	hostName: string
}

export function hostFilesystemTimeseriesQuery(opts: HostFilesystemTimeseriesOpts) {
	return filesystemUsedFractionPoints((hostName) => hostName.eq(opts.hostName))
		.select(($) => ({
			bucket: CH.toStartOfInterval($.sampleTime, param.int("bucketSeconds")),
			attributeValue: $.mountpoint,
			avgValue: CH.avg($.usedFraction),
		}))
		.groupBy("bucket", "attributeValue")
		.orderBy(["bucket", "asc"])
		.format("JSON")
}

/**
 * Each mount's used + free bytes, the base of the chart's percent, given only while it held still:
 * a resized volume (or a filesystem whose size moves, as btrfs's does) gets 0, no figure. A scrape
 * stored twice reads once, and a scrape missing a state is not a total.
 */
export function hostFilesystemTotalsQuery(opts: HostFilesystemTimeseriesOpts) {
	const states = from(Datasources.metricsSum)
		.select(($) => ({
			...mountKey(rawInfraSeries($)),
			state: pointAttr($.Attributes, "filesystemState"),
			sampleTime: $.TimeUnix,
			bytes: CH.max_($.Value),
		}))
		.where(($) => usageFilters($, (hostName) => hostName.eq(opts.hostName)))
		.groupBy("hostName", "mountpoint", "device", "state", "sampleTime")
	const scrapes = fromQuery(states, "states")
		.select(($) => ({
			mountpoint: $.mountpoint,
			device: $.device,
			sampleTime: $.sampleTime,
			totalBytes: CH.sum($.bytes),
			stateCount: CH.count(),
		}))
		.groupBy("mountpoint", "device", "sampleTime")
	return fromQuery(scrapes, "scrapes")
		.select(($) => {
			const whole = $.stateCount.eq(FILESYSTEM_USAGE_STATES.length)
			const highest = CH.ifNotFinite(CH.maxIf($.totalBytes, whole), 0)
			return {
				mountpoint: $.mountpoint,
				totalBytes: CH.if_(
					highest.eq(CH.ifNotFinite(CH.minIf($.totalBytes, whole), 0)),
					highest,
					CH.lit(0),
				),
			}
		})
		.groupBy("mountpoint")
		.format("JSON")
}

// Host network time-series — bytes/sec per direction. `system.network.io` is a cumulative
// counter per (device, direction), so each sample's increase comes from the previous sample of
// the same series (`metricDeltaExpr`, which also handles resets and delta temporality). A
// series' rate in a bucket is its increase over the seconds since its previous samples, so
// scrape spacing, buckets narrower than it and collection gaps all read the true rate; the
// direction's rate sums its series. Loopback is left out: it is not traffic in or out.

export interface HostNetworkTimeseriesOpts {
	hostName: string
}

const LOOPBACK_DEVICES = ["lo", "lo0"] as const

const mapSort = defineUntypedFn<[CH.Expr<unknown>]>("mapSort")

// Reaches the sample before the range at the default 60s scrape and a few missed scrapes.
const NETWORK_LOOKBACK_SECONDS = 600

export function hostNetworkTimeseriesQuery(opts: HostNetworkTimeseriesOpts) {
	const deltas = from(Datasources.metricsSum)
		.select(($) => {
			// Sorted, so a sender that reorders a point's attributes keeps one series.
			const attributesHash = CH.cityHash64(mapSort($.Attributes))
			const resourceHash = CH.cityHash64(mapSort($.ResourceAttributes))
			const previousSample = CH.windowSpec({
				partitionBy: [$.ServiceName, attributesHash, resourceHash],
				orderBy: [[$.TimeUnix, "asc"]],
				frame: CH.rowsBetween(CH.preceding(1), CH.currentRow),
			})
			const previousTime = CH.over(CH.lagInFrame($.TimeUnix, 1, $.TimeUnix), previousSample)
			const isDelta = CH.dynamicColumn<number>("AggregationTemporality").eq(1)
			// Each side is divided on its own: the DSL prints `a.sub(b).div(c)` as `a - b / c`.
			const secondsSince = (from: CH.Expr<DateTime.Utc>) =>
				CH.toUnixTimestamp64Nano($.TimeUnix).div(1e9).sub(CH.toUnixTimestamp64Nano(from).div(1e9))
			return {
				TimeUnix: $.TimeUnix,
				direction: networkAttr($.Attributes, "networkDirection"),
				series: CH.cityHash64($.ServiceName, attributesHash, resourceHash),
				delta: metricDeltaExpr({
					value: $.Value,
					previousValue: CH.over(CH.lagInFrame($.Value, 1, $.Value), previousSample),
					startTime: $.StartTimeUnix,
					previousTime,
					time: $.TimeUnix,
					isDeltaTemporality: isDelta,
				}),
				// A delta point, or a counter restarted since the previous sample, covers its own
				// start..time; otherwise a point covers the time since the previous sample, 0 for a
				// series' first, which has nothing to measure against.
				elapsedSeconds: CH.multiIf(
					[
						[
							$.StartTimeUnix.lt($.TimeUnix).and(
								CH.or(
									isDelta.and(CH.toUnixTimestamp64Nano($.StartTimeUnix).gt(0)),
									// A restarted counter counts from its new start.
									$.StartTimeUnix.gt(previousTime),
								),
							),
							secondsSince($.StartTimeUnix),
						],
					],
					secondsSince(previousTime),
				),
			}
		})
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(
				CH.intervalSub(
					param.dateTime("startTime"),
					CH.greatest_(param.int("bucketSeconds"), CH.lit(NETWORK_LOOKBACK_SECONDS)),
				),
			),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get("host.name").eq(opts.hostName),
			$.MetricName.eq("system.network.io"),
			CH.notInList(networkAttr($.Attributes, "networkInterface"), LOOPBACK_DEVICES),
		])

	const seriesRates = fromQuery(deltas, "deltas")
		.select(($) => ({
			bucket: CH.toStartOfInterval($.TimeUnix, param.int("bucketSeconds")),
			direction: $.direction,
			series: $.series,
			rate: CH.sum($.delta).div(CH.sum($.elapsedSeconds)),
		}))
		.where(($) => [$.TimeUnix.gte(param.dateTime("startTime")), $.elapsedSeconds.gt(0)])
		.groupBy("bucket", "direction", "series")

	return fromQuery(seriesRates, "series_rates")
		.select(($) => ({
			bucket: $.bucket,
			attributeValue: $.direction,
			rateValue: finiteOrZero(CH.sum($.rate)),
		}))
		.groupBy("bucket", "attributeValue")
		.orderBy(["bucket", "asc"])
		.format("JSON")
}

// Host filesystems: used fraction per mountpoint.

export interface HostFilesystemsOpts {
	hostName: string
	limit?: number
}

export function hostFilesystemsQuery(opts: HostFilesystemsOpts) {
	return filesystemUsedFractionPoints((hostName) => hostName.eq(opts.hostName))
		.select(($) => ({
			mountpoint: $.mountpoint,
			device: $.device,
			usedAvg: finiteOrZero(CH.avg($.usedFraction)),
			usedMax: CH.ifNotFinite(CH.max_($.usedFraction), 0),
		}))
		.groupBy("mountpoint", "device")
		.orderBy(["usedMax", "desc"])
		.limit(opts.limit ?? 20)
		.format("JSON")
}

// Kubernetes — pod aggregations over k8s.pod.* metrics emitted by the kubelet
// stats receiver. Identity carried on ResourceAttributes:
//   k8s.pod.name, k8s.pod.uid, k8s.namespace.name, k8s.node.name,
//   k8s.deployment.name | k8s.statefulset.name | k8s.daemonset.name,
//   k8s.pod.qos_class, k8s.pod.start_time
// Headline metrics:
//   k8s.pod.cpu.usage                 gauge, cores
//   k8s.pod.cpu_limit_utilization     gauge, 0..1
//   k8s.pod.cpu_request_utilization   gauge, 0..1
//   k8s.pod.memory_limit_utilization  gauge, 0..1
//   k8s.pod.memory_request_utilization gauge, 0..1
//   k8s.pod.memory.{limit,request}.utilization  gauge, 0..1, semconv: of the working set, not the usage
//   k8s.pod.memory.usage              gauge, bytes (the list only: the limit ratio's numerator)

const POD_METRIC_NAMES = [
	"k8s.pod.cpu.usage",
	"k8s.pod.cpu_limit_utilization",
	"k8s.pod.cpu_request_utilization",
	"k8s.pod.memory_limit_utilization",
	"k8s.pod.memory_request_utilization",
	"k8s.pod.memory.limit.utilization",
	"k8s.pod.memory.request.utilization",
] as const

// Facets only need distinct resource-attribute values + uniq(pod.uid); every pod
// emits cpu.usage, so one metric enumerates the same set at ~1/5 the rows scanned.
// (The *_utilization metrics require requests/limits to be set; cpu.usage does not.)
const POD_FACET_PROBE_METRIC = "k8s.pod.cpu.usage" as const

/**
 * Sort keys for the pod list. All of these are select-list aliases, so they sort
 * the aggregated rows rather than the raw scan.
 *
 * `saturation` is the default and means "peak of CPU-vs-limit or memory-vs-limit
 * over the window" — the thing that decides whether a pod is about to be
 * throttled or OOM-killed. Sorting on the *average* (which is all the list used
 * to compute) hides a pod that pinned at 100% for four minutes of a twelve-hour
 * window behind pods that idle slightly higher.
 */
export type PodSortKey = "saturation" | "cpuUsage" | "cpuLimitPct" | "memoryLimitPct" | "podName" | "lastSeen"

export type SortDirection = "asc" | "desc"

/** Pods whose saturation is 0 because no limits are set sort by raw usage instead. */
const POD_SORT_TIEBREAK: ReadonlyArray<[PodSortKey | "cpuUsagePeak", SortDirection]> = [
	["cpuUsagePeak", "desc"],
	["podName", "asc"],
]

export interface ListPodsOpts {
	search?: string | undefined
	podNames?: ReadonlyArray<string> | undefined
	namespaces?: ReadonlyArray<string> | undefined
	nodeNames?: ReadonlyArray<string> | undefined
	clusters?: ReadonlyArray<string> | undefined
	deployments?: ReadonlyArray<string> | undefined
	statefulsets?: ReadonlyArray<string> | undefined
	daemonsets?: ReadonlyArray<string> | undefined
	jobs?: ReadonlyArray<string> | undefined
	environments?: ReadonlyArray<string> | undefined
	computeTypes?: ReadonlyArray<string> | undefined
	excludedPodNames?: ReadonlyArray<string> | undefined
	excludedNamespaces?: ReadonlyArray<string> | undefined
	excludedNodeNames?: ReadonlyArray<string> | undefined
	excludedClusters?: ReadonlyArray<string> | undefined
	excludedDeployments?: ReadonlyArray<string> | undefined
	excludedStatefulsets?: ReadonlyArray<string> | undefined
	excludedDaemonsets?: ReadonlyArray<string> | undefined
	excludedJobs?: ReadonlyArray<string> | undefined
	excludedEnvironments?: ReadonlyArray<string> | undefined
	excludedComputeTypes?: ReadonlyArray<string> | undefined
	// Single-value owner filters, for the workload detail page and the MCP pod list. Either works alone.
	workloadKind?: WorkloadKind | undefined
	workloadName?: string | undefined
	/** Defaults to `saturation` — see PodSortKey. */
	sortBy?: PodSortKey | undefined
	sortDir?: SortDirection | undefined
	/** One-click fleet scope from the summary band. */
	scope?: PodScope | undefined
	/** Defaults to `live` — see PodLifecycle. */
	lifecycle?: PodLifecycle | undefined
	limit?: number | undefined
	/** `raw` on a cluster without `infra_metrics_hourly` (migration 0078). */
	tier?: InfraTier | undefined
	offset?: number | undefined
}

/**
 * Scopes filter on *aggregated* values, so they can't live in the WHERE clause
 * alongside the row filters. The builder has no HAVING, so a scoped list wraps
 * the grouped query and filters outside it — same plan ClickHouse would produce
 * for HAVING, and it keeps the unscoped query (the common case) single-level.
 */
export type PodScope = "saturated" | "elevated" | "unbounded"

/**
 * Which slice of the window's pods the caller wants.
 *
 * A windowed pod list is the union of everything that reported at any point in
 * it, so on an autoscaled fleet most of those pods no longer exist — scaled in
 * by an HPA, rolled out by a deploy, replaced when a Fargate task or spot node
 * was cycled. Ending is the normal end of a pod's life, not a fault, so the
 * list defaults to `live` and offers the rest as a deliberate scope. Without
 * this the ranking, the denominator and the fleet band all mix the dead in with
 * the running.
 */
export type PodLifecycle = "live" | "ended" | "all"

export interface ListPodsOutput {
	readonly podName: string
	readonly namespace: string
	readonly nodeName: string
	readonly clusterName: string
	readonly environment: string
	readonly deploymentName: string
	readonly statefulsetName: string
	readonly daemonsetName: string
	readonly jobName: string
	readonly qosClass: string
	readonly podUid: string
	// "fargate" for EKS Fargate pods, "ec2" otherwise (empty when the
	// collector hasn't been told to extract the eks.amazonaws.com/compute-type
	// label, in which case the UI should treat it as ec2).
	readonly computeType: string
	readonly lastSeen: DateTime.Utc
	// Window averages.
	readonly cpuUsage: number
	readonly cpuLimitPct: number
	readonly memoryLimitPct: number
	readonly cpuRequestPct: number
	readonly memoryRequestPct: number
	// Window peaks. The list sorts and tones on these; the averages are shown
	// beside them so a row reads "0.42 → 0.97 cores" rather than one number that
	// could mean either.
	readonly cpuUsagePeak: number
	readonly cpuLimitPctPeak: number
	readonly memoryLimitPctPeak: number
	/** greatest(cpuLimitPctPeak, memoryLimitPctPeak) — 0 when no limits are set. */
	readonly saturation: number
	/** `k8s.pod.memory.usage` peak, the bytes `memoryLimitPctPeak` measures; 0 when not sent. */
	readonly memoryBytesPeak: number
	/** The limits, as usage ÷ limit share (`steadyDivisor`); 0 when unset or changed within the window. */
	readonly memoryLimitBytes: number
	readonly cpuLimitCores: number
}

/** Pod memory bytes: the numerator of `k8s.pod.memory_limit_utilization`. */
const POD_MEMORY_USAGE_METRIC = "k8s.pod.memory.usage" as const

/** Pod working-set bytes: the numerator of semconv's `k8s.pod.memory.limit.utilization`. */
const POD_MEMORY_WORKING_SET_METRIC = "k8s.pod.memory.working_set" as const

/** What the pod list and its summary band read: the band counts the pods the table shows. */
const POD_LIST_METRIC_NAMES = [...POD_METRIC_NAMES, POD_MEMORY_USAGE_METRIC, POD_MEMORY_WORKING_SET_METRIC]

/**
 * The limit or request a share divides by. The kubelet sends only the share (usage ÷ limit), so under one
 * limit usage ÷ share agrees at the highest sample, the lowest and the total. Given only when all three
 * agree and every usage sample has its share; else 0, no figure. Read from partials, in the same pass as
 * the row it stands beside.
 */
type DivisorColumns = Pick<
	PartialColumns,
	"MetricName" | "Peak" | "PositiveTotal" | "PositiveSamples" | "PositiveFloor"
>

const steadyDivisor = ($: DivisorColumns, usageMetric: string, shareMetric: string) => {
	const usage = $.MetricName.eq(usageMetric)
	const share = $.MetricName.eq(shareMetric)
	const ratio = (u: CH.Expr<number>, s: CH.Expr<number>) => CH.ifNotFinite(u.div(s), 0)
	const atHighest = ratio(maxIfOrZero($.Peak, usage), maxIfOrZero($.Peak, share))
	// `PositiveFloor` is inf for a partial with no positive point, so the ratio is then no figure.
	const atLowest = ratio(CH.minIf($.PositiveFloor, usage), CH.minIf($.PositiveFloor, share))
	const overall = ratio(CH.sumIf($.PositiveTotal, usage), CH.sumIf($.PositiveTotal, share))
	const highest = CH.greatest_(atHighest, atLowest, overall)
	const lowest = CH.least_(atHighest, atLowest, overall)
	// The kubelet divides one float by another: the same limit reads back within an ulp or two.
	return finiteOrZero(
		CH.if_(
			lowest
				.gt(0)
				.and(highest.lte(lowest.mul(Num.sum(1, 1e-9))))
				.and(CH.sumIf($.PositiveSamples, usage).eq(CH.sumIf($.PositiveSamples, share))),
			highest,
			CH.lit(0),
		),
	)
}

const cpuLimitCoresOf = ($: DivisorColumns) =>
	steadyDivisor($, "k8s.pod.cpu.usage", "k8s.pod.cpu_limit_utilization")
/**
 * A pod memory share's divisor, each share over its own numerator: a pod sends one of the two. Pods that
 * send both kinds (a mixed workload) get a figure only when the two agree, as `steadyDivisor` requires.
 */
const memoryDivisorOf = (
	$: DivisorColumns,
	receiverShare: "k8s.pod.memory_limit_utilization" | "k8s.pod.memory_request_utilization",
	semconvShare: "k8s.pod.memory.limit.utilization" | "k8s.pod.memory.request.utilization",
) => {
	const receiver = steadyDivisor($, POD_MEMORY_USAGE_METRIC, receiverShare)
	const semconv = steadyDivisor($, POD_MEMORY_WORKING_SET_METRIC, semconvShare)
	const highest = CH.greatest_(receiver, semconv)
	// A family with share samples is present: a 0 from it is a rejected figure, not an absent one.
	const rejected = (divisor: CH.Expr<number>, share: string) =>
		CH.sumIf($.PositiveSamples, $.MetricName.eq(share)).gt(0).and(divisor.eq(0))
	const disagree = receiver
		.gt(0)
		.and(semconv.gt(0))
		.and(highest.gt(CH.least_(receiver, semconv).mul(Num.sum(1, 1e-9))))
	return CH.if_(
		disagree.or(rejected(receiver, receiverShare)).or(rejected(semconv, semconvShare)),
		CH.lit(0),
		highest,
	)
}
const memoryLimitBytesOf = ($: DivisorColumns) =>
	memoryDivisorOf($, "k8s.pod.memory_limit_utilization", "k8s.pod.memory.limit.utilization")

/** A metric's mean and peak over partials, its variants (`INFRA_METRIC_VARIANTS`) included. */
const isMetric = (metricName: CH.Expr<string>, metric: InfraMetric): CH.Condition => {
	const variants = infraMetricVariants(metric)
	return variants.length > 1 ? CH.inList(metricName, variants) : metricName.eq(metric)
}
const meanOf = ($: PartialColumns, metric: InfraMetric) => meanIf($, isMetric($.MetricName, metric))
const peakOf = ($: PartialColumns, metric: InfraMetric) => peakIf($, isMetric($.MetricName, metric))

const WORKLOAD_ATTR_KEY = {
	deployment: "k8s.deployment.name",
	statefulset: "k8s.statefulset.name",
	daemonset: "k8s.daemonset.name",
	job: "k8s.job.name",
} as const satisfies Record<WorkloadKind, string>

const workloadAttrKey = (kind: WorkloadKind) => WORKLOAD_ATTR_KEY[kind]

const podBaseConditions = (
	$: ColumnAccessor<typeof Datasources.metricsGauge.columns>,
	metricNames: ReadonlyArray<string> = POD_METRIC_NAMES,
): Array<CH.Condition | undefined> => [
	$.OrgId.eq(orgIdParam),
	$.TimeUnix.gte(param.dateTime("startTime")),
	$.TimeUnix.lte(param.dateTime("endTime")),
	$.ResourceAttributes.get("k8s.pod.name").neq(""),
	$.MetricName.in_(...metricNames),
]

/**
 * Every pod facet, paired with the resource-attribute key it filters on.
 *
 * Driven from one table rather than open-coded per dimension: ten facets written out twice — once
 * to include, once to exclude — is exactly where a missed polarity hides. `attr: null` means the
 * dimension needs a real expression (environment coalesces both semconv spellings) rather than a
 * plain map read. Order here is the emitted clause order, so it stays as it was.
 */
const POD_FACETS = [
	{ include: "podNames", exclude: "excludedPodNames", attr: "k8s.pod.name" },
	{ include: "namespaces", exclude: "excludedNamespaces", attr: "k8s.namespace.name" },
	{ include: "nodeNames", exclude: "excludedNodeNames", attr: "k8s.node.name" },
	{ include: "clusters", exclude: "excludedClusters", attr: "k8s.cluster.name" },
	{ include: "deployments", exclude: "excludedDeployments", attr: "k8s.deployment.name" },
	{ include: "statefulsets", exclude: "excludedStatefulsets", attr: "k8s.statefulset.name" },
	{ include: "daemonsets", exclude: "excludedDaemonsets", attr: "k8s.daemonset.name" },
	{ include: "jobs", exclude: "excludedJobs", attr: "k8s.job.name" },
	{ include: "environments", exclude: "excludedEnvironments", attr: null },
	{
		include: "computeTypes",
		exclude: "excludedComputeTypes",
		attr: "eks.amazonaws.com/compute-type",
	},
] as const satisfies ReadonlyArray<{
	include: keyof ListPodsOpts
	exclude: keyof ListPodsOpts
	attr: InfraResourceKey | null
}>

/** The pod's owner: a name without a kind matches any kind, a kind without a name matches all of that kind. */
const podOwnerCondition = (series: InfraSeries, opts: ListPodsOpts): CH.Condition | undefined => {
	const owner = (kind: WorkloadKind) => series.resource.get(workloadAttrKey(kind))
	const kind = Option.fromUndefinedOr(opts.workloadKind)
	return Option.getOrUndefined(
		Option.match(Option.fromUndefinedOr(opts.workloadName), {
			onNone: () => Option.map(kind, (kind) => owner(kind).neq("")),
			onSome: (name) =>
				Option.some(
					Option.match(kind, {
						onNone: () =>
							CH.or(
								owner("deployment").eq(name),
								owner("statefulset").eq(name),
								owner("daemonset").eq(name),
								owner("job").eq(name),
							),
						onSome: (kind) => owner(kind).eq(name),
					}),
				),
		}),
	)
}

/** The pod list's filters on a series: raw points and rollup rows alike. */
const podFilterSeries = (series: InfraSeries, opts: ListPodsOpts): Array<CH.Condition | undefined> => [
	CH.when(opts.search, (v: string) =>
		CH.positionCaseInsensitive(series.resource.get("k8s.pod.name"), CH.lit(v)).gt(0),
	),
	...Arr.flatMap(POD_FACETS, ({ include, exclude, attr }) => {
		const expr = attr === null ? deploymentEnvExpr(series.resource) : series.resource.get(attr)
		const included = opts[include]
		const excluded = opts[exclude]
		return [
			included !== undefined && included.length > 0 ? CH.inList(expr, included) : undefined,
			excluded !== undefined && excluded.length > 0 ? CH.notInList(expr, excluded) : undefined,
		]
	}),
	podOwnerCondition(series, opts),
]

const podFilterConditions = (
	$: ColumnAccessor<typeof Datasources.metricsGauge.columns>,
	opts: ListPodsOpts,
): Array<CH.Condition | undefined> => podFilterSeries(rawInfraSeries($), opts)

/** Every pod-list metric's partials for the pods `opts` selects, by the keys `resourceKeys` names. */
const podPartials = <RK extends InfraResourceKey>(
	opts: ListPodsOpts,
	resourceKeys: ReadonlyArray<RK>,
	alias: string,
) =>
	infraPartials(
		{
			tier: opts.tier ?? "hourly",
			tables: "both",
			metrics: POD_LIST_METRIC_NAMES,
			resourceKeys,
			pointKeys: [],
			where: (series) => [
				series.resource.get("k8s.pod.name").neq(""),
				...podFilterSeries(series, opts),
			],
		},
		alias,
	)

/** The keys a pod row reads, the environment in both spellings. */
const POD_ROW_KEYS = [
	"k8s.pod.name",
	"k8s.namespace.name",
	"k8s.node.name",
	"k8s.cluster.name",
	"deployment.environment",
	"deployment.environment.name",
	"k8s.deployment.name",
	"k8s.statefulset.name",
	"k8s.daemonset.name",
	"k8s.job.name",
	"k8s.pod.qos_class",
	"k8s.pod.uid",
	"eks.amazonaws.com/compute-type",
] as const

/**
 * Ten collection intervals at the chart's 30s default. A pod whose newest
 * datapoint predates this is one whose series ended, which for a pod means it
 * stopped existing — the same cutoff `deriveHostStatus` uses in the web app, so
 * the badge on a row and the predicate that selected it never disagree.
 */
const ENDED_POD_SECONDS = 300

/**
 * `lastSeen` is an aggregate, so these belong outside the grouping. The cutoff
 * rides on `endTime` rather than wall-clock now, so a window that ended an hour
 * ago still reports who was live *then*.
 */
type PodLifecycleColumns = { lastSeen: CH.Expr<DateTime.Utc> }
const endedCutoff = () => CH.intervalSub(param.dateTime("endTime"), ENDED_POD_SECONDS)
const podLiveCondition = ($: PodLifecycleColumns) => $.lastSeen.gte(endedCutoff())
const podEndedCondition = ($: PodLifecycleColumns) => $.lastSeen.lt(endedCutoff())

const podLifecycleCondition = ($: PodLifecycleColumns, lifecycle: PodLifecycle): CH.Condition | undefined => {
	switch (lifecycle) {
		case "live":
			return podLiveCondition($)
		case "ended":
			return podEndedCondition($)
		case "all":
			return undefined
	}
}

export function listPodsQuery(opts: ListPodsOpts = {}) {
	const sortBy = opts.sortBy ?? "saturation"
	const sortDir = opts.sortDir ?? (sortBy === "podName" ? "asc" : "desc")
	const orderBy: Array<[string, SortDirection]> = [
		[sortBy, sortDir],
		...Arr.filter(POD_SORT_TIEBREAK, ([key]) => key !== sortBy),
	]

	const pods = podPartials(opts, POD_ROW_KEYS, "pod_partials")
	const grouped = pods.query
		.select(($) => {
			const resource = pods.series($).resource
			const cpuLimitPeak = peakOf($, "k8s.pod.cpu_limit_utilization")
			const memoryLimitPeak = peakOf($, "k8s.pod.memory_limit_utilization")
			return {
				podName: resource.get("k8s.pod.name"),
				namespace: CH.any_(resource.get("k8s.namespace.name")),
				nodeName: CH.any_(resource.get("k8s.node.name")),
				clusterName: CH.any_(resource.get("k8s.cluster.name")),
				environment: CH.any_(deploymentEnvExpr(resource)),
				deploymentName: CH.any_(resource.get("k8s.deployment.name")),
				statefulsetName: CH.any_(resource.get("k8s.statefulset.name")),
				daemonsetName: CH.any_(resource.get("k8s.daemonset.name")),
				jobName: CH.any_(resource.get("k8s.job.name")),
				qosClass: CH.any_(resource.get("k8s.pod.qos_class")),
				podUid: CH.any_(resource.get("k8s.pod.uid")),
				computeType: CH.any_(resource.get("eks.amazonaws.com/compute-type")),
				lastSeen: CH.max_($.LastSeen),
				cpuUsage: meanOf($, "k8s.pod.cpu.usage"),
				cpuLimitPct: meanOf($, "k8s.pod.cpu_limit_utilization"),
				memoryLimitPct: meanOf($, "k8s.pod.memory_limit_utilization"),
				cpuRequestPct: meanOf($, "k8s.pod.cpu_request_utilization"),
				memoryRequestPct: meanOf($, "k8s.pod.memory_request_utilization"),
				cpuUsagePeak: peakOf($, "k8s.pod.cpu.usage"),
				cpuLimitPctPeak: cpuLimitPeak,
				memoryLimitPctPeak: memoryLimitPeak,
				saturation: CH.greatest_(cpuLimitPeak, memoryLimitPeak),
				memoryBytesPeak: peakOf($, POD_MEMORY_USAGE_METRIC),
				memoryLimitBytes: memoryLimitBytesOf($),
				cpuLimitCores: cpuLimitCoresOf($),
			}
		})
		.groupBy("podName")

	// Always wrapped, scope or not: sorting and scoping both operate on aggregates,
	// and one code path is worth more than saving a subquery ClickHouse flattens
	// anyway.
	return fromQuery(grouped, "pods")
		.select(($) => ({
			podName: $.podName,
			namespace: $.namespace,
			nodeName: $.nodeName,
			clusterName: $.clusterName,
			environment: $.environment,
			deploymentName: $.deploymentName,
			statefulsetName: $.statefulsetName,
			daemonsetName: $.daemonsetName,
			jobName: $.jobName,
			qosClass: $.qosClass,
			podUid: $.podUid,
			computeType: $.computeType,
			lastSeen: $.lastSeen,
			cpuUsage: $.cpuUsage,
			cpuLimitPct: $.cpuLimitPct,
			memoryLimitPct: $.memoryLimitPct,
			cpuRequestPct: $.cpuRequestPct,
			memoryRequestPct: $.memoryRequestPct,
			cpuUsagePeak: $.cpuUsagePeak,
			cpuLimitPctPeak: $.cpuLimitPctPeak,
			memoryLimitPctPeak: $.memoryLimitPctPeak,
			saturation: $.saturation,
			memoryBytesPeak: $.memoryBytesPeak,
			memoryLimitBytes: $.memoryLimitBytes,
			cpuLimitCores: $.cpuLimitCores,
		}))
		.where(($) => [
			podLifecycleCondition($, opts.lifecycle ?? "live"),
			opts.scope ? podScopeCondition($, opts.scope) : undefined,
		])
		.orderBy(...(orderBy as Array<[never, SortDirection]>))
		.limit(opts.limit ?? 50)
		.offset(opts.offset ?? 0)
		.format("JSON")
}

/**
 * A pod with no limits set reports 0 for both limit utilizations — the metrics
 * simply aren't emitted — so `saturation = 0 AND cpuUsagePeak > 0` is exactly
 * "burning CPU with nothing capping it", with no extra column to carry.
 */
function podScopeCondition(
	$: {
		saturation: CH.Expr<number>
		cpuUsagePeak: CH.Expr<number>
	},
	scope: PodScope,
): CH.Condition {
	switch (scope) {
		case "saturated":
			return $.saturation.gte(0.9)
		case "elevated":
			return $.saturation.gte(0.6).and($.saturation.lt(0.9))
		case "unbounded":
			return $.saturation.eq(0).and($.cpuUsagePeak.gt(0))
	}
}

/**
 * One row of fleet-shape counts for the browse summary band.
 *
 * Deliberately runs over the *same* WHERE as the list so the band and the table
 * agree, and aggregates per pod first so the counts are exact rather than HLL
 * estimates — `uniq` set-differences would drift on exactly the small numbers
 * ("7 saturated") the band leads with.
 */
export function listPodsSummaryQuery(opts: ListPodsOpts = {}) {
	const pods = podPartials(opts, ["k8s.pod.name"], "pod_partials")
	const perPod = pods.query
		.select(($) => ({
			podName: pods.series($).resource.get("k8s.pod.name"),
			lastSeen: CH.max_($.LastSeen),
			cpuUsagePeak: peakOf($, "k8s.pod.cpu.usage"),
			saturation: CH.greatest_(
				peakOf($, "k8s.pod.cpu_limit_utilization"),
				peakOf($, "k8s.pod.memory_limit_utilization"),
			),
			limitSamples: CH.sumIf(
				$.Samples,
				isMetric($.MetricName, "k8s.pod.cpu_limit_utilization").or(
					isMetric($.MetricName, "k8s.pod.memory_limit_utilization"),
				),
			),
		}))
		.groupBy("podName")

	// Live/ended are absolute so the band can always offer "and N more that
	// ended"; the saturation buckets are counted WITHIN the requested lifecycle
	// so they stay a valid denominator for the list that ran beside them.
	const lifecycle = opts.lifecycle ?? "live"
	return fromQuery(perPod, "pods")
		.select(($) => {
			const inScope = podLifecycleCondition($, lifecycle)
			const within = (condition: CH.Condition) =>
				CH.countIf(inScope ? inScope.and(condition) : condition)
			return {
				livePods: CH.countIf(podLiveCondition($)),
				endedPods: CH.countIf(podEndedCondition($)),
				saturatedPods: within($.saturation.gte(0.9)),
				elevatedPods: within($.saturation.gte(0.6).and($.saturation.lt(0.9))),
				unboundedPods: within($.limitSamples.eq(0).and($.cpuUsagePeak.gt(0))),
			}
		})
		.format("JSON")
}

export interface PodDetailSummaryOpts {
	podName: string
	namespace?: string | undefined
	/** `raw` on a cluster without `infra_metrics_hourly` (migration 0078). */
	tier?: InfraTier | undefined
}

export function podDetailSummaryQuery(opts: PodDetailSummaryOpts) {
	const pod = infraPartials(
		{
			tier: opts.tier ?? "hourly",
			tables: "both",
			metrics: POD_LIST_METRIC_NAMES,
			resourceKeys: [...POD_ROW_KEYS, "k8s.pod.start_time", "maple_source_id"],
			pointKeys: [],
			where: (series) => [
				series.resource.get("k8s.pod.name").eq(opts.podName),
				CH.when(opts.namespace, (v: string) => series.resource.get("k8s.namespace.name").eq(v)),
			],
		},
		"pod_partials",
	)
	return pod.query
		.select(($) => {
			const resource = pod.series($).resource
			return {
				podName: resource.get("k8s.pod.name"),
				namespace: CH.any_(resource.get("k8s.namespace.name")),
				nodeName: CH.any_(resource.get("k8s.node.name")),
				clusterName: CH.any_(resource.get("k8s.cluster.name")),
				deploymentName: CH.any_(resource.get("k8s.deployment.name")),
				statefulsetName: CH.any_(resource.get("k8s.statefulset.name")),
				daemonsetName: CH.any_(resource.get("k8s.daemonset.name")),
				jobName: CH.any_(resource.get("k8s.job.name")),
				qosClass: CH.any_(resource.get("k8s.pod.qos_class")),
				podUid: CH.any_(resource.get("k8s.pod.uid")),
				computeType: CH.any_(resource.get("eks.amazonaws.com/compute-type")),
				podStartTime: CH.any_(resource.get("k8s.pod.start_time")),
				sourceId: CH.argMax(resource.get("maple_source_id"), $.LastSeen),
				firstSeen: CH.min_($.FirstSeen),
				lastSeen: CH.max_($.LastSeen),
				cpuUsage: meanOf($, "k8s.pod.cpu.usage"),
				memoryUsage: meanOf($, POD_MEMORY_USAGE_METRIC),
				cpuLimitPct: meanOf($, "k8s.pod.cpu_limit_utilization"),
				memoryLimitPct: meanOf($, "k8s.pod.memory_limit_utilization"),
				cpuRequestPct: meanOf($, "k8s.pod.cpu_request_utilization"),
				memoryRequestPct: meanOf($, "k8s.pod.memory_request_utilization"),
				cpuLimitCores: cpuLimitCoresOf($),
				memoryLimitBytes: memoryLimitBytesOf($),
				cpuRequestCores: steadyDivisor($, "k8s.pod.cpu.usage", "k8s.pod.cpu_request_utilization"),
				memoryRequestBytes: memoryDivisorOf(
					$,
					"k8s.pod.memory_request_utilization",
					"k8s.pod.memory.request.utilization",
				),
			}
		})
		.groupBy("podName")
		.format("JSON")
}

// Pod container restarts, from the k8s_cluster receiver's `k8s.container.restarts`
// (a running total per container). The window's restarts are last - first, floored at 0:
// a kubelet that prunes dead containers can reset the total, so this undercounts, never over.

export interface PodRestartsOpts {
	podNames?: ReadonlyArray<string> | undefined
	namespace?: string | undefined
	workloadKind?: WorkloadKind
	workloadName?: string
	limit?: number | undefined
}

export function podRestartsQuery(opts: PodRestartsOpts) {
	const points = infraPoints({
		tables: "both",
		metrics: [CONTAINER_RESTARTS_METRIC],
		where: ({ resource }) => [
			resource.get("k8s.pod.name").neq(""),
			opts.podNames !== undefined && opts.podNames.length > 0
				? CH.inList(resource.get("k8s.pod.name"), opts.podNames)
				: undefined,
			CH.when(opts.namespace, (v: string) => resource.get("k8s.namespace.name").eq(v)),
			CH.when(opts.workloadName, (v: string) =>
				resource.get(workloadAttrKey(opts.workloadKind ?? "deployment")).eq(v),
			),
		],
	})
	return points.query
		.select(($) => {
			const point = points.point($)
			return {
				podName: point.resource.get("k8s.pod.name"),
				namespace: point.resource.get("k8s.namespace.name"),
				containerName: point.resource.get("k8s.container.name"),
				restarts: CH.ifNotFinite(
					CH.greatest_(
						CH.argMax(point.Value, point.TimeUnix).sub(CH.argMin(point.Value, point.TimeUnix)),
						CH.lit(0),
					),
					0,
				),
				totalRestarts: CH.ifNotFinite(CH.argMax(point.Value, point.TimeUnix), 0),
				// The attribute rides on the resource, so the newest sample carries the newest reason.
				lastTerminatedReason: CH.argMax(
					point.resource.get("k8s.container.status.last_terminated_reason"),
					point.TimeUnix,
				),
			}
		})
		.groupBy("podName", "namespace", "containerName")
		.orderBy(["restarts", "desc"], ["totalRestarts", "desc"])
		.limit(opts.limit ?? 50)
		.format("JSON")
}

// Pod time-series — gauge metric for one pod, optionally broken down by an
// attribute key (e.g. container name, when present).

export interface PodGaugeTimeseriesOpts {
	podName: string
	namespace?: string
	metricName: InfraMetric
	groupByAttributeKey?: string
}

export function podGaugeTimeseriesQuery(opts: PodGaugeTimeseriesOpts) {
	const points = infraPoints({
		tables: "both",
		metrics: [opts.metricName],
		where: ({ resource }) => [
			resource.get("k8s.pod.name").eq(opts.podName),
			CH.when(opts.namespace, (v: string) => resource.get("k8s.namespace.name").eq(v)),
		],
	})
	const q = points.query.select(($) => {
		const point = points.point($)
		return {
			bucket: CH.toStartOfInterval(point.TimeUnix, param.int("bucketSeconds")),
			attributeValue: opts.groupByAttributeKey
				? point.resource.get(opts.groupByAttributeKey)
				: CH.lit(""),
			avgValue: CH.avg(point.Value),
		}
	})

	return (opts.groupByAttributeKey ? q.groupBy("bucket", "attributeValue") : q.groupBy("bucket"))
		.orderBy(["bucket", "asc"])
		.format("JSON")
}

// Kubernetes — node aggregations over k8s.node.* metrics from the kubelet
// stats + k8s_cluster receivers.
//   k8s.node.cpu.usage             gauge, cores (kubeletstats)
//   k8s.node.uptime                gauge, seconds (kubeletstats)
//   k8s.node.memory.working_set    gauge, bytes (kubeletstats)
//   k8s.node.allocatable_cpu       gauge, cores (k8s_cluster, allocatable_types_to_report)
//   k8s.node.allocatable_memory    gauge, bytes (k8s_cluster, allocatable_types_to_report)

const NODE_ALLOCATABLE_CPU_METRIC = "k8s.node.allocatable_cpu" as const
const NODE_ALLOCATABLE_MEMORY_METRIC = "k8s.node.allocatable_memory" as const

const NODE_METRIC_NAMES = [
	"k8s.node.cpu.usage",
	"k8s.node.uptime",
	"k8s.node.memory.working_set",
	NODE_ALLOCATABLE_CPU_METRIC,
	NODE_ALLOCATABLE_MEMORY_METRIC,
] as const

// Single representative metric for node facets — see POD_FACET_PROBE_METRIC.
const NODE_FACET_PROBE_METRIC = "k8s.node.cpu.usage" as const

export interface ListNodesOpts {
	search?: string | undefined
	nodeNames?: ReadonlyArray<string> | undefined
	clusters?: ReadonlyArray<string> | undefined
	environments?: ReadonlyArray<string> | undefined
	limit?: number | undefined
	offset?: number | undefined
}

/** Usage, allocatable capacity, usage/allocatable fractions and uptime; 0 when not collected. */
export interface NodeCapacityOutput {
	readonly cpuUsage: number
	readonly cpuAllocatable: number
	readonly cpuUtilization: number
	readonly memoryUsage: number
	readonly memoryAllocatable: number
	readonly memoryUtilization: number
	readonly uptime: number
}

export interface ListNodesOutput extends NodeCapacityOutput {
	readonly nodeName: string
	readonly nodeUid: string
	readonly clusterName: string
	readonly environment: string
	readonly kubeletVersion: string
	readonly lastSeen: DateTime.Utc
}

/** `usage / allocatable`; 0 when allocatable was not collected (x/0 is non-finite). */
const ratioOrZero = (usage: CH.Expr<number>, allocatable: CH.Expr<number>): CH.Expr<number> =>
	finiteOrZero(usage.div(allocatable))

// The node row merges two receivers: kubeletstats (usage) and k8s_cluster (allocatable,
// kubelet version). String attributes skip the receiver that leaves them empty.
const nodeCapacityColumns = ($: InfraPoint) => {
	const cpuUsage = avgIfOrZero($.Value, $.MetricName.eq("k8s.node.cpu.usage"))
	const cpuAllocatable = maxIfOrZero($.Value, $.MetricName.eq(NODE_ALLOCATABLE_CPU_METRIC))
	const memoryUsage = avgIfOrZero($.Value, $.MetricName.eq("k8s.node.memory.working_set"))
	const memoryAllocatable = maxIfOrZero($.Value, $.MetricName.eq(NODE_ALLOCATABLE_MEMORY_METRIC))
	return {
		cpuUsage,
		cpuAllocatable,
		cpuUtilization: ratioOrZero(cpuUsage, cpuAllocatable),
		memoryUsage,
		memoryAllocatable,
		memoryUtilization: ratioOrZero(memoryUsage, memoryAllocatable),
		// The newest reading: the highest one is from before a reboot.
		uptime: finiteOrZero(argMaxIf($.Value, $.TimeUnix, $.MetricName.eq("k8s.node.uptime"))),
	}
}

const nonEmptyAttr = ($: InfraPoint, key: string) =>
	CH.anyIf($.resource.get(key), $.resource.get(key).neq(""))

// Nodes that only k8s_cluster reports (EKS Fargate virtual nodes, nodes the DaemonSet
// does not run on) carry capacity but no usage; the list and facets both require kubelet data.
const hasKubeletUsage = ($: InfraPoint) => CH.countIf($.MetricName.eq(NODE_FACET_PROBE_METRIC)).gt(0)

const nodeBaseConditions = (
	$: ColumnAccessor<typeof Datasources.metricsGauge.columns>,
	metricNames: ReadonlyArray<string> = NODE_METRIC_NAMES,
): Array<CH.Condition | undefined> => [
	$.OrgId.eq(orgIdParam),
	$.TimeUnix.gte(param.dateTime("startTime")),
	$.TimeUnix.lte(param.dateTime("endTime")),
	$.ResourceAttributes.get("k8s.node.name").neq(""),
	$.ResourceAttributes.get("k8s.pod.name").eq(""),
	$.MetricName.in_(...metricNames),
]

const nodeFilterConditions = (
	resource: KeyedMap<string>,
	opts: ListNodesOpts,
): Array<CH.Condition | undefined> => [
	CH.when(opts.search, (v: string) =>
		CH.positionCaseInsensitive(resource.get("k8s.node.name"), CH.lit(v)).gt(0),
	),
	opts.nodeNames !== undefined && opts.nodeNames.length > 0
		? CH.inList(resource.get("k8s.node.name"), opts.nodeNames)
		: undefined,
	opts.clusters !== undefined && opts.clusters.length > 0
		? CH.inList(resource.get("k8s.cluster.name"), opts.clusters)
		: undefined,
	opts.environments !== undefined && opts.environments.length > 0
		? CH.inList(deploymentEnvExpr(resource), opts.environments)
		: undefined,
]

/** A node's own series (not its pods'), over the window, in every spelling and table. */
const nodePoints = (
	metrics: ReadonlyArray<InfraMetric>,
	where: (resource: KeyedMap<string>) => ReadonlyArray<CH.Condition | undefined>,
) =>
	infraPoints({
		tables: "both",
		metrics,
		where: ({ resource }) => [
			resource.get("k8s.node.name").neq(""),
			resource.get("k8s.pod.name").eq(""),
			...where(resource),
		],
	})

export function listNodesQuery(opts: ListNodesOpts = {}) {
	const points = nodePoints(NODE_METRIC_NAMES, (resource) => nodeFilterConditions(resource, opts))
	return points.query
		.select(($) => {
			const point = points.point($)
			return {
				nodeName: point.resource.get("k8s.node.name"),
				nodeUid: nonEmptyAttr(point, "k8s.node.uid"),
				// Same-named nodes in different clusters are distinct rows (`""` when untagged).
				clusterName: point.resource.get("k8s.cluster.name"),
				environment: CH.anyIf(
					deploymentEnvExpr(point.resource),
					deploymentEnvExpr(point.resource).neq(""),
				),
				kubeletVersion: nonEmptyAttr(point, "k8s.kubelet.version"),
				lastSeen: CH.max_(point.TimeUnix),
				...nodeCapacityColumns(point),
			}
		})
		.groupBy("nodeName", "clusterName")
		.having(($) => [hasKubeletUsage(points.point($))])
		.orderBy(["lastSeen", "desc"], ["clusterName", "asc"], ["nodeName", "asc"])
		.limit(opts.limit ?? 200)
		.offset(opts.offset ?? 0)
		.format("JSON")
}

export interface NodeDetailSummaryOpts {
	nodeName: string
	/** Optional narrowing — node names collide across clusters (`""` matches untagged telemetry). */
	clusterName?: string | undefined
}

export function nodeDetailSummaryQuery(opts: NodeDetailSummaryOpts) {
	const points = nodePoints(NODE_METRIC_NAMES, (resource) => [
		resource.get("k8s.node.name").eq(opts.nodeName),
		CH.when(opts.clusterName, (v: string) => resource.get("k8s.cluster.name").eq(v)),
	])
	return points.query
		.select(($) => {
			const point = points.point($)
			return {
				nodeName: point.resource.get("k8s.node.name"),
				clusterName: point.resource.get("k8s.cluster.name"),
				nodeUid: nonEmptyAttr(point, "k8s.node.uid"),
				kubeletVersion: nonEmptyAttr(point, "k8s.kubelet.version"),
				containerRuntime: CH.anyIf(
					containerRuntimeExpr(point.resource),
					containerRuntimeExpr(point.resource).neq(""),
				),
				sourceId: CH.argMax(point.resource.get("maple_source_id"), point.TimeUnix),
				firstSeen: CH.min_(point.TimeUnix),
				lastSeen: CH.max_(point.TimeUnix),
				...nodeCapacityColumns(point),
			}
		})
		.groupBy("nodeName", "clusterName")
		.orderBy(["lastSeen", "desc"])
		.format("JSON")
}

export interface NodeGaugeTimeseriesOpts {
	nodeName: string
	/** Optional narrowing — node names collide across clusters (`""` matches untagged telemetry). */
	clusterName?: string | undefined
	metricName: InfraMetric
	/** Plot `metricName / capacityMetricName` per bucket (a 0-1 fraction) instead of the raw gauge. */
	capacityMetricName?: InfraMetric
}

export function nodeGaugeTimeseriesQuery(opts: NodeGaugeTimeseriesOpts) {
	const capacityMetricName = opts.capacityMetricName
	const points = nodePoints(
		capacityMetricName ? [opts.metricName, capacityMetricName] : [opts.metricName],
		(resource) => [
			resource.get("k8s.node.name").eq(opts.nodeName),
			CH.when(opts.clusterName, (v: string) => resource.get("k8s.cluster.name").eq(v)),
		],
	)
	const grouped = points.query
		.select(($) => {
			const point = points.point($)
			return {
				bucket: CH.toStartOfInterval(point.TimeUnix, param.int("bucketSeconds")),
				attributeValue: CH.lit(""),
				avgValue: capacityMetricName
					? ratioOrZero(
							avgIfOrZero(point.Value, point.MetricName.eq(opts.metricName)),
							maxIfOrZero(point.Value, point.MetricName.eq(capacityMetricName)),
						)
					: CH.avg(point.Value),
			}
		})
		.groupBy("bucket")

	// Require both an observed usage sample and positive allocatable capacity so capacity-only
	// nodes (e.g. kubeletstats stopped) or usage-only buckets do not fabricate synthetic 0% rows,
	// while genuine measured zero usage with positive capacity still plots as 0%.
	return (
		capacityMetricName
			? grouped.having(($) => {
					const point = points.point($)
					return [
						CH.countIf(point.MetricName.eq(opts.metricName)).gt(0),
						maxIfOrZero(point.Value, point.MetricName.eq(capacityMetricName)).gt(0),
					]
				})
			: grouped
	)
		.orderBy(["bucket", "asc"])
		.format("JSON")
}

// Kubernetes — workload aggregations (Deployment / StatefulSet / DaemonSet / Job).
// Walks over k8s.pod.* metrics and groups by workload-name + namespace.

export type WorkloadKind = "deployment" | "statefulset" | "daemonset" | "job"

export interface ListWorkloadsOpts {
	kind: WorkloadKind
	search?: string | undefined
	workloadNames?: ReadonlyArray<string> | undefined
	namespaces?: ReadonlyArray<string> | undefined
	clusters?: ReadonlyArray<string> | undefined
	environments?: ReadonlyArray<string> | undefined
	computeTypes?: ReadonlyArray<string> | undefined
	limit?: number | undefined
	offset?: number | undefined
	/** `raw` on a cluster without `infra_metrics_hourly` (migration 0078). */
	tier?: InfraTier | undefined
}

export interface ListWorkloadsOutput {
	readonly workloadName: string
	readonly namespace: string
	readonly clusterName: string
	readonly environment: string
	readonly podCount: number
	readonly lastSeen: DateTime.Utc
	/**
	 * The latest desired / ready gauges from the k8s_cluster receiver. Jobs report
	 * completions: desired successful pods and pods that succeeded. Both read 0 when
	 * `replicaSamples` is 0, i.e. the cluster collector isn't running.
	 */
	readonly desiredReplicas: number
	readonly readyReplicas: number
	readonly replicaSamples: number
	/** Desired minus ready, never negative; always 0 for jobs, whose shortfall is just "still running". */
	readonly shortfall: number
	/** Jobs only: pods that failed. */
	readonly failedPods: number
	/** Container restarts in the window, summed over every pod. */
	readonly restarts: number
	/** The reason a restarting container last terminated (OOMKilled, Error, ...); empty with no restarts. */
	readonly lastTerminatedReason: string
	/** The worst pod's peak, not the average: the average hides the one pod at its limit. */
	readonly peakCpuLimitPct: number
	readonly peakMemoryLimitPct: number
	readonly saturation: number
	/** Cores in use now, summed over the pods still reporting at the window's end. */
	readonly cpuUsage: number
	/**
	 * The one limit every pod ran under (`steadyDivisor`), so the peak share reads as cores or bytes of
	 * it; 0 when unset or the pods disagree.
	 */
	readonly cpuLimitCores: number
	readonly memoryLimitBytes: number
}

/** The k8s_cluster receiver's gauges for each kind; job readiness counts completions. */
const WORKLOAD_REPLICA_METRICS = {
	deployment: { desired: "k8s.deployment.desired", ready: "k8s.deployment.available" },
	statefulset: { desired: "k8s.statefulset.desired_pods", ready: "k8s.statefulset.ready_pods" },
	daemonset: { desired: "k8s.daemonset.desired_scheduled_nodes", ready: "k8s.daemonset.ready_nodes" },
	job: { desired: "k8s.job.desired_successful_pods", ready: "k8s.job.successful_pods" },
} as const satisfies Record<WorkloadKind, { desired: string; ready: string }>

const JOB_FAILED_METRIC = "k8s.job.failed_pods" as const
const CONTAINER_RESTARTS_METRIC = "k8s.container.restarts" as const

/** The workload list's filters on a series: raw points and rollup rows alike. */
const workloadFilterSeries = (
	series: InfraSeries,
	opts: ListWorkloadsOpts,
	attrKey: InfraResourceKey,
): Array<CH.Condition | undefined> => [
	CH.when(opts.search, (v: string) =>
		CH.positionCaseInsensitive(series.resource.get(attrKey), CH.lit(v)).gt(0),
	),
	opts.workloadNames !== undefined && opts.workloadNames.length > 0
		? CH.inList(series.resource.get(attrKey), opts.workloadNames)
		: undefined,
	opts.namespaces !== undefined && opts.namespaces.length > 0
		? CH.inList(series.resource.get("k8s.namespace.name"), opts.namespaces)
		: undefined,
	opts.clusters !== undefined && opts.clusters.length > 0
		? CH.inList(series.resource.get("k8s.cluster.name"), opts.clusters)
		: undefined,
	opts.environments !== undefined && opts.environments.length > 0
		? CH.inList(deploymentEnvExpr(series.resource), opts.environments)
		: undefined,
	// Pod and restart series carry the compute-type label (k8sattributes copies it from the node);
	// the replica gauges don't, so they stay in the scan and listWorkloadsQuery drops workloads
	// with no matching pod series.
	opts.computeTypes !== undefined && opts.computeTypes.length > 0
		? CH.notInList(series.metricName, [...POD_LIST_METRIC_NAMES, CONTAINER_RESTARTS_METRIC]).or(
				CH.inList(series.resource.get("eks.amazonaws.com/compute-type"), opts.computeTypes),
			)
		: undefined,
]

const workloadFilterConditions = (
	$: ColumnAccessor<typeof Datasources.metricsGauge.columns>,
	opts: ListWorkloadsOpts,
	attrKey: InfraResourceKey,
): Array<CH.Condition | undefined> => workloadFilterSeries(rawInfraSeries($), opts, attrKey)

/**
 * One row per workload: replica health from the k8s_cluster gauges, restarts from
 * `k8s.container.restarts`, and the worst pod's saturation from kubeletstats.
 *
 * The inner pass reduces each series (one pod, one container, one metric) to its
 * first, last and peak value, because restarts are a running total per container
 * and only the series' delta is meaningful. The outer pass rolls the series up per
 * workload. Sorted worst first: missing replicas, failed job pods, restarts, saturation.
 */
export function listWorkloadsQuery(opts: ListWorkloadsOpts) {
	const attrKey = workloadAttrKey(opts.kind)
	const replica = WORKLOAD_REPLICA_METRICS[opts.kind]
	const metricNames = [
		...POD_LIST_METRIC_NAMES,
		CONTAINER_RESTARTS_METRIC,
		replica.desired,
		replica.ready,
		...(opts.kind === "job" ? [JOB_FAILED_METRIC] : []),
	]

	const workloadPartials = infraPartials(
		{
			tier: opts.tier ?? "hourly",
			tables: "both",
			metrics: metricNames,
			resourceKeys: [
				attrKey,
				"k8s.namespace.name",
				"k8s.cluster.name",
				"k8s.pod.uid",
				"k8s.container.name",
				"k8s.container.status.last_terminated_reason",
				"deployment.environment",
				"deployment.environment.name",
			],
			pointKeys: [],
			where: (series) => [
				series.resource.get(attrKey).neq(""),
				...workloadFilterSeries(series, opts, attrKey),
			],
		},
		"workload_partials",
	)
	const perSeries = workloadPartials.query
		.select(($) => {
			const resource = workloadPartials.series($).resource
			return {
				workloadName: resource.get(attrKey),
				// Same-named workloads in different namespaces/clusters are distinct rows.
				namespace: resource.get("k8s.namespace.name"),
				clusterName: resource.get("k8s.cluster.name"),
				podUid: resource.get("k8s.pod.uid"),
				containerName: resource.get("k8s.container.name"),
				metric: $.MetricName,
				environment: CH.any_(deploymentEnvExpr(resource)),
				earliest: CH.argMin($.Earliest, $.FirstSeen),
				latest: CH.argMax($.Latest, $.LastSeen),
				peak: CH.max_($.Peak),
				lastSeen: CH.max_($.LastSeen),
				lastReason: CH.argMax(
					resource.get("k8s.container.status.last_terminated_reason"),
					$.LastSeen,
				),
				// When a restart counter first reached its high-water mark, i.e. its last restart.
				// The key ranks by value, then by earliest time; both fit exactly in a Float64.
				restartedAt: CH.toUnixTimestamp(
					CH.argMax($.PeakAt, $.Peak.mul(4294967296).sub(CH.toUnixTimestamp($.PeakAt))),
				),
				positiveTotal: CH.sum($.PositiveTotal),
				positiveSamples: CH.sum($.PositiveSamples),
				positiveFloor: CH.min_($.PositiveFloor),
			}
		})
		.groupBy("workloadName", "namespace", "clusterName", "podUid", "containerName", "metric")

	const perWorkload = fromQuery(perSeries, "series")
		.select(($) => {
			const series = {
				MetricName: $.metric,
				Peak: $.peak,
				PositiveTotal: $.positiveTotal,
				PositiveSamples: $.positiveSamples,
				PositiveFloor: $.positiveFloor,
			}
			const isRestarts = $.metric.eq(CONTAINER_RESTARTS_METRIC)
			const restartDelta = CH.greatest_($.latest.sub($.earliest), CH.lit(0))
			const restartedWithReason = isRestarts.and($.latest.gt($.earliest)).and($.lastReason.neq(""))
			const desiredReplicas = maxIfOrZero($.latest, $.metric.eq(replica.desired))
			const readyReplicas = maxIfOrZero($.latest, $.metric.eq(replica.ready))
			const peakCpuLimitPct = maxIfOrZero($.peak, $.metric.eq("k8s.pod.cpu_limit_utilization"))
			const peakMemoryLimitPct = maxIfOrZero(
				$.peak,
				isMetric($.metric, "k8s.pod.memory_limit_utilization"),
			)
			return {
				workloadName: $.workloadName,
				namespace: $.namespace,
				clusterName: $.clusterName,
				environment: CH.any_($.environment),
				podCount: CH.uniqIf($.podUid, CH.inList($.metric, POD_METRIC_NAMES)),
				lastSeen: CH.max_($.lastSeen),
				desiredReplicas,
				readyReplicas,
				replicaSamples: CH.countIf($.metric.eq(replica.desired)),
				shortfall:
					opts.kind === "job"
						? CH.lit(0)
						: CH.greatest_(desiredReplicas.sub(readyReplicas), CH.lit(0)),
				failedPods: maxIfOrZero($.latest, $.metric.eq(JOB_FAILED_METRIC)),
				restarts: finiteOrZero(CH.sumIf(restartDelta, isRestarts)),
				// The reason of whichever container restarted most recently.
				lastTerminatedReason: CH.argMax(
					CH.if_(restartedWithReason, $.lastReason, CH.lit("")),
					CH.if_(restartedWithReason, $.restartedAt, CH.lit(0)),
				),
				peakCpuLimitPct,
				peakMemoryLimitPct,
				saturation: CH.greatest_(peakCpuLimitPct, peakMemoryLimitPct),
				cpuUsage: finiteOrZero(
					CH.sumIf($.latest, $.metric.eq("k8s.pod.cpu.usage").and($.lastSeen.gte(endedCutoff()))),
				),
				cpuLimitCores: cpuLimitCoresOf(series),
				memoryLimitBytes: memoryLimitBytesOf(series),
			}
		})
		.groupBy("workloadName", "namespace", "clusterName")

	// The builder has no HAVING, so the compute-type gate filters outside the grouping:
	// a workload qualifies only if at least one of its pod series matched the filter.
	return fromQuery(perWorkload, "workloads")
		.select(($) => ({
			workloadName: $.workloadName,
			namespace: $.namespace,
			clusterName: $.clusterName,
			environment: $.environment,
			podCount: $.podCount,
			lastSeen: $.lastSeen,
			desiredReplicas: $.desiredReplicas,
			readyReplicas: $.readyReplicas,
			replicaSamples: $.replicaSamples,
			shortfall: $.shortfall,
			failedPods: $.failedPods,
			restarts: $.restarts,
			lastTerminatedReason: $.lastTerminatedReason,
			peakCpuLimitPct: $.peakCpuLimitPct,
			peakMemoryLimitPct: $.peakMemoryLimitPct,
			saturation: $.saturation,
			cpuUsage: $.cpuUsage,
			cpuLimitCores: $.cpuLimitCores,
			memoryLimitBytes: $.memoryLimitBytes,
		}))
		.where(($) => [
			opts.computeTypes !== undefined && opts.computeTypes.length > 0 ? $.podCount.gt(0) : undefined,
		])
		.orderBy(
			["shortfall", "desc"],
			["failedPods", "desc"],
			["restarts", "desc"],
			["saturation", "desc"],
			["workloadName", "asc"],
		)
		.limit(opts.limit ?? 200)
		.offset(opts.offset ?? 0)
		.format("JSON")
}

export interface WorkloadDetailSummaryOpts {
	kind: WorkloadKind
	workloadName: string
	namespace?: string | undefined
	/** `raw` on a cluster without `infra_metrics_hourly` (migration 0078). */
	tier?: InfraTier | undefined
}

export function workloadDetailSummaryQuery(opts: WorkloadDetailSummaryOpts) {
	const attrKey = workloadAttrKey(opts.kind)
	const workload = infraPartials(
		{
			tier: opts.tier ?? "hourly",
			tables: "both",
			metrics: POD_LIST_METRIC_NAMES,
			resourceKeys: [attrKey, "k8s.namespace.name", "k8s.pod.uid", "maple_source_id"],
			pointKeys: [],
			where: (series) => [
				series.resource.get(attrKey).eq(opts.workloadName),
				CH.when(opts.namespace, (v: string) => series.resource.get("k8s.namespace.name").eq(v)),
			],
		},
		"workload_partials",
	)
	return workload.query
		.select(($) => {
			const resource = workload.series($).resource
			return {
				workloadName: resource.get(attrKey),
				namespace: CH.any_(resource.get("k8s.namespace.name")),
				podCount: CH.uniq(resource.get("k8s.pod.uid")),
				sourceId: CH.argMax(resource.get("maple_source_id"), $.LastSeen),
				firstSeen: CH.min_($.FirstSeen),
				lastSeen: CH.max_($.LastSeen),
				avgCpuLimitPct: meanOf($, "k8s.pod.cpu_limit_utilization"),
				avgMemoryLimitPct: meanOf($, "k8s.pod.memory_limit_utilization"),
				avgCpuUsage: meanOf($, "k8s.pod.cpu.usage"),
				avgMemoryUsage: meanOf($, POD_MEMORY_USAGE_METRIC),
				cpuLimitCores: cpuLimitCoresOf($),
				memoryLimitBytes: memoryLimitBytesOf($),
			}
		})
		.groupBy("workloadName")
		.format("JSON")
}

export interface WorkloadGaugeTimeseriesOpts {
	kind: WorkloadKind
	workloadName: string
	namespace?: string
	metricName: InfraMetric
	groupByPod?: boolean
}

export function workloadGaugeTimeseriesQuery(opts: WorkloadGaugeTimeseriesOpts) {
	const attrKey = workloadAttrKey(opts.kind)
	const points = infraPoints({
		tables: "both",
		metrics: [opts.metricName],
		where: ({ resource }) => [
			resource.get(attrKey).eq(opts.workloadName),
			CH.when(opts.namespace, (v: string) => resource.get("k8s.namespace.name").eq(v)),
		],
	})
	const q = points.query.select(($) => {
		const point = points.point($)
		return {
			bucket: CH.toStartOfInterval(point.TimeUnix, param.int("bucketSeconds")),
			attributeValue: opts.groupByPod ? point.resource.get("k8s.pod.name") : CH.lit(""),
			avgValue: CH.avg(point.Value),
		}
	})

	return (opts.groupByPod ? q.groupBy("bucket", "attributeValue") : q.groupBy("bucket"))
		.orderBy(["bucket", "asc"])
		.format("JSON")
}

// K8s facets — distinct (name, count) pairs per ResourceAttribute key, used to
// populate the SigNoz-style left filter sidebar. Each facet query is a UNION
// of per-attribute SELECTs scoped to the rows that show up in the matching
// list query (pods, nodes, or workloads), filtered by the same opts so the
// facet counts reflect the *current* filtered set.

export type PodFacetsOutput = FacetOutput

const makePodFacet = (opts: ListPodsOpts, attrKey: string, facetType: string, perFacetLimit: number) =>
	from(Datasources.metricsGauge)
		.select(($) => ({
			name: facetAttrExpr($.ResourceAttributes, attrKey),
			count: CH.uniq($.ResourceAttributes.get("k8s.pod.uid")),
			facetType: CH.lit(facetType),
		}))
		.where(($) => [
			...podBaseConditions($, [POD_FACET_PROBE_METRIC]),
			...podFilterConditions($, opts),
			facetAttrExpr($.ResourceAttributes, attrKey).neq(""),
		])
		.groupBy("name")
		.orderBy(["count", "desc"])
		.limit(perFacetLimit)

export function podFacetsQuery(opts: ListPodsOpts = {}): CHUnionQuery<PodFacetsOutput> {
	return unionAll(
		makePodFacet(opts, "k8s.pod.name", "pod", 200),
		makePodFacet(opts, "k8s.namespace.name", "namespace", 100),
		makePodFacet(opts, "k8s.node.name", "node", 100),
		makePodFacet(opts, "k8s.cluster.name", "cluster", 50),
		makePodFacet(opts, "k8s.deployment.name", "deployment", 100),
		makePodFacet(opts, "k8s.statefulset.name", "statefulset", 100),
		makePodFacet(opts, "k8s.daemonset.name", "daemonset", 100),
		makePodFacet(opts, "k8s.job.name", "job", 100),
		makePodFacet(opts, "deployment.environment.name", "environment", 50),
		makePodFacet(opts, "eks.amazonaws.com/compute-type", "computeType", 10),
	).format("JSON")
}

export type NodeFacetsOutput = FacetOutput

const makeNodeFacet = (opts: ListNodesOpts, attrKey: string, facetType: string, perFacetLimit: number) =>
	from(Datasources.metricsGauge)
		.select(($) => ({
			name: facetAttrExpr($.ResourceAttributes, attrKey),
			count: CH.uniq(
				CH.compileFnCall<unknown>(
					"tuple",
					$.ResourceAttributes.get("k8s.cluster.name"),
					$.ResourceAttributes.get("k8s.node.name"),
				),
			),
			facetType: CH.lit(facetType),
		}))
		.where(($) => [
			...nodeBaseConditions($, [NODE_FACET_PROBE_METRIC]),
			...nodeFilterConditions($.ResourceAttributes, opts),
			facetAttrExpr($.ResourceAttributes, attrKey).neq(""),
		])
		.groupBy("name")
		.orderBy(["count", "desc"])
		.limit(perFacetLimit)

export function nodeFacetsQuery(opts: ListNodesOpts = {}): CHUnionQuery<NodeFacetsOutput> {
	return unionAll(
		makeNodeFacet(opts, "k8s.node.name", "node", 200),
		makeNodeFacet(opts, "k8s.cluster.name", "cluster", 50),
		makeNodeFacet(opts, "deployment.environment.name", "environment", 50),
	).format("JSON")
}

export type WorkloadFacetsOutput = FacetOutput

const makeWorkloadFacet = (
	opts: ListWorkloadsOpts,
	attrKey: string,
	facetType: string,
	perFacetLimit: number,
) => {
	const ownerKey = workloadAttrKey(opts.kind)
	return from(Datasources.metricsGauge)
		.select(($) => ({
			name: facetAttrExpr($.ResourceAttributes, attrKey),
			count: CH.uniq($.ResourceAttributes.get(ownerKey)),
			facetType: CH.lit(facetType),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get(ownerKey).neq(""),
			$.MetricName.in_(POD_FACET_PROBE_METRIC),
			...workloadFilterConditions($, opts, ownerKey),
			facetAttrExpr($.ResourceAttributes, attrKey).neq(""),
		])
		.groupBy("name")
		.orderBy(["count", "desc"])
		.limit(perFacetLimit)
}

export function workloadFacetsQuery(opts: ListWorkloadsOpts): CHUnionQuery<WorkloadFacetsOutput> {
	const ownerKey = workloadAttrKey(opts.kind)
	return unionAll(
		makeWorkloadFacet(opts, ownerKey, "workload", 200),
		makeWorkloadFacet(opts, "k8s.namespace.name", "namespace", 100),
		makeWorkloadFacet(opts, "k8s.cluster.name", "cluster", 50),
		makeWorkloadFacet(opts, "deployment.environment.name", "environment", 50),
		makeWorkloadFacet(opts, "eks.amazonaws.com/compute-type", "computeType", 10),
	).format("JSON")
}

// The sidebar's Infrastructure section has seven children, and almost no org
// runs all seven. To show only the ones an org has, something has to answer
// "does this surface report anything?" on every page load — so the probe has
// to be far cheaper than the list queries it gates.
//
// One branch per surface, each an existence check: a constant select list, a
// single probe metric, a bounded window, `LIMIT 1`. Deliberately NOT an
// aggregate — `count()` reads every matching row before the limit can trim its
// one output row, while a non-aggregating branch stops at the first hit, which
// is the whole point. One metric name rather than the surface's full set for
// the same reason: every pod emits `k8s.pod.cpu.usage` and every container
// `container.cpu.utilization`, so one name reaches the same population.
//
// A surface with nothing to report contributes NO row — presence is the row's
// existence, not a count in it. The set of surfaces is known to the caller, so
// there is nothing a zero row would say that an absent one does not.
//
// Callers pass a short window (an hour is plenty — this asks "is it reporting
// now?", not "has it ever").

/** Sidebar surfaces gated by the probe. `hosts` is `/infra` itself. */
export type InfraSurface = "hosts" | "containers" | "k8sPods" | "k8sNodes" | "k8sWorkloads"

export interface InfraPresenceOutput {
	readonly surface: string
}

/**
 * The three workload kinds share one branch: the sidebar has a single
 * "K8s Workloads" row, so which owner attribute is set doesn't change what it
 * shows — only whether *any* of them is.
 */
const WORKLOAD_OWNER_KEYS = ["k8s.deployment.name", "k8s.statefulset.name", "k8s.daemonset.name"] as const

const presenceBranch = (
	surface: InfraSurface,
	metricName: string,
	identity: ($: ColumnAccessor<typeof Datasources.metricsGauge.columns>) => CH.Condition,
) =>
	from(Datasources.metricsGauge)
		.select(() => ({ surface: CH.lit(surface) }))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.MetricName.eq(metricName),
			identity($),
		])
		.limit(1)

export function infraPresenceQuery(): CHUnionQuery<InfraPresenceOutput> {
	return unionAll(
		presenceBranch("hosts", "system.cpu.utilization", ($) =>
			$.ResourceAttributes.get("host.name").neq(""),
		),
		presenceBranch("containers", "container.cpu.utilization", ($) =>
			$.ResourceAttributes.get("container.name").neq(""),
		),
		presenceBranch("k8sPods", POD_FACET_PROBE_METRIC, ($) =>
			$.ResourceAttributes.get("k8s.pod.name").neq(""),
		),
		presenceBranch("k8sNodes", NODE_FACET_PROBE_METRIC, ($) =>
			$.ResourceAttributes.get("k8s.node.name").neq(""),
		),
		presenceBranch("k8sWorkloads", POD_FACET_PROBE_METRIC, ($) => {
			const owned = Arr.map(WORKLOAD_OWNER_KEYS, (key) => $.ResourceAttributes.get(key).neq(""))
			return Arr.reduce(Arr.tailNonEmpty(owned), Arr.headNonEmpty(owned), (a, b) => a.or(b))
		}),
	).format("JSON")
}
