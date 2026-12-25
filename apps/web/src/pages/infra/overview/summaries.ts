// Per-source health for the /infra overview, as pure functions over the rows
// each source's own list page already fetches. Nothing here queries: the
// overview reads the same atoms the list pages do, so the numbers agree.

import type { CloudflareZoneRow } from "@maple/web-data/warehouse/cloudflare-infra"
import type { RailwayServiceRow } from "@maple/web-data/warehouse/railway-infra"
import type { SupabaseProjectRow } from "@maple/web-data/warehouse/supabase-infra"
import type { PlanetScaleDatabaseStat } from "@maple/web-data/warehouse/service-map"
import type { VercelInfraProject } from "@maple/domain/http"
import { GCP_INFRA_SERVICES, type GcpInfraServiceId } from "@maple/domain/gcp-infra"
import {
	countLabel,
	formatDuration,
	formatErrorRate,
	formatNumber,
	formatPercent,
} from "@maple/ui/lib/format"

import { errorRateLevel } from "@maple/ui/lib/error-rate"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"
import {
	GCP_INFRA_COLUMNS,
	formatGcpValue,
	gcpWorkloadName,
	gcpWorkloadTone,
	type GcpFleetService,
} from "../../infra-integrations/model/gcp/tabs"
import type { ContainerScopeCounts } from "../kit/container-scopes"
import { formatBusyCores, formatBytesUsedOfTotal } from "../kit/format"
import { HOST_LIST_LIMIT, countHostScopes, hostPeak } from "../kit/host-scopes"
import { ofSize } from "../../infra-integrations/model/supabase/health"
import type { ListHostsResponse } from "@maple/domain/http"
import { lagTone, utilizationTone } from "../../infra-integrations/model/planetscale/metrics"
import { formatLag, formatStoragePercent } from "@maple/views/charts/planetscale-metric-series"
import { railwayInScope } from "../../infra-integrations/model/railway/railway-scope"
import type { Tone } from "../../../kit/severity-tokens"
import { replaceWith } from "@maple/strings"

type HostRow = ListHostsResponse["data"][number]

export type SourceId =
	| "hosts"
	| "containers"
	| "kubernetes"
	| "cloudflare"
	| "railway"
	| "vercel"
	| "supabase"
	| "planetscale"
	| "gcp"

export type FindingTone = Extract<Tone, "crit" | "warn"> | "stale"

/** Where a finding opens. A union rather than a URL so every link stays route-checked. */
export type FindingTarget =
	| { kind: "hosts"; scope: "saturated" | "elevated" | "stale" }
	| { kind: "host"; hostName: string }
	| { kind: "containers"; scope: "saturated" | "elevated" | "stale" }
	| { kind: "pods"; scope: "saturated" | "elevated" | "unbounded" }
	| { kind: "zone"; zoneName: string }
	| { kind: "railway"; serviceId: string; environmentId: string }
	| { kind: "vercel"; projectId: string }
	| { kind: "supabase"; projectRef: string }
	| { kind: "planetscale"; database: string }
	| { kind: "gcp"; service: GcpInfraServiceId; keys: ReadonlyArray<string> }
	| { kind: "gcpService"; service: GcpInfraServiceId }

export interface Finding {
	readonly key: string
	readonly source: SourceId
	readonly tone: FindingTone
	readonly title: string
	/** The entity name `title` starts with, so a row can truncate the name and keep the metric. */
	readonly subject?: string
	readonly detail: string
	readonly target: FindingTarget
}

export interface HealthSegment {
	/** `unbounded`: no limit to measure against, so neither ok nor at risk. */
	readonly key: "ok" | "elevated" | "saturated" | "unbounded"
	readonly count: number
}

export interface SourceSummary {
	/** "24 hosts". */
	readonly resources: string
	readonly segments: ReadonlyArray<HealthSegment>
	readonly headline: string
	readonly headlineTone: "neutral" | "warn" | "crit"
	readonly findings: ReadonlyArray<Finding>
}

/** Rows a single source contributes before it summarizes the rest into one line. */
const MAX_FINDINGS_PER_SOURCE = 3

const okCount = (total: number, ...flagged: number[]) =>
	Num.ReducerMax.combine(
		Num.subtract(
			total,
			Arr.reduce(flagged, 0, (sum, n) => Num.sum(sum, n)),
		),
		0,
	)

