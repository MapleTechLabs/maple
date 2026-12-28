import type {
	V2Migration,
	V2MigrationDay,
	V2MigrationItem,
	V2MigrationUpdateParams,
} from "@maple/domain/http/v2"
import type { MigrationItemKind } from "@maple/domain/migration/model"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Tabs, TabsEvents } from "@maple/views/kit/Tabs"
import { MigrationId } from "@maple/primitives"
import { Array as Arr, Effect, Number as Num, type Scope } from "effect"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { expect, it } from "vitest"
import { Component, Query } from "effect/ui"
import { Navigate, ShowToast } from "../../app-requests"
import {
	ChangeMigration,
	CopyMigrationPrompt,
	GetMigration,
	ListMigrationDays,
	ListMigrationItemsPage,
	PollMigration,
	TurnOnDifferingAlerts,
	TurnOnMigrationAlerts,
} from "../../queries/migration"
import type { MigrationModel } from "./def"
import {
	ALL_THE_SAME,
	ALL_THE_SAME_DAYS,
	ALL_THE_SAME_ITEMS,
	MIGRATION_AT,
	MIGRATION_DAYS,
	MIGRATION_ID,
	MIGRATION_ITEMS,
	MIGRATION_NOW,
} from "./fixture-migration"
import { migrationFixtureProps, seededMigrationPage } from "./fixtures"
import { type ChangeKind, MigrationMessage, WaitCopyStatus } from "./messages"
import { promptSentence } from "./prompt"
import { hasResults, kindResult, resultKinds } from "./results"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ORG = "org_story"

const EVERY_ITEM = {
	tool: null,
	kind: null,
	kindName: null,
	state: null,
	checkState: null,
	cursor: null,
} as const

const itemsRequest = (
	narrowed: Readonly<{ tool?: string; kind?: MigrationItemKind; state?: "cannot_move" | "created" }>,
) => ({
	orgId: ORG,
	id: MIGRATION_ID,
	...EVERY_ITEM,
	...narrowed,
})

const comparedKinds = (migration: V2Migration) =>
	Arr.filter(resultKinds(migration), (kind) => kindResult(migration, kind).compared > 0)

const pageOf = (items: ReadonlyArray<V2MigrationItem>, kind: MigrationItemKind) => ({
	data: Arr.filter(items, (item) => item.kind === kind && item.state === "created"),
	nextCursor: null,
})

type Compared = Readonly<{
	items?: ReadonlyArray<V2MigrationItem>
	days?: ReadonlyArray<V2MigrationDay>
}>

const showing = (
	migration: V2Migration | null,
	seed: Partial<MigrationModel> = {},
	grants?: ReadonlyArray<Policy.Permission>,
	{ items = MIGRATION_ITEMS, days = MIGRATION_DAYS }: Compared = {},
) =>
	Effect.map(
		HtmlScene.make(seededMigrationPage(seed), migrationFixtureProps(ORG, {}, grants !== undefined)),
		(s) => {
			s.loaded("migration", migration)
			if (grants !== undefined) s.loaded("grants", grants)
			if (migration !== null && hasResults(migration)) {
				for (const kind of comparedKinds(migration))
					s.loaded("compared", itemsRequest({ kind, state: "created" }), pageOf(items, kind))
				s.loaded("days", days)
			}
			return s
		},
	)

const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const tab = (name: string) => HtmlLocator.role("tab", { name })

