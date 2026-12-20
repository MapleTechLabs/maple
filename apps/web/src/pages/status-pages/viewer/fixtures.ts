/** The status page viewer on fixture data, for its tests and lab entries: no API. */
import type { StatusPagePublicSnapshot } from "@maple/domain/status-page"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "effect/ui"
import { Effect, Layer } from "effect"
import { appRequestsLayer } from "../../../app-requests"

import { ViewStatusPage } from "../../../queries/status-pages"
import { RetryViewer, seededViewerPage, type ViewerModel } from "./ViewerPage"

/** The read's answer; `null` never answers (a page still loading). */
export type FixtureSnapshot = Effect.Effect<StatusPagePublicSnapshot, LoadFailure> | null

const fixtureData = (snapshot: FixtureSnapshot) =>
	Layer.mergeAll(
		ViewStatusPage.toLayer(() => snapshot ?? Effect.never),
		RetryViewer.toLayer(() => Effect.void),
	)

/** The page with its switches seeded and the real app requests, for the shell lab's island. */
export const viewerIslandFixturePage = (snapshot: FixtureSnapshot, seed: Partial<ViewerModel> = {}) =>
	seededViewerPage(seed).pipe(Component.provide([fixtureData(snapshot), ...appRequestsLayer]))
