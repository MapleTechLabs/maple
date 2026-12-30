/**
 * Infrastructure reads for the MCP tools: the queries behind the web app's Infrastructure pages,
 * flattened onto one row shape so an agent reads hosts, pods and containers the same way.
 */
import { Number as Num, Array as Arr, DateTime, Effect, Option, Record as Rec, String as Str } from "effect"
import type { OrgId } from "@maple/domain"
import { isMissingInfraMetricsHourly } from "@maple/backend-core/warehouse/missing-table"
import { CH, formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import type { InfraEntityRow, InfraKindSection, InfraSeriesStats } from "@maple/mcp-outputs"
import type { CollectorKind } from "./infra-params"

export type WorkloadKind = "deployment" | "statefulset" | "daemonset" | "job"
export const WORKLOAD_KINDS: ReadonlyArray<WorkloadKind> = ["deployment", "statefulset", "daemonset", "job"]

export interface InfraWindow {
	readonly startTime: string
	readonly endTime: string
}

export interface InfraFilters {
	readonly search?: string | undefined
	readonly namespace?: string | undefined
	readonly cluster?: string | undefined
	readonly node?: string | undefined
	readonly host?: string | undefined
	readonly environment?: string | undefined
	readonly workloadKind?: WorkloadKind | undefined
	readonly workload?: string | undefined
	readonly status?: InfraStatusFilter | undefined
	/** AWS and Google Cloud: the page's tab id, its region (or zone) and its account (or project). */
	readonly resourceType?: string | undefined
	readonly region?: string | undefined
	readonly project?: string | undefined
	/** Pods that stopped reporting during the window too (rollouts, OOM kills, scale-in). */
	readonly includeEnded?: boolean | undefined
}

/** `hot`: a peak at 60% or more; `at_limit`: 90% or more; `no_limits`: neither CPU nor memory limited. */
export type InfraStatusFilter = "hot" | "at_limit" | "no_limits"

export type InfraSort = "saturation" | "cpu" | "memory" | "name" | "last_seen"

/** Same `YYYY-MM-DD HH:mm:ss` UTC as the window, so a peak reads against its bounds. */
export const iso = (value: DateTime.Utc): string => formatWarehouseDateTime(DateTime.toEpochMillis(value))
/** The `search` filter a list query takes, left out when nothing was searched. */
const searchOf = (search: string | undefined) =>
	Option.getOrUndefined(Option.map(Option.fromUndefinedOr(search), (search) => ({ search })))

const compileParams = (orgId: OrgId, window: InfraWindow) => ({
	orgId,
	startTime: window.startTime,
	endTime: window.endTime,
})

/**
 * An infra rollup read: whole hours from `infra_metrics_hourly` and raw points at the edges, or raw
 * points only on a cluster without migration 0078.
 */
export const rollupRead = <A, E, R>(
	params: ReturnType<typeof compileParams>,
	read: (tier: CH.InfraTier, params: ReturnType<typeof compileParams>) => Effect.Effect<A, E, R>,
) => {
	return read("hourly", params).pipe(
		Effect.catchIf(isMissingInfraMetricsHourly, () =>
			Effect.gen(function* () {
				yield* Effect.logWarning(
					"infra_metrics_hourly is absent on this cluster; reading raw infra metric points. Apply ClickHouse schema to restore the fast path.",
				).pipe(Effect.annotateLogs({ orgId: params.orgId }))
				yield* Effect.annotateCurrentSpan("query.rollup.fallback", true)
				return yield* read("raw", params)
			}),
		),
	)
}

/** Which kinds report telemetry in the window: the web sidebar's visibility gate. */
export const infraPresence = (window: InfraWindow) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const rows = yield* executor.compiledQuery(
			CH.compileUnion(CH.infraPresenceQuery(), compileParams(executor.orgId, window)),
			{ profile: "discovery", context: "infraPresence" },
		)
		const surfaces = new Set(Arr.map(rows, (row) => row.surface))
		const kinds: Array<CollectorKind> = []
		if (surfaces.has("hosts")) kinds.push("hosts")
		if (surfaces.has("k8sPods")) kinds.push("pods")
		if (surfaces.has("k8sNodes")) kinds.push("nodes")
		if (surfaces.has("k8sWorkloads")) kinds.push("workloads")
		if (surfaces.has("containers")) kinds.push("containers")
		return kinds
	})

