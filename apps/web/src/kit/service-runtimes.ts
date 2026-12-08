import { ServiceRuntimeRow } from "@maple/domain/http"
import { SERVICE_RUNTIME_KINDS } from "@maple/domain/service-runtimes"
import { gcpWorkloadSearch } from "../pages/infra-integrations/model/gcp/tabs"
import { AppRoute, hrefOf } from "../route/index"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { resourceSearch } from "../pages/infra-integrations/model/aws/derive"
import { SOURCE_ICON } from "../pages/infra/overview/source-names"
import type { TimeSearch } from "./time-controls"
import { Array as Arr } from "effect"

// Where a service runs, as links to the infra pages: its platform resources
// (`ServiceRuntimesResponse`) and its Kubernetes workloads. The service page's "Runs on" card and
// the service map panel's Infrastructure tab read these.

export const ServiceRuntime = ServiceRuntimeRow

export type ServiceRuntime = ServiceRuntimeRow

export interface RuntimeLink {
	readonly key: string
	readonly icon: IconName
	/** What the platform calls it: "Cloud Run service". */
	readonly label: string
	readonly name: string
	/** Project, account, region or environment, whichever the platform reports. */
	readonly location: ReadonlyArray<string>
	readonly href: string
}

/** A product mark where the kind has one; null shows its provider's. */
const RUNTIME_ICON = {
	cloudRun: "CloudRunIcon",
	cloudFunctions: "CloudFunctionsIcon",
	ecs: null,
	lambda: null,
	railway: null,
	cloudflareWorker: null,
	vercelProject: null,
} satisfies Record<ServiceRuntime["kind"], IconName | null>

const present = (values: ReadonlyArray<string>) => Arr.filter(values, (value) => value !== "")

const runtimeHref = (runtime: ServiceRuntime, time: TimeSearch): string => {
	switch (runtime.kind) {
		case "cloudRun":
		case "cloudFunctions":
			return hrefOf(
				AppRoute.InfraGcpResource({
					service: runtime.kind,
					name: runtime.serviceName,
					search: {
						...time,
						...gcpWorkloadSearch(runtime.kind, [
							runtime.serviceName,
							runtime.account,
							runtime.region,
						]),
					},
				}),
			)
		case "ecs":
		case "lambda":
			return hrefOf(
				AppRoute.InfraAwsResource({
					kind: runtime.kind,
					name: runtime.serviceName,
					search: { ...time, ...resourceSearch({ ...runtime, kind: runtime.kind }) },
				}),
			)
		case "railway":
			return hrefOf(
				AppRoute.InfraRailwayService({
					serviceId: runtime.railwayServiceId,
					search: { ...time, environmentId: runtime.railwayEnvironmentId },
				}),
			)
		case "cloudflareWorker":
			return hrefOf(
				AppRoute.InfraCloudflareWorker({
					scriptName: runtime.serviceName,
					search: { ...time, account: runtime.account === "" ? undefined : runtime.account },
				}),
			)
		case "vercelProject":
			return hrefOf(AppRoute.InfraVercelProject({ projectId: runtime.vercelProjectId, search: time }))
	}
}

const runtimeLocation = (runtime: ServiceRuntime): ReadonlyArray<string> => {
	switch (runtime.kind) {
		case "railway":
			return present([runtime.railwayEnvironmentName])
		case "ecs":
			return present([runtime.cluster, runtime.region])
		// A Cloudflare account id is a hash nobody reads, a Vercel project id too.
		case "cloudflareWorker":
		case "vercelProject":
			return []
		default:
			return present([runtime.account, runtime.region])
	}
}

export const runtimeLink = (runtime: ServiceRuntime, time: TimeSearch): RuntimeLink => {
	const kind = SERVICE_RUNTIME_KINDS[runtime.kind]
	return {
		key: Arr.join(
			[
				runtime.kind,
				runtime.serviceName,
				runtime.account,
				runtime.region,
				runtime.cluster,
				runtime.railwayEnvironmentId,
				runtime.vercelProjectId,
			],
			"|",
		),
		icon: RUNTIME_ICON[runtime.kind] ?? SOURCE_ICON[kind.provider],
		label: kind.label,
		name: runtime.serviceName,
		location: runtimeLocation(runtime),
		href: runtimeHref(runtime, time),
	}
}

export type WorkloadKind = "deployment" | "statefulset" | "daemonset" | "unknown"

const WORKLOAD_LABEL = {
	deployment: "Deployment",
	statefulset: "StatefulSet",
	daemonset: "DaemonSet",
	unknown: "Workload",
} as const satisfies Record<WorkloadKind, string>

/** A Kubernetes workload as a link: its workload page, or its pods when the kind is unknown. */
export const workloadLink = (
	workload: {
		readonly workloadKind: WorkloadKind
		readonly workloadName: string
		readonly namespace: string
		readonly clusterName: string
	},
	time: TimeSearch,
): RuntimeLink => {
	const kind = workload.workloadKind
	return {
		key: `k8s|${workload.namespace}|${workload.workloadName}`,
		icon: "KubernetesIcon",
		label: WORKLOAD_LABEL[kind],
		name: workload.workloadName,
		location: present([workload.namespace, workload.clusterName]),
		href:
			kind === "unknown"
				? hrefOf(
						AppRoute.InfraKubernetesPods({
							search: {
								...time,
								namespaces: workload.namespace === "" ? undefined : [workload.namespace],
							},
						}),
					)
				: hrefOf(
						AppRoute.InfraKubernetesWorkload({
							kind,
							workloadName: workload.workloadName,
							search: {
								...time,
								namespace: workload.namespace === "" ? undefined : workload.namespace,
							},
						}),
					),
	}
}
