import { CostFilters } from "@maple/domain/cost"
import {
	AnthropicCostKeyRequest,
	CloudflareCostTokenRequest,
	CostBreakdownSortBy,
	GcpCostAddRequest,
	OpenAiCostKeyRequest,
	MorphCostKeyRequest,
	OpenRouterKeyUpdateRequest,
	PlanetScaleCostAddRequest,
	VercelCostAddRequest,
} from "@maple/domain/http"
import { VcsInstallationId } from "@maple/domain/vcs"
import { GcpConnectorId } from "@maple/primitives"
import { reloadSpin } from "@maple/views/data/timing"
import { settleTo } from "@maple/views/data/load-failure"
import {
	getCostBreakdown,
	getCostSources,
	getCostTimeseries,
	getCostTotals,
} from "@maple/web-data/warehouse/cost"
import { Effect, Schema } from "effect"
import { Command } from "foldkit"
import { readSessionGrants } from "../../data/session-tenant"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { COST_GROUP_BYS } from "../../route/search"
import { resolveWindowCommand } from "../kit/time-frame"
import { perDimension } from "../../native/pages/cost/shared/derive"
import { Message } from "./message"

// Each read answers with the key it was sent under; its input is what the key was built from.

export const ResolveWindow = resolveWindowCommand("ResolveCostWindow", Message.CompletedResolveWindow)

export const CompleteReloadSpin = reloadSpin("CompleteCostReloadSpin", Message.CompletedReloadSpin)

/** The window and the filters every cost read carries. */
const WindowFields = {
	startTime: Schema.String,
	endTime: Schema.String,
	filters: Schema.optional(CostFilters),
}
export const WindowInput = Schema.Struct(WindowFields)
export type WindowInput = typeof WindowInput.Type

export const TimeseriesInput = Schema.Struct({
	...WindowFields,
	groupBy: Schema.Literals(COST_GROUP_BYS),
	limit: Schema.Number,
})
export type TimeseriesInput = typeof TimeseriesInput.Type

export const BreakdownInput = Schema.Struct({
	...WindowFields,
	groupBy: Schema.Literals(COST_GROUP_BYS),
	sortBy: CostBreakdownSortBy,
	limit: Schema.Number,
})
export type BreakdownInput = typeof BreakdownInput.Type

/** An unset filter stays out of the body: an `undefined` key would encode as null. */
const windowOf = (input: WindowInput) => ({
	startTime: input.startTime,
	endTime: input.endTime,
	...(input.filters === undefined ? undefined : { filters: input.filters }),
})

export const FetchCostSources = Command.define("FetchCostSources", {
	args: { key: Schema.String },
	messages: [Message.CompletedLoadSources],
	execute: ({ key }) =>
		getCostSources().pipe(settleTo((result) => Message.CompletedLoadSources({ key, result }))),
})

export const FetchCostTotals = Command.define("FetchCostTotals", {
	args: { key: Schema.String, input: WindowInput },
	messages: [Message.CompletedLoadTotals],
	execute: ({ key, input }) =>
		getCostTotals({ data: windowOf(input) }).pipe(
			settleTo((result) => Message.CompletedLoadTotals({ key, result })),
		),
})

export const FetchCostTimeseries = Command.define("FetchCostTimeseries", {
	args: { key: Schema.String, input: TimeseriesInput },
	messages: [Message.CompletedLoadTimeseries],
	execute: ({ key, input }) =>
		getCostTimeseries({
			data: { ...windowOf(input), groupBy: input.groupBy, limit: input.limit },
		}).pipe(settleTo((result) => Message.CompletedLoadTimeseries({ key, result }))),
})

export const FetchCostBreakdown = Command.define("FetchCostBreakdown", {
	args: { key: Schema.String, input: BreakdownInput },
	messages: [Message.CompletedLoadBreakdown],
	execute: ({ key, input }) =>
		getCostBreakdown({
			data: { ...windowOf(input), groupBy: input.groupBy, sortBy: input.sortBy, limit: input.limit },
		}).pipe(settleTo((result) => Message.CompletedLoadBreakdown({ key, result }))),
})

/** Per dimension, the filters its own facet reads under: every other dimension's, never its own. */
export const FacetsInput = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	filters: Schema.Struct(perDimension(() => Schema.optional(CostFilters))),
	limit: Schema.Number,
})
export type FacetsInput = typeof FacetsInput.Type

/** The filter rail's values: one breakdown per dimension, read side by side. */
export const FetchCostFacets = Command.define("FetchCostFacets", {
	args: { key: Schema.String, input: FacetsInput },
	messages: [Message.CompletedLoadFacets],
	execute: ({ key, input }) =>
		Effect.all(
			perDimension((groupBy) =>
				Effect.map(
					getCostBreakdown({
						data: {
							...windowOf({
								startTime: input.startTime,
								endTime: input.endTime,
								filters: input.filters[groupBy],
							}),
							groupBy,
							sortBy: "cost",
							limit: input.limit,
						},
					}),
					(response) => response.rows,
				),
			),
			{ concurrency: "unbounded" },
		).pipe(settleTo((result) => Message.CompletedLoadFacets({ key, result }))),
})

