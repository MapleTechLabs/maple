// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The status pages list on fixture data, for its tests and lab entries: no API, no writes. */
import type * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "@effect/ui"
import { Effect, Layer, Option } from "effect"
import type { StatusPageSummary } from "../../../../page/status-pages/shared/derive"
import { appRequestsLayer, CloseRailSheet, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ListStatusPageSummaries } from "../../../queries/status-pages"
import { type ListCase, LIST_NOW, LIST_ORG_KEY } from "../list-states"
import { type ListModel, seededListPage } from "./ListPage"
import { DeleteListedPage, OpenPageInNewTab, RetryStatusPages } from "./messages"

/** The read's answer; `null` never answers (a page still loading). */
export type FixturePages = Effect.Effect<ReadonlyArray<StatusPageSummary>, LoadFailure> | null

const fixtureData = (pages: FixturePages, grants: ReadonlyArray<Policy.Permission>) =>
	Layer.mergeAll(
		ListStatusPageSummaries.toLayer(() => pages ?? Effect.never),
		ReadSessionGrants.toLayer(() => Effect.succeed(grants)),
		RetryStatusPages.toLayer(() => Effect.void),
		DeleteListedPage.toLayer(() => Effect.never),
		OpenPageInNewTab.toLayer(() => Effect.void),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const listFixtureLayer = (pages: FixturePages, grants: ReadonlyArray<Policy.Permission>) =>
	Layer.mergeAll(
		fixtureData(pages, grants),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		CloseRailSheet.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The list's props in `orgId` at UTC on a desktop viewport; its controls follow the grants query. */
export const listFixtureProps = (orgId: string) => ({
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession: true }),
	media: DESKTOP_MEDIA,
})

/** A state's read answer. */
export const pagesOf = (c: ListCase): FixturePages =>
	c.answer === undefined
		? null
		: "ok" in c.answer
			? Effect.succeed(c.answer.ok)
			: Effect.fail(c.answer.failed)

/** A state's Model: the fixture clock and org key, and its delete dialog. */
export const seedOf = (c: ListCase, deletingPageId: ListModel["deletingPageId"]): Partial<ListModel> => ({
	nowMs: LIST_NOW,
	orgKey: c.noOrgKey === true ? Option.none() : Option.some(LIST_ORG_KEY),
	deletingPageId: c.deleting === undefined ? null : deletingPageId,
	isDeleting: c.deleting?.pending ?? false,
})

/** The page seeded as `seed`, with the real app requests, for the shell lab's island. */
export const listIslandFixturePage = (
	pages: FixturePages,
	grants: ReadonlyArray<Policy.Permission>,
	seed: Partial<ListModel>,
) => seededListPage(seed).pipe(Component.provide([fixtureData(pages, grants), ...appRequestsLayer]))
