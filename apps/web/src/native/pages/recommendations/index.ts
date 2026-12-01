// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { isClerkAuthEnabled } from "../../../platform/auth-mode"
import { defineNativePage } from "../../island"
import { recommendationsRead } from "../../queries/recommendations"
import { INGESTION_HREF } from "./view"
import { RecommendationPage, RecommendationProps } from "./RecommendationPage"

/** `/recommendations/$recommendationKey`: one instance per recommendation. */
export const page = defineNativePage("Recommendation", RecommendationPage, {
	routes: ["Recommendation"],
	key: (route) => route.recommendationKey,
	propsSchema: RecommendationProps,
	props: (route, context) => ({
		recommendationKey: route.recommendationKey,
		orgId: context.orgId,
		timeZone: context.timeZone,
		requiresSession: isClerkAuthEnabled,
	}),
	breadcrumbs: [{ label: "Ingestion", href: INGESTION_HREF }, { label: "Loading…" }],
	// Every recommendation link warms the one list the page reads.
	preload: (_route, context) => [recommendationsRead.preload({ orgId: context.orgId })],
})