it("asks for a prompt before there is a migration", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(null)
				s.expect(HtmlLocator.role("heading", { name: "Migrate to Maple" })).toExist()
				s.click(button("Copy prompt"))
				s.expectExact(
					CopyMigrationPrompt.make({
						orgId: ORG,
						source: "now",
						sentence: promptSentence({ _tag: "Move" }),
					}),
				)
				const { waiting_for_agent } = MIGRATION_AT
				s.resolve(
					CopyMigrationPrompt,
					MigrationMessage.SettledPrompt({
						source: "now",
						clipboard: "refused",
						started: { prompt: "Migration code: maple_mg_test", migration: waiting_for_agent },
						failure: null,
					}),
				)
				s.resolve(WaitCopyStatus, MigrationMessage.ElapsedCopyStatus())
				// The browser refused the clipboard: the person copies the text by hand.
				s.expect(Locator.text("Migration code: maple_mg_test")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("asks no more when another migration took the place of the one it asked about", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.importing, {
					confirm: { migrationId: MIGRATION_ID, question: { _tag: "Stop" } },
				})
				s.expect(button("Stop the migration")).toExist()
				s.loaded("migration", {
					...MIGRATION_AT.importing,
					id: MigrationId.make("0199b1c4-0000-7000-8000-000000000002"),
				})
				s.expect(button("Stop the migration")).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("announces a copy button by its label", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.nothing_arrived)
				s.expect(button("Copy prompt to fix it")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

const changeRequest = (kind: ChangeKind, change: V2MigrationUpdateParams) =>
	ChangeMigration.make({ orgId: ORG, id: MIGRATION_ID, lookupId: null, kind, change })

const settled = (kind: ChangeKind, migration: V2Migration) =>
	MigrationMessage.SettledChange({ kind, migration, failure: null })

it("leaves a tool out only after the question", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.needs_access)
				s.click(button("Leave Datadog out"))
				s.expect(Locator.text("Leave Datadog out?")).toExist()
				s.click(Locator.inside(HtmlLocator.role("alertdialog"), button("Leave Datadog out")))
				s.expectExact(changeRequest("skip_tool", { skip_tool: "datadog" }))
				s.resolve(ChangeMigration, settled("skip_tool", MIGRATION_AT.reading_tools))
				s.expect(Locator.text("Leave Datadog out?")).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("takes a person's word for a merge, and locks the other changes until the API answers", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.merge_pull_request)
				s.click(button("I merged it"))
				s.expectExact(
					changeRequest("merged", {
						pull_request_merged: "https://github.com/acme/shop/pull/2184",
					}),
				)
				s.expect(button("I merged it")).toBeDisabled()
				s.resolve(ChangeMigration, settled("merged", MIGRATION_AT.waiting_for_data))
			}),
		),
	).resolves.toBeUndefined()
})

it("keeps the imported history of a tool that was left out, without a choice", async () => {
	const waiting = MIGRATION_AT.add_card
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing({
					...waiting,
					tools: Arr.map(waiting.tools, (tool) =>
						tool.id === "sentry" ? { ...tool, state: "skipped" as const } : tool,
					),
					history: Arr.map(waiting.history, (row) =>
						row.tool === "sentry" && row.signal === "traces"
							? { ...row, imported_records: 10 }
							: row,
					),
				})
				s.expect(button("History of Logs: 30 days")).toExist()
				s.expect(button("History of Traces: 30 days")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})

it("leaves the start page's address once a migration is open", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(
					seededMigrationPage({}),
					migrationFixtureProps(ORG, { view: "start" }),
				)
				s.loaded("migration", MIGRATION_AT.finding_tools)
				s.send(MigrationMessage.Ticked({ nowMs: MIGRATION_NOW }))
				s.expectHas(Navigate.make({ url: "/migration", isReplace: true }))
				s.resolve(Navigate, Component.noop)
				s.resolve(PollMigration, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})

it("keeps the prompt to copy by hand when the next one could not be made", async () => {
	const held = {
		prompt: "Migration code: maple_mg_test",
		promptFor: { migrationId: MIGRATION_ID, code: "waiting_for_agent" },
	} as const
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(seededMigrationPage(held), migrationFixtureProps(ORG))
				s.loaded("migration", MIGRATION_AT.waiting_for_agent)
				s.send(
					MigrationMessage.SettledPrompt({
						source: "now",
						clipboard: "not_attempted",
						started: null,
						failure: toLoadFailure(new Error("down")),
					}),
				)
				s.resolve(ShowToast, Component.noop)
				expect(s.model).toMatchObject(held)
			}),
		),
	).resolves.toBeUndefined()
})

