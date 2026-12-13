// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { DashboardDocument } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { parseWarehouseDateTime } from "@maple/query-client"
import {
	Array as Arr,
	DateTime,
	Effect,
	Number as Num,
	Option,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { defineNativePage } from "../../island"
import { GetCommitDetail } from "../../kit/CommitCard"
import { dashboardViewSpec } from "../../pages/dashboards/view"
import { viewIslandFixturePage } from "../../pages/dashboards/view/fixtures"
import type { ViewCase } from "../../pages/dashboards/view-states"
import { ReadTileDeploys, ReadTileExemplars } from "../../queries/dashboard-overlays"
import { ReadTemplateTile } from "../../queries/dashboard-templates"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/dashboard-overlays?item=deploys|exemplars`: what a board's timeseries tiles draw over their
// plots. `deploys`: tiles scoped to one service mark its deploys, a tile across services does not.
// `exemplars`: a metric tile that asked for exemplars shows a dot per sampled trace.

// The 24 hours before the view fixtures' clock (`VIEW_NOW`), so no bucket reads as still filling.
const START = parseWarehouseDateTime("2026-09-30 12:00:00")
const MINUTE = 60_000
const HALF_HOUR = Num.multiply(30, MINUTE)
const msAt = (index: number): number => Num.sum(START, Num.multiply(index, HALF_HOUR))
const bucketAt = (index: number): string => DateTime.formatIso(DateTime.makeUnsafe(msAt(index)))
const BUCKETS = Arr.makeBy(48, bucketAt)

const SHA = {
	baseline: "9f2c4e7a1b3d5f60718293a4b5c6d7e8f9012345",
	retry: "3b7d1f95c2e4a6081928374655647382910abcde",
	cache: "c41e8a2067b9d3f5e1a0b2c4d6e8f0a1b3c5d7e9",
	flag: "5a0d9c3e7f1b2468ace013579bdf2468ace01357",
}

/** One version serving when the window opens, one deploy 7 hours in, two more together at 15.5 hours. */
const DEPLOYS = [
	{ commitSha: SHA.baseline, firstSeen: bucketAt(0), spanCount: 5200, errorCount: 31 },
	{ commitSha: SHA.retry, firstSeen: bucketAt(14), spanCount: 4100, errorCount: 12 },
	{ commitSha: SHA.cache, firstSeen: bucketAt(31), spanCount: 2600, errorCount: 9 },
	{ commitSha: SHA.flag, firstSeen: bucketAt(31), spanCount: 300, errorCount: 2 },
]

const commit = (sha: string, message: string, authorLogin: string, index: number) => ({
	provider: "github",
	sha,
	message,
	authorName: authorLogin,
	authorLogin,
	authorAvatarUrl: null,
	committedAt: Num.subtract(msAt(index), Num.multiply(10, MINUTE)),
	htmlUrl: `https://github.com/acme/checkout/commit/${sha}`,
	repoFullName: "acme/checkout",
})

const COMMITS = {
	[SHA.retry]: commit(SHA.retry, "Retry payment capture on a 5xx from the processor", "mira", 14),
	[SHA.cache]: commit(SHA.cache, "Cache the cart totals per session", "jonas", 31),
	[SHA.flag]: commit(SHA.flag, "Put express checkout behind a flag", "mira", 31),
} satisfies Readonly<Record<string, ReturnType<typeof commit>>>

const wave = (index: number, base: number, swing: number, period: number): number =>
	Num.divideUnsafe(
		Num.round(
			Num.multiply(Num.sum(base, Num.multiply(swing, Math.sin(Num.divideUnsafe(index, period)))), 1000),
			0,
		),
		1000,
	)

/** Each tile's series by its query id; the deploys move the lines a little, as deploys do. */
type Series = (index: number) => Readonly<Record<string, number>>

const SERIES = {
	requests: (i) => ({ Requests: wave(i, i >= 14 ? 150 : 120, 28, 5) }),
	errors: (i) => ({ Errors: Num.ReducerMax.combine(0, Num.round(wave(i, i >= 31 ? 9 : 4, 3, 3), 0)) }),
	services: (i) => ({
		checkout: wave(i, 120, 28, 5),
		cart: wave(i, 80, 16, 7),
		search: wave(i, 210, 40, 4),
	}),
	latency: (i) => ({ p95: wave(i, i >= 31 ? 0.24 : 0.18, 0.04, 4) }),
	"latency-plain": (i) => ({ p95: wave(i, i >= 31 ? 0.24 : 0.18, 0.04, 4) }),
} satisfies Readonly<Record<string, Series>>

const exemplar = (index: number, value: number, trace: string) => ({
	bucket: bucketAt(index),
	timestamp: DateTime.formatIso(DateTime.makeUnsafe(Num.sum(msAt(index), Num.multiply(7, MINUTE)))),
	value,
	traceId: `${trace}${Str.repeat(Num.subtract(32, trace.length))("0")}`,
	spanId: `${Str.slice(0, 8)(trace)}${Str.repeat(8)("0")}`,
	serviceName: "checkout",
})

/** A light trail on the line, and the slow requests that stand clear of it. */
const EXEMPLARS = [
	exemplar(3, 0.21, "4a1c9e02"),
	exemplar(9, 0.61, "7be3d510"),
	exemplar(16, 0.19, "c0ffee11"),
	exemplar(22, 0.44, "9d2f6a83"),
	exemplar(27, 0.2, "1e8b7c44"),
	exemplar(33, 0.83, "f3a05d9c"),
	exemplar(38, 0.27, "62c9e1b0"),
	exemplar(44, 0.52, "b81d43f7"),
]

