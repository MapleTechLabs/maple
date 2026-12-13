/** Markdown for infrastructure rows: one table layout per kind, shared by list_infra and inspect_infra. */
import type { InfraEntityRow, InfraKind, InfraKindSection, InfraReading } from "@maple/domain/mcp-outputs"
import { formatDurationFromMs, formatNumber, formatPercent, tableCell } from "./format"
import { doc, type DocBlock } from "./tool-doc"
import { HOT_THRESHOLD, LIMIT_THRESHOLD, pressure } from "./infra"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"

/** "21:54 to 22:54 UTC (1 hour)": the window with its length, so a default is visible. */
export const windowText = (range: { readonly start: string; readonly end: string }): string => {
	const minutes = Num.round(
		Num.divideUnsafe(
			Num.subtract(parseWarehouseDateTime(range.end), parseWarehouseDateTime(range.start)),
			60_000,
		),
		0,
	)
	const length =
		Num.remainder(minutes, 1440) === 0
			? `${Num.divideUnsafe(minutes, 1440)} day${minutes === 1440 ? "" : "s"}`
			: Num.remainder(minutes, 60) === 0
				? `${Num.divideUnsafe(minutes, 60)} hour${minutes === 60 ? "" : "s"}`
				: `${minutes} minutes`
	return `${range.start} to ${range.end} UTC (${length})`
}

export const KIND_NOUN = {
	hosts: "hosts",
	pods: "pods",
	nodes: "nodes",
	workloads: "workloads",
	containers: "containers",
	cloudflare_zones: "Cloudflare zones",
	cloudflare_workers: "Cloudflare Workers",
	railway_services: "Railway services",
	planetscale_databases: "PlanetScale databases",
	vercel_projects: "Vercel projects",
	aws_resources: "AWS resources",
	gcp_workloads: "Google Cloud workloads",
	supabase_projects: "Supabase projects",
} as const satisfies Record<InfraKind, string>

/** The `inspect_infra` kind for a `list_infra` kind. */
export const ENTITY_KIND = {
	hosts: "host",
	pods: "pod",
	nodes: "node",
	workloads: "workload",
	containers: "container",
	cloudflare_zones: "cloudflare_zone",
	cloudflare_workers: "cloudflare_worker",
	railway_services: "railway_service",
	planetscale_databases: "planetscale_database",
	vercel_projects: "vercel_project",
	aws_resources: "aws_resource",
	gcp_workloads: "gcp_workload",
	supabase_projects: "supabase_project",
} as const satisfies Record<InfraKind, string>

/** Bytes as KiB..TiB, for bandwidth and memory. */
export const formatBytes = (bytes: number | undefined): string => {
	if (bytes === undefined) return ""
	const units = ["B", "KiB", "MiB", "GiB", "TiB"] as const
	const exponent = Num.ReducerMin.combine(
		Num.decrement(units.length),
		Num.ReducerMax.combine(
			0,
			Math.floor(Num.divideUnsafe(Math.log(Num.ReducerMax.combine(bytes, 1)), Math.log(1024))),
		),
	)
	return `${Num.divideUnsafe(bytes, 1024 ** exponent).toFixed(exponent === 0 ? 0 : 1)} ${units[exponent]}`
}

const ms = (value: number | undefined): string => (value === undefined ? "" : formatDurationFromMs(value))
const count = (value: number | undefined): string =>
	value === undefined ? "" : formatNumber(Num.round(value, 0))

/** Error rates the web app tones amber and red at, for kinds measured by traffic not limits. */
const ERROR_RATE_HOT = 0.01
const ERROR_RATE_HIGH = 0.05

const pct = (value: number | undefined): string => (value === undefined ? "" : formatPercent(value))

/** "41.00% → 97.00%": the window average, then its peak when the kind reports one. */
const avgPeak = (avg: number | undefined, peak: number | undefined): string =>
	avg === undefined ? "" : peak === undefined ? pct(avg) : `${pct(avg)} → ${pct(peak)}`

/** A share of a limit; "no limit" rather than a misleading 0% when none is set. */
const limitPct = (row: InfraEntityRow, value: string): string => (row.unbounded ? "no limit" : value)

const cores = (value: number | undefined, peak?: number): string =>
	value === undefined
		? ""
		: peak === undefined
			? value.toFixed(2)
			: `${value.toFixed(2)} → ${peak.toFixed(2)}`