/** The org's service links: a Postgres read, nothing from the warehouse. */
export const FetchCostServiceLinks = Command.define("FetchCostServiceLinks", {
	messages: [Message.CompletedLoadServiceLinks],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.costServiceLinks.list()).pipe(
		settleTo((result) => Message.CompletedLoadServiceLinks({ result })),
	),
})

export const ReadCostGrants = Command.define("ReadCostGrants", {
	messages: [Message.CompletedReadGrants],
	execute: Effect.map(readSessionGrants, (grants) => Message.CompletedReadGrants({ grants })),
})

// A credential's save and removal answer with their provider: the page reads only whether they worked.

/** Saves the org's OpenRouter management key, which makes (or keeps) its cost source. */
export const SaveOpenRouterCostKey = Command.define("SaveOpenRouterCostKey", {
	args: { apiKey: Schema.String },
	messages: [Message.CompletedSaveCredential],
	execute: ({ apiKey }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.openRouterCost.set({ payload: new OpenRouterKeyUpdateRequest({ apiKey }) }),
		).pipe(
			Effect.asVoid,
			settleTo((result) => Message.CompletedSaveCredential({ provider: "openrouter", result })),
		),
})

export const RemoveOpenRouterCostKey = Command.define("RemoveOpenRouterCostKey", {
	messages: [Message.CompletedRemoveCredential],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.openRouterCost.remove()).pipe(
		Effect.asVoid,
		settleTo((result) => Message.CompletedRemoveCredential({ provider: "openrouter", result })),
	),
})

/** Saves the org's Cloudflare API token, which makes (or keeps) its cost source. */
export const SaveCloudflareCostToken = Command.define("SaveCloudflareCostToken", {
	args: { apiToken: Schema.String },
	messages: [Message.CompletedSaveCredential],
	execute: ({ apiToken }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.cloudflareCost.set({ payload: new CloudflareCostTokenRequest({ apiToken }) }),
		).pipe(
			Effect.asVoid,
			settleTo((result) => Message.CompletedSaveCredential({ provider: "cloudflare", result })),
		),
})

export const RemoveCloudflareCostToken = Command.define("RemoveCloudflareCostToken", {
	messages: [Message.CompletedRemoveCredential],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.cloudflareCost.remove()).pipe(
		Effect.asVoid,
		settleTo((result) => Message.CompletedRemoveCredential({ provider: "cloudflare", result })),
	),
})

/** Saves the org's Anthropic Admin API key, which makes (or keeps) its cost source. */
export const SaveAnthropicCostKey = Command.define("SaveAnthropicCostKey", {
	args: { apiKey: Schema.String },
	messages: [Message.CompletedSaveCredential],
	execute: ({ apiKey }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.anthropicCost.set({ payload: new AnthropicCostKeyRequest({ apiKey }) }),
		).pipe(
			Effect.asVoid,
			settleTo((result) => Message.CompletedSaveCredential({ provider: "anthropic", result })),
		),
})

export const RemoveAnthropicCostKey = Command.define("RemoveAnthropicCostKey", {
	messages: [Message.CompletedRemoveCredential],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.anthropicCost.remove()).pipe(
		Effect.asVoid,
		settleTo((result) => Message.CompletedRemoveCredential({ provider: "anthropic", result })),
	),
})

/** Saves the org's OpenAI Admin API key, which makes (or keeps) its cost source. */
export const SaveOpenAiCostKey = Command.define("SaveOpenAiCostKey", {
	args: { apiKey: Schema.String },
	messages: [Message.CompletedSaveCredential],
	execute: ({ apiKey }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.openaiCost.set({ payload: new OpenAiCostKeyRequest({ apiKey }) }),
		).pipe(
			Effect.asVoid,
			settleTo((result) => Message.CompletedSaveCredential({ provider: "openai", result })),
		),
})

export const RemoveOpenAiCostKey = Command.define("RemoveOpenAiCostKey", {
	messages: [Message.CompletedRemoveCredential],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.openaiCost.remove()).pipe(
		Effect.asVoid,
		settleTo((result) => Message.CompletedRemoveCredential({ provider: "openai", result })),
	),
})

/** Saves the org's Morph API key, which makes (or keeps) its cost source. */
export const SaveMorphCostKey = Command.define("SaveMorphCostKey", {
	args: { apiKey: Schema.String },
	messages: [Message.CompletedSaveCredential],
	execute: ({ apiKey }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.morphCost.set({ payload: new MorphCostKeyRequest({ apiKey }) }),
		).pipe(
			Effect.asVoid,
			settleTo((result) => Message.CompletedSaveCredential({ provider: "morph", result })),
		),
})

export const RemoveMorphCostKey = Command.define("RemoveMorphCostKey", {
	messages: [Message.CompletedRemoveCredential],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.morphCost.remove()).pipe(
		Effect.asVoid,
		settleTo((result) => Message.CompletedRemoveCredential({ provider: "morph", result })),
	),
})