it("stops the migration once the question is answered", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.importing, {
					confirm: { migrationId: MIGRATION_ID, question: { _tag: "Stop" } },
				})
				s.click(button("Stop the migration"))
				s.expectExact(changeRequest("stop", { end: "stop" }))
				s.resolve(ChangeMigration, settled("stop", MIGRATION_AT.stopped))
				s.expect(button("Stop the migration")).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("names a group of one in the singular", async () => {
	const migration = MIGRATION_AT.writing_adapter
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing({
					...migration,
					item_counts: Arr.map(migration.item_counts, (count) =>
						count.kind_name === null
							? count
							: { ...count, found: 1, kind_name: "Routing policies" },
					),
				})
				s.expect(Locator.text("1 routing policy")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("opens a tool to what the agent reported, a few entries at first", async () => {
	const dashboards = Arr.filter(MIGRATION_ITEMS, ({ kind }) => kind === "dashboard")
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.writing_adapter)
				s.expect(HtmlLocator.role("table")).toHaveCount(0)
				s.expect(Locator.text("Script by your agent")).toExist()
				s.click(button(/^Datadog/u))
				s.expect(HtmlLocator.role("table", { name: "Services" })).toExist()
				s.expect(HtmlLocator.role("columnheader", { name: "Repository" })).toExist()
				s.click(button(/^Dashboards/u))
				s.loaded("toolItems", itemsRequest({ tool: "datadog", kind: "dashboard" }), {
					data: dashboards,
					nextCursor: null,
				})
				const table = HtmlLocator.role("table", { name: "Dashboards" })
				// The header is a row as well.
				s.expect(Locator.inside(table, HtmlLocator.role("row"))).toHaveCount(6)
				s.click(button("Show all 48"))
				s.expect(Locator.inside(table, HtmlLocator.role("row"))).toHaveCount(dashboards.length + 1)
				s.click(button(/^Datadog/u))
				s.expect(table).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("leaves a service out that Maple would wait for, but not the last one", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const migration = MIGRATION_AT.services_going_live
				const silent = Arr.map(migration.services, (service) => ({ ...service, live_since: null }))
				const s = yield* showing(migration)
				s.expect(button(/^Leave out/u)).toHaveCount(2)
				s.click(button("Leave out: web"))
				s.click(Locator.inside(HtmlLocator.role("alertdialog"), button("Go on without it")))
				s.expectExact(changeRequest("skip_service", { skip_service: "web" }))
				s.resolve(ChangeMigration, settled("skip_service", migration))
				const last = yield* showing({ ...migration, services: Arr.take(silent, 1) })
				last.expect(button(/^Leave out/u)).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("goes on to the history, and imports it only when asked to", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.services_going_live)
				s.expect(HtmlLocator.role("table")).toHaveCount(0)
				s.click(button("Continue to history"))
				s.expectExact(changeRequest("continue", { continue_to_history: true }))
				s.resolve(ChangeMigration, settled("continue", MIGRATION_AT.choose_history))
				s.loaded("migration", MIGRATION_AT.choose_history)
				s.expect(HtmlLocator.role("table", { name: "History to import" })).toExist()
				s.expect(button("History of Logs: 30 days")).toExist()
				s.click(button("Start import"))
				s.expectExact(changeRequest("start", { import: "start" }))
				s.expect(button("History of Logs: 30 days")).toBeDisabled()
				s.resolve(ChangeMigration, settled("start", MIGRATION_AT.uploading))
				s.loaded("migration", MIGRATION_AT.uploading)
				s.expect(HtmlLocator.role("table")).toHaveCount(0)
				s.expect(Locator.text("4 of 30 days")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("lets the history be changed where the import needs a card", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.add_card)
				s.expect(button("History of Traces: 30 days")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("turns on the alerts that match, or none", async () => {
	const alertsRequest = (itemIds: ReadonlyArray<string>) =>
		TurnOnMigrationAlerts.make({ orgId: ORG, id: MIGRATION_ID, lookupId: null, itemIds })
	const ready = Arr.map(MIGRATION_AT.turn_on_alerts.alerts_to_turn_on, ({ id }) => id)
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.turn_on_alerts)
				s.click(button("Turn on 80 alerts"))
				s.expectExact(alertsRequest(ready))
				// Some rules failed: Maple asks again and says why.
				s.resolve(TurnOnMigrationAlerts, settled("enable_alerts", MIGRATION_AT.turn_on_alerts))
				s.resolve(ShowToast, Component.noop)
				s.click(button("Not now"))
				s.expectExact(alertsRequest([]))
				s.resolve(TurnOnMigrationAlerts, settled("enable_alerts", MIGRATION_AT.review_check))
			}),
		),
	).resolves.toBeUndefined()
})

it("asks once for each reason items differ, and decides about all of them together", async () => {
	const differing = Arr.filter(MIGRATION_ITEMS, (item) => item.check_state === "differs")
	const seenOf = (kind: "alert" | "dashboard") =>
		Arr.flatMap(differing, (item) =>
			item.kind === kind ? [{ id: item.id, checked_at: item.check?.checked_at ?? "" }] : [],
		)
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.review_check)
				s.loaded("differing", { data: differing, nextCursor: null })
				s.expect(button(/^Review/u)).toHaveCount(2)
				s.click(button("Review: 2 dashboards"))
				s.expect(HtmlLocator.role("dialog", { name: "2 dashboards show other numbers" })).toExist()
				s.expect(Locator.text("5.8% lower")).toExist()
				s.click(button("Accept all 2"))
				s.expectExact(changeRequest("accept", { accept_items: seenOf("dashboard") }))
				s.resolve(ChangeMigration, settled("accept", MIGRATION_AT.review_check))
				s.expect(HtmlLocator.role("dialog")).toHaveCount(0)
				s.click(button("Review: 4 alerts"))
				s.expect(button("Keep off")).toExist()
				s.click(button("Turn on anyway"))
				s.expectExact(
					TurnOnDifferingAlerts.make({
						orgId: ORG,
						id: MIGRATION_ID,
						lookupId: null,
						items: seenOf("alert"),
					}),
				)
				s.resolve(TurnOnDifferingAlerts, settled("enable_alerts", MIGRATION_AT.review_check))
				s.expect(HtmlLocator.role("dialog")).toHaveCount(0)
				s.click(button("Finish"))
				s.expectExact(changeRequest("review", { finish_review: true }))
				s.resolve(ChangeMigration, settled("review", MIGRATION_AT.offer_removal))
			}),
		),
	).resolves.toBeUndefined()
})

