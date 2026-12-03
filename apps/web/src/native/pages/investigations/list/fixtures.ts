// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The investigations list on fixture data, for its tests and lab entries: no API, no writes. */
import type { V2Investigation } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { Effect, Layer } from "effect"
import type { InvestigationsSearch } from "../../../../route/search"
import { appRequestsLayer, Navigate, ShowToast } from "../../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../../context"
import { Outbox } from "../../../outbox"
import {
	type InvestigationPage,
	ListInvestigationsPage,
	ReadTriageBudget,
	type TriageBudget,
} from "../../../queries/investigations"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { ReadSignalPresence } from "../../../queries/users"
import { LIST_NOW, listPage } from "./fixture-wire"
import { entryModel, ListDef, type ListModel, listPageImpl } from "./ListPage"
import { CreateQuestion, RetryInvestigationsPage } from "./messages"

/** A read's answer; `null` never answers (still loading). */
type Answer<A> = Effect.Effect<A, LoadFailure> | null

export type ListAnswers = Readonly<{
	/** Page one (`cursor: null`) and each later page by its cursor. */
	page: (cursor: string | null) => Answer<InvestigationPage>
	budget?: Answer<TriageBudget> | undefined
	presence?: Answer<SignalPresences> | undefined
	/** The session's grants; every permission when absent. */
	grants?: ReadonlyArray<Policy.Permission> | undefined
}>

const orNever = <A>(answer: Answer<A> | undefined): Effect.Effect<A, LoadFailure> => answer ?? Effect.never

/** Page one answered with `rows` (and a next cursor), later pages never. */
export const firstPageOnly =
	(rows: ReadonlyArray<V2Investigation>, nextCursor: string | null = null) =>
	(cursor: string | null): Answer<InvestigationPage> =>
		cursor === null ? Effect.succeed(listPage(rows, nextCursor)) : null

/** The page's reads answered as given; a create never answers. */
const fixtureData = (answers: ListAnswers) =>
	Layer.mergeAll(
		ListInvestigationsPage.toLayer(({ cursor }) => orNever(answers.page(cursor))),
		ReadTriageBudget.toLayer(() => orNever(answers.budget)),
		ReadSignalPresence.toLayer(() =>
			orNever(answers.presence === undefined ? Effect.succeed({}) : answers.presence),
		),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? Policy.allPermissions)),
		RetryInvestigationsPage.toLayer(() => Effect.void),
		CreateQuestion.toLayer(() => Effect.never),
	)

/** Every service the page needs, app requests dropped: no root to answer them. */
export const listFixtureLayer = (answers: ListAnswers) =>
	Layer.mergeAll(
		fixtureData(answers),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		Outbox.silent,
	)

/** The list's props at UTC on a desktop viewport; `requiresSession` makes the page read the grants. */
export const listFixtureProps = (
	search: typeof InvestigationsSearch.Type = {},
	options: Readonly<{ requiresSession?: boolean; aiCardGate?: "trial" | "no_plan" | undefined }> = {},
) => ({
	search,
	context: {
		...fixtureNativeContext({
			orgId: "org_parity",
			timeZone: "UTC",
			requiresSession: options.requiresSession ?? false,
		}),
		aiCardGate: options.aiCardGate ?? null,
	},
	media: DESKTOP_MEDIA,
})

export type ListSeed = Partial<ListModel>

/** The list entered on `search` with `seed` over its entry Model, the clock already read. */
export const seededListPage = (search: typeof InvestigationsSearch.Type, seed: ListSeed = {}) =>
	ListDef.make({
		...listPageImpl,
		init: ($) => $.set({ ...entryModel(search), nowMs: LIST_NOW, ...seed }),
	})

/** The page on fixture data with the real app requests, for the shell lab. */
export const listIslandFixturePage = (
	search: typeof InvestigationsSearch.Type,
	answers: ListAnswers,
	seed: ListSeed = {},
) => seededListPage(search, seed).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
