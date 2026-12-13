// A synthetic shop stack's deploys, built through the same sanitizer the CLI runs, for the
// Deployments page's tests and lab: three deploys of shop/prd (the last one failed part way)
// and a release-only billing deploy.
import { floor } from "@maple/math"
import { diffSnapshots, type DeploymentSnapshot, snapshotFromAlchemyState } from "@maple/domain/deployments"
import type { V2Deployment, V2DeploymentDetail } from "@maple/domain/http/v2"
import { DeploymentId } from "@maple/primitives"
import { DateTime, Number as Num, Array as Arr } from "effect"

export const DEPLOYMENTS_NOW_MS = Num.multiply(
	floor(Num.divideUnsafe(DateTime.nowUnsafe().epochMilliseconds, 60_000)),
	60_000,
)

const worker = (
	fqn: string,
	name: string,
	status: string,
	service: string | null,
	bindings: ReadonlyArray<object>,
	versionId = "v1",
) => ({
	resourceType: "Cloudflare.Worker",
	fqn,
	status,
	attr: { workerName: name, versionId },
	bindings: [
		{
			data: {
				bindings: [
					...(service === null
						? []
						: [{ type: "plain_text", name: "MAPLE_SERVICE_NAME", text: service }]),
					...bindings,
				],
			},
		},
	],
})

const shopState = (options: {
	readonly apiVersion: string
	readonly withSearch: boolean
	readonly webStatus: string
}) => {
	const base = {
		"shop/prd/api": worker(
			"api",
			"shop-api",
			"updated",
			"shop-api",
			[
				{ type: "hyperdrive", name: "DB", id: "4f1c9a2e7b3d" },
				{ type: "r2_bucket", name: "IMAGES", bucketName: "shop-images" },
				{ type: "queue", name: "ORDERS", queueName: "shop-orders" },
				{ type: "kv_namespace", name: "CACHE", namespaceId: "kv1" },
				{ type: "durable_object_namespace", name: "CART", className: "Cart" },
				...(options.withSearch ? [{ type: "service", name: "SEARCH", service: "shop-search" }] : []),
			],
			options.apiVersion,
		),
		"shop/prd/web": worker("web", "shop-web", options.webStatus, "shop-web", [
			{ type: "service", name: "API", service: "shop-api" },
		]),
		"shop/prd/emails": worker("emails", "shop-emails", "updated", "shop-emails", [
			{ type: "send_email", name: "EMAIL" },
			{ type: "queue", name: "ORDERS", queueName: "shop-orders" },
		]),
		"shop/prd/archive": {
			resourceType: "Cloudflare.R2.Bucket",
			fqn: "archive",
			status: "created",
			attr: { bucketName: "shop-archive" },
		},
		"shop/prd/images": {
			resourceType: "Cloudflare.R2.Bucket",
			fqn: "images",
			status: "created",
			attr: { bucketName: "shop-images" },
		},
		"shop/prd/orders": {
			resourceType: "Cloudflare.Queues.Queue",
			fqn: "orders",
			status: "created",
			attr: { queueName: "shop-orders", queueId: "q9" },
		},
		"shop/prd/orders-consumer": {
			resourceType: "Cloudflare.Queues.Consumer",
			fqn: "orders-consumer",
			status: "created",
			attr: { queueId: "q9", scriptName: "shop-emails" },
		},
		"shop/prd/cache": {
			resourceType: "Cloudflare.KV.Namespace",
			fqn: "cache",
			status: "created",
			attr: { namespaceId: "kv1" },
		},
	}
	return options.withSearch
		? {
				...base,
				"shop/prd/search": worker("search", "shop-search", "created", "shop-search", [
					{ type: "ai", name: "AI" },
				]),
			}
		: base
}

const snapshotOf = (options: Parameters<typeof shopState>[0]): DeploymentSnapshot =>
	snapshotFromAlchemyState(shopState(options)).snapshot

const id = (n: number) => DeploymentId.make(`0000000${n}-0000-4000-8000-000000000000`)

type Row = Readonly<{ deployment: V2Deployment; snapshot: DeploymentSnapshot | null }>

