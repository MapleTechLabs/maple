/** The service lens's reads turned into what it draws: the linked workload, the strips' rows, the rail. */
import { chartBucketSeconds } from "@maple/views/lib/infra-chart-units"
import { toIsoBucket } from "@maple/web-data/warehouse/timeseries-utils"
import { DateTime, Number as Num, Array as Arr, Option, String as Str } from "effect"
import type { TimeWindow } from "../../../data/time-range"
import type { ServicePoint, ServiceWorkload } from "../../../queries/kubernetes"

export type LinkedWorkload = Readonly<{
	workloadKind: "deployment" | "statefulset" | "daemonset"
	workloadName: string
	namespace: string
	clusterName: string
	podCount: number
}>

/** The first row with a kind the downstream queries accept. */
export const linkedWorkload = (rows: ReadonlyArray<ServiceWorkload>): LinkedWorkload | null => {
	const match = Arr.findFirst(rows, (row) => row.workloadKind !== "unknown")
	if (Option.isNone(match)) return null
	const found = match.value
	if (found.workloadKind === "unknown") return null
	return {
		workloadKind: found.workloadKind,
		workloadName: found.workloadName,
		namespace: found.namespace,
		clusterName: found.clusterName,
		podCount: found.podCount,
	}
}

const bucketMs = (bucket: string): number =>
	Option.getOrUndefined(DateTime.make(toIsoBucket(bucket)))?.epochMilliseconds ?? Number.NaN

/** The bucket width the service series came back on, so the pod gauges match its grid. */
export const bucketSecondsOf = (points: ReadonlyArray<ServicePoint>, window: TimeWindow): number => {
	const first = points[0]?.bucket
	const second = points[1]?.bucket
	if (first && second) {
		const delta = Num.round(Num.divideUnsafe(Num.subtract(bucketMs(second), bucketMs(first)), 1000), 0)
		if (Number.isFinite(delta) && delta > 0) return delta
	}
	return chartBucketSeconds(window.startTime, window.endTime)
}

type Point = Readonly<{ bucket: string; value: number }>

const sign = (value: number): -1 | 0 | 1 => (value < 0 ? -1 : value > 0 ? 1 : 0)

/** The worst pod per bucket, sorted by bucket. */
export const worstPerBucket = (rows: ReadonlyArray<Point>): ReadonlyArray<Point> =>
	Arr.sort(
		Arr.map(
			[
				...Arr.reduce(rows, new Map<string, number>(), (byBucket, row) => {
					const current = byBucket.get(row.bucket)
					return current === undefined || row.value > current
						? byBucket.set(row.bucket, row.value)
						: byBucket
				}).entries(),
			],
			([bucket, value]): Point => ({ bucket, value }),
		),
		(a: Point, b: Point) => sign(Str.localeCompare(b.bucket)(a.bucket)),
	)

/** The CPU rows on the service series' bucket spelling (`toIsoBucket`). */
export const cpuRowsOf = <R extends Readonly<{ bucket: string }>>(rows: ReadonlyArray<R>): ReadonlyArray<R> =>
	Arr.map(rows, (row) => ({ ...row, bucket: toIsoBucket(row.bucket) }))

export type RailService = Readonly<{
	serviceName: string
	podCount: number
	avgCpuLimitUtilization: number | null
}>

const maxOrNull = (left: number | null, right: number | null): number | null =>
	left === null ? right : right === null ? left : Num.ReducerMax.combine(left, right)

const byUtilizationThenName = (left: RailService, right: RailService): -1 | 0 | 1 => {
	const delta = Num.subtract(right.avgCpuLimitUtilization ?? -1, left.avgCpuLimitUtilization ?? -1)
	return sign(delta !== 0 ? delta : Str.localeCompare(right.serviceName)(left.serviceName))
}

/** One row per service (pods add up, utilization takes the worst); kind "unknown" is unlinked. */
export const railServices = (workloads: ReadonlyArray<ServiceWorkload>): ReadonlyArray<RailService> =>
	Arr.sort(
		[
			...Arr.reduce(
				Arr.filter(workloads, (workload) => workload.workloadKind !== "unknown"),
				new Map<string, RailService>(),
				(byService, workload) => {
					const existing = byService.get(workload.serviceName)
					return byService.set(
						workload.serviceName,
						existing === undefined
							? {
									serviceName: workload.serviceName,
									podCount: workload.podCount,
									avgCpuLimitUtilization: workload.avgCpuLimitUtilization,
								}
							: {
									serviceName: existing.serviceName,
									podCount: Num.sum(existing.podCount, workload.podCount),
									avgCpuLimitUtilization: maxOrNull(
										existing.avgCpuLimitUtilization,
										workload.avgCpuLimitUtilization,
									),
								},
					)
				},
			).values(),
		],
		byUtilizationThenName,
	)
