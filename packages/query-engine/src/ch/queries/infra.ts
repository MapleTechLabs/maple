// Typed Infrastructure Queries
//
// Host-centric aggregations built on top of OTel hostmetrics data that lands
// in metrics_gauge. Conventions (OTel semantic-conventions for hostmetrics):
//
//   - system.cpu.utilization           gauge, 0..1, attributes: cpu, state
//   - system.memory.utilization        gauge, 0..1, attributes: state
//   - system.filesystem.usage          sum,   bytes, attributes: device, mode, mountpoint, type, state
//                                      (state used/free/reserved; semconv renamed it system.filesystem.state)
//   - system.filesystem.utilization    gauge, 0..1, attributes: device, mode, mountpoint, type
//                                      (off by default in the hostmetrics receiver, which sets no state;
//                                      some shippers add state=used)
//   - system.cpu.load_average.1m|5m|15m  gauge, absolute, no attributes
//   - system.network.io                cumulative sum, bytes, attributes: device, direction
//                                      (semconv renamed direction to network.io.direction)
//   - system.cpu.logical.count         cores; a sum on some senders, a gauge on others
//   - system.memory.usage              bytes by state (used/free/cached/buffered/slab_*); no `total`
//                                      state, and the states do not sum to it (cached includes
//                                      slab_reclaimable), so the total is used bytes ÷ used share
//
// Host identity is carried on the ResourceAttributes map under `host.name`.

import type { DateTime } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import { defineUntypedFn, inSubquery, param } from "@maple-dev/effect-orm/clickhouse"
import { from, fromQuery, fromUnion, type ColumnAccessor } from "@maple-dev/effect-orm/clickhouse"
import { unionAll, type CHUnionQuery } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { orgIdParam } from "../tables"
import { containerRuntimeExpr, deploymentEnvExpr } from "@maple/domain/tinybird/semconv-renames"
import { avgIfOrZero, facetAttrExpr, maxIfOrZero, type FacetOutput } from "./query-helpers"
import { finiteOrZero } from "./format"
import { metricDeltaExpr } from "./metrics"
import { Array as Arr } from "effect"

const HOSTMETRIC_NAMES = [
	"system.cpu.utilization",
	"system.memory.utilization",
	"system.filesystem.utilization",
	"system.cpu.load_average.15m",
] as const

// Per-state CPU values sum to 1 per core, so busy share is 1 - avg(idle).
// Averaging every non-idle state instead divides a fully busy host by ~7.
// A host with no idle samples falls back to idle = 1, i.e. 0% busy.
const hostCpuPctExpr = ($: ColumnAccessor<typeof Datasources.metricsGauge.columns>) =>
	CH.greatest_(
		CH.lit(1).sub(
			CH.ifNotFinite(
				CH.avgIf(
					$.Value,
					$.MetricName.eq("system.cpu.utilization").and($.Attributes.get("state").eq("idle")),
				),
				1,
			),
		),
		CH.lit(0),
	)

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

interface AttributeMap {
	get(key: string): CH.Expr<string>
}

// The hostmetrics receiver sends `state`, `mountpoint`, `type` and `device`; current semconv
// names them `system.filesystem.state` (…`.mountpoint`, `.type`) and `system.device`. Map get
// returns '' for a missing key, so a point carrying neither name reads ''.
const renamedAttr = (attributes: AttributeMap, current: string, legacy: string) =>
	CH.coalesce(CH.nullIf(attributes.get(current), ""), attributes.get(legacy))
const filesystemAttr = (attributes: AttributeMap, key: "state" | "mountpoint" | "type") =>
	renamedAttr(attributes, `system.filesystem.${key}`, key)
const filesystemDevice = (attributes: AttributeMap) => renamedAttr(attributes, "system.device", "device")

// Utilization rows carry no state from the receiver; shippers that split them by state keep `used`.
const FILESYSTEM_USED_STATES = ["used", ""] as const
// `reserved` (root-only blocks) is left out: the receiver's utilization and `df` Use% are
// used / (used + free), so a disk full for normal users reads 100%.
const FILESYSTEM_USAGE_STATES = ["used", "free"] as const

/** Which hosts to read, given the host.name expression. */
type HostFilter = (hostName: CH.Expr<string>) => CH.Condition

type SumColumns = ColumnAccessor<typeof Datasources.metricsSum.columns>
type GaugeColumns = ColumnAccessor<typeof Datasources.metricsGauge.columns>

const usageFilters = ($: SumColumns, hosts: HostFilter) => [
	$.OrgId.eq(orgIdParam),
	$.TimeUnix.gte(param.dateTime("startTime")),
	$.TimeUnix.lte(param.dateTime("endTime")),
	$.ResourceAttributes.get("host.name").neq(""),
	$.MetricName.eq("system.filesystem.usage"),
	CH.inList(filesystemAttr($.Attributes, "state"), FILESYSTEM_USAGE_STATES),
	CH.notInList(filesystemAttr($.Attributes, "type"), PSEUDO_FS_TYPES),
	hosts($.ResourceAttributes.get("host.name")),
]

const utilizationFilters = ($: GaugeColumns, hosts: HostFilter) => [
	$.OrgId.eq(orgIdParam),
	$.TimeUnix.gte(param.dateTime("startTime")),
	$.TimeUnix.lte(param.dateTime("endTime")),
	$.ResourceAttributes.get("host.name").neq(""),
	$.MetricName.eq("system.filesystem.utilization"),
	CH.inList(filesystemAttr($.Attributes, "state"), FILESYSTEM_USED_STATES),
	CH.notInList(filesystemAttr($.Attributes, "type"), PSEUDO_FS_TYPES),
	hosts($.ResourceAttributes.get("host.name")),
]

const mountKey = ($: SumColumns | GaugeColumns) => ({
	hostName: $.ResourceAttributes.get("host.name"),
	mountpoint: filesystemAttr($.Attributes, "mountpoint"),
	device: filesystemDevice($.Attributes),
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
			...mountKey($),
			sampleTime: $.TimeUnix,
			usedFraction: finiteOrZero(
				CH.sumIf($.Value, filesystemAttr($.Attributes, "state").eq("used")).div(CH.sum($.Value)),
			),
		}))
		.where(($) => usageFilters($, hosts))
		.groupBy("hostName", "mountpoint", "device", "sampleTime")
		// A scrape with one state alone (used without free) is no fraction: it would read 100%.
		.having(($) => [
			CH.uniqExact(filesystemAttr($.Attributes, "state")).eq(FILESYSTEM_USAGE_STATES.length),
		])

	const fromUtilization = from(Datasources.metricsGauge)
		.select(($) => ({ ...mountKey($), sampleTime: $.TimeUnix, usedFraction: $.Value }))
		.where(($) => utilizationFilters($, hosts))

	return fromUnion(unionAll(fromUsage, fromUtilization), "filesystem_points")
}

// A host's mounts are scraped together, so a mount whose newest reading is older than the
// host's newest by more than this stopped reporting (detached, unmounted, a second shipper).
const STALE_MOUNT_SECONDS = 60