it("says how many differing items follow the listed ones", async () => {
	const differing = Arr.filter(MIGRATION_ITEMS, (item) => item.check_state === "differs")
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.review_check)
				s.loaded("differing", { data: Arr.take(differing, 1), nextCursor: "next" })
				// The only item of a reason goes by its name.
				s.expect(button("Review: Error rate over 2% on checkout")).toExist()
				s.expect(Locator.text(`${Num.decrement(differing.length)} more`)).toExist()
				s.expect(Locator.text("Listed once these are decided")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("lists what has no equal in Maple, with the reason", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.review_check)
				s.loaded("differing", { data: [], nextCursor: null })
				s.click(button(/^See list/u))
				s.loaded("cannotMove", itemsRequest({ state: "cannot_move" }), {
					data: Arr.filter(MIGRATION_ITEMS, ({ state }) => state === "cannot_move"),
					nextCursor: null,
				})
				s.expect(Locator.text("Host map, all regions")).toExist()
				s.expect(Locator.text("Maple has no host map widget.")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("keeps the sheet that was opened while another difference was saved", async () => {
	const differing = Arr.filter(MIGRATION_ITEMS, (item) => item.check_state === "differs")
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.review_check)
				s.loaded("differing", { data: differing, nextCursor: null })
				s.click(button("Review: 2 dashboards"))
				s.click(button("Accept all 2"))
				s.keepPending(ChangeMigration)
				s.click(button("Review: 4 alerts"))
				s.resolve(ChangeMigration, settled("accept", MIGRATION_AT.review_check))
				s.expect(button("Keep off")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("ends the loading of a list that turns out to have no entries", async () => {
	const none = { data: [], nextCursor: null }
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.writing_adapter)
				s.click(button(/^Datadog/u))
				s.click(button(/^Dashboards/u))
				s.expect(Locator.text("No dashboards listed")).toHaveCount(0)
				s.loaded("toolItems", itemsRequest({ tool: "datadog", kind: "dashboard" }), none)
				s.expect(Locator.text("No dashboards listed")).toExist()
				s.click(button(/^SLOs/u))
				s.loaded("toolItems", itemsRequest({ tool: "datadog", kind: "slo" }), none)
				s.expect(Locator.text("No SLOs listed")).toExist()
			}),
		),
	).resolves.toBeUndefined()
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.review_check)
				s.loaded("differing", none)
				s.click(button(/^See list/u))
				s.expect(Locator.text("Nothing in this list")).toHaveCount(0)
				s.loaded("cannotMove", itemsRequest({ state: "cannot_move" }), none)
				s.expect(Locator.text("Nothing in this list")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("repeats the reads of a list unless more pages of it are loaded", async () => {
	const open = { tool: "datadog", tab: "dashboard/", isAll: true }
	for (const [cursors, readsItems] of [
		[[], true],
		[["next"], false],
	] as const) {
		const poll = PollMigration.make({ readsItems, readsDays: false })
		expect(Query.invalidatesEntry(poll, GetMigration, { orgId: ORG, id: null })).toBe(true)
		expect(Query.invalidatesEntry(poll, ListMigrationItemsPage, itemsRequest({}))).toBe(readsItems)
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						seededMigrationPage({ openTool: { ...open, cursors } }),
						migrationFixtureProps(ORG),
					)
					// Without a migration the open tool has nothing to read here.
					s.loaded("migration", null)
					s.send(MigrationMessage.Ticked({ nowMs: MIGRATION_NOW }))
					s.expectHas(poll)
					s.resolve(PollMigration, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	}
})

it("locks what a viewer may not change", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.choose_history, {}, Policy.grantsOf(["org:analyst"]))
				s.expect(button("Start import")).toBeDisabled()
				s.expect(button("History of Logs: 30 days")).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("says how far each part of the import is, and what holds it up", async () => {
	const { import_paused: paused } = MIGRATION_AT
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing({
					...paused,
					item_counts: [],
					tools: Arr.map(paused.tools, (tool) =>
						tool.id === "posthog" ? { ...tool, state: "skipped" as const } : tool,
					),
					history: Arr.map(paused.history, (row) =>
						row.signal === "logs" ? { ...row, refused_records: 120 } : row,
					),
				})
				s.expect(Locator.text("18 of 30 days, 120 records could not be read")).toExist()
				s.expect(Locator.text("Left out", { exact: true })).toHaveCount(1)
				// Logs, metrics and the errors, which come last.
				s.expect(Locator.text("Paused", { exact: true })).toHaveCount(3)
			}),
		),
	).resolves.toBeUndefined()
})

