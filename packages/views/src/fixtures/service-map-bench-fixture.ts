import type { ServiceOverview } from "@maple/query-client"
import { Number as Num, Array as Arr, String as Str } from "effect"

/**
 * Deterministic synthetic topology for the service-map bench. Framework-free.
 *
 * The row types restate the warehouse row types structurally.
 */

type ServicePlatform = "kubernetes" | "cloudflare" | "gcp" | "vercel" | "lambda" | "web" | "unknown"

interface ServiceEdge {
	sourceService: string
	targetService: string
	callCount: number
	estimatedCallCount: number
	errorCount: number
	errorRate: number
	avgDurationMs: number
	maxDurationMs: number
	hasSampling: boolean
	samplingWeight: number
}

interface ServiceDbEdge extends Omit<ServiceEdge, "targetService"> {
	dbSystem: string
	dbNamespace: string
	p95DurationMs: number
}

interface ServiceWorkload {
	serviceName: string
	workloadKind: "deployment"
	workloadName: string
	namespace: string
	clusterName: string
	podCount: number
	avgCpuLimitUtilization: number
	avgMemoryLimitUtilization: number
}

interface CloudflareService {
	serviceName: string
	kind: "worker"
	displayName: string
	requests: number
	throughput: number
	errorRate: number
	latencyP99Ms: number
	cpuP99Ms?: number
}

// Fixed window so callsPerSecond (and thus particle pressure) is driven purely
// by generated callCount, independent of wall-clock.
export const DURATION_SECONDS = 3600
export type BenchRps = "low" | "med" | "high"

export interface BenchParams {
	services: number
	edges: number
	rps: BenchRps
	seed: number
	/** Number of `service.namespace` groups to spread services across (0 = none). */
	groups: number
	/** Low-traffic filter threshold (% of peak edge rate; 0 = off). */
	minTraffic: number
	/** Service to focus (dim non-neighbors); "" = no focus. */
	focus: string
}

export const DEFAULT_BENCH_PARAMS: BenchParams = {
	services: 120,
	edges: 400,
	rps: "high",
	seed: 1,
	groups: 0,
	minTraffic: 0,
	focus: "",
}

// Realistic-ish namespace names; falls back to `team-<n>` past the pool length.
const NAMESPACE_POOL = [
	"payments",
	"checkout",
	"platform",
	"identity",
	"search",
	"growth",
	"billing",
	"notifications",
	"inventory",
	"shipping",
]
const namespaceName = (group: number): string => NAMESPACE_POOL[group] ?? `team-${group}`