/** `argMaxIf(value, orderBy, cond)`: the `value` on the row with the largest `orderBy` matching `cond`. */
const argMaxIf = <T>(value: CH.Expr<T>, orderBy: CH.Expr<unknown>, cond: CH.Condition): CH.Expr<T> =>
	CH.compileTypedFnCall("argMaxIf", CH.schemaOf<T>(value), value, orderBy, cond)

/**
 * Headline disk %: the fullest real mount per host, at its latest reading. Each mount keeps
 * only its newest reading across both metrics, so the cost stays at hosts × mounts however
 * wide the window, and mounts that stopped reporting before the host's last scrape drop out.
 * That mount's used and total bytes ride along: total is used + free, the base of
 * the percent (reserved root blocks left out, as `df` Use%), and both are 0 for a host that sends
 * only `system.filesystem.utilization`, which carries no bytes.
 */
function hostDiskPctQuery(hosts: HostFilter) {
	const latestUsage = from(Datasources.metricsSum)
		.select(($) => ({
			...mountKey($),
			state: filesystemAttr($.Attributes, "state"),
			bytes: CH.argMax($.Value, $.TimeUnix),
			sampleTime: CH.max_($.TimeUnix),
		}))
		.where(($) => usageFilters($, hosts))
		.groupBy("hostName", "mountpoint", "device", "state")

	const fromUsage = fromQuery(latestUsage, "latest_usage")
		.select(($) => ({
			hostName: $.hostName,
			mountpoint: $.mountpoint,
			device: $.device,
			sampleTime: CH.max_($.sampleTime),
			usedFraction: finiteOrZero(CH.sumIf($.bytes, $.state.eq("used")).div(CH.sum($.bytes))),
			usedBytes: finiteOrZero(CH.sumIf($.bytes, $.state.eq("used"))),
			totalBytes: finiteOrZero(CH.sum($.bytes)),
		}))
		.groupBy("hostName", "mountpoint", "device")
		// Used and free from one scrape, else no reading: a state that stopped reporting leaves a pair
		// of two scrapes or one state alone, whose fraction (used alone reads 100%) is not the disk's.
		// The mount then reads from `system.filesystem.utilization`, if the host sends it.
		.having(($) => [
			CH.min_($.sampleTime)
				.eq(CH.max_($.sampleTime))
				.and(CH.count().eq(FILESYSTEM_USAGE_STATES.length)),
		])

	const fromUtilization = from(Datasources.metricsGauge)
		.select(($) => ({
			...mountKey($),
			sampleTime: CH.max_($.TimeUnix),
			usedFraction: CH.argMax($.Value, $.TimeUnix),
			// `system.filesystem.utilization` is a share: no bytes.
			usedBytes: CH.lit(0),
			totalBytes: CH.lit(0),
		}))
		.where(($) => utilizationFilters($, hosts))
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
 * Per host, as window averages: the logical CPU count, `used` memory bytes, and the memory total as
 * used bytes ÷ used share within each scrape (both from one reading), given only while it held still;
 * 0 where the host sent none. The sender's datapoint type decides the table (the hostmetrics receiver's sums land
 * in metrics_sum; a Prometheus-shaped shipper's gauges in metrics_gauge), so both are read. Each table
 * is averaged first; a host that wrote one metric to both tables (no known sender does) would read
 * the mean of those two averages, not a sample-weighted one. The list groups every host in the org, not
 * the page's: the metric names decide the rows read, and a host filter would only re-embed the page
 * subquery per branch. One host's page passes `hosts` and reads that host alone.
 */
function hostAbsoluteQuery(hosts?: HostFilter) {
	const usedState = ($: SumColumns | GaugeColumns) => $.Attributes.get("state").eq("used")
	const columns = ($: SumColumns | GaugeColumns) => ({
		hostName: $.ResourceAttributes.get("host.name"),
		sampleTime: $.TimeUnix,
		cpuCores: maxIfOrZero($.Value, $.MetricName.eq("system.cpu.logical.count")),
		memoryUsedBytes: maxIfOrZero($.Value, $.MetricName.eq("system.memory.usage").and(usedState($))),
		memoryUsedShare: maxIfOrZero($.Value, $.MetricName.eq("system.memory.utilization").and(usedState($))),
	})
	const filters = ($: SumColumns | GaugeColumns) => [
		$.OrgId.eq(orgIdParam),
		$.TimeUnix.gte(param.dateTime("startTime")),
		$.TimeUnix.lte(param.dateTime("endTime")),
		$.ResourceAttributes.get("host.name").neq(""),
		$.MetricName.in_(...HOST_ABSOLUTE_METRIC_NAMES),
		hosts?.($.ResourceAttributes.get("host.name")),
	]
	// One row per host and scrape, across both tables: the bytes and the share a sender wrote to
	// different tables still meet in one reading.
	const fromSum = from(Datasources.metricsSum)
		.select(columns)
		.where(filters)
		.groupBy("hostName", "sampleTime")
	const fromGauge = from(Datasources.metricsGauge)
		.select(columns)
		.where(filters)
		.groupBy("hostName", "sampleTime")
	const scrapes = fromUnion(unionAll(fromSum, fromGauge), "host_scrapes")
		.select(($) => ({
			hostName: $.hostName,
			sampleTime: $.sampleTime,
			cpuCores: CH.max_($.cpuCores),
			memoryUsedBytes: CH.max_($.memoryUsedBytes),
			memoryUsedShare: CH.max_($.memoryUsedShare),
		}))
		.groupBy("hostName", "sampleTime")
	return fromQuery(scrapes, "host_absolute")
		.select(($) => ({
			hostName: $.hostName,
			cpuCores: avgIfOrZero($.cpuCores, $.cpuCores.gt(0)),
			// Averaged over the scrapes the memory percent averages, so only while every scrape carried
			// both the bytes and the share: one without the other would set the figure apart from it.
			memoryUsedBytes: CH.if_(
				CH.countIf(
					$.memoryUsedBytes
						.gt(0)
						.and($.memoryUsedShare.lte(0))
						.or($.memoryUsedShare.gt(0).and($.memoryUsedBytes.lte(0))),
				).eq(0),
				avgIfOrZero($.memoryUsedBytes, $.memoryUsedBytes.gt(0)),
				CH.lit(0),
			),
			// A resized host has no one total to turn its window's percents into bytes. The share arrives
			// rounded (a 2 GiB host's total reads back ±3e-9 apart), so steady is within 1 KiB per GiB.
			memoryTotalBytes: steadyDivisor($.memoryUsedBytes, $.memoryUsedShare, 1e-6),
		}))
		.groupBy("hostName")
}

export interface ListHostsOpts {
	search?: string | undefined
	limit?: number | undefined
	offset?: number | undefined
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
	/** Logical CPUs, window average; 0 when the host sent no `system.cpu.logical.count`. */
	readonly cpuCores: number
	/** `system.memory.usage` state=used, window average; 0 unless every scrape carried it with its share. */
	readonly memoryUsedBytes: number
	/** Used bytes ÷ used share within each scrape, while every scrape agreed (`steadyDivisor`); else 0. */
	readonly memoryTotalBytes: number
	/** The `diskPct` mount's used bytes and used + free; 0 when the host sent no filesystem bytes. */
	readonly diskUsedBytes: number
	readonly diskTotalBytes: number
}

export function listHostsQuery(opts: ListHostsOpts = {}) {
	const hosts = from(Datasources.metricsGauge)
		.select(($) => ({
			hostName: $.ResourceAttributes.get("host.name"),
			osType: CH.any_($.ResourceAttributes.get("os.type")),
			hostArch: CH.any_($.ResourceAttributes.get("host.arch")),
			cloudProvider: CH.any_($.ResourceAttributes.get("cloud.provider")),
			lastSeen: CH.max_($.TimeUnix),
			cpuPct: hostCpuPctExpr($),
			memoryPct: avgIfOrZero(
				$.Value,
				$.MetricName.eq("system.memory.utilization").and($.Attributes.get("state").eq("used")),
			),
			load15: avgIfOrZero($.Value, $.MetricName.eq("system.cpu.load_average.15m")),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get("host.name").neq(""),
			$.MetricName.in_(...HOSTMETRIC_NAMES),
			CH.when(opts.search, (v: string) =>
				CH.positionCaseInsensitive($.ResourceAttributes.get("host.name"), CH.lit(v)).gt(0),
			),
		])
		.groupBy("hostName")
		.orderBy(["lastSeen", "desc"], ["hostName", "asc"])
		.limit(opts.limit ?? 200)
		.offset(opts.offset ?? 0)

	// Disk reads only the page's hosts.
	const pageHosts = fromQuery(hosts, "page").select(($) => ({ hostName: $.hostName }))
	const disk = hostDiskPctQuery((hostName) => inSubquery(hostName, pageHosts))
	const absolute = hostAbsoluteQuery()

	return fromQuery(hosts, "hosts")
		.leftJoinQuery(disk, "disk", (host, disk) => host.hostName.eq(disk.hostName))
		.leftJoinQuery(absolute, "absolute", (host, absolute) => host.hostName.eq(absolute.hostName))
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
				cpuCores: finiteOrZero($.absolute.cpuCores),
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
}

export interface HostDetailSummaryOutput {
	readonly hostName: string
	readonly osType: string
	readonly hostArch: string
	readonly cloudProvider: string
	readonly cloudRegion: string
	/** The `src_` id of the source the host last reported through, `""` before sources stamped it. */
	readonly sourceId: string
	readonly firstSeen: DateTime.Utc
	readonly lastSeen: DateTime.Utc
	readonly cpuPct: number
	readonly memoryPct: number
	readonly diskPct: number
	readonly load15: number
	readonly cpuCores: number
	readonly memoryUsedBytes: number
	readonly memoryTotalBytes: number
	readonly diskUsedBytes: number
	readonly diskTotalBytes: number
}

export function hostDetailSummaryQuery(opts: HostDetailSummaryOpts) {
	const host = from(Datasources.metricsGauge)
		.select(($) => ({
			hostName: $.ResourceAttributes.get("host.name"),
			osType: CH.any_($.ResourceAttributes.get("os.type")),
			hostArch: CH.any_($.ResourceAttributes.get("host.arch")),
			cloudProvider: CH.any_($.ResourceAttributes.get("cloud.provider")),
			cloudRegion: CH.any_($.ResourceAttributes.get("cloud.region")),
			sourceId: CH.argMax($.ResourceAttributes.get("maple_source_id"), $.TimeUnix),
			firstSeen: CH.min_($.TimeUnix),
			lastSeen: CH.max_($.TimeUnix),
			cpuPct: hostCpuPctExpr($),
			memoryPct: avgIfOrZero(
				$.Value,
				$.MetricName.eq("system.memory.utilization").and($.Attributes.get("state").eq("used")),
			),
			load15: avgIfOrZero($.Value, $.MetricName.eq("system.cpu.load_average.15m")),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get("host.name").eq(opts.hostName),
			$.MetricName.in_(...HOSTMETRIC_NAMES),
		])
		.groupBy("hostName")

	return fromQuery(host, "host")
		.leftJoinQuery(
			hostDiskPctQuery((hostName) => hostName.eq(opts.hostName)),
			"disk",
			(h, disk) => h.hostName.eq(disk.hostName),
		)
		.leftJoinQuery(
			hostAbsoluteQuery((hostName) => hostName.eq(opts.hostName)),
			"absolute",
			(h, absolute) => h.hostName.eq(absolute.hostName),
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
				cpuCores: finiteOrZero($.absolute.cpuCores),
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

export interface HostGaugeTimeseriesOutput {
	readonly bucket: DateTime.Utc
	readonly attributeValue: string
	readonly avgValue: number
}

export function hostGaugeTimeseriesQuery(opts: HostGaugeTimeseriesOpts) {
	const q = from(Datasources.metricsGauge)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.TimeUnix, param.int("bucketSeconds")),
			attributeValue: opts.groupByAttributeKey
				? $.Attributes.get(opts.groupByAttributeKey)
				: CH.lit(""),
			avgValue: CH.avg($.Value),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get("host.name").eq(opts.hostName),
			$.MetricName.eq(opts.metricName),
		])

	return (opts.groupByAttributeKey ? q.groupBy("bucket", "attributeValue") : q.groupBy("bucket"))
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

export interface HostFilesystemTotalsOutput {
	readonly mountpoint: string
	readonly totalBytes: number
}

/**
 * Each mount's used + free bytes, the base of the chart's percent, given only while it held still:
 * a resized volume (or a filesystem whose size moves, as btrfs's does) gets 0, no figure. A scrape
 * stored twice reads once, a scrape missing a state is not a total, and a mount with a
 * `system.filesystem.utilization` point at a time with no usage scrape (a percent with no size) gets none.
 */
export function hostFilesystemTotalsQuery(opts: HostFilesystemTimeseriesOpts) {
	const states = from(Datasources.metricsSum)
		.select(($) => ({
			...mountKey($),
			state: filesystemAttr($.Attributes, "state"),
			sampleTime: $.TimeUnix,
			bytes: CH.max_($.Value),
		}))
		.where(($) => usageFilters($, (hostName) => hostName.eq(opts.hostName)))
		.groupBy("hostName", "mountpoint", "device", "state", "sampleTime")
	const usageScrapes = fromQuery(states, "states")
		.select(($) => ({
			mountpoint: $.mountpoint,
			device: $.device,
			sampleTime: $.sampleTime,
			totalBytes: CH.sum($.bytes),
			stateCount: CH.count(),
		}))
		.groupBy("mountpoint", "device", "sampleTime")
	// `system.filesystem.utilization` points carry no size (`stateCount` 0). Matched to the usage scrape
	// of the same time, a host sending both keeps its figure; a point with no usage scrape beside it is
	// a percent taken against an unknown size, so the mount gets none.
	const utilizationPoints = from(Datasources.metricsGauge)
		.select(($) => ({
			mountpoint: filesystemAttr($.Attributes, "mountpoint"),
			device: filesystemDevice($.Attributes),
			sampleTime: $.TimeUnix,
			totalBytes: CH.lit(0),
			stateCount: CH.lit(0),
		}))
		.where(($) => utilizationFilters($, (hostName) => hostName.eq(opts.hostName)))
	const scrapes = fromUnion(unionAll(usageScrapes, utilizationPoints), "readings")
		.select(($) => ({
			mountpoint: $.mountpoint,
			device: $.device,
			sampleTime: $.sampleTime,
			totalBytes: CH.max_($.totalBytes),
			stateCount: CH.max_($.stateCount),
		}))
		.groupBy("mountpoint", "device", "sampleTime")
	return fromQuery(scrapes, "scrapes")
		.select(($) => {
			const whole = $.stateCount.eq(FILESYSTEM_USAGE_STATES.length)
			const highest = CH.ifNotFinite(CH.maxIf($.totalBytes, whole), 0)
			return {
				mountpoint: $.mountpoint,
				totalBytes: CH.if_(
					highest
						.eq(CH.ifNotFinite(CH.minIf($.totalBytes, whole), 0))
						.and(CH.countIf($.stateCount.eq(0)).eq(0)),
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

export interface HostNetworkTimeseriesOutput {
	readonly bucket: DateTime.Utc
	readonly attributeValue: string
	readonly rateValue: number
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
				direction: renamedAttr($.Attributes, "network.io.direction", "direction"),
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
			CH.notInList(renamedAttr($.Attributes, "system.device", "device"), LOOPBACK_DEVICES),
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

export interface HostFilesystemsOutput {
	readonly mountpoint: string
	readonly device: string
	readonly usedAvg: number
	readonly usedMax: number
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
//   k8s.pod.memory.usage              gauge, bytes (the list only: the limit ratio's numerator)

const POD_METRIC_NAMES = [
	"k8s.pod.cpu.usage",
	"k8s.pod.cpu_limit_utilization",
	"k8s.pod.cpu_request_utilization",
	"k8s.pod.memory_limit_utilization",
	"k8s.pod.memory_request_utilization",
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
	// Single-value filters retained for backward compat with the workload detail
	// page, which still narrows by a single workload owner.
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
	/**
	 * The limits, as usage ÷ its limit share (the kubelet sends the share, not the limit); 0 when no
	 * limit is set or it changed within the window. Live they equal the summed `k8s.container.*_limit`.
	 */
	readonly memoryLimitBytes: number
	readonly cpuLimitCores: number
}

/** Pod memory bytes: the numerator of `k8s.pod.memory_limit_utilization`. */
const POD_MEMORY_USAGE_METRIC = "k8s.pod.memory.usage" as const

/** What the pod list and its summary band read: the band counts the pods the table shows. */
const POD_LIST_METRIC_NAMES = [...POD_METRIC_NAMES, POD_MEMORY_USAGE_METRIC]

type GaugeAccessor = ColumnAccessor<typeof Datasources.metricsGauge.columns>

/** One scrape's usage beside the shares the kubelet computed from it, per pod and sample time. */
const podSampleColumns = ($: GaugeAccessor) => {
	const value = (metric: string) => maxIfOrZero($.Value, $.MetricName.eq(metric))
	return {
		cpuUsage: value("k8s.pod.cpu.usage"),
		memoryUsage: value(POD_MEMORY_USAGE_METRIC),
		cpuLimitShare: value("k8s.pod.cpu_limit_utilization"),
		memoryLimitShare: value("k8s.pod.memory_limit_utilization"),
		cpuRequestShare: value("k8s.pod.cpu_request_utilization"),
		memoryRequestShare: value("k8s.pod.memory_request_utilization"),
	}
}

type PodSample = { readonly [K in keyof ReturnType<typeof podSampleColumns>]: CH.Expr<number> }

/**
 * The limit or request a share divides by, as usage ÷ share within each sample (the kubelet sends the
 * share, not the limit), given only when every sample agrees and every sample with usage carries the
 * share: then usage over it is exactly the share beside it, peak or average. A limit resized within the
 * window, pods on different limits rolled into one row, or usage seen without its share (a pod with no
 * limit beside one with, a share that stopped reporting) give 0, no figure, rather than a limit no
 * sample had.
 */
const steadyDivisor = (usage: CH.Expr<number>, share: CH.Expr<number>, tolerance = 1e-9) => {
	const paired = usage.gt(0).and(share.gt(0))
	const highest = CH.ifNotFinite(CH.maxIf(usage.div(share), paired), 0)
	const lowest = CH.ifNotFinite(CH.minIf(usage.div(share), paired), 0)
	const unpaired = CH.countIf(usage.gt(0).and(share.lte(0)))
	// The kubelet divides one float by another: the same limit reads back within an ulp or two.
	return CH.if_(
		highest
			.gt(0)
			.and(highest.lte(lowest.mul(1 + tolerance)))
			.and(unpaired.eq(0)),
		highest,
		CH.lit(0),
	)
}

/** Each share's divisor over `podSampleColumns` rows: cores for CPU, bytes for memory. */
const podDivisorColumns = ($: PodSample) => ({
	cpuLimitCores: steadyDivisor($.cpuUsage, $.cpuLimitShare),
	memoryLimitBytes: steadyDivisor($.memoryUsage, $.memoryLimitShare),
	cpuRequestCores: steadyDivisor($.cpuUsage, $.cpuRequestShare),
	memoryRequestBytes: steadyDivisor($.memoryUsage, $.memoryRequestShare),
})

/**
 * `podDivisorColumns` per `key` (a pod's name, a workload's), over the rows `conditions` selects: each
 * pod's samples are paired first, then every pod under one key must agree on the divisor.
 */
const podDivisorsQuery = (
	key: (columns: GaugeAccessor) => CH.Expr<string>,
	conditions: (columns: GaugeAccessor) => Array<CH.Condition | undefined>,
) => {
	const samples = from(Datasources.metricsGauge)
		.select(($) => ({
			key: key($),
			// One pod's scrape: its UID, else namespace/name (a name can repeat across namespaces and clusters).
			samplePod: CH.if_(
				$.ResourceAttributes.get("k8s.pod.uid").neq(""),
				$.ResourceAttributes.get("k8s.pod.uid"),
				CH.concat(
					$.ResourceAttributes.get("k8s.namespace.name"),
					"/",
					$.ResourceAttributes.get("k8s.pod.name"),
				),
			),
			sampleTime: $.TimeUnix,
			...podSampleColumns($),
		}))
		.where(conditions)
		.groupBy("key", "samplePod", "sampleTime")
	return fromQuery(samples, "pod_samples")
		.select(($) => ({ key: $.key, ...podDivisorColumns($) }))
		.groupBy("key")
}

const podNameKey = ($: GaugeAccessor) => $.ResourceAttributes.get("k8s.pod.name")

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
	attr: string | null
}>

const podFilterConditions = (
	$: ColumnAccessor<typeof Datasources.metricsGauge.columns>,
	opts: ListPodsOpts,
): Array<CH.Condition | undefined> => [
	CH.when(opts.search, (v: string) =>
		CH.positionCaseInsensitive($.ResourceAttributes.get("k8s.pod.name"), CH.lit(v)).gt(0),
	),
	...Arr.flatMap(POD_FACETS, ({ include, exclude, attr }) => {
		const expr = attr === null ? deploymentEnvExpr($.ResourceAttributes) : $.ResourceAttributes.get(attr)
		const included = opts[include]
		const excluded = opts[exclude]
		return [
			included !== undefined && included.length > 0 ? CH.inList(expr, included) : undefined,
			excluded !== undefined && excluded.length > 0 ? CH.notInList(expr, excluded) : undefined,
		]
	}),
	CH.when(
		opts.workloadKind !== undefined && opts.workloadName !== undefined
			? { kind: opts.workloadKind, name: opts.workloadName }
			: undefined,
		(workload) => $.ResourceAttributes.get(workloadAttrKey(workload.kind)).eq(workload.name),
	),
]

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

	const grouped = from(Datasources.metricsGauge)
		.select(($) => ({
			podName: $.ResourceAttributes.get("k8s.pod.name"),
			namespace: CH.any_($.ResourceAttributes.get("k8s.namespace.name")),
			nodeName: CH.any_($.ResourceAttributes.get("k8s.node.name")),
			clusterName: CH.any_($.ResourceAttributes.get("k8s.cluster.name")),
			environment: CH.any_(deploymentEnvExpr($.ResourceAttributes)),
			deploymentName: CH.any_($.ResourceAttributes.get("k8s.deployment.name")),
			statefulsetName: CH.any_($.ResourceAttributes.get("k8s.statefulset.name")),
			daemonsetName: CH.any_($.ResourceAttributes.get("k8s.daemonset.name")),
			jobName: CH.any_($.ResourceAttributes.get("k8s.job.name")),
			qosClass: CH.any_($.ResourceAttributes.get("k8s.pod.qos_class")),
			podUid: CH.any_($.ResourceAttributes.get("k8s.pod.uid")),
			computeType: CH.any_($.ResourceAttributes.get("eks.amazonaws.com/compute-type")),
			lastSeen: CH.max_($.TimeUnix),
			cpuUsage: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu.usage")),
			cpuLimitPct: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu_limit_utilization")),
			memoryLimitPct: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.memory_limit_utilization")),
			cpuRequestPct: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu_request_utilization")),
			memoryRequestPct: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.memory_request_utilization")),
			// Peaks ride along on the same scan the averages already pay for.
			cpuUsagePeak: maxIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu.usage")),
			cpuLimitPctPeak: maxIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu_limit_utilization")),
			memoryLimitPctPeak: maxIfOrZero($.Value, $.MetricName.eq("k8s.pod.memory_limit_utilization")),
			saturation: CH.greatest_(
				maxIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu_limit_utilization")),
				maxIfOrZero($.Value, $.MetricName.eq("k8s.pod.memory_limit_utilization")),
			),
			memoryBytesPeak: maxIfOrZero($.Value, $.MetricName.eq(POD_MEMORY_USAGE_METRIC)),
		}))
		.where(($) => [...podBaseConditions($, POD_LIST_METRIC_NAMES), ...podFilterConditions($, opts)])
		.groupBy("podName")

	// Always wrapped, scope or not: sorting and scoping both operate on aggregates,
	// and one code path is worth more than saving a subquery ClickHouse flattens
	// anyway.
	// ponytail: the limits pair usage and share per sample, a second pass over the same rows;
	// fold it into one per-sample pass if this query's cost matters.
	return fromQuery(grouped, "pods")
		.leftJoinQuery(
			podDivisorsQuery(podNameKey, ($) => [
				...podBaseConditions($, POD_LIST_METRIC_NAMES),
				...podFilterConditions($, opts),
			]),
			"limits",
			(pod, limits) => pod.podName.eq(limits.key),
		)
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
			memoryLimitBytes: finiteOrZero($.limits.memoryLimitBytes),
			cpuLimitCores: finiteOrZero($.limits.cpuLimitCores),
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

// Pod count — the denominator behind "Top 50 of 1,284".
//
// The list is limited, so `rows.length` only ever tells you how many rows came
// back, never how many matched. Without this the UI silently claims the fleet is
// the size of the page.

export interface ListPodsSummaryOutput {
	/** Still reporting at the window's end — the fleet as it stands. */
	readonly livePods: number
	/**
	 * Reported earlier in the window and stopped. Scale-in, a rollout, a cycled
	 * Fargate task: expected churn, counted separately so it can be offered as a
	 * scope instead of inflating the denominator.
	 */
	readonly endedPods: number
	/** Peak of either limit ≥ 0.9 — matches severityLevel("crit") in the web app. */
	readonly saturatedPods: number
	/** Peak of either limit in [0.6, 0.9). */
	readonly elevatedPods: number
	/** Burning CPU with no limit set at all — invisible to a saturation ranking. */
	readonly unboundedPods: number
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
	const perPod = from(Datasources.metricsGauge)
		.select(($) => ({
			podName: $.ResourceAttributes.get("k8s.pod.name"),
			lastSeen: CH.max_($.TimeUnix),
			cpuUsagePeak: maxIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu.usage")),
			saturation: CH.greatest_(
				maxIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu_limit_utilization")),
				maxIfOrZero($.Value, $.MetricName.eq("k8s.pod.memory_limit_utilization")),
			),
			limitSamples: CH.countIf(
				$.MetricName.in_("k8s.pod.cpu_limit_utilization", "k8s.pod.memory_limit_utilization"),
			),
		}))
		.where(($) => [...podBaseConditions($, POD_LIST_METRIC_NAMES), ...podFilterConditions($, opts)])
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
}

export interface PodDetailSummaryOutput {
	readonly podName: string
	readonly namespace: string
	readonly nodeName: string
	readonly deploymentName: string
	readonly statefulsetName: string
	readonly daemonsetName: string
	readonly qosClass: string
	readonly podUid: string
	readonly computeType: string
	readonly podStartTime: string
	readonly sourceId: string
	readonly firstSeen: DateTime.Utc
	readonly lastSeen: DateTime.Utc
	readonly cpuUsage: number
	readonly cpuLimitPct: number
	readonly memoryLimitPct: number
	readonly cpuRequestPct: number
	readonly memoryRequestPct: number
	/** `k8s.pod.memory.usage`, window average; 0 when not sent. */
	readonly memoryUsage: number
	/** What each share divides by (`steadyDivisor`); 0 when unset or it changed within the window. */
	readonly cpuLimitCores: number
	readonly memoryLimitBytes: number
	readonly cpuRequestCores: number
	readonly memoryRequestBytes: number
}

export function podDetailSummaryQuery(opts: PodDetailSummaryOpts) {
	const conditions = ($: GaugeAccessor) => [
		$.OrgId.eq(orgIdParam),
		$.TimeUnix.gte(param.dateTime("startTime")),
		$.TimeUnix.lte(param.dateTime("endTime")),
		$.ResourceAttributes.get("k8s.pod.name").eq(opts.podName),
		CH.when(opts.namespace, (v: string) => $.ResourceAttributes.get("k8s.namespace.name").eq(v)),
		$.MetricName.in_(...POD_LIST_METRIC_NAMES),
	]
	const pod = from(Datasources.metricsGauge)
		.select(($) => ({
			podName: $.ResourceAttributes.get("k8s.pod.name"),
			namespace: CH.any_($.ResourceAttributes.get("k8s.namespace.name")),
			nodeName: CH.any_($.ResourceAttributes.get("k8s.node.name")),
			deploymentName: CH.any_($.ResourceAttributes.get("k8s.deployment.name")),
			statefulsetName: CH.any_($.ResourceAttributes.get("k8s.statefulset.name")),
			daemonsetName: CH.any_($.ResourceAttributes.get("k8s.daemonset.name")),
			qosClass: CH.any_($.ResourceAttributes.get("k8s.pod.qos_class")),
			podUid: CH.any_($.ResourceAttributes.get("k8s.pod.uid")),
			computeType: CH.any_($.ResourceAttributes.get("eks.amazonaws.com/compute-type")),
			podStartTime: CH.any_($.ResourceAttributes.get("k8s.pod.start_time")),
			sourceId: CH.argMax($.ResourceAttributes.get("maple_source_id"), $.TimeUnix),
			firstSeen: CH.min_($.TimeUnix),
			lastSeen: CH.max_($.TimeUnix),
			cpuUsage: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu.usage")),
			memoryUsage: avgIfOrZero($.Value, $.MetricName.eq(POD_MEMORY_USAGE_METRIC)),
			cpuLimitPct: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu_limit_utilization")),
			memoryLimitPct: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.memory_limit_utilization")),
			cpuRequestPct: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu_request_utilization")),
			memoryRequestPct: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.memory_request_utilization")),
		}))
		.where(conditions)
		.groupBy("podName")
	return fromQuery(pod, "pod")
		.leftJoinQuery(podDivisorsQuery(podNameKey, conditions), "divisors", (p, divisors) =>
			p.podName.eq(divisors.key),
		)
		.select(($) => ({
			podName: $.podName,
			namespace: $.namespace,
			nodeName: $.nodeName,
			deploymentName: $.deploymentName,
			statefulsetName: $.statefulsetName,
			daemonsetName: $.daemonsetName,
			qosClass: $.qosClass,
			podUid: $.podUid,
			computeType: $.computeType,
			podStartTime: $.podStartTime,
			sourceId: $.sourceId,
			firstSeen: $.firstSeen,
			lastSeen: $.lastSeen,
			cpuUsage: $.cpuUsage,
			memoryUsage: $.memoryUsage,
			cpuLimitPct: $.cpuLimitPct,
			memoryLimitPct: $.memoryLimitPct,
			cpuRequestPct: $.cpuRequestPct,
			memoryRequestPct: $.memoryRequestPct,
			cpuLimitCores: finiteOrZero($.divisors.cpuLimitCores),
			memoryLimitBytes: finiteOrZero($.divisors.memoryLimitBytes),
			cpuRequestCores: finiteOrZero($.divisors.cpuRequestCores),
			memoryRequestBytes: finiteOrZero($.divisors.memoryRequestBytes),
		}))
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

export interface PodRestartsOutput {
	readonly podName: string
	readonly namespace: string
	readonly containerName: string
	readonly restarts: number
	readonly totalRestarts: number
	/** `k8s.container.status.last_terminated_reason` (OOMKilled, Error, ...); empty when never terminated. */
	readonly lastTerminatedReason: string
}

export function podRestartsQuery(opts: PodRestartsOpts) {
	return from(Datasources.metricsGauge)
		.select(($) => ({
			podName: $.ResourceAttributes.get("k8s.pod.name"),
			namespace: $.ResourceAttributes.get("k8s.namespace.name"),
			containerName: $.ResourceAttributes.get("k8s.container.name"),
			restarts: CH.ifNotFinite(
				CH.greatest_(CH.argMax($.Value, $.TimeUnix).sub(CH.argMin($.Value, $.TimeUnix)), CH.lit(0)),
				0,
			),
			totalRestarts: CH.ifNotFinite(CH.argMax($.Value, $.TimeUnix), 0),
			// The attribute rides on the resource, so the newest sample carries the newest reason.
			lastTerminatedReason: CH.argMax(
				$.ResourceAttributes.get("k8s.container.status.last_terminated_reason"),
				$.TimeUnix,
			),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.MetricName.eq("k8s.container.restarts"),
			$.ResourceAttributes.get("k8s.pod.name").neq(""),
			opts.podNames !== undefined && opts.podNames.length > 0
				? CH.inList($.ResourceAttributes.get("k8s.pod.name"), opts.podNames)
				: undefined,
			CH.when(opts.namespace, (v: string) => $.ResourceAttributes.get("k8s.namespace.name").eq(v)),
			CH.when(opts.workloadName, (v: string) =>
				$.ResourceAttributes.get(workloadAttrKey(opts.workloadKind ?? "deployment")).eq(v),
			),
		])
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
	metricName: string
	groupByAttributeKey?: string
}

export function podGaugeTimeseriesQuery(opts: PodGaugeTimeseriesOpts) {
	const q = from(Datasources.metricsGauge)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.TimeUnix, param.int("bucketSeconds")),
			attributeValue: opts.groupByAttributeKey
				? $.ResourceAttributes.get(opts.groupByAttributeKey)
				: CH.lit(""),
			avgValue: CH.avg($.Value),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get("k8s.pod.name").eq(opts.podName),
			CH.when(opts.namespace, (v: string) => $.ResourceAttributes.get("k8s.namespace.name").eq(v)),
			$.MetricName.eq(opts.metricName),
		])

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
const nodeCapacityColumns = ($: ColumnAccessor<typeof Datasources.metricsGauge.columns>) => {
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
		uptime: maxIfOrZero($.Value, $.MetricName.eq("k8s.node.uptime")),
	}
}

const nonEmptyAttr = ($: ColumnAccessor<typeof Datasources.metricsGauge.columns>, key: string) =>
	CH.anyIf($.ResourceAttributes.get(key), $.ResourceAttributes.get(key).neq(""))

// Nodes that only k8s_cluster reports (EKS Fargate virtual nodes, nodes the DaemonSet
// does not run on) carry capacity but no usage; the list and facets both require kubelet data.
const hasKubeletUsage = ($: ColumnAccessor<typeof Datasources.metricsGauge.columns>) =>
	CH.countIf($.MetricName.eq(NODE_FACET_PROBE_METRIC)).gt(0)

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
	$: ColumnAccessor<typeof Datasources.metricsGauge.columns>,
	opts: ListNodesOpts,
): Array<CH.Condition | undefined> => [
	CH.when(opts.search, (v: string) =>
		CH.positionCaseInsensitive($.ResourceAttributes.get("k8s.node.name"), CH.lit(v)).gt(0),
	),
	opts.nodeNames !== undefined && opts.nodeNames.length > 0
		? CH.inList($.ResourceAttributes.get("k8s.node.name"), opts.nodeNames)
		: undefined,
	opts.clusters !== undefined && opts.clusters.length > 0
		? CH.inList($.ResourceAttributes.get("k8s.cluster.name"), opts.clusters)
		: undefined,
	opts.environments !== undefined && opts.environments.length > 0
		? CH.inList(deploymentEnvExpr($.ResourceAttributes), opts.environments)
		: undefined,
]

export function listNodesQuery(opts: ListNodesOpts = {}) {
	return from(Datasources.metricsGauge)
		.select(($) => ({
			nodeName: $.ResourceAttributes.get("k8s.node.name"),
			nodeUid: nonEmptyAttr($, "k8s.node.uid"),
			clusterName: nonEmptyAttr($, "k8s.cluster.name"),
			environment: CH.anyIf(
				deploymentEnvExpr($.ResourceAttributes),
				deploymentEnvExpr($.ResourceAttributes).neq(""),
			),
			kubeletVersion: nonEmptyAttr($, "k8s.kubelet.version"),
			lastSeen: CH.max_($.TimeUnix),
			...nodeCapacityColumns($),
		}))
		.where(($) => [...nodeBaseConditions($), ...nodeFilterConditions($, opts)])
		.groupBy("nodeName")
		.having(($) => [hasKubeletUsage($)])
		.orderBy(["lastSeen", "desc"])
		.limit(opts.limit ?? 200)
		.offset(opts.offset ?? 0)
		.format("JSON")
}

export interface NodeDetailSummaryOpts {
	nodeName: string
}

export interface NodeDetailSummaryOutput extends NodeCapacityOutput {
	readonly nodeName: string
	readonly nodeUid: string
	readonly kubeletVersion: string
	readonly containerRuntime: string
	readonly sourceId: string
	readonly firstSeen: DateTime.Utc
	readonly lastSeen: DateTime.Utc
}

export function nodeDetailSummaryQuery(opts: NodeDetailSummaryOpts) {
	return from(Datasources.metricsGauge)
		.select(($) => ({
			nodeName: $.ResourceAttributes.get("k8s.node.name"),
			nodeUid: nonEmptyAttr($, "k8s.node.uid"),
			kubeletVersion: nonEmptyAttr($, "k8s.kubelet.version"),
			containerRuntime: CH.anyIf(
				containerRuntimeExpr($.ResourceAttributes),
				containerRuntimeExpr($.ResourceAttributes).neq(""),
			),
			sourceId: CH.argMax($.ResourceAttributes.get("maple_source_id"), $.TimeUnix),
			firstSeen: CH.min_($.TimeUnix),
			lastSeen: CH.max_($.TimeUnix),
			...nodeCapacityColumns($),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get("k8s.node.name").eq(opts.nodeName),
			$.ResourceAttributes.get("k8s.pod.name").eq(""),
			$.MetricName.in_(...NODE_METRIC_NAMES),
		])
		.groupBy("nodeName")
		.format("JSON")
}

export interface NodeGaugeTimeseriesOpts {
	nodeName: string
	metricName: string
	/** Plot `metricName / capacityMetricName` per bucket (a 0-1 fraction) instead of the raw gauge. */
	capacityMetricName?: string
}

export function nodeGaugeTimeseriesQuery(opts: NodeGaugeTimeseriesOpts) {
	const capacityMetricName = opts.capacityMetricName
	return from(Datasources.metricsGauge)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.TimeUnix, param.int("bucketSeconds")),
			attributeValue: CH.lit(""),
			avgValue: capacityMetricName
				? ratioOrZero(
						avgIfOrZero($.Value, $.MetricName.eq(opts.metricName)),
						maxIfOrZero($.Value, $.MetricName.eq(capacityMetricName)),
					)
				: CH.avg($.Value),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get("k8s.node.name").eq(opts.nodeName),
			$.ResourceAttributes.get("k8s.pod.name").eq(""),
			capacityMetricName
				? $.MetricName.in_(opts.metricName, capacityMetricName)
				: $.MetricName.eq(opts.metricName),
		])
		.groupBy("bucket")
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

const workloadFilterConditions = (
	$: ColumnAccessor<typeof Datasources.metricsGauge.columns>,
	opts: ListWorkloadsOpts,
	attrKey: string,
): Array<CH.Condition | undefined> => [
	CH.when(opts.search, (v: string) =>
		CH.positionCaseInsensitive($.ResourceAttributes.get(attrKey), CH.lit(v)).gt(0),
	),
	opts.workloadNames !== undefined && opts.workloadNames.length > 0
		? CH.inList($.ResourceAttributes.get(attrKey), opts.workloadNames)
		: undefined,
	opts.namespaces !== undefined && opts.namespaces.length > 0
		? CH.inList($.ResourceAttributes.get("k8s.namespace.name"), opts.namespaces)
		: undefined,
	opts.clusters !== undefined && opts.clusters.length > 0
		? CH.inList($.ResourceAttributes.get("k8s.cluster.name"), opts.clusters)
		: undefined,
	opts.environments !== undefined && opts.environments.length > 0
		? CH.inList(deploymentEnvExpr($.ResourceAttributes), opts.environments)
		: undefined,
	// Pod and restart series carry the compute-type label (k8sattributes copies it from the node);
	// the replica gauges don't, so they stay in the scan and listWorkloadsQuery drops workloads
	// with no matching pod series.
	opts.computeTypes !== undefined && opts.computeTypes.length > 0
		? CH.notInList($.MetricName, [...POD_LIST_METRIC_NAMES, CONTAINER_RESTARTS_METRIC]).or(
				CH.inList($.ResourceAttributes.get("eks.amazonaws.com/compute-type"), opts.computeTypes),
			)
		: undefined,
]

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
		...POD_METRIC_NAMES,
		CONTAINER_RESTARTS_METRIC,
		replica.desired,
		replica.ready,
		...(opts.kind === "job" ? [JOB_FAILED_METRIC] : []),
	]

	const perSeries = from(Datasources.metricsGauge)
		.select(($) => ({
			workloadName: $.ResourceAttributes.get(attrKey),
			// Same-named workloads in different namespaces/clusters are distinct rows.
			namespace: $.ResourceAttributes.get("k8s.namespace.name"),
			clusterName: $.ResourceAttributes.get("k8s.cluster.name"),
			podUid: $.ResourceAttributes.get("k8s.pod.uid"),
			containerName: $.ResourceAttributes.get("k8s.container.name"),
			metric: $.MetricName,
			environment: CH.any_(deploymentEnvExpr($.ResourceAttributes)),
			earliest: CH.argMin($.Value, $.TimeUnix),
			latest: CH.argMax($.Value, $.TimeUnix),
			peak: CH.max_($.Value),
			lastSeen: CH.max_($.TimeUnix),
			lastReason: CH.argMax(
				$.ResourceAttributes.get("k8s.container.status.last_terminated_reason"),
				$.TimeUnix,
			),
			// When a restart counter first reached its high-water mark, i.e. its last restart.
			// The key ranks by value, then by earliest time; both fit exactly in a Float64.
			restartedAt: CH.toUnixTimestamp(
				CH.argMax($.TimeUnix, $.Value.mul(4294967296).sub(CH.toUnixTimestamp($.TimeUnix))),
			),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get(attrKey).neq(""),
			$.MetricName.in_(...metricNames),
			...workloadFilterConditions($, opts, attrKey),
		])
		.groupBy("workloadName", "namespace", "clusterName", "podUid", "containerName", "metric")

	const perWorkload = fromQuery(perSeries, "series")
		.select(($) => {
			const isRestarts = $.metric.eq(CONTAINER_RESTARTS_METRIC)
			const restartDelta = CH.greatest_($.latest.sub($.earliest), CH.lit(0))
			const restartedWithReason = isRestarts.and($.latest.gt($.earliest)).and($.lastReason.neq(""))
			const desiredReplicas = maxIfOrZero($.latest, $.metric.eq(replica.desired))
			const readyReplicas = maxIfOrZero($.latest, $.metric.eq(replica.ready))
			const peakCpuLimitPct = maxIfOrZero($.peak, $.metric.eq("k8s.pod.cpu_limit_utilization"))
			const peakMemoryLimitPct = maxIfOrZero($.peak, $.metric.eq("k8s.pod.memory_limit_utilization"))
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
			}
		})
		.groupBy("workloadName", "namespace", "clusterName")

	// The builder has no HAVING, so the compute-type gate filters outside the grouping:
	// a workload qualifies only if at least one of its pod series matched the filter.
	const workloadKey = (name: CH.Expr<string>, namespace: CH.Expr<string>, cluster: CH.Expr<string>) =>
		CH.concat(name, "/", namespace, "/", cluster)
	return fromQuery(perWorkload, "workloads")
		.leftJoinQuery(
			podDivisorsQuery(
				($) =>
					workloadKey(
						$.ResourceAttributes.get(attrKey),
						$.ResourceAttributes.get("k8s.namespace.name"),
						$.ResourceAttributes.get("k8s.cluster.name"),
					),
				($) => [
					$.OrgId.eq(orgIdParam),
					$.TimeUnix.gte(param.dateTime("startTime")),
					$.TimeUnix.lte(param.dateTime("endTime")),
					$.ResourceAttributes.get(attrKey).neq(""),
					$.MetricName.in_(...POD_LIST_METRIC_NAMES),
					...workloadFilterConditions($, opts, attrKey),
				],
			),
			"limits",
			(w, limits) => workloadKey(w.workloadName, w.namespace, w.clusterName).eq(limits.key),
		)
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
			cpuLimitCores: finiteOrZero($.limits.cpuLimitCores),
			memoryLimitBytes: finiteOrZero($.limits.memoryLimitBytes),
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
}

export interface WorkloadDetailSummaryOutput {
	readonly workloadName: string
	readonly kind: string
	readonly namespace: string
	readonly podCount: number
	readonly sourceId: string
	readonly firstSeen: DateTime.Utc
	readonly lastSeen: DateTime.Utc
	readonly avgCpuLimitPct: number
	readonly avgMemoryLimitPct: number
	readonly avgCpuUsage: number
	/** `k8s.pod.memory.usage`, per-pod window average; 0 when not sent. */
	readonly avgMemoryUsage: number
	/** The one limit every pod ran under (`steadyDivisor`); 0 when unset or the pods disagree. */
	readonly cpuLimitCores: number
	readonly memoryLimitBytes: number
}

export function workloadDetailSummaryQuery(opts: WorkloadDetailSummaryOpts) {
	const attrKey = workloadAttrKey(opts.kind)
	const conditions = ($: GaugeAccessor) => [
		$.OrgId.eq(orgIdParam),
		$.TimeUnix.gte(param.dateTime("startTime")),
		$.TimeUnix.lte(param.dateTime("endTime")),
		$.ResourceAttributes.get(attrKey).eq(opts.workloadName),
		CH.when(opts.namespace, (v: string) => $.ResourceAttributes.get("k8s.namespace.name").eq(v)),
		$.MetricName.in_(...POD_LIST_METRIC_NAMES),
	]
	const workload = from(Datasources.metricsGauge)
		.select(($) => ({
			workloadName: $.ResourceAttributes.get(attrKey),
			namespace: CH.any_($.ResourceAttributes.get("k8s.namespace.name")),
			podCount: CH.uniq($.ResourceAttributes.get("k8s.pod.uid")),
			sourceId: CH.argMax($.ResourceAttributes.get("maple_source_id"), $.TimeUnix),
			firstSeen: CH.min_($.TimeUnix),
			lastSeen: CH.max_($.TimeUnix),
			avgCpuLimitPct: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu_limit_utilization")),
			avgMemoryLimitPct: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.memory_limit_utilization")),
			avgCpuUsage: avgIfOrZero($.Value, $.MetricName.eq("k8s.pod.cpu.usage")),
			avgMemoryUsage: avgIfOrZero($.Value, $.MetricName.eq(POD_MEMORY_USAGE_METRIC)),
		}))
		.where(conditions)
		.groupBy("workloadName")
	return fromQuery(workload, "workload")
		.leftJoinQuery(
			podDivisorsQuery(($) => $.ResourceAttributes.get(attrKey), conditions),
			"divisors",
			(w, divisors) => w.workloadName.eq(divisors.key),
		)
		.select(($) => ({
			workloadName: $.workloadName,
			namespace: $.namespace,
			podCount: $.podCount,
			sourceId: $.sourceId,
			firstSeen: $.firstSeen,
			lastSeen: $.lastSeen,
			avgCpuLimitPct: $.avgCpuLimitPct,
			avgMemoryLimitPct: $.avgMemoryLimitPct,
			avgCpuUsage: $.avgCpuUsage,
			avgMemoryUsage: $.avgMemoryUsage,
			cpuLimitCores: finiteOrZero($.divisors.cpuLimitCores),
			memoryLimitBytes: finiteOrZero($.divisors.memoryLimitBytes),
		}))
		.format("JSON")
}

export interface WorkloadGaugeTimeseriesOpts {
	kind: WorkloadKind
	workloadName: string
	namespace?: string
	metricName: string
	groupByPod?: boolean
}

export function workloadGaugeTimeseriesQuery(opts: WorkloadGaugeTimeseriesOpts) {
	const attrKey = workloadAttrKey(opts.kind)
	const q = from(Datasources.metricsGauge)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.TimeUnix, param.int("bucketSeconds")),
			attributeValue: opts.groupByPod ? $.ResourceAttributes.get("k8s.pod.name") : CH.lit(""),
			avgValue: CH.avg($.Value),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			$.TimeUnix.gte(param.dateTime("startTime")),
			$.TimeUnix.lte(param.dateTime("endTime")),
			$.ResourceAttributes.get(attrKey).eq(opts.workloadName),
			CH.when(opts.namespace, (v: string) => $.ResourceAttributes.get("k8s.namespace.name").eq(v)),
			$.MetricName.eq(opts.metricName),
		])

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
			count: CH.uniq($.ResourceAttributes.get("k8s.node.name")),
			facetType: CH.lit(facetType),
		}))
		.where(($) => [
			...nodeBaseConditions($, [NODE_FACET_PROBE_METRIC]),
			...nodeFilterConditions($, opts),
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
