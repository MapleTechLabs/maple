// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The integrations hub on fixture data, for its tests and lab entries: no API, no writes. */
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import {
	IntegrationsCustomer,
	ReadDataSourcesFlag,
	ReadIntegrationsClock,
	SearchConsoleSites,
} from "../../queries/integrations"
import { ReadSessionGrants } from "../../queries/session-grants"
import { INTEGRATIONS_NOW } from "./fixture-data"
import { RetryStatuses, STATUS_QUERY } from "./hub-messages"
import type { HubAnswers, StatusAnswers } from "./hub-states"
import type { StatusResults } from "./statuses"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { AsyncResult } from "effect/reactivity"
import { initDetail } from "./detail/connect-flow"
import { ConnectWindow } from "./detail/connect-window"
import { CompleteOAuthReturn, DisconnectIntegration, TrackIntegration } from "./detail/detail-commands"
import { ConnectFleet } from "./providers/fleet"
import {
	PrimeSearchConsole,
	RetrySearchConsoleSites,
	SaveSearchConsoleSites,
} from "./providers/search-console"
import { SaveLinearFeatures } from "./providers/linear"
import {
	CloudflareUsage,
	PrimeCloudflare,
	RefreshCloudflareUsage,
	SaveCloudflareFeatures,
	SaveCloudflareZones,
} from "./providers/cloudflare-model"
import { LoadChartRuntime } from "../../queries/chart-env"
import { IntegrationsHubDef, integrationsHubImpl } from "./IntegrationsHubPage"

const answer = <A, E>(value: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	value === undefined ? Effect.never : "ok" in value ? Effect.succeed(value.ok) : Effect.fail(value.failed)

/** Each status query answering as `answers` has it; a missing one never answers. */
const statusLayers = ({ statuses }: HubAnswers) =>
	Layer.mergeAll(
		STATUS_QUERY.cloudflare.toLayer(() => answer(statuses.cloudflare)),
		STATUS_QUERY.railway.toLayer(() => answer(statuses.railway)),
		STATUS_QUERY.vercel.toLayer(() => answer(statuses.vercel)),
		STATUS_QUERY.planetscale.toLayer(() => answer(statuses.planetscale)),
		STATUS_QUERY.planetscaleDatabases.toLayer(() => answer(statuses.planetscaleDatabases)),
		STATUS_QUERY.gcp.toLayer(() => answer(statuses.gcp)),
		STATUS_QUERY.aws.toLayer(() => answer(statuses.aws)),
		STATUS_QUERY.supabase.toLayer(() => answer(statuses.supabase)),
		STATUS_QUERY.linear.toLayer(() => answer(statuses.linear)),
		STATUS_QUERY.github.toLayer(() => answer(statuses.github)),
		STATUS_QUERY.searchConsole.toLayer(() => answer(statuses.searchConsole)),
		STATUS_QUERY.fleet.toLayer(() => answer(statuses.fleet)),
		STATUS_QUERY.chat.toLayer(() => answer(statuses.chat)),
		STATUS_QUERY.scrapeTargets.toLayer(() => answer(statuses.scrapeTargets)),
		STATUS_QUERY.dataSources.toLayer(() => answer(statuses.dataSources)),
	)

/** The hub's data as `answers` has it; the customer never answers (the rail shows no data platform row). */
export const hubFixtureData = (answers: HubAnswers) =>
	Layer.mergeAll(
		statusLayers(answers),
		ReadIntegrationsClock.toLayer(() => Effect.succeed(INTEGRATIONS_NOW)),
		IntegrationsCustomer.toLayer(() => Effect.never),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? Policy.allPermissions)),
		ReadDataSourcesFlag.toLayer(() => Effect.succeed(answers.hasDataSources ?? true)),
		RetryStatuses.toLayer(() => Effect.void),
		ConnectWindow.inert,
		CompleteOAuthReturn.toLayer(() => Effect.succeed(null)),
		DisconnectIntegration.toLayer(({ integration }) => Effect.succeed(integration)),
		TrackIntegration.toLayer(() => Effect.void),
		SaveLinearFeatures.toLayer(() => Effect.void),
		ConnectFleet.toLayer(() => Effect.never),
		SearchConsoleSites.toLayer(() => Effect.never),
		SaveSearchConsoleSites.toLayer(() => Effect.void),
		PrimeSearchConsole.toLayer(() => Effect.void),
		RetrySearchConsoleSites.toLayer(() => Effect.void),
		// Cloudflare's usage never answers here (its card's own fixtures answer it); writes do nothing.
		CloudflareUsage.toLayer(() => Effect.never),
		RefreshCloudflareUsage.toLayer(() => Effect.void),
		PrimeCloudflare.toLayer(() => Effect.succeed({ isConnected: true, isOk: true })),
		SaveCloudflareZones.toLayer(() => Effect.void),
		SaveCloudflareFeatures.toLayer(() => Effect.void),
		LoadChartRuntime.toLayer(() => Effect.succeed({})),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const hubFixtureLayer = (answers: HubAnswers) =>
	Layer.mergeAll(
		hubFixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The hub's props in `orgId` at UTC on a desktop viewport; on a session when `answers` names grants or the flag. */
export const hubFixtureProps = (orgId: string, answers: HubAnswers) => ({
	search: {},
	context: fixtureNativeContext({
		orgId,
		timeZone: "UTC",
		requiresSession: answers.grants !== undefined || answers.hasDataSources !== undefined,
	}),
	media: DESKTOP_MEDIA,
})

/** The hub entered with the filter `answers` names. */
export const seededHubPage = (answers: HubAnswers) =>
	IntegrationsHubDef.make({
		...integrationsHubImpl,
		init: ($) => $.set({ filter: answers.filter ?? "all", hasReadSearch: false, ...initDetail() }),
	})

/** The hub on fixture data with the real app requests, for the shell lab, which mounts it as an island. */
export const hubIslandFixturePage = (answers: HubAnswers) =>
	seededHubPage(answers).pipe(Component.provide([hubFixtureData(answers), ...appRequestsLayer]))

/** The status answers as the components read them: answered slots succeed, the rest are out. */
export const statusResultsOf = (answers: StatusAnswers): StatusResults => {
	const result = <A>(
		value: Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined,
	): AsyncResult.AsyncResult<A, LoadFailure> =>
		value === undefined
			? AsyncResult.initial(true)
			: "ok" in value
				? AsyncResult.success(value.ok)
				: AsyncResult.fail(value.failed)
	return {
		cloudflare: result(answers.cloudflare),
		railway: result(answers.railway),
		vercel: result(answers.vercel),
		planetscale: result(answers.planetscale),
		planetscaleDatabases: result(answers.planetscaleDatabases),
		gcp: result(answers.gcp),
		aws: result(answers.aws),
		supabase: result(answers.supabase),
		linear: result(answers.linear),
		github: result(answers.github),
		searchConsole: result(answers.searchConsole),
		fleet: result(answers.fleet),
		chat: result(answers.chat),
		scrapeTargets: result(answers.scrapeTargets),
		dataSources: result(answers.dataSources),
	}
}
