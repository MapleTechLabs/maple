import type { ListHostsResponse } from "@maple/domain/http"
import { RailwayEnvironmentStatus } from "@maple/domain/http"
import type { CloudflareZoneRow } from "@maple/web-data/warehouse/cloudflare-infra"
import type { RailwayServiceRow } from "@maple/web-data/warehouse/railway-infra"
import type { PlanetScaleDatabaseStat } from "@maple/web-data/warehouse/service-map"
import {
	summarizeCloudflare,
	summarizeContainers,
	summarizeHosts,
	summarizePlanetScale,
	summarizePods,
	summarizeRailway,
	summarizeVercel,
} from "../pages/infra/overview/summaries"
import type { SourceId, SourceSummary } from "../pages/infra/overview/sources"
import { VERCEL_PROJECTS } from "./vercel-infra-fixtures"
import { Number as Num, DateTime, String as Str } from "effect"

/**
 * `/lab/infra`'s rows: a host fleet, Railway services in two environments, Cloudflare zones,
 * PlanetScale databases and Vercel projects, all relative to `nowMs`.
 */
type HostRow = ListHostsResponse["data"][number]

const GIB = 1024 ** 3

export interface InfraLabFixture {
	readonly end: string
	readonly hosts: ReadonlyArray<HostRow>
	readonly railway: ReadonlyArray<RailwayServiceRow>
	readonly railwayEnvironments: ReadonlyArray<RailwayEnvironmentStatus>
	readonly summaries: ReadonlyArray<readonly [SourceId, SourceSummary]>
}

function railwayRows(ago: (ms: number) => string): ReadonlyArray<RailwayServiceRow> {
	const railway = (
		serviceName: string,
		cpuMax: number,
		cpuLimit: number,
		memoryMaxGb: number,
		memoryLimitGb: number,
		replicas: number,
	): RailwayServiceRow => ({
		environmentId: "env-prod",
		serviceId: `svc-${serviceName}`,
		serviceName,
		projectName: "storefront",
		environmentName: "production",
		cpuAvg: Num.multiply(cpuMax, 0.7),
		cpuMax,
		cpuLimit,
		memoryAvg: Num.multiply(Num.multiply(memoryMaxGb, 0.8), 1e9),
		memoryMax: Num.multiply(memoryMaxGb, 1e9),
		memoryLimit: Num.multiply(memoryLimitGb, 1e9),
		replicas,
		lastSeen: ago(60_000),
	})
	return [
		railway("api", 1.86, 2, 2.4, 4, 3),
		railway("worker", 1.52, 4, 4.2, 8, 2),
		railway("web", 0.21, 1, 0.33, 1, 4),
		railway("postgres", 0.24, 2, 1.8, 4, 1),
		railway("nightly-export", 0.04, 0, 0.1, 0, 1),
		{
			...railway("preview-api", 0.12, 2, 0.6, 4, 1),
			environmentId: "env-staging",
			environmentName: "staging",
		},
	]
}

const railwayEnvironment = (
	nowMs: number,
	environmentId: string,
	environmentName: string,
	lastError: string | null,
) =>
	new RailwayEnvironmentStatus({
		projectId: "proj-storefront",
		projectName: "storefront",
		environmentId,
		environmentName,
		serviceCount: 1,
		enabled: true,
		lastSyncedAt: Num.subtract(nowMs, Num.multiply(2, 60_000)),
		lastError,
	})

function cloudflareZones(): ReadonlyArray<CloudflareZoneRow> {
	const zone = (
		zoneName: string,
		requests: number,
		errorRate: number,
		originP99Ms: number,
	): CloudflareZoneRow => ({
		serviceName: `cloudflare/${zoneName}`,
		zoneName,
		requests,
		errors4xx: 0,
		clientErrorRate: 0,
		requests2xx: requests,
		requests3xx: 0,
		cacheableRequests: requests,
		errors5xx: Num.round(Num.multiply(requests, errorRate), 0),
		errorRate,
		cacheHits: Num.multiply(requests, 0.91),
		cacheHitRate: 0.91,
		bytes: 0,
		visits: 0,
		ttfbP50Ms: 0,
		ttfbP95Ms: 0,
		ttfbP99Ms: 0,
		originP50Ms: 0,
		originP95Ms: 0,
		originP99Ms,
	})
	return [
		zone("api.acme.dev", 21_400_000, 0.042, 2400),
		zone("acme.dev", 18_900_000, 0.001, 310),
		zone("docs.acme.dev", 7_900_000, 0, 120),
	]
}

