import { assert, describe, expect, it } from "vitest"

import type { CloudflareZoneRow } from "@maple/web-data/warehouse/cloudflare-infra"
import type { RailwayServiceRow } from "@maple/web-data/warehouse/railway-infra"
import type { PlanetScaleDatabaseStat } from "@maple/web-data/warehouse/service-map"
import type { VercelInfraProject } from "@maple/domain/http"

import { gcpFleet } from "../../infra-integrations/model/gcp/tabs"
import type { ListHostsResponse } from "@maple/domain/http"
import {
	summarizeCloudflare,
	summarizeGcp,
	summarizeHosts,
	summarizePlanetScale,
	summarizePods,
	summarizeRailway,
	summarizeVercel,
} from "./summaries"
import { Number as Num, Array as Arr, Option } from "effect"

type HostRow = ListHostsResponse["data"][number]

const END = "2026-10-04T12:00:00Z"

const host = (hostName: string, cpuPct: number, lastSeen = END): HostRow => ({
	hostName,
	osType: "linux",
	hostArch: "amd64",
	cloudProvider: "aws",
	lastSeen,
	cpuPct,
	memoryPct: 0.2,
	diskPct: 0.1,
	load15: 1,
})

const zone = (zoneName: string, requests: number, errorRate: number): CloudflareZoneRow => ({
	serviceName: `cloudflare/${zoneName}`,
	zoneName,
	requests,
	errors4xx: 0,
	clientErrorRate: 0,
	requests2xx: requests,
	requests3xx: 0,
	cacheableRequests: requests,
	errors5xx: Num.round(requests * errorRate, 0),
	errorRate,
	cacheHits: requests / 2,
	cacheHitRate: 0.5,
	bytes: 0,
	visits: 0,
	ttfbP50Ms: 0,
	ttfbP95Ms: 0,
	ttfbP99Ms: 0,
	originP50Ms: 0,
	originP95Ms: 0,
	originP99Ms: 900,
})

const db = (
	database: string,
	replicaLagMaxSeconds: number,
	storageUsedPercent: number | null,
): PlanetScaleDatabaseStat => ({
	database,
	connectionsAvg: 0,
	connectionsMax: 0,
	cpuMaxPercent: 0,
	memMaxPercent: 0,
	replicaLagMaxSeconds,
	storageUsedPercent,
})

describe("summarizeHosts", () => {
	it("lists saturated hosts busiest first and folds the rest into one line", () => {
		const hosts = Arr.map([0.95, 0.99, 0.91, 0.92, 0.3], (cpu, i) => host(`h${i}`, cpu))
		const { findings, segments } = summarizeHosts(hosts, END)
		expect(Arr.map(findings, (f) => f.title)).toEqual([
			"h1 at 99% CPU",
			"h0 at 95% CPU",
			"h3 at 92% CPU",
			"1 more host at 90% or above",
		])
		expect(Option.getOrUndefined(Arr.findFirst(segments, (s) => s.key === "saturated"))?.count).toBe(4)
	})

	it("reports hosts that stopped reporting as one stale finding", () => {
		const { findings } = summarizeHosts([host("old", 0.1, "2026-10-04T10:00:00Z")], END)
		expect(findings).toEqual([
			expect.objectContaining({ tone: "stale", title: "1 host stopped reporting" }),
		])
	})

	it("a finding names the figures the percents are of, where the host reported them", () => {
		const GIB = 1024 ** 3
		const { findings } = summarizeHosts(
			[
				{
					...host("sized", 0.95),
					cpuCores: 8,
					memoryUsedBytes: 0.2 * 16 * GIB,
					memoryTotalBytes: 16 * GIB,
					diskUsedBytes: 0.1 * 100 * GIB,
					diskTotalBytes: 100 * GIB,
				},
			],
			END,
		)
		expect(findings[0]?.detail).toBe(
			"CPU 95% (7.6 / 8 cores), memory 20% (3.2 GB / 16.0 GB), disk 10% (10.0 GB / 100 GB)",
		)
		// Nothing reported, nothing invented: the detail reads as before.
		expect(summarizeHosts([host("bare", 0.95)], END).findings[0]?.detail).toBe(
			"CPU 95%, memory 20%, disk 10%",
		)
	})
})

describe("summarizeCloudflare", () => {
	it("ignores error rates on zones too quiet to mean anything", () => {
		const { findings } = summarizeCloudflare([
			zone("quiet.dev", 20, 0.5),
			zone("api.acme.dev", 10_000, 0.06),
		])
		expect(Arr.map(findings, (f) => f.title)).toEqual(["api.acme.dev returning 6.0% 5xx"])
		expect(findings[0]?.tone).toBe("crit")
	})
})

