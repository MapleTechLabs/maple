// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { baselineDifference } from "@maple/views/parity/baseline"
import * as Chart from "@maple/views/charts/chart"
import { effectUiHtml } from "@maple/views/parity/render"

import { Array as Arr, String as Str, pipe } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { describe, expect, it } from "vitest"
import { buildCommitMarkers, type MarkerCommit } from "../../page/kit/service-metrics/marker-layout"
import { markerLayout } from "../../page/kit/service-metrics/markers"
import type { CommitData } from "../../page/kit/service-metrics/points"
import { downMonitor, httpMonitor, pausedMonitor, recentChecks } from "../../page/kit/uptime/test-monitors"
import { SeverityBadge } from "./IssueSeverity"
import { CodeBlock } from "./CodeBlock"
import { DataTableEmpty } from "./DataTableEmpty"
import { UnderlineTabNav } from "./LinkTabStrip"
import { MoreChipsButton } from "./MoreChipsButton"
import { SheetDetailHeader } from "./SheetDetailHeader"
import { StatRailLoading } from "./StatRail"
import { MarkerCardBody, MarkersOverlay, ServiceMetricsGrid } from "./ServiceMetricsGrid"
import { RecentChecksStrip, UptimePanelBody, UptimeStatusChip } from "./UptimeParts"

const baselineSeen = new Map<string, number>()
/** The next baseline of this test: its Foldkit original's HTML, stored before that view was deleted. */
const baselinePath = () => {
	const name = pipe(
		expect.getState().currentTestName ?? "",
		Str.toLowerCase,
		Str.replace(/[^a-z0-9]+/g, "-"),
		Str.replace(/^-|-$/g, ""),
	)
	const index = baselineSeen.get(name) ?? 0
	baselineSeen.set(name, index + 1)
	return `__parity__/service-detail-kit-${name}-${index}.html`
}
const expectHeld = async (view: Parameters<typeof effectUiHtml>[0]) =>
	expect(await effectUiHtml(view)).toMatchFileSnapshot(baselinePath())

const NOW = Date.parse("2026-10-24T15:00:00Z")
const START = NOW - 60 * 60_000
const bucket = (minute: number) => new Date(START + minute * 60_000).toISOString()
const BUCKETS = Array.from({ length: 60 }, (_, minute) => bucket(minute))
const ROWS = Array.from({ length: 60 }, (_, minute) => ({
	bucket: bucket(minute),
	throughput: 2400 + minute,
	errorRate: 0.01,
	p50LatencyMs: 18,
	p95LatencyMs: 56,
	p99LatencyMs: 110,
	apdexScore: 0.98,
}))

const PLOT: Chart.PlotGeometry = {
	x: 72,
	y: 24,
	width: 600,
	height: 180,
	domainStartMs: START,
	domainEndMs: NOW,
	rangeStart: 72,
	rangeEnd: 672,
}

const releases = (count: number) =>
	Array.from({ length: count }, (_, index) => ({
		bucket: bucket(index * Math.floor(59 / count)),
		commitSha: `${Str.padStart(2, "0")(String(index))}9b2f0d1e47c6a3b90f2d8e15c4a7b6d3e09f1c`,
		count: 100 + index,
		errorCount: 0,
	}))

const COMMIT: CommitData = AsyncData.Success({
	data: {
		sha: "009b2f0d1e47c6a3b90f2d8e15c4a7b6d3e09f1c",
		message: "routes: cache depot lookups for 30s\n\nlonger body",
		authorName: "Kenji Arai",
		authorLogin: "karai",
		authorAvatarUrl: null,
		committedAt: NOW - 52 * 60_000,
		repoFullName: "acme/fleet",
		htmlUrl: "https://github.com/acme/fleet",
	},
})

const COMMITS = {
	"009b2f0d1e47c6a3b90f2d8e15c4a7b6d3e09f1c": COMMIT,
	"019b2f0d1e47c6a3b90f2d8e15c4a7b6d3e09f1c": AsyncData.Loading(),
	"029b2f0d1e47c6a3b90f2d8e15c4a7b6d3e09f1c": AsyncData.Failure({ error: { tag: "NotFound" } }),
} satisfies Readonly<Record<string, CommitData>>

const CLOCK = { nowMs: NOW, timeZone: "UTC" }

describe("service metrics grid parity", () => {
	const ignore = () => null
	it.each([
		["loading", { isLoading: true, isWaiting: false, context: null }],
		[
			"refreshing",
			{ isLoading: false, isWaiting: true, context: { theme: {}, timeZone: "UTC", nowMs: NOW } },
		],
		[
			"ready",
			{ isLoading: false, isWaiting: false, context: { theme: {}, timeZone: "UTC", nowMs: NOW } },
		],
	] as const)("%s", async (_, state) => {
		const markers = buildCommitMarkers(releases(2), BUCKETS)
		expect(
			await baselineDifference((h) =>
				ServiceMetricsGrid(
					h,
					{ charts: {}, rows: ROWS, markers, onChart: ignore, onLinkedCursor: ignore },
					state,
					"UTC",
				),
			),
		).toBeNull()
	})
})