export const formatUptime = (seconds: number | undefined): string => {
	if (seconds === undefined || seconds <= 0) return ""
	if (seconds < 3600) return `${Num.round(Num.divideUnsafe(seconds, 60), 0)}m`
	if (seconds < 86_400) return `${Num.divideUnsafe(seconds, 3600).toFixed(1)}h`
	return `${Num.divideUnsafe(seconds, 86_400).toFixed(1)}d`
}

/** Peaks are against a limit for pods and containers; hosts have no limit, so their averages and fullest disk. */
const pressureText = (kind: InfraKind, resource: string, level: number): string => {
	if (kind === "hosts")
		return resource === "disk" ? `disk ${pct(level)} full` : `${resource} ${pct(level)} avg`
	if (kind === "planetscale_databases" || kind === "supabase_projects")
		return resource === "disk" ? `storage ${pct(level)} full` : `${resource} peaked at ${pct(level)}`
	const ofLimit = kind === "containers" ? "" : " of limit"
	return kind === "workloads"
		? `${resource} ${pct(level)}${ofLimit} avg`
		: `${resource} peaked at ${pct(level)}${ofLimit}`
}

/** Every resource at 60% or more, worst first, under the label of the worst. */
export const statusOf = (row: InfraEntityRow, kind: InfraKind): string => {
	if (kind === "cloudflare_zones" || kind === "cloudflare_workers" || kind === "vercel_projects") {
		const rate = row.errorRate ?? 0
		const what = kind === "cloudflare_workers" ? "errors" : "5xx"
		return rate >= ERROR_RATE_HIGH
			? `HIGH ${what}: ${pct(rate)}`
			: rate >= ERROR_RATE_HOT
				? `${what}: ${pct(rate)}`
				: ""
	}
	// AWS rows carry the page's own judgement; Google Cloud rows are not judged.
	if (kind === "aws_resources" || kind === "gcp_workloads") return row.attention ?? ""
	if (row.unbounded) return "no limits set"
	const resources: ReadonlyArray<readonly [string, number | undefined]> = [
		["memory", row.memoryPeak ?? row.memory],
		["cpu", row.cpuPeak ?? row.cpu],
		["disk", row.disk],
	]
	const hot = Arr.flatMap(resources, ([resource, level]) =>
		level !== undefined && level >= HOT_THRESHOLD ? [{ resource, level }] : [],
	).sort((a, b) => Num.subtract(b.level, a.level))
	const worst = hot[0]
	const restartText =
		(row.restarts ?? 0) > 0 ? `${row.restarts} restart${row.restarts === 1 ? "" : "s"}` : ""
	if (worst === undefined) return restartText
	// Hosts have no limit to be at; their 90% is just high.
	const label = worst.level >= LIMIT_THRESHOLD ? (kind === "hosts" ? "HIGH" : "AT LIMIT") : "hot"
	const restarts = restartText === "" ? "" : `; ${restartText}`
	return `${label}: ${Arr.join(
		Arr.map(hot, (h) => pressureText(kind, h.resource, h.level)),
		", ",
	)}${restarts}`
}

const readingValue = (unit: InfraReading["unit"], value: number): string => {
	switch (unit) {
		case "fraction":
			return pct(value)
		case "bytes":
			return formatBytes(value)
		case "ms":
			return ms(value)
		case "seconds":
			return value < 60 ? ms(Num.multiply(value, 1000)) : formatUptime(value)
		case "count":
			return count(value)
		case "cores":
		case "load":
			return value.toFixed(2)
	}
}

/** "aws.rds.cpu_utilization 41.00% (peak 97.00%)": the stored metric name, so it can be charted. */
export const readingText = (reading: InfraReading): string => {
	const quantile =
		reading.quantile === undefined ? "" : ` p${Num.round(Num.multiply(Number(reading.quantile), 100), 0)}`
	const peak =
		reading.peak === undefined || reading.peak === reading.value
			? ""
			: ` (peak ${readingValue(reading.unit, reading.peak)})`
	return `${reading.metric}${quantile} ${readingValue(reading.unit, reading.value)}${peak}`
}

const readings = (row: InfraEntityRow): string => Arr.join(Arr.map(row.readings ?? [], readingText), "; ")