const PlannedQueries = Schema.Struct({ queries: Schema.Array(Schema.Struct({ id: Schema.String })) })
const decodePlanned = Schema.decodeUnknownOption(PlannedQueries)

const tiles = ReadTemplateTile.toLayer(({ params }) =>
	Effect.succeed({
		data: Option.getOrElse(
			Option.map(
				Option.flatMap(
					Option.flatMap(decodePlanned(params), ({ queries }) => Arr.head(queries)),
					({ id }) => Rec.get<string, Series>(SERIES, id),
				),
				(series) => Arr.map(BUCKETS, (bucket, index) => ({ bucket, ...series(index) })),
			),
			() => [],
		),
	}),
)

const deploys = ReadTileDeploys.toLayer(({ serviceName }) =>
	Effect.succeed(serviceName === "checkout" ? DEPLOYS : []),
)
const exemplars = ReadTileExemplars.toLayer(() => Effect.succeed(EXEMPLARS))
const commits = GetCommitDetail.toLayer(({ sha }) =>
	Effect.mapError(Effect.fromOption(Rec.get<string, ReturnType<typeof commit>>(COMMITS, sha)), () => ({
		tag: "NotFound",
	})),
)

const ADD_ONS = { groupBy: false, having: false, orderBy: false, limit: false, legend: false }

const query = (id: string, name: string, fields: Readonly<Record<string, unknown>>) => ({
	id,
	name,
	enabled: true,
	whereClause: "",
	aggregation: "count",
	stepInterval: "",
	orderByDirection: "desc",
	addOns: ADD_ONS,
	groupBy: [],
	having: "",
	orderBy: "",
	limit: "",
	legend: "",
	dataSource: "traces",
	...fields,
})

const widget = (
	id: string,
	layout: Readonly<{ x: number; y: number; w: number; h: number }>,
	queryFields: Readonly<Record<string, unknown>>,
	display: Readonly<Record<string, unknown>>,
	name: string,
) => ({
	id,
	visualization: "chart",
	dataSource: {
		kind: "query",
		resultShape: "timeseries",
		queries: [query(id, name, queryFields)],
		formulas: [],
		comparison: { mode: "none", includePercentChange: true },
	},
	display: { chartPresentation: { legend: "hidden" }, ...display },
	layout,
})

const LATENCY = {
	dataSource: "metrics",
	signalSource: "default",
	metricName: "http.server.request.duration",
	metricType: "histogram",
	aggregation: "p95",
}

const board = (id: string, name: string, widgets: ReadonlyArray<ReturnType<typeof widget>>) =>
	Schema.decodeUnknownSync(DashboardDocument)({
		id,
		name,
		tags: [],
		timeRange: { type: "relative", value: "24h" },
		widgets,
		createdAt: "2026-09-01T00:00:00.000Z",
		updatedAt: "2026-09-01T00:00:00.000Z",
		schemaVersion: 3,
	})

const CHECKOUT = 'service.name = "checkout"'

const BOARDS = {
	deploys: board("overlays-deploys", "Checkout", [
		widget(
			"requests",
			{ x: 0, y: 0, w: 6, h: 6 },
			{ whereClause: CHECKOUT },
			{ title: "Checkout requests", chartId: "query-builder-line", unit: "number" },
			"Requests",
		),
		widget(
			"errors",
			{ x: 6, y: 0, w: 6, h: 6 },
			{ whereClause: `${CHECKOUT} AND has_error = true` },
			{ title: "Checkout errors", chartId: "query-builder-bar", unit: "number" },
			"Errors",
		),
		widget(
			"services",
			{ x: 0, y: 6, w: 12, h: 6 },
			{ groupBy: ["service.name"], addOns: { ...ADD_ONS, groupBy: true } },
			{ title: "Requests by service", chartId: "query-builder-line", unit: "number" },
			"Requests",
		),
	]),
	exemplars: board("overlays-exemplars", "Checkout latency", [
		widget(
			"latency",
			{ x: 0, y: 0, w: 12, h: 7 },
			{ ...LATENCY, whereClause: CHECKOUT },
			{
				title: "Request duration p95, with exemplars",
				chartId: "query-builder-line",
				unit: "duration_s",
				chartPresentation: { legend: "hidden", exemplars: true },
			},
			"p95",
		),
		widget(
			"latency-plain",
			{ x: 0, y: 7, w: 12, h: 6 },
			LATENCY,
			{ title: "Request duration p95", chartId: "query-builder-line", unit: "duration_s" },
			"p95",
		),
	]),
} satisfies Readonly<Record<string, DashboardDocument>>

const ITEMS = ["deploys", "exemplars"] as const

const boardOf = (item: string): DashboardDocument =>
	item === "exemplars" ? BOARDS.exemplars : BOARDS.deploys

const labPage = (item: string) => {
	const document = boardOf(item)
	const view: ViewCase = { document, grants: Policy.allPermissions }
	return defineNativePage(
		"DashboardView",
		viewIslandFixturePage(view, { tiles, deploys, exemplars, commits, isChartReady: true }),
		{
			...dashboardViewSpec,
			props: (route, envelope) => ({
				...envelope,
				dashboardId: document.id,
				search: route.search,
				context: { ...envelope.context, requiresSession: true },
			}),
		},
	)
}

export const lab = nativeShellLab("Dashboard overlays", {
	path: "/lab/dashboard-overlays",
	items: ITEMS,
	route: (item) =>
		AppRoute.Dashboard({
			dashboardId: AppRoute.Dashboard.fields.dashboardId.make(boardOf(item).id),
			search: {},
		}),
	orgId: "org_lab_dashboard_overlays",
	page: (item) => labPage(item),
})
