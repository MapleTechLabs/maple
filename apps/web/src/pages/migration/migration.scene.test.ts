import type { V2Migration, V2MigrationUpdateParams } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { MigrationId } from "@maple/primitives"
import { Array as Arr, Effect, type Scope } from "effect"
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
	TurnOnMigrationAlerts,
} from "../../queries/migration"
import type { MigrationModel } from "./def"
import {
	MIGRATION_AT,
	MIGRATION_DAYS,
	MIGRATION_ID,
	MIGRATION_ITEMS,
	MIGRATION_NOW,
} from "./fixture-migration"
import { migrationFixtureProps, seededMigrationPage } from "./fixtures"
import { type ChangeKind, FocusMigrationElement, MigrationMessage, WaitCopyStatus } from "./messages"
import { promptSentence } from "./prompt"
import { EVERY_ITEM } from "./view-parts"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ORG = "org_story"

const showing = (
	migration: V2Migration | null,
	seed: Partial<MigrationModel> = {},
	grants?: ReadonlyArray<Policy.Permission>,
) =>
	Effect.map(
		HtmlScene.make(seededMigrationPage(seed), migrationFixtureProps(ORG, {}, grants !== undefined)),
		(s) => {
			s.loaded("migration", migration)
			if (grants !== undefined) s.loaded("grants", grants)
			return s
		},
	)

const button = (name: string | RegExp) => HtmlLocator.role("button", { name })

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

it("says of which tool the usage is, and why a history can't move", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const plan = MIGRATION_AT.merge_pull_request
				const s = yield* showing({
					...plan,
					history: Arr.map(plan.history, (row) =>
						row.signal === "traces" ? { ...row, unavailable: "It has no export." } : row,
					),
				})
				s.expect(Locator.text("Datadog logs, ")).toExist()
				s.expect(Locator.text("It has no export. Starts with live data")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("names no total of the usage while the size of a history is unknown", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const migration = MIGRATION_AT.importing
				const known = yield* showing(migration)
				known.expect(Locator.text(" of about $")).toExist()
				const s = yield* showing({
					...migration,
					history: Arr.map(migration.history, (row) =>
						row.signal === "traces" ? { ...row, imported_records: 0, usage_usd: null } : row,
					),
				})
				s.expect(Locator.text("So far")).toExist()
				s.expect(Locator.text(" of about $")).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("shows what is imported, and stops once the question is answered", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.importing, {
					confirm: { migrationId: MIGRATION_ID, question: { _tag: "Stop" } },
				})
				s.expect(Locator.text("Importing your history, newest days first")).toExist()
				s.expect(HtmlLocator.role("table", { name: "Services" })).toExist()
				s.click(button("Stop the migration"))
				s.expectExact(
					ChangeMigration.make({
						orgId: ORG,
						id: MIGRATION_ID,
						lookupId: null,
						kind: "stop",
						change: { end: "stop" },
					}),
				)
				s.resolve(
					ChangeMigration,
					MigrationMessage.SettledChange({
						kind: "stop",
						migration: MIGRATION_AT.stopped,
						failure: null,
					}),
				)
				s.expect(button("Stop the migration")).toHaveCount(0)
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

it("opens an item from the list and accepts its difference", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.turn_on_alerts)
				s.click(button("Compare 4 alerts"))
				s.loaded(
					"items",
					{
						orgId: ORG,
						id: MIGRATION_ID,
						kind: "alert",
						state: null,
						checkState: "differs",
						cursor: null,
					},
					{ data: Arr.take(MIGRATION_ITEMS, 1), nextCursor: null },
				)
				s.click(button("Error rate over 2% on checkout"))
				s.expectExact(FocusMigrationElement.make({ id: "migration-back-to-list" }))
				s.resolve(FocusMigrationElement, Component.noop)
				s.expect(Locator.text("158.3% higher")).toExist()
				s.expect(Locator.text("Maple also counts requests that timed out.")).toExist()
				s.click(button("Accept the difference"))
				s.expectExact(
					ChangeMigration.make({
						orgId: ORG,
						id: MIGRATION_ID,
						lookupId: null,
						kind: "accept",
						change: {
							accept_item: "alert-error-rate",
							accept_checked_at: MIGRATION_ITEMS[0]?.check?.checked_at ?? "",
						},
					}),
				)
				s.resolve(
					ChangeMigration,
					MigrationMessage.SettledChange({
						kind: "accept",
						migration: MIGRATION_AT.turn_on_alerts,
						failure: null,
					}),
				)
			}),
		),
	).resolves.toBeUndefined()
})

