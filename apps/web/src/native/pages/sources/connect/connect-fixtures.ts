// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/sources/new` on fixture data, for its tests and lab entries: no API, writes never answer. */
import { Component } from "@effect/ui"
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Layer, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { overviewOf } from "../../../../page/integrations/derive"
import { defaultSourceName } from "../../../../page/sources/kit/platforms"
import * as Rules from "../../../../page/sources/kit/rules"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListSources } from "../../../queries/sources"
import { INTEGRATIONS_NOW } from "../../integrations/fixture-data"
import { hubFixtureData } from "../../integrations/hub-fixtures"
import type { StatusAnswers } from "../../integrations/hub-states"
import { awsLayer } from "../../integrations/providers/aws-fixtures"
import { prometheusLayer } from "../../integrations/providers/prometheus-fixtures"
import { planetscaleFlowSpec } from "../../integrations/providers/planetscale-flow"
import {
	initPlanetscaleCard,
	PlanetscaleOrganizations,
	SetPlanetscaleMetricsToken,
} from "../../integrations/providers/planetscale-model"
import { gcpFlowSpec } from "../../integrations/providers/gcp-flow"
import { initFlowConfigure, initGcpDraft } from "../../integrations/providers/gcp-model"
import {
	CreateGcpConnector,
	GcpFleet,
	GcpInventory,
	GcpLogVolume,
	GcpSetupScripts,
	ReadGcpRemoved,
	WriteGcpRemoved,
} from "../../integrations/providers/gcp-queries"
import { awsFlowSpec } from "../../integrations/providers/aws-flow"
import { CreateAwsConnection, initAwsCard } from "../../integrations/providers/aws-model"
import { prometheusFlowSpec } from "../../integrations/providers/prometheus-flow"
import { initPrometheusCard } from "../../integrations/providers/prometheus-model"
import { vercelLayer } from "../../integrations/providers/vercel-fixtures"
import { railwayLayer } from "../../integrations/providers/railway-fixtures"
import { railwayFlowSpec } from "../../integrations/providers/railway-flow"
import { initRailwayCard } from "../../integrations/providers/railway-model"
import { cloudflareFlowSpec } from "../../integrations/providers/cloudflare-flow"
import { initCloudflareCard } from "../../integrations/providers/cloudflare-model"
import { githubFlowSpec } from "../../integrations/providers/github-flow"
import { initGithubCard } from "../../integrations/providers/github-model"
import { supabaseLayer } from "../../integrations/providers/supabase-fixtures"
import { supabaseFlowSpec } from "../../integrations/providers/supabase-flow"
import { initSupabaseCard } from "../../integrations/providers/supabase-model"
import { AsyncData } from "foldkit"
import type { ProviderCardProps } from "../../integrations/detail/provider-card"
import { type StatusResults, statusesOf } from "../../integrations/statuses"
import { RetrySources } from "../list-messages"
import { connectImpl } from "./ConnectPage"
import { type ConnectCase, createdSource } from "./connect-states"
import { ConnectDef, type ConnectProps } from "./def"
import { genericFlowOf, hasOwnFlow } from "./generic-flow"
import type { FlowSpec } from "./flow"
import { CreateSource, PollCreatedSource, ReadCreatedSource } from "./messages"

const grantsOf = (c: ConnectCase) =>
	c.grants === "loading"
		? Effect.never
		: Effect.succeed(c.grants === "member" ? Policy.grantsOf(["org:member"]) : Policy.allPermissions)

/** The page's reads as the case has them; every write never answers, so a test drives them itself. */
export const connectFixtureData = (c: ConnectCase) => {
	const statuses = c.statuses ?? {}
	return Layer.mergeAll(
		hubFixtureData({ statuses }),
		prometheusLayer(statuses.scrapeTargets === undefined ? {} : { status: statuses.scrapeTargets }),
		awsLayer(statuses.aws === undefined ? {} : { status: statuses.aws }),
		vercelLayer(statuses.vercel === undefined ? {} : { status: statuses.vercel }),
		railwayLayer(statuses.railway === undefined ? {} : { status: statuses.railway }),
		supabaseLayer(statuses.supabase === undefined ? {} : { status: statuses.supabase }),
		PlanetscaleOrganizations.toLayer(() => Effect.never),
		CreateGcpConnector.toLayer(() => Effect.never),
		CreateAwsConnection.toLayer(() => Effect.never),
		GcpLogVolume.toLayer(() => Effect.never),
		GcpFleet.toLayer(() => Effect.never),
		GcpInventory.toLayer(() => Effect.never),
		GcpSetupScripts.toLayer(() => Effect.never),
		ReadGcpRemoved.toLayer(() => Effect.succeed([])),
		WriteGcpRemoved.toLayer(() => Effect.void),
		SetPlanetscaleMetricsToken.toLayer(() => Effect.never),
		ReadSessionGrants.toLayer(() => grantsOf(c)),
		ListSources.toLayer(() =>
			c.list === undefined || c.list === "loading" ? Effect.never : Effect.succeed(c.list),
		),
		ReadCreatedSource.toLayer(() => {
			const { secret: _secret, ...source } = createdSource(c.created === "receiving")
			return Effect.succeed(source)
		}),
		CreateSource.toLayer(() => Effect.never),
		PollCreatedSource.toLayer(() => Effect.void),
		RetrySources.toLayer(() => Effect.void),
	)
}