function planetScaleDatabases(): ReadonlyArray<PlanetScaleDatabaseStat> {
	const db = (
		database: string,
		replicaLagMaxSeconds: number,
		storageUsedPercent: number,
	): PlanetScaleDatabaseStat => ({
		database,
		connectionsAvg: 40,
		connectionsMax: 80,
		cpuMaxPercent: 30,
		memMaxPercent: 40,
		replicaLagMaxSeconds,
		storageUsedPercent,
	})
	return [db("ledger", 41, 81), db("users", 0.2, 34), db("events", 0.4, 52)]
}

export function buildInfraLabFixture(nowMs: number): InfraLabFixture {
	const ago = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(Num.subtract(nowMs, ms)))
	const end = ago(0)
	const host = (
		hostName: string,
		cpuPct: number,
		memoryPct: number,
		diskPct: number,
		seenMs = 4_000,
		/** Cores, total memory and root disk the host reported; all 0 for a host that sent none. */
		capacity: Readonly<{ cores: number; memoryBytes: number; diskBytes: number }> = {
			cores: 8,
			memoryBytes: Num.multiply(16, GIB),
			diskBytes: Num.multiply(100, GIB),
		},
	): HostRow => ({
		hostName,
		osType: "linux",
		hostArch: Str.startsWith("db")(hostName) ? "arm64" : "amd64",
		cloudProvider: "aws",
		lastSeen: ago(seenMs),
		cpuPct,
		memoryPct,
		diskPct,
		load15: Num.multiply(cpuPct, 8),
		cpuCores: capacity.cores,
		memoryUsedBytes: Num.round(Num.multiply(memoryPct, capacity.memoryBytes), 0),
		memoryTotalBytes: capacity.memoryBytes,
		diskUsedBytes: Num.round(Num.multiply(diskPct, capacity.diskBytes), 0),
		diskTotalBytes: capacity.diskBytes,
	})
	const hosts: ReadonlyArray<HostRow> = [
		host("worker-eu-07", 0.94, 0.62, 0.41),
		host("api-eu-02", 0.81, 0.74, 0.33),
		host("ingest-eu-01", 0.66, 0.58, 0.29),
		host("db-proxy-eu-01", 0.47, 0.58, 0.19, 4_000, {
			cores: 4,
			memoryBytes: Num.multiply(8, GIB),
			diskBytes: Num.multiply(50, GIB),
		}),
		{ ...host("edge-eu-03", 0.22, 0.31, 0.12), cloudProvider: "gcp" },
		{ ...host("win-agent-01", 0.19, 0.28, 0.12), osType: "windows", cloudProvider: "azure" },
		// An older agent: percentages only, so the row shows no figures.
		host("scheduler-eu-01", 0.11, 0.24, 0.31, 4_000, { cores: 0, memoryBytes: 0, diskBytes: 0 }),
		{
			...host(
				"build-runner-03",
				0.05,
				0.12,
				0.44,
				Num.multiply(Num.multiply(Num.multiply(2, 60), 60), 1000),
			),
			osType: "darwin",
			hostArch: "arm64",
		},
	]
	const railway = railwayRows(ago)
	const zones = cloudflareZones()
	const databases = planetScaleDatabases()
	return {
		end,
		hosts,
		railway,
		railwayEnvironments: [
			railwayEnvironment(nowMs, "env-prod", "production", null),
			railwayEnvironment(nowMs, "env-staging", "staging", "Railway answered 429 Too Many Requests"),
		],
		summaries: [
			["hosts", summarizeHosts(hosts, end)],
			[
				"containers",
				summarizeContainers({
					totalContainers: 41,
					saturatedContainers: 1,
					elevatedContainers: 4,
					staleContainers: 0,
				}),
			],
			[
				"kubernetes",
				summarizePods({
					livePods: 562,
					endedPods: 12,
					saturatedPods: 9,
					elevatedPods: 18,
					unboundedPods: 0,
				}),
			],
			["cloudflare", summarizeCloudflare(zones)],
			["railway", summarizeRailway(railway)],
			["vercel", summarizeVercel(VERCEL_PROJECTS)],
			["planetscale", summarizePlanetScale(databases)],
		],
	}
}