it("lists every widget of a dashboard, the ones that differ first", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.turn_on_alerts, {
					sheet: {
						_tag: "Items",
						migrationId: MIGRATION_ID,
						filter: EVERY_ITEM,
						cursors: [],
						openItem: "dash-latency",
					},
				})
				s.loaded(
					"items",
					{ orgId: ORG, id: MIGRATION_ID, ...EVERY_ITEM, cursor: null },
					{ data: MIGRATION_ITEMS, nextCursor: null },
				)
				const rows = HtmlLocator.role("table", { name: "All 8 widgets" })
				s.expect(rows).toExist()
				s.expect(Locator.text("3 of 8 widgets differ")).toExist()
				s.expect(Locator.inside(rows, Locator.text("Match"))).toHaveCount(4)
				s.expect(Locator.text("Not in Maple")).toExist()
				// A later read that fails leaves the comparison in place and says so.
				s.loadFailed(
					"items",
					{ orgId: ORG, id: MIGRATION_ID, ...EVERY_ITEM, cursor: null },
					toLoadFailure(new Error("down")),
				)
				s.expect(rows).toExist()
				s.expect(Locator.text("Couldn't load the latest comparison")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

const READY = Arr.map(MIGRATION_AT.turn_on_alerts.alerts_to_turn_on, ({ id }) => id)

const alertsRequest = (itemIds: ReadonlyArray<string>) =>
	TurnOnMigrationAlerts.make({ orgId: ORG, id: MIGRATION_ID, lookupId: null, itemIds })

const ALERTS_SETTLED = MigrationMessage.SettledChange({
	kind: "enable_alerts",
	migration: MIGRATION_AT.offer_removal,
	failure: null,
})

it("shows which alerts it turns on, then turns on the ones that are checked", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.turn_on_alerts)
				s.click(button("Review the list"))
				s.expect(Locator.text("80 alerts to turn on")).toExist()
				s.click(HtmlLocator.role("checkbox", { name: "Queue depth over 50,000" }))
				s.click(Locator.inside(HtmlLocator.role("dialog"), button("Turn on 79 alerts")))
				s.expectExact(alertsRequest(Arr.filter(READY, (id) => id !== "alert-ready-2")))
				s.resolve(TurnOnMigrationAlerts, ALERTS_SETTLED)
				s.expect(Locator.text("80 alerts to turn on")).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("keeps the list with what was left out when some alerts could not be turned on", async () => {
	const sheet = { _tag: "Alerts", migrationId: MIGRATION_ID, off: ["alert-ready-2"] } as const
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(
					seededMigrationPage({ pending: "enable_alerts", sheet }),
					migrationFixtureProps(ORG),
				)
				s.loaded("migration", MIGRATION_AT.turn_on_alerts)
				s.send(settled("enable_alerts", MIGRATION_AT.turn_on_alerts))
				expect(s.model.sheet).toEqual(sheet)
				s.resolve(ShowToast, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})

it("leaves all alerts off when asked to", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.turn_on_alerts, {
					sheet: { _tag: "Alerts", migrationId: MIGRATION_ID, off: [] },
				})
				s.click(button("Leave them off"))
				s.expectExact(alertsRequest([]))
				s.resolve(TurnOnMigrationAlerts, ALERTS_SETTLED)
			}),
		),
	).resolves.toBeUndefined()
})

