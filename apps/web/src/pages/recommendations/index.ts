// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../island"
import { INGESTION_HREF } from "./view"
import { RecommendationPage, RecommendationProps } from "./RecommendationPage"
import { preloadQuery } from "../../queries/define"
import { ListRecommendations } from "../../queries/recommendations"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const recommendationPageSpec: NativePageSpec<"Recommendation", typeof RecommendationProps.Type> = {
	routes: ["Recommendation"],
	key: (route) => route.recommendationKey,
	propsSchema: RecommendationProps,
	props: (route, envelope) => ({ recommendationKey: route.recommendationKey, ...envelope }),
	breadcrumbs: [{ label: "Ingestion", href: INGESTION_HREF }, { label: "Loading…" }],
	// Every recommendation link warms the one list the page reads.
	preload: (_route, envelope) => [preloadQuery(ListRecommendations, { orgId: envelope.context.orgId })],
}

/** `/recommendations/$recommendationKey`: one instance per recommendation. */
export const page = defineNativePage("Recommendation", RecommendationPage, recommendationPageSpec)