it("says in words that a step needs a fix", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.import_failed)
				s.expect(tab("History (needs a fix)")).toHaveAttribute("aria-selected", "true")
			}),
		),
	).resolves.toBeUndefined()
})

it("opens a done step to what happened in it, and goes back to now", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.choose_history)
				s.expect(tab("History")).toHaveAttribute("aria-selected", "true")
				s.childEmit(Tabs, "migration-steps", TabsEvents.Selected({ value: "live" }))
				s.expect(HtmlLocator.role("heading", { name: "4 of 4 services send live data" })).toExist()
				s.expect(HtmlLocator.role("link", { name: "Open on GitHub" })).toExist()
				s.expect(Locator.text("email-worker")).toExist()
				// Nothing of the current step can be pressed from here.
				s.expect(button("Start import")).toHaveCount(0)
				s.childEmit(Tabs, "migration-steps", TabsEvents.Selected({ value: "find" }))
				s.expect(Locator.text("Tools your agent found")).toExist()
				s.childEmit(Tabs, "migration-steps", TabsEvents.Selected({ value: "history" }))
				s.expect(button("Start import")).toExist()
				// A step that has not started has nothing to show.
				s.expect(tab("Check")).toHaveAttribute("aria-disabled", "true")
			}),
		),
	).resolves.toBeUndefined()
})

