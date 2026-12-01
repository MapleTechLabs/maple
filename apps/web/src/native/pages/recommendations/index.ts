// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../island"
import { recommendationsRead } from "../../queries/recommendations"
import { INGESTION_HREF } from "./view"
import { RecommendationPage, RecommendationProps } from "./RecommendationPage"

/** `/recommendations/$recommendationKey`: one instance per recommendation. */
export const page = defineNativePage("Recommendation", RecommendationPage, {
	routes: ["Recommendation"],
	key: (route) => route.recommendationKey,
	propsSchema: RecommendationProps,
	props: (route, envelope) => ({ recommendationKey: route.recommendationKey, ...envelope }),
	breadcrumbs: [{ label: "Ingestion", href: INGESTION_HREF }, { label: "Loading…" }],
	// Every recommendation link warms the one list the page reads.
	preload: (_route, envelope) => [recommendationsRead.preload({ orgId: envelope.context.orgId })],
})
