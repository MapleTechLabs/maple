import { DateTime, Array as Arr, Option } from "effect"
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
import { layoutMarkerLabels, markerCount } from "../../kit/service-metrics/marker-layout"
import { MAP_RUNTIMES_BUNDLE } from "../../lab/service-map-runtimes-fixture"
import { compareTopology, costOwner, unboundResources } from "../../kit/deployment-topology"
import { recordedMarkers, serviceRecords } from "../service-detail/recorded-deploys"
import { rolloutRows, rolloutTargets, rolloutWindow } from "./rollout"

const d = fleetDeployment(Date.UTC(2026, 9, 24, 15))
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
	it("keeps an empty graph as the latest state but ignores a release-only record", () => {
		const empty = {
			...d,
			resource_count: 0,
			edge_count: 0,
			services: [],
			has_snapshot: true,
			finished_at: "2026-10-25T10:00:00Z",
		}
		const releaseOnly = { ...empty, has_snapshot: false, finished_at: "2026-10-25T10:05:00Z" }
		expect(latestSnapshots([d, empty, releaseOnly])).toEqual([empty])
		expect(latestSnapshots([d, releaseOnly])).toEqual([d])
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
	it("anchors the comparison to the fleet deploy start and finish and caps it at fifteen minutes", () => {
		// Use a different clock from the October overview so a fixed fixture date fails.
		const now = Date.UTC(2026, 11, 12, 15)
		const attempt = fleetDeployment(now)
		expect(rolloutWindow(attempt, [attempt], now)).toEqual({
			start: Date.UTC(2026, 11, 12, 14, 36),
			finish: Date.UTC(2026, 11, 12, 14, 40),
			end: Date.UTC(2026, 11, 12, 14, 55),
		})
	})
	it("clips both windows to elapsed time, adjacent retries and overlapping attempts", () => {
		const [failed] = deploymentsList
		assert.isDefined(failed)
		const w = rolloutWindow(failed, deploymentsList, DEPLOYMENTS_NOW_MS)
		expect(w.end - w.finish).toBe(240000)
		const next = {
			...failed,
			id: d.id,
			started_at: DateTime.formatIso(DateTime.makeUnsafe(w.finish + 60000)),
		}
		expect(rolloutWindow(failed, [next], DEPLOYMENTS_NOW_MS).end).toBe(w.finish + 60000)
		expect(
			rolloutWindow(failed, [{ ...next, started_at: failed.started_at }], DEPLOYMENTS_NOW_MS).end,
		).toBe(w.finish)
		const prior = {
			...next,
			started_at: null,
			finished_at: DateTime.formatIso(DateTime.makeUnsafe(w.start - 120000)),
		}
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
	it("groups attempts independently of revisions first seen in traffic", () => {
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
	})
	it("counts a revision shared by two stages and traffic once without hiding either attempt", () => {
		const [other] = deploymentsList
		assert.isDefined(other)
		const bucket = d.started_at ?? d.finished_at
		const attempts = [
			{ ...d, release: "abc" },
			{ ...d, id: other.id, stage: "staging", release: "abc" },
		]
		const [marker] = recordedMarkers(attempts, [
			{ bucket, label: "abc", commits: [{ sha: "abc", count: 7 }] },
		])
		assert.isDefined(marker)
		const [group] = layoutMarkerLabels([{ marker, x: 30 }], 0, 600)
		assert.isDefined(group)
		expect(markerCount(group)).toBe(1)
		expect(Arr.map(group.attempts, (a) => a.stage)).toEqual(["prd", "staging"])
		expect(
			markerCount({ ...group, attempts: Arr.map(group.attempts, (a) => ({ ...a, release: null })) }),
		).toBe(3)
	})
	it("resolves external Workers only for a unique matching deployment", () => {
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
		expect(compareTopology([source, other, target], [call], []).both).toEqual([call])
		expect(compareTopology([source, target], [call], []).both).toEqual([call])
		expect(compareTopology([source, { ...target, environment: "staging" }], [call], []).both).toEqual([])
		expect(compareTopology([source, target, { ...target, stack: "other" }], [call], []).both).toEqual([])
	})
	it("separates direct calls from wiring, avoids guessing shared ownership and surfaces unbound storage", () => {
		const { edges, overview } = MAP_RUNTIMES_BUNDLE
		const calls = Arr.map(edges, ({ sourceService, targetService }) => ({ sourceService, targetService }))
		expect(
			compareTopology(
				[d],
				calls,
				Arr.map(overview, (s) => s.serviceName),
			),
		).toEqual({
			both: [{ sourceService: "fleet-web", targetService: "fleet-gateway" }],
			idle: [{ sourceService: "fleet-gateway", targetService: "fleet-search" }],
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
})
