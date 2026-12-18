import {
	HostDetailSummaryRequest,
	HostInfraTimeseriesRequest,
	InfraPresenceRequest,
	ListHostsRequest,
	ListPodsRequest,
	PodsSummaryRequest,
	PodDetailSummaryRequest,
	PodRestartsRequest,
	PodInfraTimeseriesRequest,
	PodFacetsRequest,
	ListNodesRequest,
	NodeDetailSummaryRequest,
	NodeInfraTimeseriesRequest,
	NodeFacetsRequest,
	ListWorkloadsRequest,
	WorkloadDetailSummaryRequest,
	WorkloadInfraTimeseriesRequest,
	WorkloadFacetsRequest,
	ListContainersRequest,
	ContainersSummaryRequest,
	ContainerDetailSummaryRequest,
	ContainerInfraTimeseriesRequest,
	ContainerFacetsRequest,
} from "@maple/domain/http"
import type { RequestInput } from "./effect-utils"
import { queryEngineEndpoint } from "./internal-http"

/** Which Infrastructure surfaces report telemetry — the sidebar's visibility gate. */
export const infraPresence = queryEngineEndpoint("infraPresence", InfraPresenceRequest, (qe, payload) =>
	qe.infraPresence({ payload }),
)

export const listHosts = queryEngineEndpoint("listHosts", ListHostsRequest, (qe, payload) =>
	qe.listHosts({ payload }),
)

export const hostDetailSummary = queryEngineEndpoint(
	"hostDetailSummary",
	HostDetailSummaryRequest,
	(qe, payload) => qe.hostDetailSummary({ payload }),
)

export type HostInfraMetric = HostInfraTimeseriesRequest["metric"]

export const hostInfraTimeseries = queryEngineEndpoint(
	"hostInfraTimeseries",
	HostInfraTimeseriesRequest,
	(qe, payload) => qe.hostInfraTimeseries({ payload }),
)

export type ListPodsInput = RequestInput<typeof ListPodsRequest>

export const listPods = queryEngineEndpoint("listPods", ListPodsRequest, (qe, payload) =>
	qe.listPods({ payload }),
)

export type PodsSummaryInput = RequestInput<typeof PodsSummaryRequest>

/**
 * Fleet-shape counts for the browse summary band. Deliberately scope-only — it
 * answers "how much of the fleet did my filters hide", which a filtered count
 * cannot.
 */
export const podsSummary = queryEngineEndpoint("podsSummary", PodsSummaryRequest, (qe, payload) =>
	qe.podsSummary({ payload }),
)

export const getPodFacets = queryEngineEndpoint("podFacets", PodFacetsRequest, (qe, payload) =>
	qe.podFacets({ payload }),
)

export const podDetailSummary = queryEngineEndpoint(
	"podDetailSummary",
	PodDetailSummaryRequest,
	(qe, payload) => qe.podDetailSummary({ payload }),
)

export type PodRestartsInput = RequestInput<typeof PodRestartsRequest>

export const podRestarts = queryEngineEndpoint("podRestarts", PodRestartsRequest, (qe, payload) =>
	qe.podRestarts({ payload }),
)

export type PodInfraMetric = PodInfraTimeseriesRequest["metric"]

export const podInfraTimeseries = queryEngineEndpoint(
	"podInfraTimeseries",
	PodInfraTimeseriesRequest,
	(qe, payload) => qe.podInfraTimeseries({ payload }),
)

export const listNodes = queryEngineEndpoint("listNodes", ListNodesRequest, (qe, payload) =>
	qe.listNodes({ payload }),
)

export const getNodeFacets = queryEngineEndpoint("nodeFacets", NodeFacetsRequest, (qe, payload) =>
	qe.nodeFacets({ payload }),
)

export const nodeDetailSummary = queryEngineEndpoint(
	"nodeDetailSummary",
	NodeDetailSummaryRequest,
	(qe, payload) => qe.nodeDetailSummary({ payload }),
)

export type NodeInfraMetric = NodeInfraTimeseriesRequest["metric"]

export const nodeInfraTimeseries = queryEngineEndpoint(
	"nodeInfraTimeseries",
	NodeInfraTimeseriesRequest,
	(qe, payload) => qe.nodeInfraTimeseries({ payload }),
)

export type ListContainersInput = RequestInput<typeof ListContainersRequest>

export const listContainers = queryEngineEndpoint("listContainers", ListContainersRequest, (qe, payload) =>
	qe.listContainers({ payload }),
)

export type ContainersSummaryInput = RequestInput<typeof ContainersSummaryRequest>

/** Fleet-shape counts for the containers summary band — scope-only, like podsSummary. */
export const containersSummary = queryEngineEndpoint(
	"containersSummary",
	ContainersSummaryRequest,
	(qe, payload) => qe.containersSummary({ payload }),
)

export const getContainerFacets = queryEngineEndpoint(
	"containerFacets",
	ContainerFacetsRequest,
	(qe, payload) => qe.containerFacets({ payload }),
)

export const containerDetailSummary = queryEngineEndpoint(
	"containerDetailSummary",
	ContainerDetailSummaryRequest,
	(qe, payload) => qe.containerDetailSummary({ payload }),
)

export type ContainerInfraMetric = ContainerInfraTimeseriesRequest["metric"]

export const containerInfraTimeseries = queryEngineEndpoint(
	"containerInfraTimeseries",
	ContainerInfraTimeseriesRequest,
	(qe, payload) => qe.containerInfraTimeseries({ payload }),
)

export const listWorkloads = queryEngineEndpoint("listWorkloads", ListWorkloadsRequest, (qe, payload) =>
	qe.listWorkloads({ payload }),
)

export const getWorkloadFacets = queryEngineEndpoint("workloadFacets", WorkloadFacetsRequest, (qe, payload) =>
	qe.workloadFacets({ payload }),
)

export const workloadDetailSummary = queryEngineEndpoint(
	"workloadDetailSummary",
	WorkloadDetailSummaryRequest,
	(qe, payload) => qe.workloadDetailSummary({ payload }),
)

export type WorkloadInfraMetric = WorkloadInfraTimeseriesRequest["metric"]

export const workloadInfraTimeseries = queryEngineEndpoint(
	"workloadInfraTimeseries",
	WorkloadInfraTimeseriesRequest,
	(qe, payload) => qe.workloadInfraTimeseries({ payload }),
)
