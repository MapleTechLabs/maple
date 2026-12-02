// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The detection editor on fixture data, for its tests and lab entries: no API, no writes. */
import { AuditDetectionInvalidError, type AuditDetectionListResponse } from "@maple/domain/http"
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import { Component } from "@effect/ui"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Stream } from "effect"
import {
	detectionDestinationsOf,
	detectionsOf,
	ON_CALL_ID,
} from "../../../../lab/security-detections-fixture"
import type { SecurityDetectionNewSearch } from "../../../../route/search"
import { appRequestsLayer } from "../../../app-requests"
import type { NativePageEnvelope } from "../../../context"
import { AlertDestinationRows } from "../../../queries/alerts"
import { ListDetections } from "../../../queries/security-detections"
import {
	type FixtureGrants,
	grantsLayer,
	SECURITY_NOW_MS,
	securityFixtureEnvelope,
	silentAppRequests,
} from "../fixtures"
import { formFromSearch } from "./derive"
import { type DetectionFormModel, seededDetectionFormPage } from "./DetectionFormPage"
import { RetryDetectionForm, SaveDetection } from "./messages"

export type DetectionFormFixture = Readonly<{
	grants: FixtureGrants
	search: SecurityDetectionNewSearch
	/** The org's detections, read when editing; `null` never answers. */
	existing: Effect.Effect<AuditDetectionListResponse, LoadFailure> | null
	destinations: ReadonlyArray<AlertDestinationRow> | null
	/** The Model as if those messages had already arrived. */
	seed?: Partial<DetectionFormModel>
}>

const fixtureData = (fixture: DetectionFormFixture) =>
	Layer.mergeAll(
		grantsLayer(fixture.grants),
		ListDetections.toLayer(() => fixture.existing ?? Effect.never),
		AlertDestinationRows.toLayer(() =>
			fixture.destinations === null ? Stream.never : Stream.make(fixture.destinations),
		),
		RetryDetectionForm.toLayer(() => Effect.void),
		SaveDetection.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped. */
export const detectionFormFixtureLayer = (fixture: DetectionFormFixture) =>
	Layer.mergeAll(fixtureData(fixture), silentAppRequests)

export const detectionFormFixturePage = (fixture: DetectionFormFixture) =>
	seededDetectionFormPage(fixture.seed ?? {})

/** The page on fixtures with the real app requests, for the shell lab's island. */
export const detectionFormIslandFixturePage = (fixture: DetectionFormFixture) =>
	detectionFormFixturePage(fixture).pipe(Component.provide([fixtureData(fixture), ...appRequestsLayer]))

export const detectionFormFixtureProps = <E extends NativePageEnvelope>(
	envelope: E,
	fixture: DetectionFormFixture,
) => ({ ...envelope, search: fixture.search })

export const detectionFormFixtureEnvelope = (fixture: DetectionFormFixture) =>
	detectionFormFixtureProps(securityFixtureEnvelope("org_lab"), fixture)

const now = SECURITY_NOW_MS
const destinations = [...detectionDestinationsOf("org_lab", now)]
const list = detectionsOf(now)
const refused = { template: "refused" } as const

/** Each state the page draws, as the lab and the baselines name it. */
export const DETECTION_FORM_STATES: ReadonlyArray<readonly [string, DetectionFormFixture]> = [
	["detection-new", { grants: "admin", search: {}, existing: null, destinations }],
	[
		"detection-new-template",
		{ grants: "admin", search: { template: "sign_in" }, existing: null, destinations },
	],
	[
		"detection-edit",
		{
			grants: "admin",
			search: { detectionId: list.detections[1]?.id },
			existing: Effect.succeed(list),
			destinations,
		},
	],
	[
		"detection-error",
		{
			grants: "admin",
			search: refused,
			existing: null,
			destinations,
			seed: {
				form: { ...formFromSearch(refused), destinationIds: [ON_CALL_ID] },
				saveFailure: toLoadFailure(
					new AuditDetectionInvalidError({
						message: 'Another alert rule is already named "Burst of refused requests".',
					}),
				),
			},
		},
	],
]