function makeRng(seed: number): () => number {
	let a = seed >>> 0
	return () => {
		a |= 0
		a = Num.sum(a, 0x6d2b79f5) | 0
		let t = Math.imul(a ^ (a >>> 15), 1 | a)
		t = Num.sum(t, Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
		return Num.divideUnsafe((t ^ (t >>> 14)) >>> 0, 4294967296)
	}
}

/** A uniformly random element of a non-empty list. */
const pickFrom = <A>(rng: () => number, items: Arr.NonEmptyReadonlyArray<A>): A =>
	items[Math.floor(Num.multiply(rng(), items.length))] ?? Arr.headNonEmpty(items)

const PLATFORMS: Arr.NonEmptyReadonlyArray<ServicePlatform> = [
	"kubernetes",
	"cloudflare",
	"gcp",
	"lambda",
	"web",
	"unknown",
]
const RUNTIMES: Arr.NonEmptyReadonlyArray<string> = ["nodejs", "bun", "deno", "edge-light", "workerd"]
const DB_SYSTEMS: Arr.NonEmptyReadonlyArray<string> = [
	"postgresql",
	"mysql",
	"clickhouse",
	"redis",
	"mongodb",
]

const rpsRange = (rps: BenchRps): [number, number] =>
	rps === "high" ? [50, 500] : rps === "med" ? [5, 50] : [0.5, 5]

export interface BenchGraph {
	edges: ServiceEdge[]
	dbEdges: ServiceDbEdge[]
	overviews: ServiceOverview[]
	workloads: ServiceWorkload[]
	platforms: Map<string, ServicePlatform>
	runtimes: Map<string, string>
}

export function refreshBenchMetrics(graph: BenchGraph, revision: number): BenchGraph {
	const callScale = Num.sum(1, Num.multiply(Num.subtract(Num.remainder(revision, 7), 3), 0.01))
	const latencyScale = Num.sum(1, Num.multiply(Num.subtract(Num.remainder(revision, 5), 2), 0.015))

	return {
		...graph,
		edges: Arr.map(graph.edges, (edge) => ({
			...edge,
			callCount: Num.ReducerMax.combine(1, Num.round(Num.multiply(edge.callCount, callScale), 0)),
			estimatedCallCount: Num.ReducerMax.combine(
				1,
				Num.round(Num.multiply(edge.estimatedCallCount, callScale), 0),
			),
			avgDurationMs: Num.multiply(edge.avgDurationMs, latencyScale),
			maxDurationMs: Num.multiply(edge.maxDurationMs, latencyScale),
		})),
		dbEdges: Arr.map(graph.dbEdges, (edge) => ({
			...edge,
			callCount: Num.ReducerMax.combine(1, Num.round(Num.multiply(edge.callCount, callScale), 0)),
			estimatedCallCount: Num.ReducerMax.combine(
				1,
				Num.round(Num.multiply(edge.estimatedCallCount, callScale), 0),
			),
			avgDurationMs: Num.multiply(edge.avgDurationMs, latencyScale),
			maxDurationMs: Num.multiply(edge.maxDurationMs, latencyScale),
		})),
		overviews: Arr.map(graph.overviews, (overview) => ({
			...overview,
			throughput: Num.multiply(overview.throughput, callScale),
			tracedThroughput: Num.multiply(overview.tracedThroughput, callScale),
			p50LatencyMs: Num.multiply(overview.p50LatencyMs, latencyScale),
			p95LatencyMs: Num.multiply(overview.p95LatencyMs, latencyScale),
			p99LatencyMs: Num.multiply(overview.p99LatencyMs, latencyScale),
		})),
	}
}

export function generateBenchGraph(params: BenchParams): BenchGraph {
	const rng = makeRng(params.seed)
	const serviceCount = Num.ReducerMax.combine(2, params.services)
	const names = Array.from({ length: serviceCount }, (_, i) => `svc-${Str.padStart(3, "0")(String(i))}`)

	const platforms = new Map<string, ServicePlatform>()
	const runtimes = new Map<string, string>()
	for (const name of names) {
		const platform = pickFrom(rng, PLATFORMS)
		platforms.set(name, platform)
		if (rng() > 0.4) runtimes.set(name, pickFrom(rng, RUNTIMES))
	}

	const [rpsLo, rpsHi] = rpsRange(params.rps)
	const callsFor = () =>
		Num.round(
			Num.multiply(Num.sum(rpsLo, Num.multiply(rng(), Num.subtract(rpsHi, rpsLo))), DURATION_SECONDS),
			0,
		)

	// Edge set: a spanning backbone (every node reachable) plus extra random
	// forward edges up to the requested count. Source index < target index keeps
	// the graph mostly-acyclic so the layered layout stays meaningful.
	const seen = new Set<string>()
	const edges: ServiceEdge[] = []
	const addEdge = (sIdx: number, tIdx: number) => {
		if (sIdx === tIdx) return
		const source = Arr.getUnsafe(names, sIdx)
		const target = Arr.getUnsafe(names, tIdx)
		const key = `${source}->${target}`
		if (seen.has(key)) return
		seen.add(key)
		const callCount = callsFor()
		const errorRate = rng() < 0.15 ? Num.multiply(rng(), 0.12) : Num.multiply(rng(), 0.005)
		edges.push({
			sourceService: source,
			targetService: target,
			callCount,
			estimatedCallCount: Num.round(Num.multiply(callCount, rng() < 0.3 ? Num.sum(1.5, rng()) : 1), 0),
			errorCount: Num.round(Num.multiply(callCount, errorRate), 0),
			errorRate,
			avgDurationMs: Num.sum(2, Num.multiply(rng(), 80)),
			maxDurationMs: Num.sum(20, Num.multiply(rng(), 400)),
			hasSampling: rng() < 0.3,
			samplingWeight: Num.sum(1, Math.floor(Num.multiply(rng(), 9))),
		})
	}
	for (let i = 1; i < serviceCount; i = Num.increment(i)) addEdge(Math.floor(Num.multiply(rng(), i)), i)
	let guard = 0
	while (edges.length < params.edges && guard < Num.multiply(params.edges, 20)) {
		guard = Num.increment(guard)
		const s = Math.floor(Num.multiply(rng(), serviceCount))
		const t = Math.floor(Num.multiply(rng(), serviceCount))
		addEdge(Num.ReducerMin.combine(s, t), Num.ReducerMax.combine(s, t))
	}

	// DB edges: connect ~15% of services to a random database system.
	const dbEdges: ServiceDbEdge[] = []
	for (const name of names) {
		if (rng() > 0.15) continue
		const callCount = callsFor()
		const errorRate = Num.multiply(rng(), 0.02)
		dbEdges.push({
			sourceService: name,
			dbSystem: pickFrom(rng, DB_SYSTEMS),
			dbNamespace: `bench_db_${Math.floor(Num.multiply(rng(), 3))}`,
			callCount,
			estimatedCallCount: callCount,
			errorCount: Num.round(Num.multiply(callCount, errorRate), 0),
			errorRate,
			avgDurationMs: Num.sum(1, Num.multiply(rng(), 40)),
			maxDurationMs: Num.sum(10, Num.multiply(rng(), 200)),
			p95DurationMs: Num.sum(8, Num.multiply(rng(), 120)),
			hasSampling: false,
			samplingWeight: 1,
		})
	}

	// Assign a `service.namespace` per service. Deterministic and rng-free so the
	// generated topology is identical regardless of `groups` (only namespaces
	// change) — and `groups=0` reproduces the original namespace-less graph exactly.
	// ~1 in 7 services is left ungrouped to exercise the unboxed region.
	const groupCount = Num.ReducerMax.combine(0, Math.floor(params.groups))
	const namespaceFor = (i: number): string =>
		groupCount <= 0 || Num.remainder(i, 7) === 6 ? "" : namespaceName(Num.remainder(i, groupCount))

	const overviews: ServiceOverview[] = Arr.map(names, (name, i) => {
		const errorRate = rng() < 0.15 ? Num.multiply(rng(), 0.1) : Num.multiply(rng(), 0.004)
		const throughput = Num.sum(rpsLo, Num.multiply(rng(), Num.subtract(rpsHi, rpsLo)))
		const hasSampling = rng() < 0.3
		const samplingWeight = hasSampling ? Num.sum(1, Math.floor(Num.multiply(rng(), 9))) : 1
		return {
			serviceName: name,
			serviceNamespace: namespaceFor(i),
			environment: "prod",
			commits: [],
			p50LatencyMs: Num.sum(2, Num.multiply(rng(), 50)),
			p95LatencyMs: Num.sum(20, Num.multiply(rng(), 300)),
			p99LatencyMs: Num.sum(40, Num.multiply(rng(), 600)),
			errorRate,
			throughput: Num.multiply(throughput, samplingWeight),
			tracedThroughput: throughput,
			hasSampling,
			samplingWeight,
			spanCount: Num.round(Num.multiply(throughput, 3600), 0),
		}
	})

	const workloads: ServiceWorkload[] = []
	for (const name of names) {
		if (platforms.get(name) !== "kubernetes") continue
		const count = Num.sum(1, Math.floor(Num.multiply(rng(), 3)))
		for (let w = 0; w < count; w = Num.increment(w)) {
			workloads.push({
				serviceName: name,
				workloadKind: "deployment",
				workloadName: `${name}-${w}`,
				namespace: "default",
				clusterName: "bench",
				podCount: Num.sum(1, Math.floor(Num.multiply(rng(), 12))),
				avgCpuLimitUtilization: rng(),
				avgMemoryLimitUtilization: rng(),
			})
		}
	}

	return { edges, dbEdges, overviews, workloads, platforms, runtimes }
}

// Exercises the instrumented-Worker overlay: svc-000 gets CF edge analytics
// attached; the unmatched script must NOT create a node.
export const BENCH_CLOUDFLARE_SERVICES: CloudflareService[] = [
	{
		serviceName: "cloudflare-worker/svc-000",
		kind: "worker",
		displayName: "svc-000",
		requests: 120_000,
		throughput: Num.divideUnsafe(120_000, DURATION_SECONDS),
		errorRate: 0.004,
		latencyP99Ms: 38,
		cpuP99Ms: 9,
	},
	{
		serviceName: "cloudflare-worker/unmatched-script",
		kind: "worker",
		displayName: "unmatched-script",
		requests: 5_000,
		throughput: Num.divideUnsafe(5_000, DURATION_SECONDS),
		errorRate: 0.2,
		latencyP99Ms: 55,
		cpuP99Ms: 12,
	},
]