/** Every service the page needs, app requests dropped: no root to answer them. */
export const connectFixtureLayer = (c: ConnectCase) =>
	Layer.mergeAll(
		connectFixtureData(c),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The page's props at the case's route, in `orgId` at UTC on a desktop viewport. */
export const connectFixtureProps = (orgId: string, c: ConnectCase): ConnectProps => ({
	search: {
		...(c.platform !== undefined && { platform: c.platform }),
		...(c.integration !== undefined && { integration: c.integration }),
	},
	...(c.host !== undefined && { host: c.host }),
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: c.grants !== undefined }),
	media: DESKTOP_MEDIA,
})

/** The status answers as the components read them: answered slots succeed, the rest are out. */
const resultsOf = (answers: StatusAnswers): StatusResults => {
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

/** A provider card's props as the flow host passes them on the page's first render. */
const FLOW_CARD_PROPS: ProviderCardProps = {
	integration: "cloudflare",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: Policy.allPermissions,
	isStarting: false,
	isAttemptOut: false,
	disconnect: { open: false, isPending: false },
	connectedVersion: 0,
}

/** What the flow would have reported by the time the page draws (a server render runs no subscription). */
export const reportedSpecOf = (c: ConnectCase): FlowSpec | null => {
	const statuses = c.statuses ?? {}
	const ok = <A>(answer: Readonly<{ ok: A }> | Readonly<{ failed: unknown }> | undefined): A | null =>
		answer !== undefined && "ok" in answer ? answer.ok : null
	if (c.integration === undefined) return null
	if (c.integration === "railway") return railwayFlowSpec(ok(statuses.railway), initRailwayCard())
	if (c.integration === "supabase")
		return supabaseFlowSpec({
			props: { ...FLOW_CARD_PROPS, integration: "supabase" },
			model: initSupabaseCard(),
			status: ok(statuses.supabase),
			metrics: { key: null, data: AsyncData.Loading() },
			nowMs: INTEGRATIONS_NOW,
		})
	if (c.integration === "github")
		return githubFlowSpec({
			props: { ...FLOW_CARD_PROPS, integration: "github" },
			model: initGithubCard(),
			status: ok(statuses.github),
		})
	if (c.integration === "prometheus" || c.integration === "warpstream")
		return prometheusFlowSpec({
			integration: c.integration,
			model: initPrometheusCard(),
			targets: Arr.filter(
				ok(statuses.scrapeTargets) ?? [],
				(target) => target.target_type === "prometheus",
			),
			latest: null,
			hasAddedTarget: c.hasAddedTarget === true,
		})
	if (c.integration === "planetscale")
		return planetscaleFlowSpec({
			model: initPlanetscaleCard(),
			status: ok(statuses.planetscale),
			databases: ok(statuses.planetscaleDatabases),
			isStarting: false,
			nowMs: INTEGRATIONS_NOW,
		})
	if (c.integration === "gcp")
		return gcpFlowSpec({
			draft: initGcpDraft(),
			configure: initFlowConfigure(),
			connectors: ok(statuses.gcp)?.connectors ?? [],
			nowMs: INTEGRATIONS_NOW,
		})
	if (c.integration === "aws") return awsFlowSpec(initAwsCard(), ok(statuses.aws), INTEGRATIONS_NOW)
	if (c.integration === "cloudflare")
		return cloudflareFlowSpec({
			props: FLOW_CARD_PROPS,
			model: initCloudflareCard({ connects: 0, attempt: 0, closed: 0 }),
			status: ok(statuses.cloudflare),
			usage: null,
			nowMs: INTEGRATIONS_NOW,
		})
	return hasOwnFlow(c.integration)
		? null
		: genericFlowOf(overviewOf(statusesOf(resultsOf(statuses)), INTEGRATIONS_NOW, c.integration))
}

/** The page in the case's state: its form, the created source, the step and the reported flow. */
export const seededConnectPage = (c: ConnectCase) =>
	ConnectDef.make({
		...connectImpl,
		init: ($) =>
			$.set({
				search: c.search ?? "",
				name: c.name ?? (c.platform === undefined ? "" : defaultSourceName(c.platform)),
				isAdvancedOpen: c.isAdvancedOpen === true,
				rules: Rules.init(null, false),
				isSaving: c.isSaving === true,
				created: Option.getOrNull(
					Option.map(Option.fromNullishOr(c.created), () => {
						const { secret, ...source } = createdSource(false)
						return { source, secret }
					}),
				),
				spec: reportedSpecOf(c),
				stage: c.stage ?? "connect",
				hasAddedTarget: c.hasAddedTarget === true,
			}),
	})

/** The page on fixture data with the real app requests, for the shell lab, which mounts it as an island. */
export const connectIslandFixturePage = (c: ConnectCase) =>
	seededConnectPage(c).pipe(Component.provide([connectFixtureData(c), ...appRequestsLayer]))