/** Where a cloud resource runs: its cluster, namespace, backend, region and account or project. */
const whereabouts = (row: InfraEntityRow): string =>
	Arr.join(
		Arr.filter(
			[row.cluster, row.namespace, row.backend, row.region, row.project],
			(part) => part !== undefined,
		),
		" / ",
	)

const owner = (row: InfraEntityRow): string =>
	row.workload === undefined ? "" : `${row.workloadKind ?? ""}/${row.workload}`

export const kindTable = (section: InfraKindSection): DocBlock => {
	const rows = section.rows
	const status = (row: InfraEntityRow) => statusOf(row, section.kind)
	switch (section.kind) {
		case "hosts":
			return doc.table(
				[
					"Host",
					"CPU busy (avg)",
					"Memory used (avg)",
					"Fullest disk",
					"Load 15m (avg)",
					"OS",
					"Status",
					"Last seen",
				],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					pct(r.cpu),
					pct(r.memory),
					pct(r.disk),
					r.load15 === undefined ? "" : r.load15.toFixed(2),
					r.os ?? "",
					status(r),
					r.lastSeen ?? "",
				]),
			)
		case "pods":
			return doc.table(
				[
					"Pod",
					"Namespace",
					"Owner",
					"Node",
					"CPU cores avg → peak",
					"CPU of limit avg → peak",
					"Memory of limit avg → peak",
					"Status",
				],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					r.namespace ?? "",
					owner(r),
					r.node ?? "",
					cores(r.cpuCores, r.cpuCoresPeak),
					limitPct(r, avgPeak(r.cpu, r.cpuPeak)),
					limitPct(r, avgPeak(r.memory, r.memoryPeak)),
					status(r),
				]),
			)
		case "nodes":
			return doc.table(
				["Node", "Cluster", "CPU cores in use (avg)", "Uptime", "Last seen"],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					r.cluster ?? "",
					cores(r.cpuCores),
					formatUptime(r.uptimeSeconds),
					r.lastSeen ?? "",
				]),
			)
		case "workloads":
			return doc.table(
				[
					"Workload",
					"Kind",
					"Namespace",
					"Pods",
					"CPU cores per pod (avg)",
					"CPU of limit (avg)",
					"Memory of limit (avg)",
					"Status",
				],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					r.workloadKind ?? "",
					r.namespace ?? "",
					r.podCount === undefined ? "" : formatNumber(r.podCount),
					cores(r.cpuCores),
					limitPct(r, pct(r.cpu)),
					limitPct(r, pct(r.memory)),
					status(r),
				]),
			)
		case "containers":
			return doc.table(
				["Container", "Host", "Image", "CPU avg → peak", "Memory avg → peak", "Uptime", "Status"],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					r.host ?? "",
					tableCell(r.image ?? "", 50),
					avgPeak(r.cpu, r.cpuPeak),
					avgPeak(r.memory, r.memoryPeak),
					formatUptime(r.uptimeSeconds),
					status(r),
				]),
			)
		case "cloudflare_zones":
			return doc.table(
				[
					"Zone",
					"Requests",
					"5xx rate",
					"4xx",
					"Cache hit",
					"Bandwidth",
					"Edge TTFB p95",
					"Origin p95",
					"Status",
				],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					count(r.requests),
					pct(r.errorRate),
					count(r.errors4xx),
					pct(r.cacheHitRate),
					formatBytes(r.bytes),
					ms(r.latencyP95Ms),
					ms(r.originP95Ms),
					status(r),
				]),
			)
		case "cloudflare_workers":
			return doc.table(
				[
					"Worker",
					"Account",
					"Invocations",
					"Error rate",
					"Subrequests",
					"Duration p50 → p99",
					"CPU p99",
					"Status",
				],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					tableCell(r.project ?? "", 14),
					count(r.requests),
					pct(r.errorRate),
					count(r.subrequests),
					r.latencyP50Ms === undefined ? "" : `${ms(r.latencyP50Ms)} → ${ms(r.latencyP99Ms)}`,
					ms(r.cpuTimeP99Ms),
					status(r),
				]),
			)
		case "railway_services":
			return doc.table(
				[
					"Service",
					"Project / environment",
					"Replicas",
					"CPU of limit avg → peak",
					"Memory of limit avg → peak",
					"Memory (avg)",
					"Status",
					"Last seen",
				],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					`${r.project ?? ""} / ${r.environment ?? ""}`,
					count(r.replicas),
					limitPct(r, avgPeak(r.cpu, r.cpuPeak)),
					limitPct(r, avgPeak(r.memory, r.memoryPeak)),
					formatBytes(r.memoryBytes),
					status(r),
					r.lastSeen ?? "",
				]),
			)
		case "planetscale_databases":
			return doc.table(
				[
					"Database",
					"CPU (busiest pod, peak)",
					"Memory (busiest pod, peak)",
					"Storage used",
					"Connections avg → peak",
					"Replica lag (worst)",
					"Status",
				],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					pct(r.cpuPeak),
					pct(r.memoryPeak),
					r.disk === undefined ? "unknown" : pct(r.disk),
					r.connections === undefined
						? ""
						: `${r.connections.toFixed(1)} → ${count(r.connectionsPeak)}`,
					r.replicaLagSeconds === undefined ? "" : `${r.replicaLagSeconds.toFixed(1)}s`,
					status(r),
				]),
			)
		case "vercel_projects":
			return doc.table(
				["Project", "Requests", "5xx rate", "4xx", "Cache hit", "Error logs", "Status", "Last seen"],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					count(r.requests),
					pct(r.errorRate),
					count(r.errors4xx),
					pct(r.cacheHitRate),
					count(r.errorLogs),
					status(r),
					r.lastSeen ?? "",
				]),
			)
		case "aws_resources":
			return doc.table(
				["Resource", "Type", "Cluster / region / account", "Metrics", "Status", "Last seen"],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					r.resourceType ?? "",
					whereabouts(r),
					readings(r),
					status(r),
					r.lastSeen ?? "",
				]),
			)
		case "gcp_workloads":
			return doc.table(
				["Workload", "Type", "Cluster / namespace / backend / location / project", "Metrics"],
				Arr.map(rows, (r) => [tableCell(r.name), r.resourceType ?? "", whereabouts(r), readings(r)]),
			)
		case "supabase_projects":
			return doc.table(
				[
					"Project ref",
					"CPU avg → peak",
					"Memory avg → peak",
					"Data volume (fullest)",
					"Connections avg → peak",
					"Requests",
					"5xx",
					"WARN+ logs",
					"Status",
					"Last seen",
				],
				Arr.map(rows, (r) => [
					tableCell(r.name),
					avgPeak(r.cpu, r.cpuPeak),
					avgPeak(r.memory, r.memoryPeak),
					r.disk === undefined ? "unknown" : pct(r.disk),
					r.connections === undefined
						? ""
						: `${r.connections.toFixed(1)} → ${count(r.connectionsPeak)}`,
					count(r.requests),
					count(r.errors),
					count(r.errorLogs),
					status(r),
					r.lastSeen ?? "",
				]),
			)
	}
}