describe("commit markers parity", () => {
	it.each([
		["labelled", 3, undefined],
		["dense", 14, undefined],
		[
			"toned",
			3,
			(sha: string) =>
				Str.startsWith("01")(sha)
					? ("crit" as const)
					: Str.startsWith("02")(sha)
						? ("warn" as const)
						: undefined,
		],
	] as const)("%s, without a card", async (_, count, toneOf) => {
		const layout = markerLayout(buildCommitMarkers(releases(count), BUCKETS), PLOT)
		expect(
			await baselineDifference((h) =>
				h.div.children(MarkersOverlay(h, { layout, plot: PLOT, scope: "markers-latency", toneOf })),
			),
		).toBeNull()
	})

	it.each([
		["labelled", 3],
		["dense", 14],
	] as const)("%s, with its card closed", async (_, count) => {
		const layout = markerLayout(buildCommitMarkers(releases(count), BUCKETS), PLOT)
		const scope = "markers-latency"
		expect(
			await baselineDifference((h) =>
				h.div.children(
					MarkersOverlay(h, {
						layout,
						plot: PLOT,
						scope,
						card: { commits: COMMITS, clock: CLOCK },
					}),
				),
			),
		).toBeNull()
	})

	it.each([
		["resolved, loading and failed commits", 3],
		["past the card's cap", 11],
	] as const)("the card body: %s", async (_, count) => {
		const commits: ReadonlyArray<MarkerCommit> = Array.from({ length: count }, (_, index) => ({
			sha: `${Str.padStart(2, "0")(String(index % 4))}9b2f0d1e47c6a3b90f2d8e15c4a7b6d3e09f1c`,
			count: 10,
		}))
		expect(
			await baselineDifference((h) =>
				h.div.children(MarkerCardBody(h, { commits: COMMITS, clock: CLOCK }, commits)),
			),
		).toBeNull()
	})
})

describe("uptime parts parity", () => {
	it.each([
		["up", httpMonitor()],
		["down", downMonitor()],
		["paused", pausedMonitor()],
	] as const)("the %s status chip", async (_, monitor) => {
		expect(await baselineDifference((h) => UptimeStatusChip(h, monitor, NOW))).toBeNull()
	})

	it.each([
		["empty", { recent: [] }],
		["partly failing", { recent: recentChecks(12, (index) => index % 5 === 0), slots: 20 }],
		["muted, over the slots", { recent: recentChecks(50), slots: 40, isMuted: true, className: "mt-1" }],
	] as const)("the %s checks strip", async (_, options) => {
		expect(await baselineDifference((h) => RecentChecksStrip(h, options))).toBeNull()
	})

	it("the panel body", async () => {
		expect(await baselineDifference((h) => UptimePanelBody(h).children(h.span("row")))).toBeNull()
	})
})

describe("issue severity badge parity", () => {
	it.each([null, "critical", "high", "medium", "low"] as const)("%s", async (severity) => {
		expect(
			await baselineDifference((h) => SeverityBadge(h, severity, "w-[60px] justify-center")),
		).toBeNull()
	})
})

describe("service page kit parity", () => {
	it.each([
		["plain", {}],
		["with a description and Clear", { description: "Try another filter", onClear: "clear" }],
	] as const)("the data table empty row: %s", async (_, options) => {
		expect(
			await baselineDifference((h) => DataTableEmpty(h, ["No endpoints match these filters"], options)),
		).toBeNull()
	})

	it("a sheet's detail header with kind, adornment and meta", async () => {
		await expectHeld((h) =>
			SheetDetailHeader(h, {
				dialogId: "peek",
				kind: ["GET", "Endpoint"],
				title: ["/v1/traces"],
				adornment: h.span.children("Clean"),
				description: "ingest · production",
				meta: [h.span.children("meta")],
				mono: false,
				className: "border-b pb-4",
			}),
		)
	})

	it("a code block under a file name", async () => {
		const code =
			'import { Maple } from "@maple-dev/effect-sdk/server"\n\nMaple.layer({ profiling: true })'
		expect(
			await baselineDifference((h) =>
				CodeBlock(h, { code, fileName: "telemetry.ts", lang: "ts", className: "w-full" }),
			),
		).toBeNull()
	})

	it("a loading stat rail", async () => {
		expect(await baselineDifference((h) => StatRailLoading(h, 5, 5, "w-full overflow-hidden"))).toBeNull()
	})

	it("the dashed more-chips button", async () => {
		expect(await baselineDifference((h) => MoreChipsButton(h, 3))).toBeNull()
	})

	it("an underlined tab nav of route links", async () => {
		const tabs = [
			{ key: "overview", href: "/services/a", label: "Overview", isCurrent: false, isLinkActive: true },
			{ key: "api", href: "/services/a?tab=api", label: "API", isCurrent: true, isLinkActive: true },
		]
		expect(
			await baselineDifference((h) =>
				UnderlineTabNav(
					h,
					"Service sections",
					Arr.map(tabs, (tab) => ({ ...tab, onClick: "tab" })),
				),
			),
		).toBeNull()
	})
})