const byNumberDesc =
	<A>(f: (a: A) => number | undefined) =>
	(a: A, b: A): number =>
		Num.subtract(f(b) ?? 0, f(a) ?? 0)

/** Sorts rows the warehouse could not sort for us (hosts, nodes, merged workload kinds). */
export const sortRows = (rows: ReadonlyArray<InfraEntityRow>, sort: InfraSort): Array<InfraEntityRow> => {
	const copy = [...rows]
	switch (sort) {
		case "name":
			return copy.sort((a, b) => Str.localeCompare(b.name)(a.name))
		case "last_seen":
			return copy.sort((a, b) => Str.localeCompare(a.lastSeen ?? "")(b.lastSeen ?? ""))
		case "cpu":
			return copy.sort(byNumberDesc((r) => r.cpuPeak ?? r.cpu ?? r.cpuCores))
		case "memory":
			return copy.sort(byNumberDesc((r) => r.memoryPeak ?? r.memory))
		case "saturation":
			return copy.sort(
				byNumberDesc(
					(r) =>
						r.saturation ??
						Num.ReducerMax.combineAll([
							r.cpuPeak ?? r.cpu ?? 0,
							r.memoryPeak ?? r.memory ?? 0,
							r.disk ?? 0,
						]),
				),
			)
	}
}

/** Thresholds the web app tones amber and red at. */
export const HOT_THRESHOLD = 0.6
export const LIMIT_THRESHOLD = 0.9

/**
 * The resource closest to its ceiling over the window: a pod's or container's peak against its
 * limit, a host's average CPU and memory and its fullest disk.
 */
export const pressure = (row: InfraEntityRow): { readonly resource: string; readonly level: number } => {
	const candidates: ReadonlyArray<readonly [string, number | undefined]> = [
		["memory", row.memoryPeak ?? row.memory],
		["cpu", row.cpuPeak ?? row.cpu],
		["disk", row.disk],
	]
	return Arr.reduce(candidates, { resource: "cpu", level: 0 }, (best, [resource, level]) =>
		level !== undefined && level > best.level ? { resource, level } : best,
	)
}

export const matchesStatus =
	(status: InfraStatusFilter | undefined) =>
	(row: InfraEntityRow): boolean => {
		switch (status) {
			case undefined:
				return true
			case "no_limits":
				return row.unbounded === true
			case "hot":
				return pressure(row).level >= HOT_THRESHOLD
			case "at_limit":
				return pressure(row).level >= LIMIT_THRESHOLD
		}
	}

const podSortKey = (sort: InfraSort) => {
	switch (sort) {
		case "saturation":
			return "saturation" as const
		case "cpu":
			return "cpuUsage" as const
		case "memory":
			return "memoryLimitPct" as const
		case "name":
			return "podName" as const
		case "last_seen":
			return "lastSeen" as const
	}
}

const containerSortKey = (sort: InfraSort) => {
	switch (sort) {
		case "saturation":
			return "saturation" as const
		case "cpu":
			return "cpuPct" as const
		case "memory":
			return "memoryPct" as const
		case "name":
			return "containerName" as const
		case "last_seen":
			return "lastSeen" as const
	}
}

const podWorkload = (row: {
	readonly deploymentName: string
	readonly statefulsetName: string
	readonly daemonsetName: string
	readonly jobName?: string
}): { readonly workload?: string; readonly workloadKind?: string } => {
	if (row.deploymentName !== "") return { workload: row.deploymentName, workloadKind: "deployment" }
	if (row.statefulsetName !== "") return { workload: row.statefulsetName, workloadKind: "statefulset" }
	if (row.daemonsetName !== "") return { workload: row.daemonsetName, workloadKind: "daemonset" }
	if (row.jobName !== undefined && row.jobName !== "") return { workload: row.jobName, workloadKind: "job" }
	return {}
}

/** Kubernetes placement fields, each only when the collector reported it. */
const placement = (row: {
	readonly namespace?: string
	readonly clusterName?: string
	readonly environment?: string
	readonly nodeName?: string
	readonly hostName?: string
}) => ({
	...(row.namespace ? { namespace: row.namespace } : undefined),
	...(row.clusterName ? { cluster: row.clusterName } : undefined),
	...(row.environment ? { environment: row.environment } : undefined),
	...(row.nodeName ? { node: row.nodeName } : undefined),
	...(row.hostName ? { host: row.hostName } : undefined),
})

