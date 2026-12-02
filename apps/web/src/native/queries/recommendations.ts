// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The org's instrumentation recommendations and attribute mappings, as queries keyed by org. */
import { V2AttributeMapping, V2Recommendation } from "@maple/domain/http/v2"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { IdleTtl } from "../../data/idle-ttl"
import { listAttributeMappings, listRecommendations } from "../../page/kit/recommendations"
import { cachedRead } from "./define"

/** Every query of recommendations; a triage write invalidates it. */
export const RecommendationsTag = Query.Tag("recommendations")
/** Every query of attribute mappings; applying a recommendation invalidates it. */
export const AttributeMappingsTag = Query.Tag("attributeMappings")

const RecommendationList = Schema.Array(V2Recommendation)

/** The list as a `ReadCache` read: a hovered link's preload and the page's first fetch share it. */
export const recommendationsRead = cachedRead({
	operation: "listRecommendations",
	idleTtlMs: IdleTtl.recommendations,
	schema: RecommendationList,
	orgId: ({ orgId }: { readonly orgId: string }) => orgId,
	input: () => ({}),
	load: () => Effect.mapError(listRecommendations, toLoadFailure),
})

/** Every page of the org's recommendations. */
export class ListRecommendations extends Query.Service<ListRecommendations>()("maple/ListRecommendations", {
	args: { orgId: Schema.String },
	success: RecommendationList,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [RecommendationsTag],
}) {
	static readonly layer = this.toLayer(recommendationsRead.fetcher)
}

/** Every page of the org's attribute mappings. */
export class ListAttributeMappings extends Query.Service<ListAttributeMappings>()(
	"maple/ListAttributeMappings",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(V2AttributeMapping),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [AttributeMappingsTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.mapError(listAttributeMappings, toLoadFailure))
}
