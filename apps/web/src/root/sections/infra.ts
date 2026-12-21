import type { NativePageEntry } from "../pages"
import * as InfraContainer from "../../pages/infra/container-detail"
import * as InfraContainers from "../../pages/infra/containers-list"
import * as InfraHost from "../../pages/infra/host-detail"
import * as InfraHosts from "../../pages/infra/hosts-list"
import * as InfraKubernetesNode from "../../pages/infra/node-detail"
import * as InfraKubernetesNodes from "../../pages/infra/nodes-list"
import * as InfraOverview from "../../pages/infra/overview"
import * as InfraKubernetesPod from "../../pages/infra/pod-detail"
import * as InfraKubernetesPods from "../../pages/infra/pods-list"
import * as InfraKubernetesService from "../../pages/infra/service-lens"
import * as InfraKubernetesWorkload from "../../pages/infra/workload-detail"
import * as InfraKubernetesWorkloads from "../../pages/infra/workloads-list"

export const entries: ReadonlyArray<NativePageEntry> = [
	InfraOverview.page.native,
	InfraHosts.page.native,
	InfraHost.page.native,
	InfraContainers.page.native,
	InfraContainer.page.native,
	InfraKubernetesPods.page.native,
	InfraKubernetesPod.page.native,
	InfraKubernetesNodes.page.native,
	InfraKubernetesNode.page.native,
	InfraKubernetesWorkloads.page.native,
	InfraKubernetesWorkload.page.native,
	InfraKubernetesService.page.native,
]