/** The metrics behind each kind, and how to chart them: query_data or create_dashboard on source=metrics. */
export const KIND_METRICS = {
	hosts: "Metrics: system.cpu.utilization (by state; busy = 1 - idle), system.memory.utilization, system.filesystem.utilization (used share per mountpoint, opt-in) or system.filesystem.usage (bytes by state, on by default; used share = used / (used + free)), system.cpu.load_average.15m. Chart per host with group_by resource.host.name.",
	pods: "Metrics: k8s.pod.cpu.usage (cores), k8s.pod.cpu_limit_utilization, k8s.pod.memory_limit_utilization. Chart per pod with group_by resource.k8s.pod.name.",
	nodes: "Metrics: k8s.node.cpu.usage (cores). Chart per node with group_by resource.k8s.node.name.",
	workloads:
		"Metrics: the pod metrics (k8s.pod.*) of the workload's pods. Chart per workload with group_by resource.k8s.deployment.name (or statefulset/daemonset).",
	containers:
		"Metrics: container.cpu.utilization and container.memory.percent (0-100), container.restarts. Chart per container with group_by resource.container.name.",
	cloudflare_zones:
		"Metrics: cloudflare.http.requests (by http.status_class, cache.status), cloudflare.http.bytes, cloudflare.http.edge.ttfb and cloudflare.http.origin.duration (by quantile), written every 5 minutes by the Cloudflare integration under service.name=cloudflare/<zone>.",
	cloudflare_workers:
		"Metrics: cloudflare.worker.requests (by worker.status), cloudflare.worker.errors, cloudflare.worker.duration and cloudflare.worker.cpu_time (by quantile), under service.name=cloudflare-worker/<script>.",
	railway_services:
		"Metrics: railway.cpu.usage/limit (vCPU), railway.memory.usage/limit (bytes), railway.network.io, railway.disk.usage, polled from Railway per replica. Chart per service with group_by service.name.",
	planetscale_databases:
		"Metrics: planetscale_pods_cpu_util_percentages, planetscale_pods_mem_util_percentages, planetscale_volume_*_bytes, connection and replica-lag gauges, scraped from PlanetScale's Prometheus endpoint per database and branch.",
	vercel_projects:
		"Logs: the Vercel log drain's records (resource cloud.provider=vercel, vercel.project.id, service.name = the project name); a request is a record with http.request.method, its status in http.response.status_code, its cache result in vercel.cache. Read them with search_logs service=<project>.",
	aws_resources:
		"Metrics: the aws.* names shown for each resource, from the CloudWatch metric stream (a statistic's mean is a gauge, its sum the .sum counter). Dimensions are point attributes named aws.dimension.<name>; cloud.region and cloud.account.id are resource attributes.",
	gcp_workloads:
		"Metrics: the gcp.* names shown for each workload, polled from Cloud Monitoring once a minute. A workload is named by resource attributes (service.name, k8s.container.name, host.name or gcp.resource.labels.*); percentiles are gauges with a quantile attribute.",
	supabase_projects:
		"Metrics: node_* and pg_* gauges and counters scraped from each project's metrics endpoint, with the project in the supabase_project_ref attribute. Logs: the polled Supabase logs under service.name=supabase, with the project in the supabase.project.ref resource attribute.",
} as const satisfies Record<InfraKind, string>

