/** The migration page on fixture data, for its tests and lab entry: no API. */
import type { V2Migration, V2MigrationDay, V2MigrationItem } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Component } from "effect/ui"
import { Array as Arr, Effect, Layer } from "effect"
import { appRequestsLayer } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import {
	ChangeMigration,
	CopyMigrationPrompt,
	GetMigration,
	ListMigrationDays,
	ListMigrationItemsPage,
	PollMigration,
	RefreshMigration,
	TurnOnDifferingAlerts,
	TurnOnMigrationAlerts,
	WriteMigrationPrompt,
} from "../../queries/migration"
import { apiPublicUrl } from "../../platform/api-base-url"
import { ReadSessionGrants } from "../../queries/session-grants"
import type { MigrationSearch } from "../../route/search"
import { ENTRY_MODEL, MIGRATION_BREADCRUMBS, MigrationDef, type MigrationModel } from "./def"
import { MIGRATION_AT, MIGRATION_DAYS, MIGRATION_ITEMS, MIGRATION_NOW } from "./fixture-migration"
import { MigrationMessage, OpenHelp } from "./messages"
import { migrationPageImpl } from "./MigrationPage"
import { migrationPrompt } from "./prompt"

/** A read's answer; `null` never answers (still loading). */
type Answer<A> = Effect.Effect<A, LoadFailure> | null

export type MigrationAnswers = Readonly<{
	migration: Answer<V2Migration | null>
	items?: Answer<ReadonlyArray<V2MigrationItem>> | undefined
	days?: Answer<ReadonlyArray<V2MigrationDay>> | undefined
	/** The session's grants; every permission without. */
	grants?: ReadonlyArray<Policy.Permission> | undefined
}>

const orNever = <A>(answer: Answer<A>): Effect.Effect<A, LoadFailure> => answer ?? Effect.never

const PAGE_SIZE = 20

const fixtureData = (answers: MigrationAnswers) =>
	Layer.mergeAll(
		GetMigration.toLayer(() => orNever(answers.migration)),
		ListMigrationItemsPage.toLayer(({ tool, kind, kindName, state, checkState, cursor }) =>
			Effect.map(
				orNever(answers.items === undefined ? Effect.succeed(MIGRATION_ITEMS) : answers.items),
				(all) => {
					const items = Arr.filter(
						all,
						(item) =>
							(tool === null || item.tool === tool) &&
							(kindName === null || item.kind_name === kindName) &&
							(kind === null || item.kind === kind) &&
							(state === null || item.state === state) &&
							(checkState === null || item.check_state === checkState),
					)
					return cursor === null
						? {
								data: Arr.take(items, PAGE_SIZE),
								nextCursor: items.length > PAGE_SIZE ? "rest" : null,
							}
						: { data: Arr.drop(items, PAGE_SIZE), nextCursor: null }
				},
			),
		),
		ListMigrationDays.toLayer(() =>
			orNever(answers.days === undefined ? Effect.succeed(MIGRATION_DAYS) : answers.days),
		),
		ReadSessionGrants.toLayer(() => Effect.succeed(answers.grants ?? Policy.allPermissions)),
		PollMigration.toLayer(() => Effect.void),
		RefreshMigration.toLayer(() => Effect.void),
		CopyMigrationPrompt.toLayer(({ source, sentence }) =>
			Effect.succeed(
				MigrationMessage.SettledPrompt({
					source,
					clipboard: "written",
					started: {
						prompt: migrationPrompt(sentence, { code: "maple_mg_lab", apiUrl: apiPublicUrl }),
						migration: MIGRATION_AT.waiting_for_agent,
					},
					failure: null,
				}),
			),
		),
		WriteMigrationPrompt.toLayer(({ source }) =>
			Effect.succeed(MigrationMessage.WrotePrompt({ source, isWritten: true })),
		),
		// The optimistic change stays: a fixture has no API to answer it.
		ChangeMigration.toLayer(() => Effect.never),
		TurnOnMigrationAlerts.toLayer(() => Effect.never),
		TurnOnDifferingAlerts.toLayer(() => Effect.never),
		OpenHelp.toLayer(() => Effect.void),
	)

/** The page's props at UTC on a desktop viewport; `requiresSession` reads the grants. */
export const migrationFixtureProps = (
	orgId: string,
	search: typeof MigrationSearch.Type = {},
	requiresSession = false,
) => ({
	search,
	context: fixtureNativeContext({ orgId, timeZone: "UTC", requiresSession }),
	media: DESKTOP_MEDIA,
})

/** The page entered with `seed` over its entry Model, at the fixture's clock and without the poll. */
export const seededMigrationPage = (seed: Partial<MigrationModel>) =>
	MigrationDef.make({
		...migrationPageImpl,
		init: ($) => $.set({ ...ENTRY_MODEL, nowMs: MIGRATION_NOW, ...seed }),
		subscriptions: () => [reportBreadcrumbs(MIGRATION_BREADCRUMBS)],
	})

/** The page on fixture data with the real app requests, for the shell lab. */
export const migrationFixturePage = (answers: MigrationAnswers, seed: Partial<MigrationModel> = {}) =>
	seededMigrationPage(seed).pipe(Component.provide([fixtureData(answers), ...appRequestsLayer]))