const hostRow = (row: CH.ListHostsOutput): InfraEntityRow => ({
	name: row.hostName,
	lastSeen: iso(row.lastSeen),
	...(row.osType ? { os: row.osType } : undefined),
	cpu: row.cpuPct,
	memory: row.memoryPct,
	disk: row.diskPct,
	load15: row.load15,
})

const podRow = (row: CH.ListPodsOutput): InfraEntityRow => ({
	name: row.podName,
	lastSeen: iso(row.lastSeen),
	...placement(row),
	...podWorkload(row),
	cpuCores: row.cpuUsage,
	cpuCoresPeak: row.cpuUsagePeak,
	cpu: row.cpuLimitPct,
	cpuPeak: row.cpuLimitPctPeak,
	memory: row.memoryLimitPct,
	memoryPeak: row.memoryLimitPctPeak,
	saturation: row.saturation,
	...(row.cpuLimitPct === 0 && row.memoryLimitPct === 0 ? { unbounded: true } : undefined),
})

const nodeRow = (row: CH.ListNodesOutput): InfraEntityRow => ({
	name: row.nodeName,
	lastSeen: iso(row.lastSeen),
	...placement(row),
	cpuCores: row.cpuUsage,
	uptimeSeconds: row.uptime,
})

const workloadRow = (kind: WorkloadKind, row: CH.ListWorkloadsOutput): InfraEntityRow => ({
	name: row.workloadName,
	lastSeen: iso(row.lastSeen),
	workloadKind: kind,
	...placement(row),
	podCount: row.podCount,
	cpuCores: row.cpuUsage,
	cpu: row.peakCpuLimitPct,
	memory: row.peakMemoryLimitPct,
	saturation: row.saturation,
	...(row.peakCpuLimitPct === 0 && row.peakMemoryLimitPct === 0 ? { unbounded: true } : undefined),
})

const containerRow = (row: CH.ListContainersOutput): InfraEntityRow => ({
	name: row.containerName,
	lastSeen: iso(row.lastSeen),
	...placement(row),
	...(row.imageName ? { image: row.imageName } : undefined),
	...(row.composeService ? { workload: row.composeService, workloadKind: "compose" } : undefined),
	cpu: row.cpuPct,
	cpuPeak: row.cpuPctPeak,
	memory: row.memoryPct,
	memoryPeak: row.memoryPctPeak,
	saturation: row.saturation,
	uptimeSeconds: row.uptimeSeconds,
})

/** Pod names repeat across namespaces (`redis-0` in staging and prod), so restarts key on both. */
const podKey = (namespace: string | undefined, podName: string) => `${namespace ?? ""}/${podName}`

/** Container restarts per pod in the window; pods the k8s_cluster receiver does not report are absent. */
const podRestarts = (podNames: ReadonlyArray<string>, params: ReturnType<typeof compileParams>) =>
	Effect.gen(function* () {
		if (podNames.length === 0) return new Map<string, number>()
		const executor = yield* WarehouseExecutor
		const rows = yield* executor.compiledQuery(
			CH.compile(CH.podRestartsQuery({ podNames, limit: Num.multiply(podNames.length, 4) }), params),
			{ profile: "aggregation", context: "podRestarts" },
		)
		return new Map(
			Arr.map(
				Rec.toEntries(Arr.groupBy(rows, (row) => podKey(row.namespace, row.podName))),
				([pod, containers]) => [
					pod,
					Arr.reduce(containers, 0, (sum, row) => Num.sum(sum, row.restarts)),
				],
			),
		)
	})

export interface ListKindOptions {
	readonly window: InfraWindow
	readonly filters: InfraFilters
	readonly sort: InfraSort
	readonly limit: number
}

/** Rows read before a filter or a sort this module applies itself. */
const RANK_ROWS = 500

/**
 * One page of a kind, ready to render. A status page over-fetches and filters, since those
 * thresholds are not scopes every warehouse query takes. So does a kind its query cannot rank.
 */