/** What the CPU and memory percentages of a kind are measured against. */
export const KIND_BASIS = {
	hosts: "CPU and memory are the host's own utilization averaged over the window; disk is the fullest filesystem.",
	pods: "CPU and memory are measured against each pod's configured limit; status uses the window peak.",
	nodes: "CPU is cores in use; node capacity is not reported, so compare nodes with each other.",
	workloads: "CPU and memory are averaged across the workload's pods, against their limits.",
	containers:
		"CPU is a share of the host's CPUs; memory is a share of the container's memory limit (the host's memory when none is set); status uses the window peak.",
	cloudflare_zones:
		"Totals over the window from Cloudflare's GraphQL analytics (sampled, ABR-adjusted); worst 5xx count first. Status flags a 5xx rate of 1% or more.",
	cloudflare_workers:
		"Totals over the window from Cloudflare's Workers analytics; most errors first. Status flags an error rate of 1% or more.",
	railway_services:
		"CPU and memory are summed across replicas, against the service's limits; status uses the window peak.",
	planetscale_databases:
		"CPU and memory are the busiest pod's peak; storage is the fullest branch. Branches include short-lived pr-* ones, so a spike may be one of those.",
	vercel_projects:
		"Totals over the window from the Vercel log drain (after its sampling rate); most 5xx first. Status flags a 5xx rate of 1% or more.",
	aws_resources:
		"One row per resource, as the AWS page's tabs list them; a counter is its window total, a gauge its mean with the highest point. Status is the page's badge: crit and warn first, idle after.",
	gcp_workloads:
		"One row per workload, as the Google Cloud page's tabs list them; a counter is its window total, a gauge its mean, a percentile metric its p95. Not judged against a threshold: inspect_infra shows each metric over time.",
	supabase_projects:
		"CPU is the busy share of every core (peak: the busiest five minutes); memory and the data volume are shares in use; status uses the window peak. Requests, 5xx and WARN+ logs are blank when no log record of the project was read in the window (its logs are not polled, or it logged nothing), and 0 when records were read and none counted.",
} as const satisfies Record<InfraKind, string>

/** Says a cloud fleet was read up to its row limit, so a count or a miss is not the whole fleet. */
export const fleetCappedLine = (section: InfraKindSection): Option.Option<string> =>
	Option.map(
		Option.filter(Option.fromNullishOr(section.fleetCapped), Arr.isReadonlyArrayNonEmpty),
		(tabs) =>
			`The read stopped at its row limit for ${Arr.join(tabs, ", ")}: the rows and counts cover part of that fleet, and a name missing here may still exist.`,
	)