const worstTone = (findings: ReadonlyArray<Finding>): SourceSummary["headlineTone"] =>
	Arr.some(findings, (f) => f.tone === "crit")
		? "crit"
		: Arr.some(findings, (f) => f.tone === "warn")
			? "warn"
			: "neutral"

const METRIC_NAMES = ["CPU", "memory", "disk"] as const

/** "62%" or "62% (9.9 GB / 16.0 GB)": the figure beside the percent where the host reported one. */
const withFigure = (percent: number, figure: string | undefined) =>
	figure === undefined ? formatPercent(percent) : `${formatPercent(percent)} (${figure})`

export function summarizeHosts(hosts: ReadonlyArray<HostRow>, referenceTime: string): SourceSummary {
	const { total, saturated, elevated, stale } = countHostScopes(hosts, referenceTime)
	const byPeak = [...hosts].sort((a, b) => Num.subtract(hostPeak(b), hostPeak(a)))
	const hot = Arr.filter(byPeak, (host) => hostPeak(host) >= 0.9)

	const findings: Finding[] = Arr.map(hot.slice(0, MAX_FINDINGS_PER_SOURCE), (host) => {
		const values = [host.cpuPct, host.memoryPct, host.diskPct]
		const worst = values.indexOf(Num.ReducerMax.combineAll(values))
		return {
			key: `host:${host.hostName}`,
			source: "hosts",
			tone: "crit",
			subject: host.hostName,
			title: `${host.hostName} at ${formatPercent(values[worst] ?? 0)} ${METRIC_NAMES[worst]}`,
			detail: `CPU ${withFigure(host.cpuPct, formatBusyCores(host.cpuPct, host.cpuCores))}, memory ${withFigure(host.memoryPct, formatBytesUsedOfTotal(host.memoryUsedBytes, host.memoryTotalBytes))}, disk ${withFigure(host.diskPct, formatBytesUsedOfTotal(host.diskUsedBytes, host.diskTotalBytes))}`,
			target: { kind: "host", hostName: host.hostName },
		}
	})
	if (hot.length > MAX_FINDINGS_PER_SOURCE) {
		findings.push({
			key: "hosts:saturated-rest",
			source: "hosts",
			tone: "crit",
			title: `${countLabel(Num.subtract(hot.length, MAX_FINDINGS_PER_SOURCE), "more host")} at 90% or above`,
			detail: "Busiest of CPU, memory and disk",
			target: { kind: "hosts", scope: "saturated" },
		})
	}
	if (stale > 0) {
		findings.push({
			key: "hosts:stale",
			source: "hosts",
			tone: "stale",
			title: `${countLabel(stale, "host")} stopped reporting`,
			detail: "No metrics in the last 5 minutes of the window. The collector or the host is down.",
			target: { kind: "hosts", scope: "stale" },
		})
	}

	const busiest = byPeak[0]
	return {
		// At the cap the list is a sample, so the count is a floor.
		resources: total >= HOST_LIST_LIMIT ? `${formatNumber(total)}+ hosts` : countLabel(total, "host"),
		segments: [
			{ key: "ok", count: okCount(total, saturated, elevated) },
			{ key: "elevated", count: elevated },
			{ key: "saturated", count: saturated },
		],
		headline:
			busiest !== undefined
				? `busiest ${busiest.hostName} at ${formatPercent(hostPeak(busiest))}`
				: "no hosts",
		headlineTone: worstTone(findings),
		findings,
	}
}

export function summarizeContainers(counts: ContainerScopeCounts): SourceSummary {
	const { totalContainers, saturatedContainers, elevatedContainers, staleContainers } = counts
	const findings: Finding[] = []
	if (saturatedContainers > 0) {
		findings.push({
			key: "containers:saturated",
			source: "containers",
			tone: "crit",
			title: `${countLabel(saturatedContainers, "container")} at 90% of CPU or memory limit`,
			detail: "Peak utilization against each container's own limit",
			target: { kind: "containers", scope: "saturated" },
		})
	}
	if (staleContainers > 0) {
		findings.push({
			key: "containers:stale",
			source: "containers",
			tone: "stale",
			title: `${countLabel(staleContainers, "container")} stopped reporting`,
			detail: "The Docker agent beside them has gone quiet",
			target: { kind: "containers", scope: "stale" },
		})
	}
	return {
		resources: countLabel(totalContainers, "container"),
		segments: [
			{ key: "ok", count: okCount(totalContainers, saturatedContainers, elevatedContainers) },
			{ key: "elevated", count: elevatedContainers },
			{ key: "saturated", count: saturatedContainers },
		],
		headline:
			Num.sum(saturatedContainers, elevatedContainers) > 0
				? `${countLabel(Num.sum(saturatedContainers, elevatedContainers), "container")} above 60%`
				: "all under 60% of limit",
		headlineTone: worstTone(findings),
		findings,
	}
}