export const listInfraKind = (kind: CollectorKind, options: ListKindOptions) =>
	Effect.gen(function* () {
		const { filters, limit } = options
		// The other kinds come newest first: a short read would leave out the one closest to its limit.
		const ranked = kind === "pods" || kind === "containers"
		const fetchLimit = ranked && filters.status === undefined ? Num.increment(limit) : RANK_ROWS
		const { rows, summary } = yield* fetchKind(kind, { ...options, limit: fetchLimit })
		const filtered = Arr.filter(rows, matchesStatus(filters.status))
		const sorted = ranked ? filtered : sortRows(filtered, options.sort)
		return {
			kind,
			...Option.match(Option.fromUndefinedOr(summary), {
				onNone: () => undefined,
				onSome: (summary) => ({ summary }),
			}),
			rows: sorted.slice(0, limit),
			truncated: sorted.length > limit || rows.length >= fetchLimit,
		} satisfies InfraKindSection
	})

const fetchKind = (kind: CollectorKind, options: ListKindOptions) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const params = compileParams(executor.orgId, options.window)
		const { filters, sort, limit } = options
		switch (kind) {
			case "hosts": {
				const rows = yield* rollupRead(params, (tier, rollupParams) =>
					executor.compiledQuery(
						CH.compile(
							CH.listHostsQuery({ ...searchOf(filters.search ?? filters.host), limit, tier }),
							rollupParams,
						),
						{ profile: "list", context: "listHosts" },
					),
				)
				return { rows: Arr.map(rows, hostRow), summary: undefined }
			}
			case "pods": {
				const podFilters = {
					...Option.match(Option.fromUndefinedOr(filters.search), {
						onNone: () => undefined,
						onSome: (search) => ({ search }),
					}),
					...Option.match(Option.fromUndefinedOr(filters.namespace), {
						onNone: () => undefined,
						onSome: (namespace) => ({ namespaces: [namespace] }),
					}),
					...Option.match(Option.fromUndefinedOr(filters.cluster), {
						onNone: () => undefined,
						onSome: (cluster) => ({ clusters: [cluster] }),
					}),
					...Option.match(Option.fromUndefinedOr(filters.node), {
						onNone: () => undefined,
						onSome: (node) => ({ nodeNames: [node] }),
					}),
					...Option.match(Option.fromUndefinedOr(filters.environment), {
						onNone: () => undefined,
						onSome: (environment) => ({ environments: [environment] }),
					}),
					...(filters.includeEnded ? { lifecycle: "all" as const } : undefined),
					workloadKind: filters.workloadKind,
					workloadName: filters.workload,
				}
				const [rows, counts] = yield* Effect.all(
					[
						rollupRead(params, (tier, rollupParams) =>
							executor.compiledQuery(
								CH.compile(
									CH.listPodsQuery({
										...podFilters,
										sortBy: podSortKey(sort),
										sortDir: sort === "name" ? "asc" : "desc",
										limit,
										tier,
									}),
									rollupParams,
								),
								{ profile: "list", context: "listPods" },
							),
						),
						rollupRead(params, (tier, rollupParams) =>
							executor.compiledQuery(
								CH.compile(CH.listPodsSummaryQuery({ ...podFilters, tier }), rollupParams),
								{ profile: "aggregation", context: "listPodsCount" },
							),
						),
					],
					{ concurrency: 2 },
				)
				const count = counts[0]
				const restarts = yield* podRestarts(
					Arr.map(rows, (row) => row.podName),
					params,
				)
				return {
					rows: Arr.map(rows, (row) => {
						const pod = podRow(row)
						const restarted = restarts.get(podKey(row.namespace, row.podName))
						return restarted === undefined ? pod : { ...pod, restarts: restarted }
					}),
					summary: Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(count), (count) => ({
							total: count.livePods,
							saturated: count.saturatedPods,
							elevated: count.elevatedPods,
							unbounded: count.unboundedPods,
							ended: count.endedPods,
						})),
					),
				}
			}
			case "nodes": {
				const rows = yield* executor.compiledQuery(
					CH.compile(
						CH.listNodesQuery({
							...searchOf(filters.search ?? filters.node),
							...Option.match(Option.fromUndefinedOr(filters.cluster), {
								onNone: () => undefined,
								onSome: (cluster) => ({ clusters: [cluster] }),
							}),
							...Option.match(Option.fromUndefinedOr(filters.environment), {
								onNone: () => undefined,
								onSome: (environment) => ({ environments: [environment] }),
							}),
							limit,
						}),
						params,
					),
					{ profile: "list", context: "listNodes" },
				)
				return { rows: Arr.map(rows, nodeRow), summary: undefined }
			}
			case "workloads": {
				const kinds = filters.workloadKind === undefined ? WORKLOAD_KINDS : [filters.workloadKind]
				const perKind = yield* Effect.forEach(
					kinds,
					(workloadKind) =>
						rollupRead(params, (tier, rollupParams) =>
							executor.compiledQuery(
								CH.compile(
									CH.listWorkloadsQuery({
										kind: workloadKind,
										tier,
										...searchOf(filters.search ?? filters.workload),
										...Option.match(Option.fromUndefinedOr(filters.namespace), {
											onNone: () => undefined,
											onSome: (namespace) => ({ namespaces: [namespace] }),
										}),
										...Option.match(Option.fromUndefinedOr(filters.cluster), {
											onNone: () => undefined,
											onSome: (cluster) => ({ clusters: [cluster] }),
										}),
										...Option.match(Option.fromUndefinedOr(filters.environment), {
											onNone: () => undefined,
											onSome: (environment) => ({ environments: [environment] }),
										}),
										limit,
									}),
									rollupParams,
								),
								{ profile: "list", context: "listWorkloads" },
							),
						).pipe(Effect.map((rows) => Arr.map(rows, (row) => workloadRow(workloadKind, row)))),
					{ concurrency: 3 },
				)
				return { rows: perKind.flat(), summary: undefined }
			}
			case "containers": {
				const containerFilters = {
					...Option.match(Option.fromUndefinedOr(filters.search), {
						onNone: () => undefined,
						onSome: (search) => ({ search }),
					}),
					...Option.match(Option.fromUndefinedOr(filters.host), {
						onNone: () => undefined,
						onSome: (host) => ({ hostNames: [host] }),
					}),
					...Option.match(Option.fromUndefinedOr(filters.environment), {
						onNone: () => undefined,
						onSome: (environment) => ({ environments: [environment] }),
					}),
					...Option.match(Option.fromUndefinedOr(filters.workload), {
						onNone: () => undefined,
						onSome: (workload) => ({ composeServices: [workload] }),
					}),
				}
				const [rows, counts] = yield* Effect.all(
					[
						executor.compiledQuery(
							CH.compile(
								CH.listContainersQuery({
									...containerFilters,
									sortBy: containerSortKey(sort),
									sortDir: sort === "name" ? "asc" : "desc",
									limit,
								}),
								params,
							),
							{ profile: "list", context: "listContainers" },
						),
						executor.compiledQuery(
							CH.compile(CH.listContainersSummaryQuery(containerFilters), params),
							{
								profile: "aggregation",
								context: "listContainersCount",
							},
						),
					],
					{ concurrency: 2 },
				)
				const count = counts[0]
				return {
					rows: Arr.map(rows, containerRow),
					summary: Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(count), (count) => ({
							total: count.totalContainers,
							saturated: count.saturatedContainers,
							elevated: count.elevatedContainers,
							stale: count.staleContainers,
						})),
					),
				}
			}
		}
	})

