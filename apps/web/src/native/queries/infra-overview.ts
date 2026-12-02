// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The infra overview's reads: the presence probe over its window (the sidebar's cache entry when the
 * windows match) and one summary read per source. Each carries `InfraTag`, so Reload refetches them.
 */
import { InfraSurfaceLiteral } from "@maple/domain/http"
import { Command, Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { getAwsInfraFleet } from "@maple/web-data/warehouse/aws-infra"
import { getCloudflareZones } from "@maple/web-data/warehouse/cloudflare-infra"
import { getGcpInfraFleet } from "@maple/web-data/warehouse/gcp-infra"
import { containersSummary, listHosts, podsSummary } from "@maple/web-data/warehouse/infra"
import { getRailwayServices } from "@maple/web-data/warehouse/railway-infra"
import { getServiceMapPlanetScale } from "@maple/web-data/warehouse/service-map"
import { getSupabaseProjects } from "@maple/web-data/warehouse/supabase-infra"
import { getVercelProjects } from "@maple/web-data/warehouse/vercel-infra"
import { Array as Arr, Effect, Option, Schema } from "effect"
import { loadInfraPresence } from "../../data/infra-surfaces"
import { IntegrationStatuses } from "../../data/integration-statuses"
import type { TimeWindow } from "../../data/time-range"
import { gcpFleet } from "../../page/infra-integrations/gcp/tabs"
import { HOST_LIST_LIMIT } from "../../page/infra/kit/host-scopes"
import { SourceId, SourceReading } from "../pages/infra/overview/sources"
import { summarizeAws } from "../pages/infra/overview/summarize-aws"
import {
	summarizeCloudflare,
	summarizeContainers,
	summarizeGcp,
	summarizeHosts,
	summarizePlanetScale,
	summarizePods,
	summarizeRailway,
	summarizeSupabase,
	summarizeVercel,
} from "../pages/infra/overview/summaries"
import { InfraTag } from "./infra"

const WindowFields = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }

/** The probe for the page's window; a new window keeps showing the last answer while it reads. */
export class ReadInfraPresence extends Query.Service<ReadInfraPresence>()("maple/ReadInfraPresence", {
	args: WindowFields,
	success: Schema.Array(InfraSurfaceLiteral),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag],
}) {
	static readonly layer = this.toLayer(({ orgId, startTime, endTime }) =>
		Effect.mapError(loadInfraPresence(orgId, { startTime, endTime }), toLoadFailure),
	)
}

/** The source reads alone: "Needs attention"'s Try again refetches them, not the probe. */
export const OverviewSourcesTag = Query.Tag("infra/overview-sources")

export class RetryInfraOverview extends Command.Service<RetryInfraOverview>()("infra/RetryOverview", {
	invalidates: () => [OverviewSourcesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const reading = (summary: SourceReading["summary"]): SourceReading => ({ summary })

/** One source's read and its summary. */
const readSource = (source: SourceId, window: TimeWindow) => {
	const data = { startTime: window.startTime, endTime: window.endTime }
	switch (source) {
		case "hosts":
			return Effect.map(listHosts({ data: { ...data, limit: HOST_LIST_LIMIT } }), (response) =>
				reading(summarizeHosts(response.data, window.endTime)),
			)
		case "containers":
			return Effect.map(containersSummary({ data }), (counts) => reading(summarizeContainers(counts)))
		case "kubernetes":
			return Effect.map(podsSummary({ data }), (counts) => reading(summarizePods(counts)))
		case "cloudflare":
			return Effect.map(getCloudflareZones({ data }), ({ zones }) =>
				reading(summarizeCloudflare(zones)),
			)
		case "railway":
			return Effect.map(getRailwayServices({ data }), ({ services }) =>
				reading(summarizeRailway(services)),
			)
		case "vercel":
			return Effect.map(getVercelProjects({ data }), ({ projects }) =>
				reading(summarizeVercel(projects)),
			)
		// Discovery names the projects; without it the findings fall back to refs.
		case "supabase":
			return Effect.gen(function* () {
				const { projects } = yield* getSupabaseProjects({ data })
				const status = yield* Effect.option((yield* IntegrationStatuses).supabase())
				const names = new Map(
					Option.match(status, {
						onNone: () => [],
						onSome: ({ projects: discovered }) =>
							Arr.map(discovered, (project): readonly [string, string] => [
								project.ref,
								project.name,
							]),
					}),
				)
				return reading(summarizeSupabase(projects, names))
			})
		case "planetscale":
			return Effect.map(getServiceMapPlanetScale({ data }), ({ databases }) =>
				reading(summarizePlanetScale(databases)),
			)
		case "gcp":
			return Effect.map(getGcpInfraFleet({ data }), ({ services }) =>
				reading(summarizeGcp(gcpFleet(services))),
			)
		case "aws":
			return Effect.map(getAwsInfraFleet({ data }), ({ kinds }) => reading(summarizeAws(kinds)))
	}
}

/** One source's summary over the window; `summary` is `null` when it answered with nothing readable. */
export class ReadInfraSource extends Query.Service<ReadInfraSource>()("maple/ReadInfraSource", {
	args: { ...WindowFields, source: SourceId },
	success: SourceReading,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [InfraTag, OverviewSourcesTag],
}) {
	static readonly layer = this.toLayer(({ source, startTime, endTime }) =>
		Effect.mapError(readSource(source, { startTime, endTime }), toLoadFailure),
	)
}