it("shows the past steps of a migration that is over, with what could not move", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.finished)
				s.childEmit(Tabs, "migration-steps", TabsEvents.Selected({ value: "history" }))
				s.expect(HtmlLocator.role("heading", { name: "Your history is in Maple" })).toExist()
				s.childEmit(Tabs, "migration-steps", TabsEvents.Selected({ value: "check" }))
				for (const kind of comparedKinds(MIGRATION_AT.finished))
					s.loaded(
						"compared",
						itemsRequest({ kind, state: "created" }),
						pageOf(MIGRATION_ITEMS, kind),
					)
				s.loaded("days", MIGRATION_DAYS)
				s.expect(Locator.text("80 of 84, 4 different, accepted")).toExist()
				s.click(button(/^See list/u))
				s.loaded("cannotMove", itemsRequest({ state: "cannot_move" }), {
					data: Arr.filter(MIGRATION_ITEMS, ({ state }) => state === "cannot_move"),
					nextCursor: null,
				})
				s.expect(Locator.text("Host map, all regions")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("names the only alert to turn on, above what the check found", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(ALL_THE_SAME, {}, undefined, {
					items: ALL_THE_SAME_ITEMS,
					days: ALL_THE_SAME_DAYS,
				})
				s.expect(
					HtmlLocator.role("heading", { name: "Turn on “Checkout error rate” in Maple" }),
				).toExist()
				s.expect(Locator.text("and would have fired 3 times in Maple")).toExist()
				s.expect(button("Turn on alert")).toExist()
				s.expect(
					HtmlLocator.role("heading", { name: "Everything in Maple matches Datadog" }),
				).toExist()
				s.expect(HtmlLocator.role("table")).toHaveCount(0)
				s.click(button(/^Dashboards/u))
				s.expect(HtmlLocator.role("columnheader", { name: "Number furthest apart" })).toExist()
				s.click(button(/^Dashboards/u))
				s.expect(HtmlLocator.role("table")).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("shows what is compared so far while the check runs, and opens only that", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.checking)
				s.expect(Locator.text("Comparing")).toExist()
				s.click(button(/^Imported history/u))
				s.expect(Locator.text("29 of 30 the same, not ")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("offers to read the imported days again when that failed", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* Effect.map(
					HtmlScene.make(seededMigrationPage({}), migrationFixtureProps(ORG)),
					(scene) => {
						scene.loaded("migration", ALL_THE_SAME)
						for (const kind of comparedKinds(ALL_THE_SAME))
							scene.loaded(
								"compared",
								itemsRequest({ kind, state: "created" }),
								pageOf(ALL_THE_SAME_ITEMS, kind),
							)
						scene.loadFailed("days", toLoadFailure(new Error("down")))
						return scene
					},
				)
				// It does not claim that everything matches.
				s.expect(
					HtmlLocator.role("heading", { name: "7 of 7 dashboards and alerts match Datadog" }),
				).toExist()
				s.click(button(/^Imported history/u))
				s.expect(Locator.text("Couldn't load the days")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("counts the days again only while Maple still counts one", () => {
	for (const readsDays of [true, false]) {
		const poll = PollMigration.make({ readsItems: true, readsDays })
		expect(Query.invalidatesEntry(poll, ListMigrationDays, { orgId: ORG, id: MIGRATION_ID })).toBe(
			readsDays,
		)
	}
})

it("asks for the days again after a failure, and until every day has its records", async () => {
	const uncounted = Arr.map(ALL_THE_SAME_DAYS, (day) => ({ ...day, maple_records: null }))
	for (const [days, readsDays] of [
		[ALL_THE_SAME_DAYS, false],
		[uncounted, true],
		[null, true],
	] as const) {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(seededMigrationPage({}), migrationFixtureProps(ORG))
					s.loaded("migration", ALL_THE_SAME)
					for (const kind of comparedKinds(ALL_THE_SAME))
						s.loaded(
							"compared",
							itemsRequest({ kind, state: "created" }),
							pageOf(ALL_THE_SAME_ITEMS, kind),
						)
					if (days === null) s.loadFailed("days", toLoadFailure(new Error("down")))
					else s.loaded("days", days)
					s.send(MigrationMessage.Ticked({ nowMs: MIGRATION_NOW }))
					s.expectHas(PollMigration.make({ readsItems: true, readsDays }))
					s.resolve(PollMigration, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	}
})

it("reaches compared items that are not on the first page, and has no numbers for uncounted days", async () => {
	const uncounted = Arr.map(ALL_THE_SAME_DAYS, (day) => ({ ...day, maple_records: null }))
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* Effect.map(
					HtmlScene.make(seededMigrationPage({}), migrationFixtureProps(ORG)),
					(scene) => {
						scene.loaded("migration", ALL_THE_SAME)
						for (const kind of comparedKinds(ALL_THE_SAME))
							scene.loaded("compared", itemsRequest({ kind, state: "created" }), {
								data: [],
								nextCursor: kind === "dashboard" ? "next" : null,
							})
						scene.loaded("days", uncounted)
						return scene
					},
				)
				s.click(button(/^Imported history/u))
				s.expect(Locator.text("0 of 30 the same, 30 not counted yet")).toExist()
				s.click(button(/^Dashboards/u))
				s.click(button(/more/u))
				s.loaded(
					"compared",
					{ ...itemsRequest({ kind: "dashboard", state: "created" }), cursor: "next" },
					pageOf(ALL_THE_SAME_ITEMS, "dashboard"),
				)
				s.expect(HtmlLocator.role("table")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})
