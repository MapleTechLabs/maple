// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { ReadTopology } from "../../../queries/deployments"
import { fleetDeployment } from "../../../lab/deployments-fixture"
/** The Cost page on fixture cost, for its tests and lab entries: no API, no writes. */
import { Component } from "effect/ui"
import {
	type CostSourcesResponse,
	GcpCostStatus,
	GithubCostInstallations,
	PlanetScaleCostStatus,
	VercelCostStatus,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { initFilterSections } from "@maple/views/kit/filters/FilterSections"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Layer, Option, Schema, Stream } from "effect"
import {
	LAB_NOW_MS,
	LAB_PLANETSCALE_ORGANIZATION,
	LAB_SERVICE_LINKS,
	LAB_SOURCES,
	LAB_TODAY,
	LAB_VERCEL_TEAM,
	labBreakdown,
	labGithubInstallations,
	labTimeseries,
	labTotals,
} from "../../../lab/cost-fixture"
import { appRequestsLayer, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { LoadChartRuntime, ReadThemeColors } from "../../../queries/chart-env"
import {
	GetCostBreakdown,
	GetCostFacets,
	GetCostTimeseries,
	GetCostTotals,
	keyedRead,
	ListCostServiceLinks,
	ListCostSources,
	ListGithubCostInstallations,
	ListRecentServiceNames,
	ReadGcpCostStatus,
	ReadPlanetScaleCostStatus,
	ReadVercelCostStatus,
	RefreshCostAfterLink,
	RefreshCostAfterWrite,
	ResolveCostWindow,
	RetryCostReads,
} from "../../../queries/cost-page"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { perDimension, type Search } from "../shared/derive"
import { SaveCostCredential } from "./add-source/CredentialStep"
import { AddGcpCostSource } from "./add-source/GcpStep"
import { AddGithubCostSource } from "./add-source/GithubStep"
import { AddPlanetScaleCostSource } from "./add-source/PlanetScaleStep"
import { SendCostSourceRequest } from "./add-source/RequestStep"
import { AddVercelCostSource } from "./add-source/VercelStep"
import { costImpl } from "./CostPage"
import { CostDef, type CostModel, DEFAULT_PRESET, ENTRY_MODEL } from "./def"
import { PutCostServiceLink, RemoveCostServiceLink } from "./link-dialog/LinkDialog"
import { RemoveCostSource } from "./messages"
import type { CostStart } from "./states"

export const COST_ORG = "org_lab_gcp"

/** The services the lab's traces name, as the link dialog suggests them. */
export const LAB_TRACED_SERVICES = [
	"checkout-api",
	"docs",
	"edge-gateway",
	"marketing-site",
	"orders-api",
	"storefront",
	"support-agent",
]

export const searchFor = (start: CostStart): Search =>
	start === "filtered"
		? { groupBy: "region", cloud_service: ["Example Compute"] }
		: start === "by-provider"
			? { groupBy: "provider" }
			: start === "by-resource" || start === "link-service" || start === "change-link"
				? { groupBy: "resource" }
				: start === "by-service"
					? { groupBy: "service" }
					: start === "cloudflare"
						? { provider: ["cloudflare"] }
						: start === "model-vendors"
							? { provider: ["anthropic", "openai"], groupBy: "cloud_service" }
							: {}

/** The starts with nothing connected, so the dialog offers every provider. */
const STARTS_EMPTY: ReadonlyArray<CostStart> = [
	"onramp",
	"member-onramp",
	"add-source",
	"add-source-search",
	"add-source-no-match",
	"request-provider",
	"add-openrouter",
	"key-refused",
	"add-cloudflare",
	"token-refused",
	"token-too-broad",
	"add-anthropic",
	"add-openai",
	"openai-no-spend",
	"add-morph",
	"morph-refused",
	"github-none",
	"github-reading",
	"github-unread",
	"add-vercel",
	"vercel-not-connected",
	"vercel-refused",
	"add-planetscale",
	"planetscale-reconnect",
	"planetscale-not-connected",
	"planetscale-refused",
	"add-gcp",
	"gcp-filled",
	"gcp-pick",
	"gcp-not-connected",
	"gcp-refused",
]

export const sourcesFor = (start: CostStart): CostSourcesResponse =>
	Arr.contains(STARTS_EMPTY, start)
		? LAB_SOURCES.none
		: start === "pending"
			? LAB_SOURCES.pending
			: start === "sources"
				? LAB_SOURCES.mixed
				: LAB_SOURCES.synced

/** The days a preset spans, for the fixture's window; a custom range reads as the default. */
const DAYS = new Map([
	["1w", 7],
	["2w", 14],
	["30d", 30],
	["3mo", 90],
	["6mo", 180],
	["12mo", 365],
])
const daysOf = (search: Search): number => DAYS.get(search.timePreset ?? DEFAULT_PRESET) ?? 30

export const outage: LoadFailure = toLoadFailure("The warehouse did not answer in time")

/** What a fixture answers with, by default from its start. */
export type CostAnswers = Readonly<{
	start: CostStart
	/** `all`: self-hosted, every permission; `none`: a member; `unread`: the session never answers. */
	grants?: "all" | "none" | "unread" | undefined
	sources?:
		| Readonly<{ ok: CostSourcesResponse }>
		| Readonly<{ failed: LoadFailure }>
		| "pending"
		| undefined
	/** The window's reads: answered, failed (an outage) or never answering. */
	reads?: "ok" | "failed" | "pending" | undefined
	vercel?: VercelCostStatus | LoadFailure | "pending" | undefined
	planetscale?: PlanetScaleCostStatus | LoadFailure | "pending" | undefined
	gcp?: GcpCostStatus | LoadFailure | "pending" | undefined
	github?: GithubCostInstallations | LoadFailure | "pending" | undefined
}>

const isFailure = (value: unknown): value is LoadFailure =>
	typeof value === "object" && value !== null && "recovery" in value

const answer = <A>(value: A | LoadFailure | "pending") =>
	value === "pending" ? Effect.never : isFailure(value) ? Effect.fail(value) : Effect.succeed(value)

const grantsOfStart = (start: CostStart): CostAnswers["grants"] =>
	start === "member" || start === "member-onramp" ? "none" : "all"

export const vercelStatusFor = (start: CostStart): VercelCostStatus =>
	new VercelCostStatus({
		team: start === "vercel-not-connected" ? null : LAB_VERCEL_TEAM,
		authFailed: false,
		added: Arr.some(sourcesFor(start).sources, (source) => source.provider === "vercel"),
	})

export const planetScaleStatusFor = (start: CostStart): PlanetScaleCostStatus =>
	new PlanetScaleCostStatus(
		start === "planetscale-not-connected"
			? { organization: null, invoiceAccess: false, added: false }
			: {
					organization: LAB_PLANETSCALE_ORGANIZATION,
					invoiceAccess: start !== "planetscale-reconnect",
					added: Arr.some(sourcesFor(start).sources, (source) => source.provider === "planetscale"),
				},
	)

const gcpConnector = (
	scopeId: string,
	number: string,
	metricsEnabled = true,
): (typeof GcpCostStatus.Encoded)["connectors"][number] => ({
	id: `0${number}8f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8`,
	scopeType: "project",
	scopeId,
	projectId: scopeId,
	metricsEnabled,
	readerEmail: `maple-0${number}8f2b3c4d5e4f708192a3b4@${scopeId}.iam.gserviceaccount.com`,
})

/** The org's GCP connections as the start has them: none, one, or several to pick from. */
export const gcpStatusFor = (start: CostStart): GcpCostStatus =>
	Schema.decodeSync(GcpCostStatus)({
		connectors:
			start === "gcp-not-connected"
				? []
				: start === "gcp-pick"
					? [
							gcpConnector("acme-prod", "1"),
							gcpConnector("acme-staging", "2", false),
							gcpConnector("acme-data", "3"),
						]
					: [gcpConnector("acme-prod", "1")],
		exports: [],
	})

export const githubFor = (start: CostStart): GithubCostInstallations =>
	start === "github-none"
		? new GithubCostInstallations({ installations: [] })
		: labGithubInstallations(sourcesFor(start))

const unreadInstallations: LoadFailure = {
	...toLoadFailure("unread"),
	message: "Maple could not read your GitHub organizations.",
}

/** Every read the page and its dialogs make, answered from the fixture; writes never answer. */
export const costFixtureData = (answers: CostAnswers) => {
	const { start } = answers
	const search = searchFor(start)
	const days = daysOf(search)
	const reads = answers.reads ?? (start === "error" ? "failed" : start === "loading" ? "pending" : "ok")
	const sources = answers.sources ?? (start === "loading" ? "pending" : { ok: sourcesFor(start) })
	const grants = answers.grants ?? grantsOfStart(start)
	// An empty window: the sources have synced, and nothing matches.
	const filtersOf = <F>(filters: F) => (start === "empty-window" ? { account: ["000000000000"] } : filters)
	const read = <A>(value: () => A) =>
		reads === "pending" ? Effect.never : reads === "failed" ? Effect.fail(outage) : Effect.sync(value)
	const links = LAB_SERVICE_LINKS
	return Layer.mergeAll(
		ResolveCostWindow.toLayer(() =>
			Effect.succeed({
				window: { startTime: `${LAB_TODAY} 00:00:00`, endTime: `${LAB_TODAY} 14:30:00` },
				nowMs: LAB_NOW_MS,
			}),
		),
		ListCostSources.toLayer(() =>
			sources === "pending"
				? Effect.never
				: "ok" in sources
					? Effect.succeed(sources.ok)
					: Effect.fail(sources.failed),
		),
		GetCostTotals.toLayer((args) =>
			keyedRead(
				args,
				read(() => labTotals({ days, filters: filtersOf(args.filters), links })),
			),
		),
		GetCostTimeseries.toLayer((args) =>
			keyedRead(
				args,
				read(() =>
					labTimeseries({
						days,
						filters: filtersOf(args.filters),
						links,
						groupBy: args.groupBy,
						limit: args.limit,
					}),
				),
			),
		),
		GetCostBreakdown.toLayer((args) =>
			keyedRead(
				args,
				read(() =>
					labBreakdown({
						days,
						filters: filtersOf(args.filters),
						links,
						groupBy: args.groupBy,
						sortBy: args.sortBy,
					}),
				),
			),
		),
		GetCostFacets.toLayer(({ filters, generation }) =>
			keyedRead(
				{ generation },
				read(() =>
					perDimension(
						(groupBy) =>
							labBreakdown({
								days,
								filters: filtersOf(filters[groupBy]),
								links,
								groupBy,
								sortBy: "cost",
							}).rows,
					),
				),
			),
		),
		// The loading start answers nothing, the links included.
		ListCostServiceLinks.toLayer(() => (start === "loading" ? Effect.never : Effect.succeed({ links }))),
		ReadSessionGrants.toLayer(() =>
			grants === "unread"
				? Effect.never
				: Effect.succeed(grants === "none" ? [] : Policy.allPermissions),
		),
		// The chart host never loads in a fixture: the chart draws its loading state, as the baselines do.
		LoadChartRuntime.toLayer(() => Effect.never),
		ReadThemeColors.toLayer(() => Stream.never),
		ReadTopology.toLayer(() => Effect.succeed([fleetDeployment()])),
		ListRecentServiceNames.toLayer(() => Effect.succeed(LAB_TRACED_SERVICES)),
		ListGithubCostInstallations.toLayer(() =>
			answer(
				answers.github ??
					(start === "github-reading"
						? "pending"
						: start === "github-unread"
							? unreadInstallations
							: githubFor(start)),
			),
		),
		ReadVercelCostStatus.toLayer(() => answer(answers.vercel ?? vercelStatusFor(start))),
		ReadPlanetScaleCostStatus.toLayer(() => answer(answers.planetscale ?? planetScaleStatusFor(start))),
		ReadGcpCostStatus.toLayer(() => answer(answers.gcp ?? gcpStatusFor(start))),
		RetryCostReads.toLayer(() => Effect.void),
		RefreshCostAfterWrite.toLayer(() => Effect.void),
		RefreshCostAfterLink.toLayer(() => Effect.void),
		RemoveCostSource.toLayer(() => Effect.never),
		SaveCostCredential.toLayer(() => Effect.never),
		AddGithubCostSource.toLayer(() => Effect.never),
		AddVercelCostSource.toLayer(() => Effect.never),
		AddPlanetScaleCostSource.toLayer(() => Effect.never),
		AddGcpCostSource.toLayer(() => Effect.never),
		SendCostSourceRequest.toLayer(() => Effect.never),
		PutCostServiceLink.toLayer(() => Effect.never),
		RemoveCostServiceLink.toLayer(() => Effect.never),
	)
}

/** Every service the page needs, app requests dropped: no root to answer them. */
export const costFixtureLayer = (answers: CostAnswers) =>
	Layer.mergeAll(
		costFixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** Dialog edits keep the viewer's access from the state that opened the dialog. */
export const costFixtureAccess = (answers: CostAnswers) => ({
	requiresSession: (answers.grants ?? grantsOfStart(answers.start)) !== "all",
	canReadDeployments: answers.start === "link-service",
})

/** The page's props in the lab's org at UTC on a desktop viewport; on a session unless self-hosted. */
export const costFixtureProps = (answers: CostAnswers) => ({
	search: searchFor(answers.start),
	context: {
		...fixtureNativeContext({ orgId: COST_ORG, timeZone: "UTC" }),
		...costFixtureAccess(answers),
	},
	media: DESKTOP_MEDIA,
})

/** The Model on entry, then `seed`. */
export const costSeed = (seed: Partial<CostModel> = {}): CostModel => ({
	...ENTRY_MODEL(initFilterSections()),
	...seed,
})

/** The page entered over `seed`. */
export const seededCostPage = (seed: CostModel) => CostDef.make({ ...costImpl, init: ($) => $.set(seed) })

/**
 * The page on fixtures with the real app requests, for the shell lab, which mounts it as an island.
 * The chart host and theme load for real there, so the lab draws the chart.
 */
export const costIslandFixturePage = (answers: CostAnswers, seed: CostModel) =>
	seededCostPage(seed).pipe(
		Component.provide([
			Layer.mergeAll(costFixtureData(answers), LoadChartRuntime.layer, ReadThemeColors.layer),
			...appRequestsLayer,
		]),
	)

/** The first installation a start offers to add. */
export const firstAvailable = (start: CostStart) =>
	Option.getOrUndefined(Arr.findFirst(githubFor(start).installations, (row) => row.state === "available"))