it("does not ask about the alerts of the migration that came after the one it was opened for", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.turn_on_alerts, {
					sheet: { _tag: "Alerts", migrationId: "another", off: [] },
				})
				s.expect(button("Leave them off")).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("asks nothing about the alerts once the migration is over", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const over = { ...MIGRATION_AT.turn_on_alerts, stopped_at: "2026-12-20T00:00:00.000Z" }
				const s = yield* showing(over, {
					sheet: { _tag: "Alerts", migrationId: MIGRATION_ID, off: [] },
				})
				s.expect(button("Leave them off")).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("closes the days of a migration when another one takes its place", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.importing)
				s.click(button("Logs"))
				s.loaded("days", MIGRATION_DAYS)
				s.expect(Locator.text("Logs from Datadog")).toExist()
				s.loaded("migration", {
					...MIGRATION_AT.importing,
					id: MigrationId.make("0199b1c4-0000-7000-8000-000000000002"),
				})
				s.expect(Locator.text("Logs from Datadog")).toHaveCount(0)
			}),
		),
	).resolves.toBeUndefined()
})

it("names the kind and the result a list is narrowed to", async () => {
	const titled = (filter: Partial<typeof EVERY_ITEM>, title: string) =>
		run(
			Effect.gen(function* () {
				const shown = { ...EVERY_ITEM, ...filter }
				const s = yield* showing(MIGRATION_AT.turn_on_alerts, {
					sheet: {
						_tag: "Items",
						migrationId: MIGRATION_ID,
						filter: shown,
						cursors: [],
						openItem: null,
					},
				})
				s.loaded(
					"items",
					{ orgId: ORG, id: MIGRATION_ID, ...shown, cursor: null },
					{ data: [], nextCursor: null },
				)
				s.expect(HtmlLocator.role("dialog", { name: title })).toExist()
			}),
		)
	await expect(titled({}, "Everything that was found")).resolves.toBeUndefined()
	await expect(titled({ kind: "dashboard" }, "Dashboards")).resolves.toBeUndefined()
	await expect(titled({ state: "cannot_move" }, "Can't move")).resolves.toBeUndefined()
	await expect(
		titled({ kind: "dashboard", state: "cannot_move" }, "Dashboards: Can't move"),
	).resolves.toBeUndefined()
})

it("says how many days were sent also where records could not be read", async () => {
	const { uploading } = MIGRATION_AT
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing({
					...uploading,
					history: Arr.map(uploading.history, (row) =>
						row.signal === "logs"
							? { ...row, days: 30, uploaded_days: 12, refused_records: 120 }
							: row,
					),
				})
				s.expect(Locator.text("120 could not be read", { exact: true })).toExist()
				s.expect(Locator.text("12 of 30 days sent")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("says on a phone what was found and where it stands", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.merge_pull_request)
				const logs = HtmlLocator.role("row", { name: /^Logs/u })
				s.expect(Locator.inside(logs, Locator.text(". After merge"))).toExist()
				s.expect(Locator.inside(logs, Locator.text("410 GB found"))).toHaveCount(0)
				const traces = HtmlLocator.role("row", { name: /^Traces/u })
				s.expect(Locator.inside(traces, Locator.text("63.0 GB found. "))).toExist()
				const errors = HtmlLocator.role("row", { name: /^Errors/u })
				s.expect(Locator.inside(errors, Locator.text("1,284 found. Imported"))).toExist()
				// The step of a problem stands in its own column and, for a phone, over the problem.
				const report = yield* showing(MIGRATION_AT.finished)
				const problem = HtmlLocator.role("row", { name: /export stopped twice/u })
				report.expect(Locator.inside(problem, Locator.text("Import history"))).toHaveCount(2)
			}),
		),
	).resolves.toBeUndefined()
})

it("polls the migration, and the items and days of an open sheet", () => {
	const id = MIGRATION_ID
	for (const readsSheet of [false, true]) {
		const poll = PollMigration.make({ readsSheet })
		const items = { orgId: ORG, id, ...EVERY_ITEM, cursor: null }
		const days = { orgId: ORG, id, tool: "datadog", signal: "logs" } as const
		expect(Query.invalidatesEntry(poll, GetMigration, { orgId: ORG, id: null })).toBe(true)
		expect(Query.invalidatesEntry(poll, ListMigrationItemsPage, items)).toBe(readsSheet)
		expect(Query.invalidatesEntry(poll, ListMigrationDays, days)).toBe(readsSheet)
	}
})