export interface PodCounts {
	readonly livePods: number
	readonly endedPods: number
	readonly saturatedPods: number
	readonly elevatedPods: number
	readonly unboundedPods: number
}

export function summarizePods(counts: PodCounts): SourceSummary {
	const { livePods, saturatedPods, elevatedPods, unboundedPods } = counts
	const findings: Finding[] = []
	if (saturatedPods > 0) {
		findings.push({
			key: "pods:saturated",
			source: "kubernetes",
			tone: "crit",
			title: `${countLabel(saturatedPods, "pod")} at their CPU or memory limit`,
			detail: "Peak use at or above 90% of the limit",
			target: { kind: "pods", scope: "saturated" },
		})
	}
	if (unboundedPods > 0) {
		findings.push({
			key: "pods:unbounded",
			source: "kubernetes",
			tone: "warn",
			title: `${countLabel(unboundedPods, "pod")} running with no limits`,
			detail: "Nothing stops them from starving their neighbours",
			target: { kind: "pods", scope: "unbounded" },
		})
	}
	return {
		resources: countLabel(livePods, "live pod"),
		segments: [
			{ key: "ok", count: okCount(livePods, saturatedPods, elevatedPods, unboundedPods) },
			{ key: "elevated", count: elevatedPods },
			{ key: "saturated", count: saturatedPods },
			{ key: "unbounded", count: unboundedPods },
		],
		headline: saturatedPods > 0 ? `${countLabel(saturatedPods, "pod")} at limit` : "no pod at its limit",
		headlineTone: worstTone(findings),
		findings,
	}
}

/** Zones with fewer requests than this can't move an error rate meaningfully. */
const MIN_ZONE_REQUESTS = 100

export function summarizeCloudflare(zones: ReadonlyArray<CloudflareZoneRow>): SourceSummary {
	const erroring = Arr.filter(
		zones,
		(zone) => zone.requests >= MIN_ZONE_REQUESTS && errorRateLevel(zone.errorRate) !== "neutral",
	).sort((a, b) => Num.subtract(b.errorRate, a.errorRate))
	const crit = Arr.filter(erroring, (zone) => errorRateLevel(zone.errorRate) === "crit").length

	const findings: Finding[] = Arr.map(erroring.slice(0, MAX_FINDINGS_PER_SOURCE), (zone) => ({
		key: `zone:${zone.zoneName}`,
		source: "cloudflare",
		tone: errorRateLevel(zone.errorRate) === "crit" ? "crit" : "warn",
		subject: zone.zoneName,
		title: `${zone.zoneName} returning ${formatErrorRate(zone.errorRate)} 5xx`,
		detail: `${formatNumber(zone.requests)} requests, origin p99 ${formatDuration(zone.originP99Ms)}`,
		target: { kind: "zone", zoneName: zone.zoneName },
	}))

	let requests = 0
	let clientErrors = 0
	for (const zone of zones) {
		requests = Num.sum(requests, zone.requests)
		clientErrors = Num.sum(clientErrors, zone.errors4xx)
	}
	return {
		resources: countLabel(zones.length, "zone"),
		segments: [
			{ key: "ok", count: okCount(zones.length, erroring.length) },
			{ key: "elevated", count: Num.subtract(erroring.length, crit) },
			{ key: "saturated", count: crit },
		],
		// 4xx, not cache share: hits over all requests read "0.1% cached" for any API-heavy account.
		headline: `${formatNumber(requests)} requests, ${formatPercent(requests > 0 ? Num.divideUnsafe(clientErrors, requests) : 0)} 4xx`,
		headlineTone: worstTone(findings),
		findings,
	}
}

