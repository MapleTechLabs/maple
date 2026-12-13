/** The workloads list's kinds, scopes and filters: pure, shared by the page, its parts and tests. */
import { Number as Num, Array as Arr, Option, Record as Rec, Schema } from "effect"
import { deriveHostStatus, severityLevel } from "../kit/format"
import type { InfraKubernetesWorkloadsSearch } from "../../../route/search"
import type { NativeInfraSurfaces } from "../../../context"
import type { WorkloadKind, WorkloadRow } from "../../../queries/kubernetes"

export type Search = typeof InfraKubernetesWorkloadsSearch.Type

export const WorkloadScope = Schema.Literals(["saturated", "elevated", "stale"])
export type WorkloadScope = typeof WorkloadScope.Type

export const Facet = Schema.Literals([
	"workloadNames",
	"namespaces",
	"clusters",
	"environments",
	"computeTypes",
])
export type Facet = typeof Facet.Type

export const KIND_OPTIONS: ReadonlyArray<Readonly<{ value: WorkloadKind; label: string }>> = [
	{ value: "deployment", label: "Deployments" },
	{ value: "statefulset", label: "StatefulSets" },
	{ value: "daemonset", label: "DaemonSets" },
	{ value: "job", label: "Jobs" },
]

export const kindOf = (search: Search): WorkloadKind => search.kind ?? "deployment"

export const kindLabelOf = (kind: WorkloadKind): string =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(KIND_OPTIONS, (option) => option.value === kind),
			(found) => found.label,
		),
		() => "Deployments",
	)

export const filtersOf = (search: Search) => ({
	workloadNames: search.workloadNames,
	namespaces: search.namespaces,
	clusters: search.clusters,
	environments: search.environments,
	computeTypes: search.computeTypes,
})

export const hasFilters = (search: Search): boolean =>
	Arr.some(Rec.values(filtersOf(search)), (values) => (values?.length ?? 0) > 0)

/** The worst pod's peak decides, so one pod at its limit marks the whole workload. */
export const scopeOf = (workload: WorkloadRow, referenceTime: string): WorkloadScope | null => {
	if (deriveHostStatus(workload.lastSeen, referenceTime) === "ended") return "stale"
	const level = severityLevel(Num.ReducerMax.combine(workload.peakCpuLimitPct, workload.peakMemoryLimitPct))
	if (level === "crit") return "saturated"
	if (level === "warn") return "elevated"
	return null
}

/** The sidebar's presence probe: any Kubernetes surface means the chart is in. */
export const isClusterReporting = (infra: NativeInfraSurfaces | null): boolean =>
	Arr.some(
		infra?.presence ?? [],
		(surface) => surface === "k8sPods" || surface === "k8sNodes" || surface === "k8sWorkloads",
	)

/** The probe has not answered yet: install advice would flash before the cluster is known. */
export const isProbePending = (infra: NativeInfraSurfaces | null): boolean =>
	infra !== null && infra.presence === null && !infra.isPresenceFailed