it("repeats the reads of a sheet unless more pages of it are loaded", async () => {
	const items = {
		_tag: "Items",
		migrationId: MIGRATION_ID,
		filter: EVERY_ITEM,
		openItem: null,
	} as const
	const sheets = [
		[null, false],
		[{ _tag: "Days", migrationId: MIGRATION_ID, tool: "datadog", signal: "logs" }, true],
		[{ ...items, cursors: [] }, true],
		[{ ...items, cursors: ["next"] }, false],
	] as const
	for (const [sheet, readsSheet] of sheets) {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(seededMigrationPage({ sheet }), migrationFixtureProps(ORG))
					// Without a migration the sheet has nothing to read here.
					s.loaded("migration", null)
					s.send(MigrationMessage.Ticked({ nowMs: MIGRATION_NOW }))
					s.expectHas(PollMigration.make({ readsSheet }))
					s.resolve(PollMigration, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	}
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

it("leaves a service out that Maple would wait for, but not the last one", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const migration = MIGRATION_AT.services_going_live
				const silent = Arr.map(migration.services, (service) => ({ ...service, live_since: null }))
				const s = yield* showing({ ...migration, services: Arr.take(silent, 2) })
				s.expect(button("Leave out")).toHaveCount(2)
				s.click(Locator.inside(HtmlLocator.role("row", { name: /^web/u }), button("Leave out")))
				s.click(Locator.inside(HtmlLocator.role("alertdialog"), button("Go on without it")))
				s.expectExact(changeRequest("skip_service", { skip_service: "web" }))
				s.resolve(ChangeMigration, settled("skip_service", migration))
				const last = yield* showing({ ...migration, services: Arr.take(silent, 1) })
				last.expect(button("Leave out")).toHaveCount(0)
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
				s.expect(button("History of Logs: 30 days")).toBeDisabled()
				s.resolve(ChangeMigration, settled("merged", MIGRATION_AT.waiting_for_data))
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
				s.expect(Locator.text("You can change the history until the import starts.")).toExist()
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
				s.expect(HtmlLocator.role("row", { name: /^Traces.*Left out/u })).toExist()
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

it("keeps a sheet that was opened while the alerts were being turned on", async () => {
	const days = { _tag: "Days", migrationId: MIGRATION_ID, tool: "datadog", signal: "logs" } as const
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(
					seededMigrationPage({ pending: "enable_alerts", sheet: days }),
					migrationFixtureProps(ORG),
				)
				s.loaded("migration", MIGRATION_AT.turn_on_alerts)
				s.loaded("days", MIGRATION_DAYS)
				s.send(ALERTS_SETTLED)
				expect(s.model.sheet).toEqual(days)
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

it("shows the errors as paused along with the rest of the import", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const paused = MIGRATION_AT.import_paused
				const s = yield* showing({
					...paused,
					tools: Arr.map(paused.tools, (tool) => ({
						...tool,
						signals: Arr.map(tool.signals, (signal) => ({ ...signal, records: 1_000_000 })),
					})),
				})
				const errors = HtmlLocator.role("row", { name: /^Errors /u })
				s.expect(Locator.inside(errors, Locator.text("Paused"))).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("does not say of an issue that it matches its original", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.finished)
				s.expect(Locator.text("Created in Maple.")).toHaveCount(1)
			}),
		),
	).resolves.toBeUndefined()
})

it("reports what moved from which tool, and what did not move", async () => {
	const { finished } = MIGRATION_AT
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing({
					...finished,
					history: Arr.map(finished.history, (row) => {
						if (row.signal === "traces") return { ...row, unavailable: "It has no export." }
						return row.signal === "logs"
							? { ...row, uploaded_days: 28, refused_records: 120 }
							: row
					}),
					item_counts: [
						{
							tool: "datadog",
							kind: "dashboard",
							found: 6,
							created: 1,
							cannot_move: 0,
							stays: 1,
							skipped: 1,
							matches: 1,
							differs: 0,
							accepted: 0,
						},
					],
				})
				s.expect(Locator.text("28 days of logs and 90 days of metrics from Datadog")).toExist()
				s.expect(Locator.text("It has no export.", { exact: true })).toExist()
				s.expect(Locator.text("1 matches its original.")).toExist()
				s.expect(Locator.text("3 dashboards did not move")).toExist()
				s.expect(Locator.text("1 dashboard left out")).toExist()
				s.expect(Locator.text("1 item stays in Datadog")).toExist()
				s.expect(Locator.text("2 days of Datadog logs were not sent")).toExist()
				s.expect(Locator.text("120 records of Datadog logs could not be read")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("lists the days that differ before the ones that match", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.importing, {
					sheet: { _tag: "Days", migrationId: MIGRATION_ID, tool: "datadog", signal: "logs" },
				})
				s.loaded("days", MIGRATION_DAYS)
				s.expect(Locator.text("23 of 30 days match")).toExist()
				s.expect(Locator.text("5.8% lower")).toExist()
				// A later read that fails leaves the days in place and says so.
				s.loadFailed("days", toLoadFailure(new Error("down")))
				s.expect(Locator.text("23 of 30 days match")).toExist()
				s.expect(Locator.text("Couldn't load the days")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("names the days Maple had already, and does not count days before they are compared", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.importing, {
					sheet: { _tag: "Days", migrationId: MIGRATION_ID, tool: "datadog", signal: "logs" },
				})
				const day = {
					...MIGRATION_DAYS[1]!,
					source_records: 100,
					uploaded_records: 100,
					maple_records: null,
				}
				s.loaded("days", [
					{ ...day, day: "2026-12-10", imported_records: 0, cut_records: 100 },
					{ ...day, day: "2026-12-11", imported_records: 0, cut_records: 0 },
					{ ...day, day: "2026-12-12", imported_records: 100, cut_records: 0 },
				])
				const sheet = HtmlLocator.role("dialog")
				s.expect(Locator.inside(sheet, Locator.text("Already in Maple"))).toExist()
				s.expect(Locator.text("Still to import")).toExist()
				s.expect(Locator.text("Not compared yet")).toExist()
				s.expect(Locator.text("The days are compared once all of them are imported")).toExist()
				// One that failed is not on its way.
				s.loaded("days", [
					{ ...day, imported_records: 0, cut_records: 0, error: "Line 3 is no JSON" },
				])
				s.expect(Locator.text("The days are compared once all of them are imported")).toBeAbsent()
				s.expect(Locator.text("0 of 1 day matches")).toExist()
				// Half of the day was never sent.
				s.loaded("days", [
					{
						...day,
						source_records: 200,
						imported_records: 0,
						cut_records: 100,
						maple_records: 0,
					},
				])
				s.expect(Locator.inside(sheet, Locator.text("Already in Maple"))).toHaveCount(0)
				s.expect(Locator.text("50% lower")).toExist()
				// One Maple had already is not a match: nothing was compared.
				const known = { ...day, imported_records: 0, cut_records: 100, maple_records: 0 }
				const matching = { ...day, day: "2026-12-11", imported_records: 100, maple_records: 100 }
				s.loaded("days", [known, matching])
				s.expect(Locator.text("1 of 2 days match, 1 already in Maple")).toExist()
				s.loaded("days", [known])
				s.expect(Locator.text("Maple already had these days")).toExist()
			}),
		),
	).resolves.toBeUndefined()
})