/** A capped fleet with no match gets no section of its own: its warning is still owed. */
export const cappedWithoutMatch = (sections: ReadonlyArray<InfraKindSection>): Array<string> =>
	Arr.flatMap(sections, (section) =>
		section.rows.length > 0
			? []
			: Arr.map(
					Option.toArray(fleetCappedLine(section)),
					(line) => `No ${KIND_NOUN[section.kind]} matched, but ${Str.uncapitalize(line)}`,
				),
	)

export const summaryLine = (section: InfraKindSection, status?: string): string => {
	const s = section.summary
	const showing = section.rows.length
	const total = s?.total
	const noun = section.kind === "pods" ? "live pods" : KIND_NOUN[section.kind]
	const head =
		status !== undefined
			? `${formatNumber(showing)}${section.truncated ? "+" : ""} of ${total === undefined ? "the" : formatNumber(total)} ${noun} match status="${status}"`
			: total === undefined
				? `${formatNumber(showing)} ${KIND_NOUN[section.kind]}${section.truncated ? " shown (more exist)" : ""}`
				: `${formatNumber(total)} ${noun}${showing < total ? `, showing the top ${formatNumber(showing)}` : ""}`
	const parts = [
		head,
		s?.saturated === undefined || s.saturated === 0
			? undefined
			: `${formatNumber(s.saturated)} at a limit (peak ≥90%)`,
		s?.elevated === undefined || s.elevated === 0
			? undefined
			: `${formatNumber(s.elevated)} hot (peak 60-90%)`,
		s?.unbounded === undefined || s.unbounded === 0
			? undefined
			: `${formatNumber(s.unbounded)} running with no limits set (status="no_limits" lists them)`,
		s?.flagged === undefined || s.flagged === 0
			? undefined
			: `${formatNumber(s.flagged)} flagged crit or warn (status="hot" lists them)`,
		s?.stale === undefined || s.stale === 0
			? undefined
			: `${formatNumber(s.stale)} stale (no recent scrape)`,
		s?.ended === undefined || s.ended === 0
			? undefined
			: `${formatNumber(s.ended)} ended in the window (include_ended=true lists them)`,
	]
	// A cut list must say whether it cut anything that matters.
	const flagged = Num.sumAll([s?.saturated ?? 0, s?.elevated ?? 0, s?.unbounded ?? 0, s?.flagged ?? 0])
	// An AWS row marked idle has a status and is not one the page flags.
	const flaggedShown = Arr.filter(
		section.rows,
		(row) => statusOf(row, section.kind) !== "" && !Str.startsWith("idle")(row.attention ?? ""),
	).length
	const coverage =
		status === undefined && total !== undefined && showing < total && flagged > 0
			? flaggedShown >= flagged
				? " Every flagged one is shown."
				: ` ${formatNumber(Num.subtract(flagged, flaggedShown))} flagged not shown: pass kind="${section.kind}" to list them.`
			: ""
	return `${Arr.join(
		Arr.filter(parts, (part) => part !== undefined),
		", ",
	)}.${coverage} ${KIND_BASIS[section.kind]}`
}

/** The inspect_infra arguments that pick exactly this cloud resource; none for the other kinds. */
export const cloudScopeArgs = (kind: InfraKind, row: InfraEntityRow) =>
	kind === "aws_resources" || kind === "gcp_workloads"
		? {
				resource_type: row.resourceType,
				cluster: row.cluster,
				region: row.region,
				project: row.project,
				backend: row.backend,
			}
		: {}

/** Where each cloud kind's rows come from, for a list that came back empty. */
export const CLOUD_SOURCE = {
	aws_resources:
		"AWS resources come from the AWS integration's CloudWatch metric stream; list_integrations shows whether AWS is connected and healthy.",
	gcp_workloads:
		"Google Cloud workloads come from the Google Cloud integration's metrics poller; list_integrations shows whether it is connected and healthy.",
	supabase_projects:
		"Supabase projects come from the Supabase integration's metrics scrape and log polling; list_integrations shows whether it is connected and healthy.",
} as const

/** The row an agent should look at first: closest to a limit, when anything is hot. */
export const hottest = (section: InfraKindSection): InfraEntityRow | undefined =>
	Arr.filter([...section.rows], (row) => !row.unbounded && pressure(row).level >= HOT_THRESHOLD).sort(
		(a, b) => Num.subtract(pressure(b).level, pressure(a).level),
	)[0]