interface SeriesRow {
	readonly bucket: DateTime.Utc
	readonly attributeValue: string
	readonly avgValue: number | null
}

export interface SeriesSpec {
	readonly label: string
	readonly unit: InfraSeriesStats["unit"]
}

/** Condenses one bucketed series to the numbers an agent reasons with. Empty in, nothing out. */
export const seriesStats = (
	spec: SeriesSpec,
	points: ReadonlyArray<{ readonly bucket: DateTime.Utc; readonly value: number }>,
	group?: string,
): ReadonlyArray<InfraSeriesStats> => {
	const last = points.at(-1)
	if (last === undefined) return []
	const peak = Arr.reduce(points, last, (best, point) => (point.value > best.value ? point : best))
	const values = Arr.map(points, (point) => point.value)
	const third = Num.ReducerMax.combine(1, Math.floor(Num.divideUnsafe(values.length, 3)))
	const mean = (slice: ReadonlyArray<number>) =>
		Num.divideUnsafe(
			Arr.reduce(slice, 0, (sum, value) => Num.sum(sum, value)),
			slice.length,
		)
	return [
		{
			label: spec.label,
			unit: spec.unit,
			...Option.match(Option.fromUndefinedOr(group), {
				onNone: () => undefined,
				onSome: (group) => ({ group }),
			}),
			min: Num.ReducerMin.combineAll(values),
			avg: Num.divideUnsafe(
				Arr.reduce(values, 0, (sum, value) => Num.sum(sum, value)),
				values.length,
			),
			max: peak.value,
			last: last.value,
			maxAt: iso(peak.bucket),
			points: points.length,
			change: Num.subtract(mean(values.slice(-third)), mean(values.slice(0, third))),
		},
	]
}

