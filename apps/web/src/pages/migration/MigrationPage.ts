/** `/migration`: moving from other tools to Maple, step by step, and whose turn it is. */
import { Component, Subscription } from "effect/ui"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Clock, Duration, Effect, Stream } from "effect"
import { appRequestsLayer } from "../../app-requests"
import { reportBreadcrumbs } from "../../chrome"
import { pollTicks } from "../../data/poll"
import { DashboardPage } from "../../kit/DashboardPage"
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
import { failureOf, latestValueOf } from "../../queries/result"
import { ReadSessionGrants } from "../../queries/session-grants"
import { ENTRY_MODEL, MIGRATION_BREADCRUMBS, MigrationDef, pageStateOf } from "./def"
import { pollEvery } from "./derive"
import { MigrationMessage, OpenHelp, ReadMigrationClock } from "./messages"
import { migrationUpdate } from "./update"
import { FollowPage, LoadingPage, StartPage } from "./view"
import { AsyncResult } from "effect/reactivity"

type MigrationImpl = Parameters<typeof MigrationDef.make>[0]

/** Seconds while something runs, slower while it waits for a person, not at all when it is over. */
const poll = (everyMs: number) =>
	Subscription.make("migration-poll", everyMs, (every) =>
		pollTicks(Duration.millis(every)).pipe(
			Stream.mapEffect(() =>
				Effect.map(Clock.currentTimeMillis, (nowMs) => MigrationMessage.Ticked({ nowMs })),
			),
		),
	)

/** The page's init, update, subscriptions and view; tests and the lab make it again over a seeded Model. */
export const migrationPageImpl: MigrationImpl = {
	init: ($) => $.set(ENTRY_MODEL).run(ReadMigrationClock.make({})),
	update: migrationUpdate,
	subscriptions: ($) => {
		const every = pollEvery(latestValueOf($.queries.migration)?.next_step ?? null)
		return [reportBreadcrumbs(MIGRATION_BREADCRUMBS), every !== null && poll(Duration.toMillis(every))]
	},
	view: (h, model) => {
		const { migration: read } = h.queries
		const state = pageStateOf(h.props, model, h.queries)
		const migration = latestValueOf(read)
		const isOver = migration?.next_step.turn === "done"
		if (isOver && h.props.search.view === "start") return StartPage(h, state)
		if (migration !== null) return FollowPage(h, state, migration, h.queries)
		const failure = failureOf(read)
		if (failure !== null)
			return DashboardPage(h, { title: "Migration to Maple" }, [
				ErrorState(h, {
					failure,
					title: "Couldn't load the migration",
					onRetry: MigrationMessage.ClickedRetry(),
				}),
			])
		return AsyncResult.isSuccess(read) ? StartPage(h, state) : LoadingPage(h)
	},
}

export const MigrationPageNoDeps = MigrationDef.make(migrationPageImpl)

export const MigrationPage = MigrationPageNoDeps.pipe(
	Component.provide([
		GetMigration.layer,
		ListMigrationDays.layer,
		ListMigrationItemsPage.layer,
		ReadSessionGrants.layer,
		PollMigration.layer,
		RefreshMigration.layer,
		CopyMigrationPrompt.layer,
		WriteMigrationPrompt.layer,
		ChangeMigration.layer,
		TurnOnDifferingAlerts.layer,
		TurnOnMigrationAlerts.layer,
		OpenHelp.layer,
		...appRequestsLayer,
	]),
)
