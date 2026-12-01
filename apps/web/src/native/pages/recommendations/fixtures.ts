// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The recommendation page on fixture data, for its tests and lab entries: no API, no writes. */
import * as Policy from "@maple/domain/policy"
import { encodePublicId, PublicIdPrefixes, V2Recommendation } from "@maple/domain/http/v2"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer, Schema } from "effect"
import { Navigate, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import { ListRecommendations } from "../../queries/recommendations"
import { ReadSessionGrants } from "../../queries/session-grants"
import { CreateMapping, DismissRecommendation, ReopenRecommendation } from "./messages"
import { RecommendationPageNoDeps, RetryRecommendations } from "./RecommendationPage"

/** The fixture recommendation's id, also the route key that names it. */
export const FIXTURE_UUID = "0199a062-0000-7000-8000-000000000003"

/** Every service the page needs; the list answers with `list`, or never (a page still loading). */
export const recommendationFixtureLayer = (
	list: Effect.Effect<ReadonlyArray<V2Recommendation>, LoadFailure> | null,
) =>
	Layer.mergeAll(
		ListRecommendations.toLayer(() => list ?? Effect.never),
		// A viewer holding every permission, so the triage controls are live.
		ReadSessionGrants.toLayer(() => Effect.succeed(Policy.allPermissions)),
		CreateMapping.toLayer(() => Effect.never),
		DismissRecommendation.toLayer(() => Effect.never),
		ReopenRecommendation.toLayer(() => Effect.never),
		RetryRecommendations.toLayer(() => Effect.void),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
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
export const recommendationFixturePage = (list: Parameters<typeof recommendationFixtureLayer>[0]) =>
	RecommendationPageNoDeps.pipe(Component.provide(recommendationFixtureLayer(list)))

export type FixtureKind = "rename" | "double-emission" | "naming"
export type FixtureStatus = "open" | "dismissed" | "applied" | "resolved"

/** One recommendation as the API returns it, of `kind` in `status`. */
export const recommendationFixture = (kind: FixtureKind, status: FixtureStatus): V2Recommendation =>
	Schema.decodeSync(V2Recommendation)({
		id: encodePublicId(PublicIdPrefixes.recommendation, FIXTURE_UUID),
		object: "recommendation",
		number: 3,
		recommendation_key: `${kind}:peer.service`,
		kind,
		source_key: "peer.service",
		canonical_key: kind === "naming" ? null : "service.peer.name",
		status,
		usage_count: 41_027,
		opened_at: "2026-09-26T12:00:00.000Z",
		updated_at: "2026-10-01T09:00:00.000Z",
		resolved_at: null,
	})