/** A bucket with no samples averages to null: it is a gap, not a zero. */
export const ungrouped = (rows: ReadonlyArray<SeriesRow>) =>
	Arr.flatMap(rows, (row) => (row.avgValue === null ? [] : [{ bucket: row.bucket, value: row.avgValue }]))

/**
 * Host CPU arrives per state, each a share of the CPU, so busy is 1 - idle per bucket.
 * A collector that drops the idle state leaves the sum of the rest.
 */
export const busyFraction = (rows: ReadonlyArray<SeriesRow>) => {
	const byBucket = Arr.groupBy(ungroupedWithState(rows), (row) => iso(row.bucket))
	return Arr.map(Rec.values(byBucket), (states) => {
		const first = states[0]
		const idle = Arr.findFirst(states, (state) => state.state === "idle")
		const busy = Arr.reduce(states, 0, (sum, state) =>
			state.state === "idle" ? sum : Num.sum(sum, state.value),
		)
		return {
			bucket: first.bucket,
			value: Option.match(idle, {
				onNone: () => busy,
				onSome: (row) => Num.ReducerMax.combine(0, Num.subtract(1, row.value)),
			}),
		}
	})
}

const ungroupedWithState = (rows: ReadonlyArray<SeriesRow>) =>
	Arr.flatMap(rows, (row) =>
		row.avgValue === null ? [] : [{ bucket: row.bucket, state: row.attributeValue, value: row.avgValue }],
	)

export const onlyGroup = (rows: ReadonlyArray<SeriesRow>, value: string) =>
	ungrouped(Arr.filter(rows, (row) => row.attributeValue === value))

/** About 60 points across the window, on whole minutes. */
export const bucketSecondsFor = (window: InfraWindow): number => {
	const seconds = Num.divideUnsafe(
		Num.subtract(parseWarehouseDateTime(window.endTime), parseWarehouseDateTime(window.startTime)),
		1000,
	)
	return Num.ReducerMax.combine(
		60,
		Num.multiply(Math.ceil(Num.divideUnsafe(Num.divideUnsafe(seconds, 60), 60)), 60),
	)
}

const SERVICE_POD_LIMIT = 5

/**
 * The Kubernetes workload a service's spans name (via the collector's k8sattributes), and its
 * pods closest to a limit. Undefined when the service reports no k8s context.
 */
export const serviceInfrastructure = (service: string, window: InfraWindow, environment?: string) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const rows = yield* executor.compiledQuery(
			CH.serviceWorkloadsSQL(
				{ services: [service], environment },
				compileParams(executor.orgId, window),
			),
			{ profile: "aggregation", context: "serviceWorkloads" },
		)
		const workloads = Arr.filter(rows, (row) => row.workloadName !== "")
		const dominant = Arr.findFirst(workloads, (row) => row.workloadKind !== "unknown")
		if (workloads.length === 0) return undefined
		const pods =
			Option.isNone(dominant) || dominant.value.workloadKind === "unknown"
				? []
				: (yield* listInfraKind("pods", {
						window,
						filters: {
							workloadKind: dominant.value.workloadKind,
							workload: dominant.value.workloadName,
							...(dominant.value.namespace
								? { namespace: dominant.value.namespace }
								: undefined),
						},
						sort: "saturation",
						limit: SERVICE_POD_LIMIT,
					})).rows
		return {
			workloads: Arr.map(workloads, (row) => ({
				kind: row.workloadKind,
				name: row.workloadName,
				namespace: row.namespace,
				...(row.clusterName ? { cluster: row.clusterName } : undefined),
				podCount: row.podCount,
				...(row.avgCpuLimitUtilization === null ? undefined : { cpu: row.avgCpuLimitUtilization }),
				...(row.avgMemoryLimitUtilization === null
					? undefined
					: { memory: row.avgMemoryLimitUtilization }),
			})),
			pods,
		}
	})