const row = (
	n: number,
	fields: Pick<V2Deployment, "stack" | "stage" | "release" | "outcome"> & {
		readonly minutesAgo: number
		readonly services?: ReadonlyArray<string>
	},
	snapshot: DeploymentSnapshot | null,
	nowMs = DEPLOYMENTS_NOW_MS,
): Row => {
	const at = (minutesAgo: number) =>
		DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(nowMs, Num.multiply(minutesAgo, 60_000))))
	return {
		snapshot,
		deployment: {
			object: "deployment",
			id: id(n),
			stack: fields.stack,
			stage: fields.stage,
			environment: "production",
			release: fields.release,
			services:
				fields.services ??
				Arr.flatMap(snapshot?.resources ?? [], (r) => (r.service === undefined ? [] : [r.service])),
			outcome: fields.outcome,
			ci_url: null,
			actor: "octocat",
			has_snapshot: snapshot !== null,
			resource_count: snapshot?.resources.length ?? 0,
			edge_count: snapshot?.edges.length ?? 0,
			started_at: at(Num.sum(fields.minutesAgo, 4)),
			finished_at: at(fields.minutesAgo),
			created_at: at(fields.minutesAgo),
		},
	}
}

/** Newest first, as the API lists them. */
const ROWS: ReadonlyArray<Row> = [
	row(
		4,
		{
			stack: "shop",
			stage: "prd",
			release: "c3f9a1e0b7d2c4e6f8a0b1c2d3e4f5a6b7c8d9e0",
			outcome: "failed",
			minutesAgo: 4,
		},
		snapshotOf({ apiVersion: "v3", withSearch: true, webStatus: "updating" }),
	),
	row(
		3,
		{
			stack: "billing",
			stage: "prd",
			release: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d",
			outcome: "succeeded",
			minutesAgo: 31,
			services: ["billing-worker"],
		},
		null,
	),
	row(
		2,
		{
			stack: "shop",
			stage: "prd",
			release: "b2e8f0d9c6a1b3d5e7f9a0c1e2d3f4a5b6c7d8e9",
			outcome: "succeeded",
			minutesAgo: 95,
		},
		snapshotOf({ apiVersion: "v2", withSearch: true, webStatus: "updated" }),
	),
	row(
		1,
		{
			stack: "shop",
			stage: "prd",
			release: "a1d7e9c8b5f0a2c4e6d8f9b0c1d2e3f4a5b6c7d8",
			outcome: "succeeded",
			minutesAgo: 1440,
		},
		snapshotOf({ apiVersion: "v1", withSearch: false, webStatus: "updated" }),
	),
]

export const deploymentsList: ReadonlyArray<V2Deployment> = Arr.map(ROWS, (r) => r.deployment)

/** One deploy with its diff against the previous snapshot of the same stack and stage. */
export const deploymentDetail = (deploymentId: string): V2DeploymentDetail | undefined => {
	const index = Arr.findFirstIndex(ROWS, (r) => r.deployment.id === deploymentId)
	if (index._tag === "None") return undefined
	const self = ROWS[index.value]
	if (self === undefined) return undefined
	const previous = Arr.findFirst(
		Arr.drop(ROWS, Num.increment(index.value)),
		(r) =>
			r.deployment.stack === self.deployment.stack &&
			r.deployment.stage === self.deployment.stage &&
			r.snapshot !== null,
	)
	const prev = previous._tag === "Some" ? previous.value : null
	return {
		...self.deployment,
		snapshot: self.snapshot,
		previous_id: prev === null ? null : prev.deployment.id,
		diff: self.snapshot === null ? null : diffSnapshots(prev?.snapshot ?? undefined, self.snapshot),
	}
}

/** One shared synthetic stack for the map, service charts and cost attribution labs. */
export const fleetDeployment = (nowMs = DEPLOYMENTS_NOW_MS): V2DeploymentDetail => {
	const { snapshot } = snapshotFromAlchemyState(
		{
			web: worker("web", "example-site", "updated", "fleet-web", [
				{ type: "service", name: "GATEWAY", service: "example-gateway" },
			]),
			gateway: worker("gateway", "example-gateway", "updated", "fleet-gateway", [
				{ type: "service", name: "SEARCH", service: "example-search" },
			]),
			api: {
				resourceType: "GCP.CloudRun.Service",
				fqn: "api",
				status: "updated",
				attr: { serviceName: "fleet-api" },
			},
			worker: {
				resourceType: "AWS.ECS.Service",
				fqn: "worker",
				status: "updated",
				attr: { serviceName: "fleet-worker" },
			},
			search: worker("search", "example-search", "updated", "fleet-search", []),
		},
		new Map([
			["api", "fleet-api"],
			["worker", "fleet-worker"],
		]),
	)
	return {
		...row(
			5,
			{
				stack: "fleet",
				stage: "prd",
				release: "9b2f0d1e47c6a3b90f2d8e15c4a7b6d3e09f1c28",
				minutesAgo: 20,
				outcome: "succeeded",
			},
			snapshot,
			nowMs,
		).deployment,
		previous_id: null,
		snapshot,
		diff: diffSnapshots(undefined, snapshot),
	}
}
