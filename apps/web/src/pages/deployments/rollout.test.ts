import { DeploymentId } from "@maple/primitives"
import { Array as Arr } from "effect"
import { assert, expect, it } from "vitest"
import { deploymentDetail, deploymentsList, fleetDeployment } from "../../lab/deployments-fixture"
import {
	latestSnapshots,
	serviceKey,
	serviceKinds,
	resourceName,
	resourceKind,
} from "../../kit/deployment-resources"
import { layoutMarkerLabels, markerCount } from "../../kit/service-metrics/marker-layout"
import { MAP_RUNTIMES_BUNDLE } from "../../lab/service-map-runtimes-fixture"
import { compareTopology, costOwner, unboundResources } from "../../kit/deployment-topology"
import { recordedMarkers } from "../service-detail/recorded-deploys"
import { rolloutTargets } from "./rollout"

const d = fleetDeployment(Date.UTC(2026, 9, 24, 15))

it("service resource identity", () => {
	// keeps historical service types scoped to the requested environment and time
	const newer = { ...d, services: ["fleet-web"], finished_at: "2026-10-25T10:00:00Z" }
	const staging = { ...d, stage: "test", environment: "staging" }
	const records = [newer, staging, d]
	expect.soft(latestSnapshots(records, Date.UTC(2026, 9, 25), ["production"])).toEqual([d])
	// A service removed by the latest snapshot must not reappear via an older deploy.
	expect.soft(latestSnapshots(records, undefined, ["production"])).toEqual([newer])

	// deduplicates replicas and preserves multiple resource kinds for the same service
	assert.isNotNull(d.snapshot)
	const worker = {
		fqn: "gateway",
		type: "Cloudflare.Worker",
		status: "updated",
		service: "fleet-api",
		ids: { workerName: "gateway-worker" },
	}
	const extra = { ...d, snapshot: { ...d.snapshot, resources: [worker] } }
	const kinds = serviceKinds([d, extra, extra, { ...extra, environment: "staging" }])
	expect(Arr.map(kinds.get(serviceKey("fleet-api", "production")) ?? [], (k) => k.label)).toEqual([
		"Cloud Run service",
		"Cloudflare Worker",
	])
	expect(kinds.get(serviceKey("fleet-api", "staging"))).toEqual([resourceKind("Cloudflare.Worker")])
	expect(kinds.get(serviceKey("fleet-api", null))).toBeUndefined()
	expect(kinds.get(serviceKey("fleet-worker", "production"))?.[0]?.label).toBe("AWS ECS service")
	expect(resourceName(worker)).toBe("gateway-worker")
	expect(resourceName({ ...worker, ids: {} })).toBe("gateway")
	expect(resourceKind("Custom.Engine").label).toBe("Custom.Engine")
})

