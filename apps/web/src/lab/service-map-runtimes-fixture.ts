import {
	classifyServiceIdentity,
	EMPTY_SERVICE_IDENTITY_SIGNALS,
	type ServiceIdentitySignals,
} from "@maple/domain/service-identity"
import { ServiceName } from "@maple/domain"
import { Number as Num, Schema } from "effect"
import type { MapBundle } from "../pages/service-map/data"

// `/lab/service-map-runtimes`: the fleet topology over one hour. `fleet-web` and `fleet-worker`
// call `fleet-api` (Google Cloud Run), which reads Postgres. The web Worker also calls a gateway.

const DURATION_SECONDS = 3600
const name = Schema.decodeSync(ServiceName)

const edgeStats = (callCount: number, errorCount: number, avgDurationMs: number, maxDurationMs: number) => ({
	callCount,
	estimatedCallCount: callCount,
	errorCount,
	errorRate: Num.divideUnsafe(errorCount, callCount),
	avgDurationMs,
	maxDurationMs,
	hasSampling: false,
	samplingWeight: 1,
})

const overview = (serviceName: string, spanCount: number, errorRate: number, p50: number) => ({
	serviceName,
	serviceNamespace: "fleet",
	environment: "production",
	commits: [],
	p50LatencyMs: p50,
	p95LatencyMs: Num.multiply(p50, 3.2),
	p99LatencyMs: Num.multiply(p50, 6.5),
	errorRate,
	throughput: Num.divideUnsafe(spanCount, DURATION_SECONDS),
	tracedThroughput: Num.divideUnsafe(spanCount, DURATION_SECONDS),
	hasSampling: false,
	samplingWeight: 1,
	spanCount,
})

const platform = (
	serviceName: string,
	row: Readonly<{
		platform: MapBundle["platforms"][number]["platform"]
		cloudPlatform: string
		cloudProvider: string
		faasName: string
		runtime: string
		identity: Partial<ServiceIdentitySignals>
	}>,
) => ({
	serviceName: name(serviceName),
	platform: row.platform,
	k8sCluster: "",
	cloudPlatform: row.cloudPlatform,
	cloudProvider: row.cloudProvider,
	faasName: row.faasName,
	mapleSdkType: "",
	runtime: row.runtime,
	identity: classifyServiceIdentity({ ...EMPTY_SERVICE_IDENTITY_SIGNALS, ...row.identity }),
})

export const MAP_RUNTIMES_BUNDLE: MapBundle = {
	edges: [
		{ sourceService: "fleet-web", targetService: "fleet-gateway", ...edgeStats(22_400, 18, 8.7, 120) },
		{ sourceService: "fleet-web", targetService: "fleet-api", ...edgeStats(98_200, 140, 21.4, 920) },
		{ sourceService: "fleet-worker", targetService: "fleet-api", ...edgeStats(44_100, 52, 28.9, 1_310) },
	],
	dbEdges: [
		{
			sourceService: "fleet-api",
			dbSystem: "postgresql",
			dbNamespace: "fleet",
			p95DurationMs: 12.6,
			...edgeStats(186_400, 64, 3.8, 840),
		},
	],
	dbEdgesTimedOut: false,
	overview: [
		overview("fleet-web", 128_400, 0.0011, 42),
		overview("fleet-gateway", 22_400, 0.0008, 7),
		overview("fleet-api", 151_480, 0.0023, 18),
		overview("fleet-worker", 61_900, 0.0009, 35),
	],
	platforms: [
		platform("fleet-api", {
			platform: "gcp",
			cloudPlatform: "gcp_cloud_run",
			cloudProvider: "gcp",
			faasName: "fleet-api",
			runtime: "go",
			identity: {
				scopeNames: ["go.opentelemetry.io/contrib/instrumentation/github.com/gin-gonic/gin/otelgin"],
				serverSpans: 98_000,
				classifiedSpans: 151_480,
			},
		}),
		platform("fleet-worker", {
			platform: "unknown",
			cloudPlatform: "aws_ecs",
			cloudProvider: "aws",
			faasName: "",
			runtime: "go",
			identity: { consumerSpans: 42_000, classifiedSpans: 61_900 },
		}),
		platform("fleet-gateway", {
			platform: "cloudflare",
			cloudPlatform: "cloudflare_workers",
			cloudProvider: "cloudflare",
			faasName: "example-gateway",
			runtime: "javascript",
			identity: { serverSpans: 22_400, classifiedSpans: 22_400 },
		}),
		platform("fleet-web", {
			platform: "cloudflare",
			cloudPlatform: "cloudflare_workers",
			cloudProvider: "cloudflare",
			faasName: "example-site",
			runtime: "javascript",
			identity: { scopeNames: ["next.js"], serverSpans: 30_000, classifiedSpans: 128_400 },
		}),
	],
	/** No Kubernetes: the bundle's workload rows are empty. */
	workloads: [],
	runtimes: [
		{
			serviceName: Schema.decodeSync(ServiceName)("fleet-api"),
			kind: "cloudRun",
			account: "fleet-prod",
			region: "europe-west1",
			cluster: "",
			railwayServiceId: "",
			railwayEnvironmentId: "",
			railwayEnvironmentName: "",
			vercelProjectId: "",
		},
		{
			serviceName: Schema.decodeSync(ServiceName)("fleet-worker"),
			kind: "ecs",
			account: "fleet-prod",
			region: "eu-west-1",
			cluster: "fleet",
			railwayServiceId: "",
			railwayEnvironmentId: "",
			railwayEnvironmentName: "",
			vercelProjectId: "",
		},
	],
}

export const MAP_RUNTIMES_ENVIRONMENTS: ReadonlyArray<string> = ["production", "staging"]