export function summarizeRailway(services: ReadonlyArray<RailwayServiceRow>): SourceSummary {
	const saturated = Arr.filter(services, (row) => railwayInScope(row, "saturated"))
	const elevated = Arr.filter(services, (row) => railwayInScope(row, "elevated")).length
	const unbounded = Arr.filter(services, (row) => railwayInScope(row, "unbounded")).length
	const findings: Finding[] = Arr.map(saturated.slice(0, MAX_FINDINGS_PER_SOURCE), (row) => ({
		key: `railway:${row.environmentId}:${row.serviceId}`,
		source: "railway",
		tone: "crit",
		subject: row.serviceName || row.serviceId,
		title: `${row.serviceName || row.serviceId} at its resource limit`,
		detail: `${row.projectName} / ${row.environmentName}`,
		target: { kind: "railway", serviceId: row.serviceId, environmentId: row.environmentId },
	}))
	return {
		resources: countLabel(services.length, "service"),
		segments: [
			{ key: "ok", count: okCount(services.length, saturated.length, elevated, unbounded) },
			{ key: "elevated", count: elevated },
			{ key: "saturated", count: saturated.length },
			{ key: "unbounded", count: unbounded },
		],
		headline:
			Num.sum(saturated.length, elevated) > 0
				? `${countLabel(Num.sum(saturated.length, elevated), "service")} above 60% of limit`
				: "all under 60% of limit",
		headlineTone: worstTone(findings),
		findings,
	}
}

/** Projects with fewer requests than this can't move a 5xx rate meaningfully. */
const MIN_PROJECT_REQUESTS = 100

const projectErrorRate = (project: VercelInfraProject) =>
	project.requests > 0 ? Num.divideUnsafe(project.requests5xx, project.requests) : 0

export function summarizeVercel(projects: ReadonlyArray<VercelInfraProject>): SourceSummary {
	const erroring = Arr.filter(
		projects,
		(project) =>
			project.requests >= MIN_PROJECT_REQUESTS &&
			errorRateLevel(projectErrorRate(project)) !== "neutral",
	).sort((a, b) => Num.subtract(projectErrorRate(b), projectErrorRate(a)))
	const crit = Arr.filter(
		erroring,
		(project) => errorRateLevel(projectErrorRate(project)) === "crit",
	).length
	const findings: Finding[] = Arr.map(erroring.slice(0, MAX_FINDINGS_PER_SOURCE), (project) => {
		const name = project.projectName || project.projectId
		return {
			key: `vercel:${project.projectId}`,
			source: "vercel",
			tone: errorRateLevel(projectErrorRate(project)) === "crit" ? "crit" : "warn",
			subject: name,
			title: `${name} returning ${formatErrorRate(projectErrorRate(project))} 5xx`,
			detail: `${formatNumber(project.requests)} requests, ${formatNumber(project.errorLogs)} error logs`,
			target: { kind: "vercel", projectId: project.projectId },
		}
	})
	let requests = 0
	let requests5xx = 0
	for (const project of projects) {
		requests = Num.sum(requests, project.requests)
		requests5xx = Num.sum(requests5xx, project.requests5xx)
	}
	return {
		resources: countLabel(projects.length, "project"),
		segments: [
			{ key: "ok", count: okCount(projects.length, erroring.length) },
			{ key: "elevated", count: Num.subtract(erroring.length, crit) },
			{ key: "saturated", count: crit },
		],
		headline: `${formatNumber(requests)} requests, ${formatErrorRate(requests > 0 ? Num.divideUnsafe(requests5xx, requests) : 0)} 5xx`,
		headlineTone: worstTone(findings),
		findings,
	}
}

/**
 * Supabase projects by their busiest share of CPU, memory or the data volume, like hosts: 90%
 * and up is saturated, 60% and up elevated. `names` maps refs to discovery's project names.
 */
