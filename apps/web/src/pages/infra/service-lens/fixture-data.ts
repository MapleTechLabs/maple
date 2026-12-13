/** The service lens's fixture answers and states, shared by its baselines, parity, stories and lab. */
import type { InfraKubernetesServiceSearch } from "../../../route/search"
import { type Answer, FAILURE, pod, type PodsPage, type SeriesData } from "../kit/k8s-fixture-data"
import { Number as Num, Array as Arr, String as Str } from "effect"

export { NOW, WINDOW } from "../hosts-list/fixture-data"

export type ServiceLensSearch = typeof InfraKubernetesServiceSearch.Type

export const SERVICE_NAME = "payment-svc"

export type ServiceWorkloadRow = Readonly<{
	serviceName: string
	workloadKind: "deployment" | "statefulset" | "daemonset" | "unknown"
	workloadName: string
	namespace: string
	clusterName: string
	podCount: number
	avgCpuLimitUtilization: number | null
	avgMemoryLimitUtilization: number | null
}>

export type ServicePointRow = Readonly<{
	bucket: string
	p99LatencyMs: number
	throughput: number
	totalCount: number
}>

const workload = (
	serviceName: string,
	podCount: number,
	avgCpuLimitUtilization: number | null,
	overrides: Partial<ServiceWorkloadRow> = {},
): ServiceWorkloadRow => ({
	serviceName,
	workloadKind: "deployment",
	workloadName: serviceName,
	namespace: "shop",
	clusterName: "prod",
	podCount,
	avgCpuLimitUtilization,
	avgMemoryLimitUtilization: 0.4,
	...overrides,
})

export const LINKED: ReadonlyArray<ServiceWorkloadRow> = [workload(SERVICE_NAME, 3, 0.91)]

/** The rail: three linked services (one in two workloads), one unlinked. */
export const RAIL_NAMES: ReadonlyArray<string> = ["cart", "checkout", "ledger", SERVICE_NAME]
export const RAIL_WORKLOADS: ReadonlyArray<ServiceWorkloadRow> = [
	workload("cart", 2, 0.35),
	workload("checkout", 4, null),
	workload("checkout", 1, 0.2, { workloadKind: "statefulset", workloadName: "checkout-db" }),
	workload("ledger", 1, 0.5, { workloadKind: "unknown" }),
	...LINKED,
]

const minute = (index: number) => `2026-10-01T11:${Str.padStart(2, "0")(String(Num.multiply(index, 10)))}:00Z`
const chMinute = (index: number) =>
	`2026-10-01 11:${Str.padStart(2, "0")(String(Num.multiply(index, 10)))}:00`

export const OVERVIEW: ReadonlyArray<ServicePointRow> = Arr.makeBy(6, (index) => ({
	bucket: minute(index),
	p99LatencyMs: Num.sum(120, Num.multiply(index, 40)),
	throughput: Num.sum(42, index),
	totalCount: Num.sum(2500, Num.multiply(index, 60)),
}))

/** CPU of limit per pod: the worst-per-bucket strip takes the higher one. */
export const CPU: SeriesData = {
	unit: "percent",
	rows: Arr.flatMap(Arr.range(0, 5), (index) => [
		{
			bucket: chMinute(index),
			attributeValue: "payment-svc-7f9c-a",
			value: Num.sum(0.6, Num.multiply(index, 0.06)),
		},
		{ bucket: chMinute(index), attributeValue: "payment-svc-7f9c-b", value: 0.4 },
	]),
}

const deployed = { deploymentName: SERVICE_NAME, namespace: "shop" }
export const PODS_PAGE: PodsPage = {
	data: [
		pod("payment-svc-7f9c-a", 0.95, { ...deployed, nodeName: "ip-10-0-1-12.ec2.internal" }),
		pod("payment-svc-7f9c-b", 0.62, { ...deployed, nodeName: "ip-10-0-1-13.ec2.internal" }),
		pod("payment-svc-7f9c-c", 0.3, { ...deployed, nodeName: "ip-10-0-1-12.ec2.internal" }),
	],
	totalCount: 3,
}

export type ServiceLensAnswers = Readonly<{
	/** `undefined`: `/infra/kubernetes/services`, nothing picked. */
	serviceName?: string | undefined
	search?: ServiceLensSearch | undefined
	/** `undefined` is still loading. */
	names?: Answer<ReadonlyArray<string>> | undefined
	workloads?: Answer<ReadonlyArray<ServiceWorkloadRow>> | undefined
	linked?: Answer<ReadonlyArray<ServiceWorkloadRow>> | undefined
	overview?: Answer<ReadonlyArray<ServicePointRow>> | undefined
	cpu?: Answer<SeriesData> | undefined
	pods?: Answer<PodsPage> | undefined
}>

const RAIL = { names: { ok: RAIL_NAMES }, workloads: { ok: RAIL_WORKLOADS } } satisfies ServiceLensAnswers

const LOADED = {
	...RAIL,
	serviceName: SERVICE_NAME,
	linked: { ok: LINKED },
	overview: { ok: OVERVIEW },
	cpu: { ok: CPU },
	pods: { ok: PODS_PAGE },
} satisfies ServiceLensAnswers

/** Every state the Foldkit view branched on. */
export const SERVICE_LENS_STATES: ReadonlyArray<readonly [string, ServiceLensAnswers]> = [
	["index-loading", {}],
	["index-pick", RAIL],
	["index-no-linked", { names: { ok: ["ledger"] }, workloads: { ok: [] } }],
	["loading", { serviceName: SERVICE_NAME }],
	["loaded", LOADED],
	["no-workload", { ...LOADED, linked: { ok: [] }, cpu: undefined }],
	["overview-failed", { ...LOADED, overview: { failed: FAILURE } }],
	["pods-failed", { ...LOADED, pods: { failed: FAILURE } }],
	["cpu-failed", { ...LOADED, cpu: { failed: FAILURE } }],
	["pods-empty", { ...LOADED, pods: { ok: { data: [], totalCount: 0 } } }],
	["top-of-many", { ...LOADED, pods: { ok: { ...PODS_PAGE, totalCount: 140 } } }],
	["one-node", { ...LOADED, pods: { ok: { data: Arr.take(PODS_PAGE.data, 1), totalCount: 1 } } }],
	["rail-failed", { ...LOADED, names: { failed: FAILURE }, workloads: undefined }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" } },
	],
]
