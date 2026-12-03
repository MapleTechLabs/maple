// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The status page viewer on fixture data, for its tests and lab entries: no API. */
import type { StatusPagePublicSnapshot } from "@maple/domain/status-page"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer } from "effect"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { ViewStatusPage } from "../../../queries/status-pages"
import { RetryViewer, seededViewerPage, type ViewerModel } from "./ViewerPage"

/** The read's answer; `null` never answers (a page still loading). */
export type FixtureSnapshot = Effect.Effect<StatusPagePublicSnapshot, LoadFailure> | null

const fixtureData = (snapshot: FixtureSnapshot) =>
	Layer.mergeAll(
		ViewStatusPage.toLayer(() => snapshot ?? Effect.never),
		RetryViewer.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const viewerFixtureLayer = (snapshot: FixtureSnapshot) =>
	Layer.mergeAll(
		fixtureData(snapshot),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The viewer's props for the route segment `pageId`, in `orgId` at UTC on a desktop viewport. */
export const viewerFixtureProps = (orgId: string, pageId: string) => ({
	pageId,
	context: fixtureNativeContext({ orgId, timeZone: "UTC" }),
	media: DESKTOP_MEDIA,
})

/** The page with its switches seeded and the real app requests, for the shell lab's island. */
export const viewerIslandFixturePage = (snapshot: FixtureSnapshot, seed: Partial<ViewerModel> = {}) =>
	seededViewerPage(seed).pipe(Component.provide([fixtureData(snapshot), ...appRequestsLayer]))
