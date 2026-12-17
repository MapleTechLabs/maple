// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Effect, Option, Order, Record as Rec } from "effect"
import { defineNativePage } from "../../island"
import { servicesListPageSpec } from "../../pages/services"
import type { CommitSummary, ServiceRow, ServicesFacets } from "../../pages/services/list-data"
import {
	ANOMALIES,
	BASELINES,
	COMMIT_SUMMARIES,
	INCIDENTS,
	RICH_FACETS,
	RICH_ROWS,
	SERVICES_NOW,
	serviceRow,
	sparklinesFor,
} from "../../pages/services/list-fixture-data"
import { type ServicesListAnswers, servicesListIslandLayers } from "../../pages/services/list-fixtures"
import { ServicesListPageNoDeps } from "../../pages/services/ServicesListPage"
import { AppRoute } from "../../route"
import type { ServicesSearch } from "../../route/search"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/services?item=<state>&data=worst`: the services list (Effect UI) inside the real shell, one
// state at a time, on fixture services. Its rows take the list keys (J / K / arrows, Enter, Escape).

const ITEMS = [
	"list",
	"releases",
	"by-environment",
	"sorted",
	"unhealthy",
	"health-gap",
	"pinned",
	"empty",
	"never-received",
	"loading",
	"failed",
] as const
type Item = (typeof ITEMS)[number]

const SEARCH = {
	list: {},
	releases: {},
	"by-environment": { groupBy: "environment" },
	sorted: { sortBy: "serviceName", sortDir: "asc" },
	unhealthy: { health: "unhealthy" },
	"health-gap": {},
	pinned: {},
	empty: { environments: ["qa"] },
	"never-received": {},
	loading: {},
	failed: {},
} satisfies { readonly [K in Item]: typeof ServicesSearch.Type }

const HOUR = 3_600_000

/** Deploy commits, newest first: the release facet lists them, all but the last resolve to a subject. */
const RELEASES = [
	{
		sha: "3a76f4407f42b3da0a8671c2e9d0b5f6a7c8d9e0",
		subject: "feat(checkout): express pay for returning buyers",
		hours: 1.5,
		spans: 663_600,
	},
	{
		sha: "0397a93db557e81842031d4c6b7a8f9e0d1c2b3a",
		subject: "fix(payments): retry card auth on gateway 502",
		hours: 4,
		spans: 131_600,
	},
	{
		sha: "bd8bcbfd3a79fcd0cf19c9e8d7c6b5a4f3e2d1c0",
		subject: "perf(search): cache facet counts per index",
		hours: 14,
		spans: 128_400,
	},
	{
		sha: "875718e399e87bcd6756e24fa116afae58893b68",
		subject: "chore(orders): bump the queue client",
		hours: 18,
		spans: 67_500,
	},
	{ sha: "2c41a052cb0ee74d01bc3c9a8b7c6d5e4f3a2b1c", subject: "", hours: 0, spans: 60_600 },
] as const

const RELEASE_SUMMARIES: Readonly<Record<string, CommitSummary>> = Rec.fromEntries(
	Arr.flatMap(RELEASES, (release) =>
		release.subject === ""
			? []
			: [
					[
						release.sha,
						{
							provider: "github",
							subject: release.subject,
							committedAt: Num.subtract(SERVICES_NOW, Num.multiply(release.hours, HOUR)),
						},
					],
				],
	),
)

const released = (
	serviceName: string,
	environment: string,
	p95LatencyMs: number,
	errorRate: number,
	index: number,
) =>
	serviceRow(serviceName, environment, "", {
		p50LatencyMs: Num.divideUnsafe(p95LatencyMs, 3),
		p95LatencyMs,
		p99LatencyMs: Num.multiply(p95LatencyMs, 1.8),
		errorRate,
		throughput: Num.divideUnsafe(1200, p95LatencyMs),
		tracedThroughput: Num.divideUnsafe(1200, p95LatencyMs),
		spanCount: 4200,
		commits: [
			{
				commitSha: RELEASES[Num.remainder(index, RELEASES.length)]?.sha ?? "",
				spanCount: 4200,
				percentage: 100,
				errorCount: 0,
				firstSeen: "2026-10-01 08:00:00",
			},
		],
	})

const RELEASE_ROWS: ReadonlyArray<ServiceRow> = [
	released("checkout", "production", 182, 0.012, 0),
	released("payments", "production", 240, 0, 1),
	released("search", "production", 96, 0.002, 2),
	released("orders", "production", 310, 0, 3),
	released("checkout", "staging", 205, 0, 4),
	released("payments", "staging", 260, 0.03, 0),
]

const RELEASE_FACETS: ServicesFacets = {
	environments: [
		{ name: "production", count: 4 },
		{ name: "staging", count: 2 },
	],
	namespaces: [],
	commitShas: Arr.sort(
		Arr.map(RELEASES, (release) => ({ name: release.sha, count: release.spans })),
		Order.flip(Order.mapInput(Order.Number, (option: { readonly count: number }) => option.count)),
	),
}

/** Long names over many environments and namespaces: what a busy org lists. */
const WORST: ReadonlyArray<ServiceRow> = Arr.map(Arr.range(1, 36), (index) =>
	serviceRow(
		`payments-reconciliation-worker-with-an-unreasonably-long-service-name-${index}`,
		["production", "staging", "development", "eu-central-1-canary"][Num.remainder(index, 4)] ??
			"production",
		Num.remainder(index, 3) === 0 ? "" : `platform-billing-namespace-${Num.remainder(index, 5)}`,
		{
			p95LatencyMs: Num.multiply(12_345, Num.remainder(index, 7)),
			errorRate: Num.divideUnsafe(Num.remainder(index, 6), 10),
			throughput: Num.multiply(98_765.4321, index),
			hasSampling: Num.remainder(index, 4) === 0,
			samplingWeight: 100,
		},
	),
)

const failure = (data: LabData) =>
	toLoadFailure(
		new Error(
			data === "worst"
				? "upstream connect error or disconnect/reset before headers. reset reason: connection termination, transport failure reason: delayed connect error: 111 (ECONNREFUSED) while reading /internal/query-engine/getServiceOverview"
				: "The warehouse is down",
		),
	)

const rowsOf = (item: Item, data: LabData): ReadonlyArray<ServiceRow> =>
	data === "worst"
		? WORST
		: item === "releases"
			? RELEASE_ROWS
			: item === "pinned"
				? Arr.filter(RICH_ROWS, (row) => row.serviceNamespace === "shop")
				: RICH_ROWS

const facetsOf = (item: Item, rows: ReadonlyArray<ServiceRow>): ServicesFacets =>
	item === "releases"
		? RELEASE_FACETS
		: {
				...RICH_FACETS,
				environments: Arr.map(Arr.dedupe(Arr.map(rows, (row) => row.environment)), (name) => ({
					name,
					count: 3,
				})),
			}

/** The fixture as the warehouse would answer each read, or the state's stand-in. */
const answersOf = (item: Item, data: LabData): ServicesListAnswers => {
	const rows = rowsOf(item, data)
	const settled = <A>(value: A) =>
		item === "loading"
			? Effect.never
			: item === "failed"
				? Effect.fail(failure(data))
				: Effect.succeed(value)
	return {
		overview: () => settled(item === "empty" || item === "never-received" ? [] : rows),
		sparklines: () => settled(sparklinesFor(rows)),
		facets: () => Effect.succeed(facetsOf(item, rows)),
		baseline: () => Effect.succeed(BASELINES),
		anomalies: () => (item === "health-gap" ? Effect.fail(failure(data)) : Effect.succeed(ANOMALIES)),
		incidents: item === "health-gap" ? "failed" : INCIDENTS,
		commits: () => Effect.succeed(item === "releases" ? RELEASE_SUMMARIES : COMMIT_SUMMARIES),
		commit: ({ sha }) =>
			Option.match(
				Option.fromNullishOr(item === "releases" ? RELEASE_SUMMARIES[sha] : COMMIT_SUMMARIES[sha]),
				{
					onNone: () => Effect.fail({ tag: "@maple/http/errors/VcsCommitNotFoundError" }),
					onSome: (summary) =>
						Effect.succeed({
							provider: summary.provider,
							sha,
							message: `${summary.subject}\n\nShipped behind a flag; see the linked issue for the rollout plan.`,
							authorName: "Ada Lovelace",
							authorLogin: "ada",
							authorAvatarUrl: null,
							committedAt: summary.committedAt,
							htmlUrl: `https://github.com/acme/shop/commit/${sha}`,
							repoFullName: "acme/shop",
						}),
				},
			),
		presence: () =>
			Effect.succeed({
				traces:
					item === "never-received"
						? { status: "absent", lastSeenMs: null }
						: { status: "present", lastSeenMs: Num.subtract(SERVICES_NOW, 60_000) },
			}),
	}
}

export const lab = nativeShellLab("Services", {
	path: "/lab/services",
	items: ITEMS,
	route: AppRoute.Services({ search: {} }),
	orgId: "org_lab_services",
	page: (item, data) =>
		defineNativePage(
			"ServicesList",
			ServicesListPageNoDeps.pipe(Component.provide(servicesListIslandLayers(answersOf(item, data)))),
			{
				...servicesListPageSpec,
				props: (_route, envelope) => ({
					search: SEARCH[item],
					...envelope,
					context: {
						...envelope.context,
						canReadDeployments: item === "list" || item === "by-environment" || item === "sorted",
						pinnedNamespace: item === "pinned" ? "shop" : null,
					},
				}),
			},
		),
})