it("offers to pause what is on its way, also for a service that went live after the import was done", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const late = yield* showing({ ...MIGRATION_AT.importing, import_state: "done" })
				late.expect(button("Pause import")).toExist()
				const waiting = yield* showing(MIGRATION_AT.waiting_for_last_day)
				waiting.expect(button("Pause import")).toExist()
				// The agent asks for help while Maple imports what it has sent.
				const stuck = yield* showing(MIGRATION_AT.agent_stuck)
				stuck.expect(button("Pause import")).toExist()
				stuck.expect(button("Continue import")).toBeAbsent()
				// Paused there, the step stays the same, so the way on is up here.
				const paused = yield* showing({ ...MIGRATION_AT.agent_stuck, import_state: "paused" })
				paused.expect(button("Pause import")).toBeAbsent()
				paused.expect(button("Continue import")).toExist()
				const over = yield* showing({ ...MIGRATION_AT.uploading, import_state: "done" })
				over.expect(button("Pause import")).toBeAbsent()
			}),
		),
	).resolves.toBeUndefined()
})

it("locks what a viewer may not change", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* showing(MIGRATION_AT.import_paused, {}, Policy.grantsOf(["org:analyst"]))
				s.expect(button("Continue import")).toBeDisabled()
			}),
		),
	).resolves.toBeUndefined()
})
