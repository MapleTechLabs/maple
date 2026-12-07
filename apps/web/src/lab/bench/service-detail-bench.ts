// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "effect/ui/html"
import { parseBucketMs } from "@maple/ui/lib/format"
import { Array as Arr, Record as Rec, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import type { FixedMetricRow } from "@maple/views/charts/chart-spec"
import { CHART_TOKENS, ServiceMetricsGrid } from "../../native/kit/ServiceMetricsGrid"
import { commitMarkers } from "../../native/model/kit/service-metrics/markers"
import type { CommitData, Release } from "../../native/model/kit/service-metrics/points"
import { BenchMessage, type BenchModel, type BenchState, defineChartBench } from "./chart-bench"

// `/lab/bench/service-detail`, `/lab/bench/service-detail-markers` and
// `/lab/bench/overview`: the service-detail chart grid over synthetic rows. A drag zooms the rows.

const BUCKET_COUNT = 145
const BUCKET_MS = 5 * 60 * 1000
const END_TIME_MS = Date.UTC(2026, 6, 17, 18, 30)

const bucketAt = (index: number) =>
	new Date(END_TIME_MS - (BUCKET_COUNT - 1 - index) * BUCKET_MS).toISOString()

export const SERVICE_DETAIL_POINTS: ReadonlyArray<FixedMetricRow> = Arr.makeBy(BUCKET_COUNT, (index) => {
	const phase = (index / (BUCKET_COUNT - 1)) * Math.PI * 6
	const traffic = 1_250 + Math.sin(phase) * 410 + Math.cos(phase * 0.37) * 190
	const errorRate = 0.18 + Math.max(0, Math.sin(phase * 0.73)) * 0.42
	const p50LatencyMs = 320 + Math.sin(phase * 0.63) * 85
	return {
		bucket: bucketAt(index),
		p50LatencyMs,
		p95LatencyMs: p50LatencyMs * 1.8,
		p99LatencyMs: p50LatencyMs * 2.75,
		throughput: traffic * (BUCKET_MS / 1000),
		tracedThroughput: traffic * 0.14 * (BUCKET_MS / 1000),
		hasSampling: true,
		errorRate,
		apdexScore: Math.max(0.72, 0.97 - errorRate * 0.12 - Math.sin(phase * 0.41) * 0.025),
	}
})

const rowsIn = (zoom: BenchModel["zoom"]): ReadonlyArray<FixedMetricRow> =>
	zoom === null
		? SERVICE_DETAIL_POINTS
		: Arr.filter(SERVICE_DETAIL_POINTS, (row) => {
				const at = parseBucketMs(row.bucket)
				return at !== null && at >= zoom.startMs && at <= zoom.endMs
			})

const sha = (seed: string) => Str.repeat(40 / seed.length)(seed)

/** Synthetic deploys: one already running, a lone deploy, a group of three and a late one. */
const DEPLOYS: ReadonlyArray<Readonly<{ at: number; sha: string; message: string; author: string }>> = [
	{ at: 0, sha: sha("a0"), message: "chore: baseline", author: "baseline" },
	{ at: 38, sha: sha("b1"), message: "feat(security): audit every token exchange", author: "dana" },
	{
		at: 82,
		sha: sha("c2"),
		message: "fix(ingest): keep three request costs bounded per request",
		author: "lee",
	},
	{ at: 82, sha: sha("d3"), message: "perf(query): cache the service map rollup", author: "kai" },
	{ at: 82, sha: sha("e4"), message: "refactor(api): one error shape for every route", author: "sam" },
	{ at: 118, sha: sha("f5"), message: "feat(web): keyboard row navigation on lists", author: "dana" },
]

const RELEASES: ReadonlyArray<Release> = Arr.flatMap(DEPLOYS, (deploy) =>
	Arr.makeBy(BUCKET_COUNT - deploy.at, (offset) => ({
		bucket: bucketAt(deploy.at + offset),
		commitSha: deploy.sha,
		count: 100,
		errorCount: 0,
	})),
)

const COMMITS: Readonly<Record<string, CommitData>> = Rec.fromEntries(
	Arr.map(DEPLOYS, (deploy, index) => [
		deploy.sha,
		AsyncData.Success({
			data: {
				sha: deploy.sha,
				message: deploy.message,
				authorName: null,
				authorLogin: deploy.author,
				authorAvatarUrl: null,
				committedAt: END_TIME_MS - (BUCKET_COUNT - deploy.at) * BUCKET_MS - index * 60_000,
				repoFullName: "acme/fleet",
				htmlUrl: "https://github.com/acme/fleet",
			},
		}),
	]),
)

const body = (h: Html.H<BenchMessage>, state: BenchState, withMarkers: boolean) => {
	const rows = rowsIn(state.model.zoom)
	const markers = withMarkers
		? commitMarkers(
				RELEASES,
				Arr.map(rows, (row) => String(row.bucket)),
				COMMITS,
			)
		: []
	const { nowMs, timeZone } = state.props
	const theme = state.model.theme
	return ServiceMetricsGrid(
		h,
		{
			charts: state.model.charts,
			rows,
			markers,
			markerCard: { commits: COMMITS, clock: { nowMs, timeZone } },
			onChart: (chartId, message) => BenchMessage.GotChart({ chartId, message }),
			onLinkedCursor: (message) => BenchMessage.GotLinkedCursor({ message }),
		},
		{
			isLoading: !state.isReady,
			isWaiting: false,
			context: theme === null ? null : { theme, timeZone, nowMs },
		},
		timeZone,
	)
}

/** The bench page: the service-detail metrics grid under a padded full-height frame. */
export const serviceDetailBench = (title: string, withMarkers = false) =>
	defineChartBench(title, {
		testId: "service-detail-chart-bench",
		tokens: CHART_TOKENS,
		body: (h, state) => body(h, state, withMarkers),
	})
