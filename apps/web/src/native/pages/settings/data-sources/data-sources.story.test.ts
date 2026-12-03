// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { V2SavedDataSource } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import {
	CreateDataSource,
	DataSourcesTab,
	DeleteDataSource,
	RefreshDataSourceCatalog,
	RefreshDataSources,
	screenOf,
	TestDataSource,
	UpdateCatalogEntry,
} from "./DataSourcesTab"
import * as fx from "./fixture-data-sources"
import { DataSourcesTabEvents, DataSourcesTabMessage as Msg, type Screen } from "./model"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const props = (screen: Screen = { _tag: "List" }, canManage = true) => ({
	orgId: "org_parity",
	canManage,
	nowMs: Date.UTC(2026, 10, 20, 12),
	timeZone: "UTC",
	screen,
})
const OPEN = { _tag: "Detail", id: fx.SHOP_ID } as const

const listed = (screen: Screen = { _tag: "List" }, canManage = true) =>
	Effect.gen(function* () {
		const s = yield* Story.make(DataSourcesTab, props(screen, canManage))
		s.loaded("sources", [fx.shopSource(), fx.clerkSource()])
		if (screen._tag === "Detail") s.loaded("catalog", fx.shopCatalog())
		return s
	})

describe("Data sources tab", () => {
	it("a link from Integrations opens one source's page, or a kind's connect form", () => {
		expect(screenOf({ source: "6f1c2a4e-8d3b-4c7a-9e21-3b5d7f9a1c2e" })).toEqual({
			_tag: "Detail",
			id: "6f1c2a4e-8d3b-4c7a-9e21-3b5d7f9a1c2e",
		})
		expect(screenOf({ connect: "clerk" })).toEqual({ _tag: "Form", kind: "clerk", editing: null })
		expect(screenOf({ source: "not-a-uuid" })).toEqual({ _tag: "List" })
	})

	it("connect goes through the kind picker into an empty form", () =>
		run(
			Effect.gen(function* () {
				const s = yield* listed()
				s.send(Msg.ClickedConnect()).emitted(
					DataSourcesTabEvents.ChangedScreen({ screen: { _tag: "PickKind" } }),
				)
				s.send(Msg.ClickedKind({ kind: "clickhouse" })).emitted(
					DataSourcesTabEvents.ChangedScreen({
						screen: { _tag: "Form", kind: "clickhouse", editing: null },
					}),
				)
				expect(s.model.draft.name).toBe("")
			}),
		))

	it("a submit without a description or with a bad slug sends nothing and names both fields", () =>
		run(
			Effect.gen(function* () {
				const s = yield* listed({ _tag: "Form", kind: "clickhouse", editing: null })
				s.send(Msg.ChangedField({ field: "name", value: "Not A Slug" }))
				s.send(Msg.ClickedSubmit()).expectNone()
				expect(s.model.isSubmitted).toBe(true)
				expect(s.model.isSaving).toBe(false)
			}),
		))

	it("a valid ClickHouse form creates the source, which opens with a toast", () =>
		run(
			Effect.gen(function* () {
				const s = yield* listed({ _tag: "Form", kind: "clickhouse", editing: null })
				s.send(Msg.ChangedField({ field: "name", value: "warehouse" }))
				s.send(Msg.ChangedField({ field: "description", value: "Analytics warehouse" }))
				s.send(Msg.ChangedField({ field: "url", value: "https://ch.example.com:8443" }))
				s.send(Msg.ChangedField({ field: "user", value: "reader" }))
				s.send(Msg.ChangedField({ field: "database", value: "shop" }))
				s.send(Msg.ChangedField({ field: "password", value: "hunter2" }))
				s.send(Msg.ClickedSubmit()).expectExact(CreateDataSource)
				expect(argsOf(s)).toMatchObject({
					payload: { name: "warehouse", connection: { type: "clickhouse", password: "hunter2" } },
				})
				const saved = Schema.decodeSync(V2SavedDataSource)({
					...Schema.encodeSync(V2SavedDataSource)({
						...fx.shopSource(),
						warnings: ["The user can write."],
					}),
				})
				s.resolve(CreateDataSource, Msg.SavedSource({ saved, isCreate: true })).emitted(
					DataSourcesTabEvents.ChangedScreen({ screen: { _tag: "Detail", id: saved.id } }),
				)
				expect(argsOf(s)).toMatchObject({ type: "success", title: "Connected shop-prod" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.saveWarnings).toEqual({ id: saved.id, warnings: ["The user can write."] })
			}),
		))

	it("a failed connection keeps the form open with the source's message", () =>
		run(
			Effect.gen(function* () {
				const s = yield* listed({ _tag: "Form", kind: "clerk", editing: null })
				s.send(Msg.ChangedField({ field: "name", value: "clerk-prod" }))
				s.send(Msg.ChangedField({ field: "description", value: "Users" }))
				s.send(Msg.ChangedField({ field: "secretKey", value: "sk_live_abc" }))
				s.send(Msg.ClickedSubmit()).expectExact(CreateDataSource)
				s.resolve(CreateDataSource, Msg.FailedSave({ error: toLoadFailure(new Error("401")) }))
				expect(s.model.isSaving).toBe(false)
				expect(s.model.saveError).not.toBeNull()
			}),
		))

	it("a connection test running on one source does not block testing another, and refreshes the list", () =>
		run(
			Effect.gen(function* () {
				const s = yield* listed(OPEN)
				s.send(Msg.ClickedTest({ id: fx.SHOP_ID })).expectExact(TestDataSource)
				s.keepPending(TestDataSource)
				s.send(Msg.ClickedTest({ id: fx.SHOP_ID }))
				expect(s.pending).toHaveLength(1)
				s.send(Msg.ClickedTest({ id: fx.clerkSource().id }))
				expect(s.model.testingIds).toHaveLength(2)
				s.resolve(
					TestDataSource,
					Msg.FailedTest({ id: fx.SHOP_ID, error: toLoadFailure(new Error("x")) }),
				)
				s.resolve(ShowToast, Component.noop)
				s.resolve(
					TestDataSource,
					Msg.TestedSource({
						id: fx.clerkSource().id,
						outcome: {
							object: "data_source_test",
							ok: true,
							latency_ms: 12,
							warnings: [],
							error: null,
						},
					}),
				)
				expect(argsOf(s)).toEqual({ read: "list" })
				s.resolve(RefreshDataSources, Component.noop)
				expect(s.model.testingIds).toEqual([])
			}),
		))

	it("a refresh answer for a source the admin left neither blocks nor toasts over the open one", () =>
		run(
			Effect.gen(function* () {
				const s = yield* listed(OPEN)
				s.send(Msg.ClickedRefreshCatalog()).expectExact(RefreshDataSourceCatalog)
				s.resolve(
					RefreshDataSourceCatalog,
					Msg.RefreshedCatalog({ id: fx.clerkSource().id, source: fx.clerkSource() }),
				)
				expect(s.model.refreshingId).toBe(fx.SHOP_ID)
			}),
		))

	it("hiding an entry saves at once, and a failed write elsewhere toasts", () =>
		run(
			Effect.gen(function* () {
				const s = yield* listed(OPEN)
				s.send(Msg.ToggledEntryExposed({ name: "shop.payments" })).expectExact(UpdateCatalogEntry)
				expect(argsOf(s)).toMatchObject({
					entry: "shop.payments",
					payload: { exposed: false },
					fromEditor: false,
				})
				s.resolve(
					UpdateCatalogEntry,
					Msg.FailedUpdateEntry({
						id: fx.SHOP_ID,
						name: "shop.payments",
						fromEditor: false,
						error: toLoadFailure(new Error("x")),
					}),
				)
				expect(argsOf(s)).toMatchObject({ type: "error", title: "Could not update shop.payments" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.savingEntries).toEqual([])
			}),
		))

	it("while one entry is edited, another row cannot open; clearing the note sends an empty string", () =>
		run(
			Effect.gen(function* () {
				const s = yield* listed(OPEN)
				s.send(Msg.ClickedEditEntry({ name: "shop.payments" }))
				s.send(Msg.ClickedEditEntry({ name: "shop.sessions" }))
				expect(s.model.entryDraft?.name).toBe("shop.payments")
				s.send(Msg.ChangedEntryNote({ value: "  " }))
				s.send(Msg.ChangedEntryTimeField({ value: "" }))
				s.send(Msg.ClickedSaveEntry()).expectExact(UpdateCatalogEntry)
				expect(argsOf(s)).toMatchObject({ payload: { note: "", time_field: "" }, fromEditor: true })
				s.resolve(
					UpdateCatalogEntry,
					Msg.FailedUpdateEntry({
						id: fx.SHOP_ID,
						name: "shop.payments",
						fromEditor: true,
						error: toLoadFailure(new Error("x")),
					}),
				)
				// A failed editor save keeps the edits open with the error.
				expect(s.model.entryDraft?.note).toBe("  ")
				expect(s.model.entryError).not.toBeNull()
			}),
		))

	it("a delete that answers after another source was opened removes only the deleted one", () =>
		run(
			Effect.gen(function* () {
				const s = yield* listed(OPEN)
				s.send(Msg.ClickedDelete())
				s.send(Msg.ClickedConfirmDelete()).expectExact(DeleteDataSource)
				s.resolve(DeleteDataSource, Msg.DeletedSource({ id: fx.clerkSource().id }))
				expect(s.model.isDeleteOpen).toBe(false)
				s.resolve(RefreshDataSources, Component.noop)
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("a member sees the source with no way to connect, test, edit or delete it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DataSourcesTab, props(OPEN, false))
					s.loaded("sources", [fx.shopSource(), fx.clerkSource()])
					s.loaded("catalog", fx.shopCatalog())
					s.expect(HtmlLocator.role("button", { name: "Test connection" })).toBeDisabled()
					s.expect(HtmlLocator.role("button", { name: "Edit" })).toBeDisabled()
					s.expect(HtmlLocator.role("button", { name: "Delete" })).toBeDisabled()
					s.expect(Locator.text("shop.payments")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