it("rollout evidence", () => {
	// honors independent builds and suppresses conflicting targets
	assert.isNotNull(d.snapshot)
	const [first] = d.snapshot.resources
	assert.isDefined(first)
	const snapshot = { ...d.snapshot, resources: [{ ...first, release: "other" }] }
	expect(rolloutTargets({ ...d, snapshot })[0]?.release).toBe("other")
	expect(
		rolloutTargets({ ...d, snapshot: { ...snapshot, resources: [...snapshot.resources, first] } })[0]
			?.release,
	).toBe("")

	// groups attempts independently of revisions first seen in traffic
	const at = d.started_at ?? d.finished_at
	const seen = { bucket: at, label: "abc", commits: [{ sha: "abc", count: 7 }] }
	const [marker] = recordedMarkers([{ ...d, release: "abc" }], [seen])
	assert.isDefined(marker)
	expect(marker.commits).toEqual(seen.commits)
	const [same] = layoutMarkerLabels([{ marker, x: 30 }], 0, 600)
	assert.isDefined(same)
	expect(markerCount(same)).toBe(1)
	const [failed] = recordedMarkers([{ ...d, release: null, outcome: "failed" }], [])
	assert.isDefined(failed)
	expect(failed.commits).toEqual([])
	const [merged] = layoutMarkerLabels(
		[
			{ marker: seen, x: 20 },
			{ marker: failed, x: 21 },
		],
		0,
		600,
	)
	expect(merged).toMatchObject({
		label: "fleet/prd · failed",
		attempts: [{ id: d.id, outcome: "failed", release: null }],
		commits: seen.commits,
	})

	// resolves external Workers only for a unique matching deployment
	assert.isNotNull(d.snapshot)
	const worker = {
		type: "Cloudflare.Worker",
		status: "updated",
		service: "api",
		fqn: "api",
		ids: { workerName: "back-api", accountId: "account-b" },
	}
	const target = { ...d, stack: "backend", snapshot: { ...d.snapshot, resources: [worker], edges: [] } }
	const source = {
		...d,
		stack: "frontend",
		snapshot: {
			...d.snapshot,
			resources: [
				{
					...worker,
					fqn: "web",
					service: "web",
					ids: { workerName: "front", accountId: "account-b" },
				},
			],
			edges: [{ from: "web", to: "external:worker/back-api", kind: "service" as const }],
		},
	}
	const call = { sourceService: "web", targetService: "api" }
	const other = {
		...target,
		snapshot: {
			...target.snapshot,
			resources: [{ ...worker, ids: { ...worker.ids, accountId: "account-a" } }],
		},
	}
	const legacy = {
		...source,
		snapshot: {
			...source.snapshot,
			resources: [{ ...worker, fqn: "web", service: "web", ids: { workerName: "front" } }],
		},
	}
	expect(compareTopology([source, other], [call], []).both).toEqual([])
	expect(compareTopology([legacy, target], [call], []).both).toEqual([])
	const confirmed = { ...call, deployment: source, bindings: new Set(["Service binding"]) }
	expect(compareTopology([source, other, target], [call], []).both).toEqual([confirmed])
	expect(compareTopology([source, target], [call], []).both).toEqual([confirmed])
	expect(compareTopology([source, { ...target, environment: "staging" }], [call], []).both).toEqual([])
	expect(compareTopology([source, target, { ...target, stack: "other" }], [call], []).both).toEqual([])

	// Both stacks declare web → api. Only the newest declaration owns the link and its bindings.
	const older = {
		...fleetDeployment(Date.UTC(2026, 9, 23, 15)),
		id: DeploymentId.make("00000006-0000-4000-8000-000000000000"),
		stack: "old-frontend",
		snapshot: {
			...source.snapshot,
			resources: Arr.map(source.snapshot.resources, (r) => ({
				...r,
				ids: { ...r.ids, workerName: "old-front" },
			})),
			edges: Arr.map(source.snapshot.edges, (edge) => ({ ...edge, via: "OLD_API" })),
		},
	}
	expect(compareTopology([older, target], [call], []).both).toEqual([
		{ ...call, deployment: older, bindings: new Set(["OLD_API"]) },
	])
	expect(compareTopology([source, target, older], [call], []).both).toEqual([confirmed])

	// separates direct calls from wiring, avoids guessing shared ownership and surfaces unbound storage
	const { edges, overview } = MAP_RUNTIMES_BUNDLE
	const calls = Arr.map(edges, ({ sourceService, targetService }) => ({ sourceService, targetService }))
	expect(
		compareTopology(
			[d],
			calls,
			Arr.map(overview, (s) => s.serviceName),
		),
	).toEqual({
		both: [
			{
				sourceService: "fleet-web",
				targetService: "fleet-gateway",
				deployment: d,
				bindings: new Set(["GATEWAY"]),
			},
		],
		idle: [
			{
				sourceService: "fleet-gateway",
				targetService: "fleet-search",
				deployment: d,
				bindings: new Set(["SEARCH"]),
			},
		],
		observedOnly: [
			{ sourceService: "fleet-web", targetService: "fleet-api" },
			{ sourceService: "fleet-worker", targetService: "fleet-api" },
		],
		quiet: ["fleet-search"],
	})
	const shop = deploymentDetail(deploymentsList[0]?.id ?? "")
	assert.isDefined(shop)
	expect(costOwner([d], "example-site")).toBe("fleet-web")
	expect(costOwner([shop], "shop-orders")).toBeUndefined()
	expect(costOwner([shop], "shop-images")).toBe("shop-api")
	expect(unboundResources(shop)).toMatchObject([{ fqn: "archive" }])
})
