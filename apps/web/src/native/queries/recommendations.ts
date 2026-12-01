// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The org's instrumentation recommendations and attribute mappings, as queries keyed by org. */
import { V2Recommendation } from "@maple/domain/http/v2"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../../platform/api-clients"
import { listRecommendations } from "../../page/kit/recommendations"

/** Every query of recommendations; a triage write invalidates it. */
export const RecommendationsTag = Query.Tag("recommendations")
/** Every query of attribute mappings; applying a recommendation invalidates it. */
export const AttributeMappingsTag = Query.Tag("attributeMappings")

/** Every page of the org's recommendations. */
export class ListRecommendations extends Query.Service<ListRecommendations>()("maple/ListRecommendations", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2Recommendation),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [RecommendationsTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return () =>
				listRecommendations.pipe(
					Effect.provideService(MapleApiV2Client, client),
					Effect.mapError(toLoadFailure),
				)
		}),
	)
}
