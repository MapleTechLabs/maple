// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The recommendation page on fixture data, for its tests and lab entries: no API, no writes. */
import type { V2Recommendation } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import { Navigate, ShowToast } from "../../app-requests"
import { Outbox } from "../../outbox"
import { ListRecommendations } from "../../queries/recommendations"
import { ReadSessionGrants } from "../../queries/session-grants"
import { CreateMapping, DismissRecommendation, ReopenRecommendation } from "./messages"
import { RecommendationPageNoDeps, RetryRecommendations } from "./RecommendationPage"

/** Every service the page needs; the list answers with `list`, or never (a page still loading). */
export const recommendationFixtureLayer = (
	list: Effect.Effect<ReadonlyArray<V2Recommendation>, LoadFailure> | null,
) =>
	Layer.mergeAll(
		ListRecommendations.toLayer(() => list ?? Effect.never),
		ReadSessionGrants.toLayer(() => Effect.succeed(null)),
		CreateMapping.toLayer(() => Effect.never),
		DismissRecommendation.toLayer(() => Effect.never),
		ReopenRecommendation.toLayer(() => Effect.never),
		RetryRecommendations.toLayer(() => Effect.void),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.make({ request: () => undefined, breadcrumbs: () => undefined }),
	)

/** The page with those fixtures provided, ready for a lab entry. */
export const recommendationFixturePage = (list: Parameters<typeof recommendationFixtureLayer>[0]) =>
	RecommendationPageNoDeps.pipe(Component.provide(recommendationFixtureLayer(list)))