describe("summarizeVercel", () => {
	const project = (projectName: string, requests: number, requests5xx: number): VercelInfraProject => ({
		projectId: `prj_${projectName}`,
		projectName,
		serviceName: projectName,
		requests,
		requests4xx: 0,
		requests5xx,
		cacheHits: 0,
		cacheLookups: 0,
		errorLogs: 4,
		lastSeen: END,
		p50DurationMs: null,
		p95DurationMs: null,
		invocations: 0,
		coldStarts: 0,
	})

	it("flags projects returning 5xx, worst first, skipping ones too quiet to mean anything", () => {
		const summary = summarizeVercel([
			project("quiet", 10, 5),
			project("web", 10_000, 150),
			project("api", 2_000, 200),
			project("docs", 5_000, 0),
		])
		expect(Arr.map(summary.findings, (f) => [f.tone, f.title])).toEqual([
			["crit", "api returning 10.0% 5xx"],
			["warn", "web returning 1.5% 5xx"],
		])
		expect(summary.findings[0]?.target).toEqual({ kind: "vercel", projectId: "prj_api" })
		expect(summary.headline).toBe("17K requests, 2.1% 5xx")
	})
})

describe("summarizePlanetScale", () => {
	it("flags lag and storage separately and puts critical findings first", () => {
		const { findings } = summarizePlanetScale([db("ledger", 2, 92), db("users", 0.1, null)])
		expect(Arr.map(findings, (f) => [f.tone, f.title])).toEqual([
			["crit", "ledger storage at 92%"],
			["warn", "ledger replica 2.00s behind primary"],
		])
	})
})

describe("summarizePlanetScale CPU", () => {
	it("flags a CPU spike even when lag and storage are fine", () => {
		const summary = summarizePlanetScale([{ ...db("ledger", 0, 20), cpuMaxPercent: 95 }])
		expect(Arr.map(summary.findings, (f) => [f.tone, f.title])).toEqual([
			["crit", "ledger CPU peaked at 95%"],
		])
		expect(Option.getOrUndefined(Arr.findFirst(summary.segments, (s) => s.key === "ok"))?.count).toBe(0)
	})
})

describe("summarizeRailway", () => {
	const service = (
		serviceName: string,
		cpuMax: number,
		cpuLimit: number,
		memoryLimit: number,
	): RailwayServiceRow => ({
		environmentId: "env",
		serviceId: serviceName,
		serviceName,
		projectName: "p",
		environmentName: "production",
		cpuAvg: cpuMax,
		cpuMax,
		cpuLimit,
		memoryAvg: 1,
		memoryMax: 1,
		memoryLimit,
		replicas: 1,
		lastSeen: END,
	})

	it("counts a service with no limits as unmeasured, not healthy", () => {
		const { segments } = summarizeRailway([service("api", 0.5, 0, 0), service("web", 0.1, 1, 10)])
		expect(segments).toEqual([
			{ key: "ok", count: 1 },
			{ key: "elevated", count: 0 },
			{ key: "saturated", count: 0 },
			{ key: "unbounded", count: 1 },
		])
	})
})

