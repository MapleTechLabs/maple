import type { DeploymentResource } from "@maple/domain/deployments"
import type { V2Deployment, V2DeploymentDetail } from "@maple/domain/http/v2"
import { parseWarehouseDateTime } from "@maple/query-client"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { Array as Arr, Order } from "effect"

/** Match service names and environments to provider resources in recorded deployment graphs. */
export type ResourceKind = { readonly label: string; readonly icon: IconName }

/** Exact Alchemy types. An unknown provider keeps its own name. */
const kinds = new Map<string, ResourceKind>([
	["Cloudflare.Worker", { label: "Cloudflare Worker", icon: "CloudflareBrandIcon" }],
	["Cloudflare.Queues.Queue", { label: "Cloudflare Queue", icon: "CloudflareBrandIcon" }],
	["Cloudflare.Queues.Consumer", { label: "Queue consumer", icon: "CloudflareBrandIcon" }],
	["Cloudflare.R2.Bucket", { label: "R2 bucket", icon: "CloudflareBrandIcon" }],
	["Cloudflare.KV.Namespace", { label: "KV namespace", icon: "CloudflareBrandIcon" }],
	["Cloudflare.Workflow", { label: "Cloudflare Workflow", icon: "CloudflareBrandIcon" }],
	["AWS.ECS.Service", { label: "AWS ECS service", icon: "AwsIcon" }],
	["AWS.Lambda.Function", { label: "AWS Lambda function", icon: "AwsIcon" }],
	["AWS.EC2.Instance", { label: "AWS EC2 instance", icon: "AwsIcon" }],
	["GCP.CloudRun.Service", { label: "Cloud Run service", icon: "CloudRunIcon" }],
])
export const resourceKind = (type: string): ResourceKind =>
	kinds.get(type) ?? { label: type, icon: "ServerIcon" }
export const resourceName = (r: DeploymentResource) =>
	r.ids.workerName ??
	r.ids.serviceName ??
	r.ids.scriptName ??
	r.ids.containerName ??
	r.ids.applicationName ??
	r.ids.workflowName ??
	r.ids.databaseName ??
	r.ids.bucketName ??
	r.ids.queueName ??
	r.fqn

/** A newer graph can remove a service. Pick the latest graph per stack before filtering by service. */
export function latestSnapshots(
	records: readonly V2Deployment[],
	asOf?: number,
	environments?: readonly string[],
) {
	const latest = new Map<string, V2Deployment>()
	for (const d of records) {
		if (
			!(d.has_snapshot ?? d.resource_count > 0) ||
			(asOf !== undefined && parseWarehouseDateTime(d.finished_at) > asOf) ||
			(environments !== undefined && (d.environment === null || !environments.includes(d.environment)))
		)
			continue
		const key = d.stack + "\0" + d.stage
		const previous = latest.get(key)
		if (!previous || parseWarehouseDateTime(d.finished_at) > parseWarehouseDateTime(previous.finished_at))
			latest.set(key, d)
	}
	return Arr.sort(
		[...latest.values()],
		Order.mapInput(Order.Number, (d: V2Deployment) => -parseWarehouseDateTime(d.finished_at)),
	)
}

export const serviceKey = (service: string, environment: string | null) =>
	(environment ?? "") + "\0" + service
export function serviceKinds(deployments: readonly V2DeploymentDetail[]) {
	const index = new Map<string, ResourceKind[]>()
	for (const d of deployments) {
		for (const resource of d.snapshot?.resources ?? []) {
			if (!resource.service) continue
			const key = serviceKey(resource.service, d.environment)
			const kind = resourceKind(resource.type)
			const current = index.get(key) ?? []
			if (!Arr.some(current, (k) => k.label === kind.label)) current.push(kind)
			index.set(key, current)
		}
	}
	return index
}