/** The org's GitHub installations, with which can supply cost. */
export const FetchGithubCostInstallations = Command.define("FetchGithubCostInstallations", {
	args: { request: Schema.Number },
	messages: [Message.CompletedLoadGithubInstallations],
	execute: ({ request }) =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.githubCost.list()).pipe(
			settleTo((result) => Message.CompletedLoadGithubInstallations({ request, result })),
		),
})

/** Makes the installation's cost source, once GitHub lets Maple read its billing report. */
export const AddGithubCostSource = Command.define("AddGithubCostSource", {
	args: { installationId: VcsInstallationId },
	messages: [Message.CompletedAddGithubSource],
	execute: ({ installationId }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.githubCost.add({ params: { installationId } }),
		).pipe(settleTo((result) => Message.CompletedAddGithubSource({ installationId, result }))),
})

export const RemoveGithubCostSource = Command.define("RemoveGithubCostSource", {
	args: { installationId: VcsInstallationId },
	messages: [Message.CompletedRemoveGithubSource],
	execute: ({ installationId }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.githubCost.remove({ params: { installationId } }),
		).pipe(settleTo((result) => Message.CompletedRemoveGithubSource({ result }))),
})

/** Whether the org has a Vercel team connected, and whether it is a cost source already. */
export const FetchVercelCostStatus = Command.define("FetchVercelCostStatus", {
	args: { key: Schema.String },
	messages: [Message.CompletedLoadVercelStatus],
	execute: ({ key }) =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.vercelCost.status()).pipe(
			settleTo((result) => Message.CompletedLoadVercelStatus({ key, result })),
		),
})

/** Makes the connected Vercel team a cost source, once Vercel let its token read the billing. */
export const AddVercelCostSource = Command.define("AddVercelCostSource", {
	// The team the dialog showed: the API refuses the add when another one is connected by now.
	args: { teamId: Schema.String },
	messages: [Message.CompletedAddVercel],
	execute: ({ teamId }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.vercelCost.add({ payload: new VercelCostAddRequest({ teamId }) }),
		).pipe(settleTo((result) => Message.CompletedAddVercel({ result }))),
})

export const RemoveVercelCostSource = Command.define("RemoveVercelCostSource", {
	messages: [Message.CompletedRemoveVercel],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.vercelCost.remove()).pipe(
		settleTo((result) => Message.CompletedRemoveVercel({ result })),
	),
})

// PlanetScale's source reads through the integration's connection: no command of it carries a secret.

/** Whether the org has PlanetScale connected, whether it can read invoices, and whether it is a source already. */
export const FetchPlanetScaleCostStatus = Command.define("FetchPlanetScaleCostStatus", {
	args: { key: Schema.String },
	messages: [Message.CompletedLoadPlanetScaleStatus],
	execute: ({ key }) =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.planetScaleCost.status()).pipe(
			settleTo((result) => Message.CompletedLoadPlanetScaleStatus({ key, result })),
		),
})

/** Makes the connected PlanetScale organization a cost source, once PlanetScale let the connection list its invoices. */
export const AddPlanetScaleCostSource = Command.define("AddPlanetScaleCostSource", {
	// The organization the dialog showed: the API refuses the add when another one is bound by now.
	args: { organization: Schema.String },
	messages: [Message.CompletedAddPlanetScale],
	execute: ({ organization }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.planetScaleCost.add({ payload: new PlanetScaleCostAddRequest({ organization }) }),
		).pipe(settleTo((result) => Message.CompletedAddPlanetScale({ result }))),
})

export const RemovePlanetScaleCostSource = Command.define("RemovePlanetScaleCostSource", {
	messages: [Message.CompletedRemovePlanetScale],
	execute: Effect.flatMap(MapleInternalApiClient, (client) => client.planetScaleCost.remove()).pipe(
		settleTo((result) => Message.CompletedRemovePlanetScale({ result })),
	),
})

// A GCP source reads through a connection's reader account: no command of it carries a secret.

/** The org's GCP connections, with each one's reader account, and the billing exports it reads. */
export const FetchGcpCostStatus = Command.define("FetchGcpCostStatus", {
	args: { key: Schema.String },
	messages: [Message.CompletedLoadGcpStatus],
	execute: ({ key }) =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.gcpCost.status()).pipe(
			settleTo((result) => Message.CompletedLoadGcpStatus({ key, result })),
		),
})

/** Saves a billing export as a cost source, read through the connection named. */
export const AddGcpCostSource = Command.define("AddGcpCostSource", {
	args: { connectorId: GcpConnectorId, tableRef: Schema.String },
	messages: [Message.CompletedAddGcp],
	execute: ({ connectorId, tableRef }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.gcpCost.add({ payload: new GcpCostAddRequest({ connectorId, tableRef }) }),
		).pipe(settleTo((result) => Message.CompletedAddGcp({ result }))),
})

export const RemoveGcpCostSource = Command.define("RemoveGcpCostSource", {
	args: { exportId: Schema.String },
	messages: [Message.CompletedRemoveGcp],
	execute: ({ exportId }) =>
		Effect.flatMap(MapleInternalApiClient, (client) =>
			client.gcpCost.remove({ params: { exportId } }),
		).pipe(settleTo((result) => Message.CompletedRemoveGcp({ result }))),
})