export function summarizeSupabase(
	projects: ReadonlyArray<SupabaseProjectRow>,
	names: ReadonlyMap<string, string>,
): SourceSummary {
	const peakOf = (row: SupabaseProjectRow) =>
		Num.ReducerMax.combineAll([row.cpuMax, row.memoryMax, row.diskUsedMax])
	const byPeak = [...projects].sort((a, b) => Num.subtract(peakOf(b), peakOf(a)))
	const saturated = Arr.filter(byPeak, (row) => peakOf(row) >= 0.9)
	const elevated = Arr.filter(byPeak, (row) => peakOf(row) >= 0.6 && peakOf(row) < 0.9)
	const findings: Finding[] = Arr.map(
		[...saturated, ...elevated].slice(0, MAX_FINDINGS_PER_SOURCE),
		(row) => {
			const values = [row.cpuMax, row.memoryMax, row.diskUsedMax]
			const worst = values.indexOf(Num.ReducerMax.combineAll(values))
			const name = names.get(row.projectRef) || row.projectRef
			return {
				key: `supabase:${row.projectRef}`,
				source: "supabase",
				tone: peakOf(row) >= 0.9 ? "crit" : "warn",
				subject: name,
				title: `${name} at ${formatPercent(values[worst] ?? 0)} ${METRIC_NAMES[worst]}`,
				detail: `CPU ${formatPercent(row.cpuMax)}, memory ${formatPercent(row.memoryMax)}${ofSize(row.memoryMax, row.memoryTotal)}, disk ${formatPercent(row.diskUsedMax)}${ofSize(row.diskUsedMax, row.diskSize)} at peak`,
				target: { kind: "supabase", projectRef: row.projectRef },
			}
		},
	)
	return {
		resources: countLabel(projects.length, "project"),
		segments: [
			{ key: "ok", count: okCount(projects.length, saturated.length, elevated.length) },
			{ key: "elevated", count: elevated.length },
			{ key: "saturated", count: saturated.length },
		],
		headline:
			Num.sum(saturated.length, elevated.length) > 0
				? `${countLabel(Num.sum(saturated.length, elevated.length), "project")} above 60% at peak`
				: "all under 60% at peak",
		headlineTone: worstTone(findings),
		findings,
	}
}

const gcpTitles = (fleet: ReadonlyArray<GcpFleetService>) =>
	Arr.join(
		Arr.map(fleet, ({ service }) => GCP_INFRA_SERVICES[service].title),
		", ",
	)

/**
 * Google Cloud workloads by their busiest share of a limit and by their error rate. A service
 * whose read failed is a finding of its own, and null when none could be read.
 */
export function summarizeGcp(fleet: ReadonlyArray<GcpFleetService>): SourceSummary | null {
	const unread = Arr.filter(fleet, ({ failed }) => failed)
	if (unread.length > 0 && unread.length === fleet.length) return null
	const flagged = Arr.filter(
		Arr.flatMap(fleet, ({ service, workloads }) =>
			Arr.map(workloads, (workload) => {
				const tone = gcpWorkloadTone(workload)
				// The column behind the tone: the error rate when it is as bad, else the busiest limit.
				const format = workload.errors === tone ? "errorRate" : "percent"
				const columns = Arr.filter(
					Arr.map(GCP_INFRA_COLUMNS[service], (spec, index) => ({
						label: spec.label,
						format: spec.format,
						value: workload.values[index] ?? 0,
					})),
					(column) => column.format === format,
				)
				const worst = Arr.reduce<(typeof columns)[number], (typeof columns)[number]>(
					columns,
					{ label: "", format, value: 0 },
					(a, b) => (b.value > a.value ? b : a),
				)
				return { service, workload, tone, worst }
			}),
		),
		(entry) => entry.tone !== "neutral",
	)
		// Critical before elevated, then the larger share first.
		.sort((a, b) =>
			a.tone === b.tone ? Num.subtract(b.worst.value, a.worst.value) : a.tone === "crit" ? -1 : 1,
		)
	const workloadFindings = Arr.map(flagged, ({ service, workload, tone, worst }): Finding => ({
		key: `gcp:${service}:${Arr.join(workload.keys, "/")}`,
		source: "gcp",
		tone: tone === "crit" ? "crit" : "warn",
		// "orders-db at 93% disk", "api at 8.0% 5xx rate": an acronym keeps its capitals.
		title: `${gcpWorkloadName(service, workload.keys)} at ${formatGcpValue(worst.format, worst.value)} ${replaceWith(worst.label, /^[A-Z](?=[a-z])/, (letter) => Str.toLowerCase(letter))}`,
		detail: Arr.join([GCP_INFRA_SERVICES[service].title, ...workload.keys.slice(1)], " / "),
		target: { kind: "gcp", service, keys: workload.keys },
	}))
	// Capped like every source: critical workloads, then the unread services (their workloads are
	// unknown, not healthy: the tab says the same and offers the reload), then elevated ones.
	const findings = [
		...Arr.filter(workloadFindings, (finding) => finding.tone === "crit"),
		...Arr.map(unread, ({ service }): Finding => ({
			key: `gcp:${service}:unread`,
			source: "gcp",
			tone: "warn",
			// The service first: a phone shows only the start of a title.
			title: `${GCP_INFRA_SERVICES[service].title} metrics could not be read`,
			detail: "Reload to try again",
			target: { kind: "gcpService", service },
		})),
		...Arr.filter(workloadFindings, (finding) => finding.tone !== "crit"),
	].slice(0, MAX_FINDINGS_PER_SOURCE)
	const total = Arr.reduce(fleet, 0, (sum, { workloads }) => Num.sum(sum, workloads.length))
	const crit = Arr.filter(flagged, (entry) => entry.tone === "crit").length
	return {
		resources: countLabel(total, "workload"),
		segments: [
			{ key: "ok", count: okCount(total, flagged.length) },
			{ key: "elevated", count: Num.subtract(flagged.length, crit) },
			{ key: "saturated", count: crit },
		],
		headline:
			Arr.join(
				[
					...(unread.length > 0 ? [`${gcpTitles(unread)} not read`] : []),
					...(flagged.length > 0
						? [`${countLabel(flagged.length, "workload")} elevated or erroring`]
						: []),
				],
				", ",
			) || (fleet.length > 0 ? gcpTitles(fleet) : "no metrics in this window"),
		headlineTone: worstTone(findings),
		findings,
	}
}