describe("summarizeGcp", () => {
	const point = (keys: ReadonlyArray<string>, metric: string, label: string, total: number) => ({
		keys,
		metric,
		label,
		total,
		samples: 1,
	})
	const api = ["api", "acme-prod", "europe-west1"]
	const db = ["acme-prod:main", "acme-prod", "europe-west1"]
	const fleet = (requests5xx: number, disk: number) =>
		gcpFleet([
			{
				service: "cloudRun",
				failed: false,
				points: [
					point(api, "gcp.cloud_run.requests", "2xx", 1000 - requests5xx),
					point(api, "gcp.cloud_run.requests", "5xx", requests5xx),
				],
			},
			{
				service: "cloudSql",
				failed: false,
				points: [point(db, "gcp.cloud_sql.disk.utilization", "", disk)],
			},
		])

	it("names the services that report while every workload is healthy", () => {
		expect(summarizeGcp(fleet(0, 0.4))).toMatchObject({
			resources: "2 workloads",
			segments: [
				{ key: "ok", count: 2 },
				{ key: "elevated", count: 0 },
				{ key: "saturated", count: 0 },
			],
			headline: "Cloud Run, Cloud SQL",
			headlineTone: "neutral",
			findings: [],
		})
		expect(summarizeGcp([])?.headline).toBe("no metrics in this window")
	})

	it("raises a failing workload and a filling disk, worst first, each opening its page", () => {
		const summary = summarizeGcp(fleet(80, 0.72))
		expect(summary?.segments).toEqual([
			{ key: "ok", count: 0 },
			{ key: "elevated", count: 1 },
			{ key: "saturated", count: 1 },
		])
		expect(summary?.headline).toBe("2 workloads elevated or erroring")
		expect(summary?.headlineTone).toBe("crit")
		expect(summary?.findings).toEqual([
			{
				key: "gcp:cloudRun:api/acme-prod/europe-west1",
				source: "gcp",
				tone: "crit",
				title: "api at 8.0% 5xx rate",
				detail: "Cloud Run / acme-prod / europe-west1",
				target: { kind: "gcp", service: "cloudRun", keys: api },
			},
			{
				key: "gcp:cloudSql:acme-prod:main/acme-prod/europe-west1",
				source: "gcp",
				tone: "warn",
				title: "main at 72% disk",
				detail: "Cloud SQL / acme-prod / europe-west1",
				target: { kind: "gcp", service: "cloudSql", keys: db },
			},
		])
	})

	const unread = (service: "cloudSql" | "pubsub") => ({ service, failed: true, points: [] })
	const unreadFinding = (service: "cloudSql" | "pubsub", title: string) => ({
		key: `gcp:${service}:unread`,
		source: "gcp",
		tone: "warn",
		title: `${title} metrics could not be read`,
		detail: "Reload to try again",
		target: { kind: "gcpService", service },
	})

	it("says which service could not be read instead of counting it as healthy", () => {
		const [cloudRun] = fleet(0, 0.4)
		assert.isDefined(cloudRun)
		expect(summarizeGcp([cloudRun, ...gcpFleet([unread("cloudSql"), unread("pubsub")])])).toEqual({
			resources: "1 workload",
			segments: [
				{ key: "ok", count: 1 },
				{ key: "elevated", count: 0 },
				{ key: "saturated", count: 0 },
			],
			headline: "Cloud SQL, Pub/Sub not read",
			headlineTone: "warn",
			findings: [unreadFinding("cloudSql", "Cloud SQL"), unreadFinding("pubsub", "Pub/Sub")],
		})
	})

	it("keeps the workloads it did read beside the service it could not", () => {
		const [cloudRun] = fleet(80, 0.4)
		assert.isDefined(cloudRun)
		const summary = summarizeGcp([cloudRun, ...gcpFleet([unread("cloudSql")])])
		expect(summary?.headline).toBe("Cloud SQL not read, 1 workload elevated or erroring")
		expect(summary?.headlineTone).toBe("crit")
		expect(Arr.map(summary?.findings ?? [], (finding) => finding.key)).toEqual([
			"gcp:cloudRun:api/acme-prod/europe-west1",
			"gcp:cloudSql:unread",
		])
	})

	it("caps its findings like every source, an unread service before an elevated workload", () => {
		const [cloudRun, cloudSql] = fleet(80, 0.72)
		assert.isDefined(cloudRun)
		assert.isDefined(cloudSql)
		const summary = summarizeGcp([cloudRun, cloudSql, ...gcpFleet([unread("pubsub")])])
		expect(Arr.map(summary?.findings ?? [], (finding) => finding.key)).toEqual([
			"gcp:cloudRun:api/acme-prod/europe-west1",
			"gcp:pubsub:unread",
			"gcp:cloudSql:acme-prod:main/acme-prod/europe-west1",
		])
		const many = gcpFleet([
			{
				service: "cloudRun",
				failed: false,
				points: Arr.flatMap(["a", "b", "c", "d"], (name) => [
					point([name, "acme-prod", "europe-west1"], "gcp.cloud_run.requests", "2xx", 900),
					point([name, "acme-prod", "europe-west1"], "gcp.cloud_run.requests", "5xx", 100),
				]),
			},
		])
		expect(summarizeGcp([...many, ...gcpFleet([unread("pubsub")])])?.findings).toHaveLength(3)
	})

	it("has no summary when no service could be read", () => {
		expect(summarizeGcp(gcpFleet([unread("cloudSql"), unread("pubsub")]))).toBeNull()
	})
})

describe("summarizePods", () => {
	it("says nothing about a fleet with no saturated or unbounded pods", () => {
		const summary = summarizePods({
			livePods: 40,
			endedPods: 3,
			saturatedPods: 0,
			elevatedPods: 2,
			unboundedPods: 0,
		})
		expect(summary.findings).toEqual([])
		expect(summary.headline).toBe("no pod at its limit")
	})
})
