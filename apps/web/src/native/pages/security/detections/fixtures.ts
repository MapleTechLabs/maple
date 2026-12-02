// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Detections page on fixture data, for its tests and lab entries: no API, no writes. */
import { AuditTrailPersistenceError, type AuditDetectionListResponse } from "@maple/domain/http"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import { detectionsOf, noDetections } from "../../../../lab/security-detections-fixture"
import { appRequestsLayer } from "../../../app-requests"
import { ListDetections } from "../../../queries/security-detections"
import { type FixtureGrants, grantsLayer, SECURITY_NOW_MS, silentAppRequests } from "../fixtures"
import { DetectionsPageNoDeps } from "./DetectionsPage"
import { DeleteDetection, RetryDetections, SaveDetectionEnabled } from "./messages"

export type DetectionsFixture = Readonly<{
	grants: FixtureGrants
	/** The list's answer; `null` never answers (still loading). */
	list: Effect.Effect<AuditDetectionListResponse, LoadFailure> | null
}>

const fixtureData = ({ grants, list }: DetectionsFixture) =>
	Layer.mergeAll(
		grantsLayer(grants),
		ListDetections.toLayer(() => list ?? Effect.never),
		RetryDetections.toLayer(() => Effect.void),
		SaveDetectionEnabled.toLayer(() => Effect.never),
		DeleteDetection.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped. */
export const detectionsFixtureLayer = (fixture: DetectionsFixture) =>
	Layer.mergeAll(fixtureData(fixture), silentAppRequests)

/** The page on fixtures with the real app requests, for the shell lab's island. */
export const detectionsIslandFixturePage = (fixture: DetectionsFixture) =>
	DetectionsPageNoDeps.pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

const readFailed = toLoadFailure(
	new AuditTrailPersistenceError({ message: "The audit trail could not be read" }),
)

/** Each state the page draws, as the lab and the baselines name it. */
export const DETECTIONS_STATES: ReadonlyArray<readonly [string, DetectionsFixture]> = [
	["detections", { grants: "admin", list: Effect.succeed(detectionsOf(SECURITY_NOW_MS)) }],
	["detections-empty", { grants: "admin", list: Effect.succeed(noDetections) }],
	["detections-member", { grants: "member", list: null }],
	["detections-error", { grants: "admin", list: Effect.fail(readFailed) }],
]
