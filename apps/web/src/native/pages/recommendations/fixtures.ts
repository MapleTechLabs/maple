// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The recommendation page on fixture data, for its tests and lab entries: no API, no writes. */
import * as Policy from "@maple/domain/policy"
import { encodePublicId, PublicIdPrefixes, V2Recommendation } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer, Schema } from "effect"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import { ListRecommendations } from "../../queries/recommendations"
import { ReadSessionGrants } from "../../queries/session-grants"
import { CreateMapping, DismissRecommendation, ReopenRecommendation } from "./messages"
import { RecommendationPageNoDeps, RetryRecommendations } from "./RecommendationPage"

/** The fixture recommendation's id, also the route key that names it. */
export const FIXTURE_UUID = "0199a062-0000-7000-8000-000000000003"

type FixtureList = Effect.Effect<ReadonlyArray<V2Recommendation>, LoadFailure> | null

/** The page's data and writes; the list answers with `list`, or never (a page still loading). */
const fixtureData = (list: FixtureList) =>
	Layer.mergeAll(
		ListRecommendations.toLayer(() => list ?? Effect.never),
		// A viewer holding every permission, so the triage controls are live.
		ReadSessionGrants.toLayer(() => Effect.succeed(Policy.allPermissions)),
		CreateMapping.toLayer(() => Effect.never),
		DismissRecommendation.toLayer(() => Effect.never),
		ReopenRecommendation.toLayer(() => Effect.never),
		RetryRecommendations.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const recommendationFixtureLayer = (list: FixtureList) =>
	Layer.mergeAll(
		fixtureData(list),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/**
 * The fixture recommendation's page props, in `orgId` at UTC on a desktop viewport; with
 * `requiresSession`, the page's controls follow the grants query instead of holding every permission.
 */
export const recommendationFixtureProps = (orgId: string, requiresSession = false) => ({
	recommendationKey: FIXTURE_UUID,
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession }),
	media: DESKTOP_MEDIA,
})

/** The page with those fixtures provided, ready for a lab entry. */
export const recommendationFixturePage = (list: FixtureList) =>
	RecommendationPageNoDeps.pipe(Component.provide(recommendationFixtureLayer(list)))

/**
 * The page on fixture data with the real app requests: its toasts and navigations go out through
 * the island's `Outbox`, as in the app. For the shell lab, which mounts it as an island.
 */
export const recommendationIslandFixturePage = (list: FixtureList) =>
	RecommendationPageNoDeps.pipe(Component.provide([fixtureData(list), ...appRequestsLayer]))

export type FixtureKind = "rename" | "double-emission" | "naming"
export type FixtureStatus = "open" | "dismissed" | "applied" | "resolved"

/** An attribute key with no break point, as a vendor SDK can emit one. */
const WORST_SOURCE_KEY =
	"com.example.payments.checkout.instrumentation.legacy.upstream_dependency_service_name_v2_deprecated_do_not_use"
const WORST_CANONICAL_KEY = "service.peer.name.resolved.from.upstream.dependency.after.migration"

/**
 * One recommendation as the API returns it, of `kind` in `status`; `worst` swaps in the longest
 * keys and the largest counts the page can meet.
 */
export const recommendationFixture = (
	kind: FixtureKind,
	status: FixtureStatus,
	data: "demo" | "worst" = "demo",
): V2Recommendation => {
	const worst = data === "worst"
	const sourceKey = worst ? WORST_SOURCE_KEY : "peer.service"
	return Schema.decodeSync(V2Recommendation)({
		id: encodePublicId(PublicIdPrefixes.recommendation, FIXTURE_UUID),
		object: "recommendation",
		number: worst ? 98_765 : 3,
		recommendation_key: `${kind}:${sourceKey}`,
		kind,
		source_key: sourceKey,
		canonical_key: kind === "naming" ? null : worst ? WORST_CANONICAL_KEY : "service.peer.name",
		status,
		usage_count: worst ? 9_876_543_210 : 41_027,
		opened_at: "2026-09-26T12:00:00.000Z",
		updated_at: "2026-10-01T09:00:00.000Z",
		resolved_at: null,
	})
}