/** PlanetScale tones a gauge `neutral` when it's fine; only warn and crit become findings. */
const findingTone = (tone: Tone): "crit" | "warn" | undefined =>
	tone === "crit" || tone === "warn" ? tone : undefined

export function summarizePlanetScale(databases: ReadonlyArray<PlanetScaleDatabaseStat>): SourceSummary {
	const findings: Finding[] = []
	let elevated = 0
	let saturated = 0
	for (const db of databases) {
		const gauges = [
			{
				id: "lag",
				tone: findingTone(lagTone(db.replicaLagMaxSeconds)),
				title: `${db.database} replica ${formatLag(db.replicaLagMaxSeconds)} behind primary`,
				detail: "Peak replica lag in this window",
			},
			{
				id: "cpu",
				tone: findingTone(utilizationTone(db.cpuMaxPercent)),
				title: `${db.database} CPU peaked at ${formatPercent(Num.divideUnsafe(db.cpuMaxPercent, 100))}`,
				detail: "Busiest branch in this window",
			},
			{
				id: "memory",
				tone: findingTone(utilizationTone(db.memMaxPercent)),
				title: `${db.database} memory peaked at ${formatPercent(Num.divideUnsafe(db.memMaxPercent, 100))}`,
				detail: "Busiest branch in this window",
			},
			{
				id: "storage",
				tone:
					db.storageUsedPercent === null
						? undefined
						: findingTone(utilizationTone(db.storageUsedPercent)),
				title: `${db.database} storage at ${formatStoragePercent(db.storageUsedPercent ?? 0)}`,
				detail: "Share of the plan's storage in use",
			},
		] as const
		if (Option.isSome(Arr.findFirst(gauges, (gauge) => gauge.tone === "crit")))
			saturated = Num.increment(saturated)
		else if (Option.isSome(Arr.findFirst(gauges, (gauge) => gauge.tone === "warn")))
			elevated = Num.increment(elevated)
		for (const gauge of gauges) {
			if (!gauge.tone) continue
			findings.push({
				key: `planetscale:${db.database}:${gauge.id}`,
				source: "planetscale",
				tone: gauge.tone,
				subject: db.database,
				title: gauge.title,
				detail: gauge.detail,
				target: { kind: "planetscale", database: db.database },
			})
		}
	}
	findings.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === "crit" ? -1 : 1))
	const worstLag = Arr.reduce<PlanetScaleDatabaseStat, PlanetScaleDatabaseStat | undefined>(
		databases,
		undefined,
		(worst, db) =>
			worst === undefined || db.replicaLagMaxSeconds > worst.replicaLagMaxSeconds ? db : worst,
	)
	return {
		resources: countLabel(databases.length, "database"),
		segments: [
			{ key: "ok", count: okCount(databases.length, saturated, elevated) },
			{ key: "elevated", count: elevated },
			{ key: "saturated", count: saturated },
		],
		headline: worstLag ? `worst replica lag ${formatLag(worstLag.replicaLagMaxSeconds)}` : "no databases",
		headlineTone: worstTone(findings),
		findings: findings.slice(0, MAX_FINDINGS_PER_SOURCE),
	}
}
