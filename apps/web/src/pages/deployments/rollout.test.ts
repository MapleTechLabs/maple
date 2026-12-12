import { Array as Arr, Option } from "effect"
import { assert, describe, expect, it } from "vitest"
import {
	deploymentDetail,
	deploymentsList,
	DEPLOYMENTS_NOW_MS,
	fleetDeployment,
} from "../../lab/deployments-fixture"
import {
	latestSnapshots,
	serviceKey,
	serviceKinds,
	resourceName,
	resourceKind,
} from "../../kit/deployment-resources"
import { compareTopology, costOwner, unboundResources } from "../../kit/deployment-topology"
import { recordedMarkers, serviceRecords } from "../service-detail/recorded-deploys"
import { rolloutRows, rolloutTargets, rolloutWindow } from "./rollout"

const d = fleetDeployment()
const before = {
	service: "fleet-api",
	spans: 100,
	errors: 0,
	errorTypes: Array.of<string>(),
	versioned: 85,
	matched: 0,
	p95Ms: 50,
	lastRevision: "prev",
}
describe("service resource identity", () => {
	it("keeps historical service types scoped to the requested environment and time", () => {
		const newer = { ...d, services: ["fleet-web"], finished_at: "2026-10-25T10:00:00Z" }
		const staging = { ...d, stage: "test", environment: "staging" }
		const records = [newer, staging, d]
		expect(latestSnapshots(records, Date.UTC(2026, 9, 25), ["production"])).toEqual([d])
		// A service removed by the latest snapshot must not reappear via an older deploy.
		expect(latestSnapshots(records, undefined, ["production"])).toEqual([newer])
	})
	it("deduplicates replicas and preserves multiple resource kinds for the same service", () => {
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
})

describe("rollout evidence", () => {
	it("clips both windows to elapsed time, adjacent retries and overlapping attempts", () => {
		const [failed] = deploymentsList
		assert.isDefined(failed)
		const w = rolloutWindow(failed, deploymentsList, DEPLOYMENTS_NOW_MS)
		expect(w.end - w.finish).toBe(240000)
		const next = { ...failed, id: d.id, started_at: new Date(w.finish + 60000).toISOString() }
		expect(rolloutWindow(failed, [next], DEPLOYMENTS_NOW_MS).end).toBe(w.finish + 60000)
		expect(
			rolloutWindow(failed, [{ ...next, started_at: failed.started_at }], DEPLOYMENTS_NOW_MS).end,
		).toBe(w.finish)
		const prior = { ...next, started_at: null, finished_at: new Date(w.start - 120000).toISOString() }
		expect(rolloutWindow(failed, [prior], DEPLOYMENTS_NOW_MS).end).toBe(w.finish + 120000)
	})
	it("honors independent builds and suppresses conflicting targets", () => {
		assert.isNotNull(d.snapshot)
		const [first] = d.snapshot.resources
		assert.isDefined(first)
		const snapshot = { ...d.snapshot, resources: [{ ...first, release: "other" }] }
		expect(rolloutTargets({ ...d, snapshot })[0]?.release).toBe("other")
		expect(
			rolloutTargets({ ...d, snapshot: { ...snapshot, resources: [...snapshot.resources, first] } })[0]
				?.release,
		).toBe("")
	})
	it("uses only versioned spans for share and all spans for health, guarding against false positives", () => {
		const verify = (after: typeof before, prior = before) =>
			Option.getOrUndefined(
				Arr.findFirst(
					rolloutRows(d, { before: [prior], after: [after] }),
					(r) => r.service === "fleet-api",
				),
			)
		expect(verify({ ...before, matched: 34, p95Ms: 150 })).toMatchObject({
			status: "Mixed",
			share: 0.4,
			health: "Slower",
			newlyServing: true,
		})
		expect(verify({ ...before, matched: 85 }, { ...before, matched: 1 })?.newlyServing).toBe(false)
		const problem = { ...before, errors: 3, errorTypes: ["TimeoutError"] }
		expect(verify(problem)?.newTypes).toEqual(["TimeoutError"])
		expect(verify(problem, { ...before, errorTypes: ["TimeoutError"] })?.newTypes).toEqual([])
		expect(
			verify(problem, { ...before, errorTypes: Arr.map(Arr.range(1, 21), String) })?.newTypes,
		).toEqual([])
		expect(verify({ ...before, versioned: 0 })).toMatchObject({ status: "Unversioned", share: null })
		expect(verify({ ...before, spans: 49, versioned: 49, errors: 20 })).toMatchObject({
			health: "Low volume",
			status: "Other revision",
		})
		expect(verify({ ...before, spans: 0, versioned: 0 })?.status).toBe("No spans")
	})
	it("keeps a failed marker with no traffic and respects environment and time", () => {
		const window = { startTime: "2026-10-24 14:30:00", endTime: "2026-10-24 14:59:00" }
		expect(serviceRecords([d], "fleet-api", window, ["test"])).toHaveLength(0)
		const records = serviceRecords([{ ...d, outcome: "failed" }], "fleet-api", window, ["production"])
		expect(recordedMarkers(records, [])[0]).toMatchObject({
			bucket: d.started_at,
			label: "fleet/prd · failed",
		})
	})
	it("separates direct calls from wiring, avoids guessing shared ownership and surfaces unbound storage", () => {
		const a = { sourceService: "fleet-web", targetService: "fleet-api" }
		const b = { sourceService: "fleet-worker", targetService: "fleet-api" }
		expect(compareTopology([d], [a, b], ["fleet-web", "fleet-api", "fleet-worker"])).toEqual({
			both: [a],
			idle: [{ sourceService: "fleet-api", targetService: "fleet-search" }],
			observedOnly: [b],
			quiet: ["fleet-search"],
		})
		const shop = deploymentDetail(deploymentsList[0]?.id ?? "")
		assert.isDefined(shop)
		expect(costOwner([d], "example-site")).toBe("fleet-web")
		expect(costOwner([shop], "shop-orders")).toBeUndefined()
		expect(costOwner([shop], "shop-images")).toBe("shop-api")
		expect(unboundResources(shop)).toMatchObject([{ fqn: "archive" }])
	})
})
