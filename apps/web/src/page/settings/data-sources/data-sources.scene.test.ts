import { it } from "@effect/vitest"
import {
	encodePublicId,
	MapleApiV2,
	PublicIdPrefixes,
	V2DataSource,
	V2DataSourceCatalog,
} from "@maple/domain/http/v2"
import { Array as Arr, Effect, Layer, Option, Ref, Result, Schema } from "effect"
import { HttpClient, HttpClientResponse, UrlParams } from "effect/http"
import { HttpApiClient } from "effect/http-api"
import { AsyncData } from "foldkit"
import { expect as expectView, scene, given, role, selector, text, withViewInputs } from "foldkit/scene"
import { describe, expect, test } from "vitest"
import { MapleApiV2Client } from "../../../platform/api-clients"
import { listSources } from "./command"
import { clerkInstanceOf, draftErrors } from "../../../native/pages/settings/data-sources/draft"
import { Message, type Model } from "./model"
import { init, revisit, update } from "./update"
import { view as tabView } from "./view"
import { visibleErrors } from "./view-form"

const names = (commands: ReadonlyArray<{ readonly name: string }> | undefined) =>
	Arr.map(commands ?? [], ({ name }) => name)

const source = Schema.decodeSync(V2DataSource)({
	id: encodePublicId(PublicIdPrefixes.dataSource, "6f1c2a4e-8d3b-4c7a-9e21-3b5d7f9a1c2e"),
	object: "data_source",
	name: "shop-prod",
	kind: "clickhouse",
	query_language: "sql:clickhouse",
	description: "Production storefront database",
	environment: "production",
	tags: ["shop"],
	agent_access: true,
	agent_pii: false,
	supports_pii_redaction: false,
	connection: { type: "clickhouse", url: "https://ch.example.com:8443", user: "reader", database: "shop" },
	has_secret: true,
	secret_hint: "9f2c",
	status: "error",
	last_checked_at: "2026-11-08T12:00:00.000Z",
	last_error: "connection refused",
	catalog_refreshed_at: null,
	catalog_error: null,
	catalog_entry_count: 0,
	created_at: "2026-11-08T12:00:00.000Z",
	updated_at: "2026-11-08T12:00:00.000Z",
})

const view = withViewInputs(tabView, {
	canManage: true,
	nowMs: Date.parse("2026-11-08T12:00:00Z"),
	timeZone: "UTC",
})()

const loaded = (sources: ReadonlyArray<V2DataSource>): Model =>
	update(init().model, Message.CompletedFetchSources({ result: Result.succeed(sources) })).model

const step = (model: Model, ...messages: ReadonlyArray<Message>): Model =>
	Arr.reduce(messages, model, (current, message) => update(current, message).model)

const type = (field: "name" | "description" | "url" | "user" | "password" | "secretKey", value: string) =>
	Message.ChangedField({ field, value })

describe("data sources tab", () => {
	test("a link from Integrations opens one source's page, or a kind's connect form", () => {
		const linked = init({ source: "6f1c2a4e-8d3b-4c7a-9e21-3b5d7f9a1c2e" })
		expect(linked.model.screen).toEqual({ _tag: "Detail", id: "6f1c2a4e-8d3b-4c7a-9e21-3b5d7f9a1c2e" })
		expect(names(linked.commands)).toContain("FetchDataSourceCatalog")
		expect(init({ connect: "clerk" }).model.screen).toEqual({
			_tag: "Form",
			kind: "clerk",
			editing: null,
		})
		expect(init({ source: "not-a-uuid" }).model.screen).toEqual({ _tag: "List" })
	})

	test("a return to the tab keeps the form the viewer left, link or not", () => {
		const typed = step(init({ connect: "clerk" }).model, type("name", "clerk-prod"))
		const back = revisit(typed)
		expect(back.model.screen).toEqual({ _tag: "Form", kind: "clerk", editing: null })
		expect(back.model.draft.name).toBe("clerk-prod")
	})

	test("reads the list on entry and shows the empty state's list when there is none", () => {
		expect(names(init().commands)).toEqual(["FetchDataSources"])
		const empty = loaded([])
		expect(AsyncData.getOrElse(empty.sources, () => null)).toEqual([])
		expect(empty.screen._tag).toBe("List")
	})

	test("a list row names its kind by logo and says what agents may read", () => {
		const clerk = Schema.decodeSync(V2DataSource)({
			...Schema.encodeSync(V2DataSource)(source),
			id: encodePublicId(PublicIdPrefixes.dataSource, "0b7e4c1a-2f3d-4e5a-8b6c-7d8e9f0a1b2c"),
			name: "clerk-dev",
			kind: "clerk",
			query_language: "resource",
			agent_pii: true,
			supports_pii_redaction: true,
			status: "ok",
			last_error: null,
			connection: { type: "clerk", instance: "development" },
		})
		const hidden = Schema.decodeSync(V2DataSource)({
			...Schema.encodeSync(V2DataSource)(source),
			agent_access: false,
		})
		scene(
			{ update, view },
			given(loaded([clerk, hidden])),
			expectView(role("img", { name: "Clerk" })).toExist(),
			expectView(role("img", { name: "ClickHouse" })).toExist(),
			expectView(text("Agents: full data")).toExist(),
			expectView(text("Hidden from agents")).toExist(),
			expectView(text("connection refused")).toExist(),
		)
	})

	describe("what agents may read, on a kind that marks no personal data", () => {
		const clerk = Schema.decodeSync(V2DataSource)({
			...Schema.encodeSync(V2DataSource)(source),
			id: encodePublicId(PublicIdPrefixes.dataSource, "0b7e4c1a-2f3d-4e5a-8b6c-7d8e9f0a1b2c"),
			name: "clerk-prod",
			kind: "clerk",
			query_language: "resource",
			supports_pii_redaction: true,
			connection: { type: "clerk", instance: "production" },
		})
		const piiSwitch = role("switch", { name: "Agents may read personal data" })

		test("the list claims redaction only for the kind that can redact", () => {
			scene(
				{ update, view },
				given(loaded([source])),
				expectView(text("Agents: every column")).toExist(),
				expectView(text("Agents: PII redacted")).toBeAbsent(),
			)
			scene(
				{ update, view },
				given(loaded([clerk])),
				expectView(text("Agents: PII redacted")).toExist(),
			)
		})

		test("the source's page says agents read every column", () => {
			scene(
				{ update, view },
				given(step(loaded([source]), Message.ClickedOpen({ id: source.id }))),
				expectView(text("Agents can read every column of the tables shown to them")).toExist(),
				expectView(text("Agents can query, personal data redacted")).toBeAbsent(),
			)
		})

		test("the edit form has no personal data switch, and says what turning agents on gives them", () => {
			scene(
				{ update, view },
				given(step(loaded([source]), Message.ClickedEdit({ id: source.id }))),
				expectView(piiSwitch).toBeAbsent(),
				expectView(text(/agents can read every column of the tables they can see/u)).toExist(),
			)
		})

		test("the form for an org's first source already knows what its kind can do", () => {
			const first = (kind: "clickhouse" | "clerk") =>
				step(loaded([]), Message.ClickedConnect(), Message.ClickedKind({ kind }))
			scene(
				{ update, view },
				given(first("clickhouse")),
				expectView(piiSwitch).toBeAbsent(),
				expectView(text(/agents can read every column of the tables they can see/u)).toExist(),
			)
			scene({ update, view }, given(first("clerk")), expectView(piiSwitch).toExist())
		})

		test("says next to the hide switch that hiding is by name, on a SQL source only", () => {
			const hiding = text(/Hiding keeps agents from querying a table by name/u)
			scene(
				{ update, view },
				given(step(loaded([source]), Message.ClickedOpen({ id: source.id }))),
				expectView(hiding).toExist(),
			)
			scene(
				{ update, view },
				given(step(loaded([clerk]), Message.ClickedOpen({ id: clerk.id }))),
				expectView(hiding).toBeAbsent(),
			)
		})

		test("a kind that marks personal data keeps the switch", () => {
			scene(
				{ update, view },
				given(step(loaded([clerk]), Message.ClickedEdit({ id: clerk.id }))),
				expectView(piiSwitch).toExist(),
			)
		})
	})

	test("connect goes through the kind picker into an empty form", () => {
		const model = step(loaded([source]), Message.ClickedConnect(), Message.ClickedKind({ kind: "clerk" }))
		expect(model.screen).toEqual({ _tag: "Form", kind: "clerk", editing: null })
		expect(model.draft.name).toBe("")
	})

	test("a submit without a description or with a bad slug sends nothing and names both fields", () => {
		const form = step(loaded([]), Message.ClickedConnect(), Message.ClickedKind({ kind: "clickhouse" }))
		expect(visibleErrors(form, "clickhouse", false)).toEqual({})
		const filled = step(
			form,
			type("name", "Shop Prod"),
			type("url", "https://ch.example.com"),
			type("user", "reader"),
		)
		const submitted = update(filled, Message.ClickedSubmit())
		expect(names(submitted.commands)).toEqual([])
		const errors = visibleErrors(submitted.model, "clickhouse", false)
		expect(errors.name).toContain("lowercase")
		expect(errors.description).toContain("Assistants read it")
	})

	test("a valid ClickHouse form creates the source with the password and nothing blank", () => {
		const form = step(
			loaded([]),
			Message.ClickedKind({ kind: "clickhouse" }),
			type("name", "shop-prod"),
			type("description", "  Orders and payments "),
			type("url", "https://ch.example.com:8443"),
			type("user", "reader"),
			type("password", "s3cret"),
		)
		const submitted = update(form, Message.ClickedSubmit())
		expect(submitted.commands?.[0]).toMatchObject({
			name: "CreateDataSource",
			args: {
				payload: {
					name: "shop-prod",
					description: "Orders and payments",
					connection: {
						type: "clickhouse",
						url: "https://ch.example.com:8443",
						user: "reader",
						database: "default",
						password: "s3cret",
					},
				},
			},
		})
		expect(submitted.model.isSaving).toBe(true)
	})

	test("a Clerk key names its instance, and editing keeps the stored key when left blank", () => {
		expect(clerkInstanceOf("sk_live_abc")).toBe("production")
		expect(clerkInstanceOf("sk_test_abc")).toBe("development")
		expect(clerkInstanceOf("pk_live_abc")).toBeNull()
		const draft = { ...init().model.draft, name: "clerk-prod", description: "Users", secretKey: "" }
		expect(draftErrors(draft, "clerk", false).secretKey).toContain("sk_live_")
		expect(draftErrors(draft, "clerk", true).secretKey).toBeUndefined()
	})

	test("an edit without a new password sends no connection", () => {
		const form = step(
			loaded([source]),
			Message.ClickedEdit({ id: source.id }),
			type("description", "Orders only"),
		)
		const submitted = update(form, Message.ClickedSubmit())
		expect(submitted.commands?.[0]).toMatchObject({ name: "UpdateDataSource" })
		expect(submitted.commands?.[0]).not.toHaveProperty("args.payload.connection")
	})

	test("a failed connection keeps the form open with the source's message, a taken name lands on the field", () => {
		const form = step(loaded([]), Message.ClickedKind({ kind: "clickhouse" }))
		const failure = {
			_tag: "@maple/http/data-sources/DataSourceInvalidError",
			type: "invalid_request_error",
			code: "data_source_invalid",
			title: "Invalid data source",
			message: "Could not connect: connection refused",
			retryable: false,
			recovery: "fix_request",
			param: "connection",
		} as const
		const refused = update(form, Message.CompletedSave({ result: Result.fail(failure) })).model
		expect(refused.screen._tag).toBe("Form")
		expect(refused.saveError?.message).toBe("Could not connect: connection refused")
		const taken = update(
			form,
			Message.CompletedSave({
				result: Result.fail({ ...failure, message: "Name taken", param: "name" }),
			}),
		)
		expect(visibleErrors(taken.model, "clickhouse", false).name).toBe("Name taken")
	})

	test("opening a source reads its catalog, and a saved source opens with a toast", () => {
		expect(names(update(loaded([source]), Message.ClickedOpen({ id: source.id })).commands)).toEqual([
			"FetchDataSourceCatalog",
		])
		const saved = update(
			step(loaded([]), Message.ClickedKind({ kind: "clickhouse" })),
			Message.CompletedSave({ result: Result.succeed({ ...source, warnings: [] }) }),
		)
		expect(saved.model.screen).toEqual({ _tag: "Detail", id: source.id })
		expect(saved.outMessage).toMatchObject({ title: "Connected shop-prod" })
	})

	test("a connect whose test warns shows the warning on the source it opens", () => {
		const form = step(loaded([]), Message.ClickedConnect(), Message.ClickedKind({ kind: "clickhouse" }))
		const saved = update(
			form,
			Message.CompletedSave({
				result: Result.succeed({ ...source, warnings: ["This user can write"] }),
			}),
		).model
		expect(saved.screen).toEqual({ _tag: "Detail", id: source.id })
		scene(
			{ update, view },
			given(saved),
			expectView(text("Connected, with a warning")).toExist(),
			expectView(text("This user can write")).toExist(),
		)
	})

	test("an opened catalog entry lists a field's sample values", () => {
		const catalog = Schema.decodeSync(V2DataSourceCatalog)({
			object: "data_source_catalog",
			source_id: source.id,
			refreshed_at: null,
			error: null,
			entries: [
				{
					object: "data_source_catalog_entry",
					name: "shop.payments",
					kind: "table",
					exposed: true,
					note: null,
					row_estimate: null,
					time_field: null,
					detected_time_field: null,
					fields: [
						{
							name: "status",
							type: "string",
							native_type: "LowCardinality(String)",
							note: null,
							pii: false,
							sample_values: ["paid", "refunded", "failed"],
						},
					],
				},
			],
		})
		const opened = step(
			loaded([source]),
			Message.ClickedOpen({ id: source.id }),
			Message.CompletedFetchCatalog({ id: source.id, result: Result.succeed(catalog) }),
			Message.ClickedEditEntry({ name: "shop.payments" }),
		)
		scene({ update, view }, given(opened), expectView(text("e.g. paid, refunded, failed")).toExist())
	})

	test("a catalog that arrives after the admin opened another source is dropped", () => {
		const other = Schema.decodeSync(V2DataSource)({
			...Schema.encodeSync(V2DataSource)(source),
			id: encodePublicId(PublicIdPrefixes.dataSource, "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"),
			name: "clerk-dev",
		})
		const stale = Schema.decodeSync(V2DataSourceCatalog)({
			object: "data_source_catalog",
			source_id: source.id,
			refreshed_at: null,
			error: null,
			entries: [],
		})
		const model = step(
			loaded([source, other]),
			Message.ClickedOpen({ id: source.id }),
			Message.ClickedOpen({ id: other.id }),
			Message.CompletedFetchCatalog({ id: source.id, result: Result.succeed(stale) }),
		)
		expect(Option.isNone(AsyncData.getData(model.catalog))).toBe(true)
	})

	describe("catalog curation", () => {
		const payments = (curated: { note: string | null; time_field: string | null }) =>
			Schema.decodeSync(V2DataSourceCatalog)({
				object: "data_source_catalog",
				source_id: source.id,
				refreshed_at: null,
				error: null,
				entries: [
					{
						object: "data_source_catalog_entry",
						name: "shop.payments",
						kind: "table",
						exposed: true,
						row_estimate: null,
						detected_time_field: "created_at",
						...curated,
						fields: [
							{
								name: "created_at",
								type: "timestamp",
								native_type: null,
								note: null,
								pii: false,
								sample_values: [],
							},
							{
								name: "paid_at",
								type: "timestamp",
								native_type: null,
								note: null,
								pii: false,
								sample_values: [],
							},
						],
					},
				],
			})
		const editing = (catalog: V2DataSourceCatalog) =>
			step(
				loaded([source]),
				Message.ClickedOpen({ id: source.id }),
				Message.CompletedFetchCatalog({ id: source.id, result: Result.succeed(catalog) }),
				Message.ClickedEditEntry({ name: "shop.payments" }),
			)
		const reported = payments({ note: "Amounts in cents", time_field: "created_at" })

		test("locks the editor while its save is in flight, so a late edit is never dropped", () => {
			const saving = update(editing(reported), Message.ClickedSaveEntry()).model
			scene(
				{ update, view },
				given(saving),
				expectView(selector("textarea")).toHaveAttr("disabled", "true"),
				expectView(selector("select")).toHaveAttr("disabled", "true"),
				expectView(role("button", { name: "Cancel" })).toHaveAttr("disabled", "true"),
			)
		})

		test("tells only admins to refresh an empty catalog", () => {
			const empty = Schema.decodeSync(V2DataSourceCatalog)({
				object: "data_source_catalog",
				source_id: source.id,
				refreshed_at: null,
				error: null,
				entries: [],
			})
			const opened = step(
				loaded([source]),
				Message.ClickedOpen({ id: source.id }),
				Message.CompletedFetchCatalog({ id: source.id, result: Result.succeed(empty) }),
			)
			const memberView = withViewInputs(tabView, {
				canManage: false,
				nowMs: Date.parse("2026-11-08T12:00:00Z"),
				timeZone: "UTC",
			})()
			scene(
				{ update, view: memberView },
				given(opened),
				expectView(text("No tables or resources found yet")).toExist(),
				expectView(
					text("Refresh the catalog once the source has data.", { exact: false }),
				).not.toExist(),
			)
			scene(
				{ update, view },
				given(opened),
				expectView(
					text("No tables or resources found yet. Refresh the catalog once the source has data."),
				).toExist(),
			)
		})

		test("clearing the note and choosing no time field sends empty strings, which hide the detected ones", () => {
			const opened = editing(reported)
			expect(opened.entryDraft?.timeField).toBeNull()
			scene({ update, view }, given(opened), expectView(text("Detected (created_at)")).toExist())
			const saved = update(
				step(
					opened,
					Message.ChangedEntryNote({ value: "  " }),
					Message.ChangedEntryTimeField({ value: "" }),
				),
				Message.ClickedSaveEntry(),
			)
			expect(saved.commands?.[0]).toMatchObject({
				name: "UpdateDataSourceCatalogEntry",
				args: { payload: { note: "", time_field: "" } },
			})
		})

		test("choosing detected sends null, and an entry set to none opens on none", () => {
			const hidden = editing(payments({ note: null, time_field: null }))
			expect(hidden.entryDraft?.timeField).toBe("")
			const saved = update(
				step(hidden, Message.ChangedEntryTimeField({ value: null })),
				Message.ClickedSaveEntry(),
			)
			expect(saved.commands?.[0]).toMatchObject({ args: { payload: { time_field: null } } })
			expect(saved.commands?.[0]).not.toHaveProperty("args.payload.note")
		})

		test("a failed save keeps the edits open with the error, and a retry that lands closes the editor", () => {
			const saving = update(
				step(editing(reported), Message.ChangedEntryNote({ value: "One row per attempt" })),
				Message.ClickedSaveEntry(),
			).model
			expect(saving.entryDraft?.note).toBe("One row per attempt")
			const failure = {
				_tag: "@maple/http/data-sources/DataSourceStorageUnavailableError",
				type: "api_error",
				code: "data_sources_unavailable",
				title: "Data sources temporarily unavailable",
				message: "The database did not answer",
				retryable: true,
				recovery: "retry",
			} as const
			const failed = update(
				saving,
				Message.CompletedUpdateEntry({
					id: source.id,
					name: "shop.payments",
					fromEditor: true,
					result: Result.fail(failure),
				}),
			)
			expect(failed.outMessage).toBeUndefined()
			expect(failed.model.entryDraft?.note).toBe("One row per attempt")
			scene(
				{ update, view },
				given(failed.model),
				expectView(text("Could not save the notes")).toExist(),
				expectView(text("The database did not answer")).toExist(),
			)
			const retried = update(failed.model, Message.ClickedSaveEntry())
			expect(names(retried.commands)).toEqual(["UpdateDataSourceCatalogEntry"])
			const entry = payments({ note: "One row per attempt", time_field: "created_at" }).entries[0]!
			const landed = update(
				retried.model,
				Message.CompletedUpdateEntry({
					id: source.id,
					name: "shop.payments",
					fromEditor: true,
					result: Result.succeed(entry),
				}),
			).model
			expect(landed.entryDraft).toBeNull()
			expect(landed.entryError).toBeNull()
		})

		test("while one entry is edited, another row cannot open and replace its unsaved notes", () => {
			const two = Schema.decodeSync(V2DataSourceCatalog)({
				...Schema.encodeSync(V2DataSourceCatalog)(reported),
				entries: [
					...Schema.encodeSync(V2DataSourceCatalog)(reported).entries,
					{ ...Schema.encodeSync(V2DataSourceCatalog)(reported).entries[0]!, name: "shop.orders" },
				],
			})
			const typed = step(editing(two), Message.ChangedEntryNote({ value: "Unsaved" }))
			const clicked = step(typed, Message.ClickedEditEntry({ name: "shop.orders" }))
			expect(clicked.entryDraft).toMatchObject({ name: "shop.payments", note: "Unsaved" })
			scene(
				{ update, view },
				given(typed),
				expectView(role("button", { name: "Fields and notes" })).toBeDisabled(),
				expectView(role("button", { name: "Close" })).toBeEnabled(),
			)
		})

		test("a refresh that drops the entry being edited closes its editor, so the other rows unlock", () => {
			const two = Schema.decodeSync(V2DataSourceCatalog)({
				...Schema.encodeSync(V2DataSourceCatalog)(reported),
				entries: [
					...Schema.encodeSync(V2DataSourceCatalog)(reported).entries,
					{ ...Schema.encodeSync(V2DataSourceCatalog)(reported).entries[0]!, name: "shop.orders" },
				],
			})
			const onlyOrders = Schema.decodeSync(V2DataSourceCatalog)({
				...Schema.encodeSync(V2DataSourceCatalog)(two),
				entries: Schema.encodeSync(V2DataSourceCatalog)(two).entries.slice(1),
			})
			const refreshed = step(
				editing(two),
				Message.ClickedRefreshCatalog(),
				Message.CompletedRefreshCatalog({ id: source.id, result: Result.succeed(source) }),
				Message.CompletedFetchCatalog({ id: source.id, result: Result.succeed(onlyOrders) }),
			)
			expect(refreshed.entryDraft).toBeNull()
			scene(
				{ update, view },
				given(refreshed),
				expectView(role("button", { name: "Fields and notes" })).toBeEnabled(),
			)
		})

		test("the time field picker announces its hint", () => {
			scene(
				{ update, view },
				given(editing(reported)),
				expectView(selector('[id="catalog-shop.payments-time"]')).toHaveAttr(
					"aria-describedby",
					"catalog-shop.payments-time-description",
				),
			)
		})
	})

	test("an empty catalog says so while it refreshes too", () => {
		const empty = Schema.decodeSync(V2DataSourceCatalog)({
			object: "data_source_catalog",
			source_id: source.id,
			refreshed_at: null,
			error: null,
			entries: [],
		})
		const refreshing = step(
			loaded([source]),
			Message.ClickedOpen({ id: source.id }),
			Message.CompletedFetchCatalog({ id: source.id, result: Result.succeed(empty) }),
			Message.ClickedRefreshCatalog(),
			Message.CompletedRefreshCatalog({ id: source.id, result: Result.succeed(source) }),
		)
		expect(AsyncData.isRefreshing(refreshing.catalog)).toBe(true)
		scene(
			{ update, view },
			given(refreshing),
			expectView(text(/No tables or resources found yet/)).toExist(),
		)
	})

	test("a refresh answer for a source the admin left neither blocks nor toasts over the open one", () => {
		const other = Schema.decodeSync(V2DataSource)({
			...Schema.encodeSync(V2DataSource)(source),
			id: encodePublicId(PublicIdPrefixes.dataSource, "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"),
			name: "clerk-dev",
		})
		const onOther = step(
			loaded([source, other]),
			Message.ClickedOpen({ id: source.id }),
			Message.ClickedRefreshCatalog(),
			Message.ClickedBack(),
			Message.ClickedOpen({ id: other.id }),
		)
		const refreshOther = update(onOther, Message.ClickedRefreshCatalog())
		expect(names(refreshOther.commands)).toEqual(["RefreshDataSourceCatalog"])
		const late = update(
			refreshOther.model,
			Message.CompletedRefreshCatalog({ id: source.id, result: Result.succeed(source) }),
		)
		expect(late.outMessage).toBeUndefined()
		expect(names(late.commands)).toEqual([])
		expect(late.model.refreshingId).toBe(other.id)
	})

	test("a connection test running on one source does not block testing another", () => {
		const other = Schema.decodeSync(V2DataSource)({
			...Schema.encodeSync(V2DataSource)(source),
			id: encodePublicId(PublicIdPrefixes.dataSource, "3c4d5e6f-7a8b-4c9d-8e0f-2a3b4c5d6e7f"),
			name: "clerk-dev",
		})
		const onOther = step(
			loaded([source, other]),
			Message.ClickedOpen({ id: source.id }),
			Message.ClickedTest({ id: source.id }),
			Message.ClickedBack(),
			Message.ClickedOpen({ id: other.id }),
		)
		const testOther = update(onOther, Message.ClickedTest({ id: other.id }))
		expect(names(testOther.commands)).toEqual(["TestDataSource"])
		expect(testOther.model.testingIds).toEqual([source.id, other.id])
	})

	test("a catalog entry saved on a source the admin left does not land on the open one", () => {
		const other = Schema.decodeSync(V2DataSource)({
			...Schema.encodeSync(V2DataSource)(source),
			id: encodePublicId(PublicIdPrefixes.dataSource, "4d5e6f7a-8b9c-4d0e-9f1a-3b4c5d6e7f8a"),
			name: "shop-staging",
		})
		const entry = (note: string | null) => ({
			object: "data_source_catalog_entry" as const,
			name: "shop.payments",
			kind: "table" as const,
			exposed: true,
			note,
			row_estimate: null,
			time_field: null,
			detected_time_field: null,
			fields: [],
		})
		const catalogOf = (id: string, note: string | null) =>
			Schema.decodeSync(V2DataSourceCatalog)({
				object: "data_source_catalog",
				source_id: id,
				refreshed_at: null,
				error: null,
				entries: [entry(note)],
			})
		const onOther = step(
			loaded([source, other]),
			Message.ClickedOpen({ id: other.id }),
			Message.CompletedFetchCatalog({
				id: other.id,
				result: Result.succeed(catalogOf(other.id, null)),
			}),
		)
		const late = update(
			onOther,
			Message.CompletedUpdateEntry({
				id: source.id,
				name: "shop.payments",
				fromEditor: false,
				result: Result.succeed(catalogOf(source.id, "from the other source").entries[0]!),
			}),
		)
		expect(Option.map(AsyncData.getData(late.model.catalog), (c) => c.entries[0]?.note)).toEqual(
			Option.some(null),
		)
	})

	test("a save still in flight on one source does not block the same entry name on another", () => {
		const staging = Schema.decodeSync(V2DataSource)({
			...Schema.encodeSync(V2DataSource)(source),
			id: encodePublicId(PublicIdPrefixes.dataSource, "5e6f7a8b-9c0d-4e1f-8a2b-4c5d6e7f8a9b"),
			name: "shop-staging",
		})
		const catalogOf = (id: string) =>
			Schema.decodeSync(V2DataSourceCatalog)({
				object: "data_source_catalog",
				source_id: id,
				refreshed_at: null,
				error: null,
				entries: [
					{
						object: "data_source_catalog_entry",
						name: "shop.payments",
						kind: "table",
						exposed: true,
						note: null,
						row_estimate: null,
						time_field: null,
						detected_time_field: null,
						fields: [],
					},
				],
			})
		const onStaging = step(
			loaded([source, staging]),
			Message.ClickedOpen({ id: source.id }),
			Message.CompletedFetchCatalog({ id: source.id, result: Result.succeed(catalogOf(source.id)) }),
			Message.ToggledEntryExposed({ name: "shop.payments" }),
			Message.ClickedBack(),
			Message.ClickedOpen({ id: staging.id }),
			Message.CompletedFetchCatalog({ id: staging.id, result: Result.succeed(catalogOf(staging.id)) }),
			Message.ClickedEditEntry({ name: "shop.payments" }),
		)
		const save = update(onStaging, Message.ClickedSaveEntry())
		expect(names(save.commands)).toEqual(["UpdateDataSourceCatalogEntry"])
	})

	test("a delete that answers after another source was opened removes only the deleted one", () => {
		const other = Schema.decodeSync(V2DataSource)({
			...Schema.encodeSync(V2DataSource)(source),
			id: encodePublicId(PublicIdPrefixes.dataSource, "8b3e4c6a-0f5d-4e9c-9a43-5d7f9b1c3e4a"),
			name: "shop-eu",
		})
		const deleting = step(
			loaded([source, other]),
			Message.ClickedOpen({ id: source.id }),
			Message.ClickedDelete(),
			Message.ClickedConfirmDelete(),
			Message.ClickedOpen({ id: other.id }),
		)
		const done = step(
			deleting,
			Message.CompletedDelete({ id: source.id, result: Result.succeed(undefined) }),
		)
		expect(done.screen).toEqual({ _tag: "Detail", id: other.id })
		expect(AsyncData.getOrElse(done.sources, () => [])).toEqual([other])
	})

	test("a plain http URL is accepted, and the message says what it costs", () => {
		const draft = { ...init().model.draft, url: "http://ch.example.com:8123" }
		expect(draftErrors(draft, "clickhouse", false).url).toBeUndefined()
		expect(draftErrors({ ...draft, url: "ch.example.com" }, "clickhouse", false).url).toContain(
			"http://, which sends the password unencrypted",
		)
	})

	test("the edit heading keeps the saved name while the name field changes", () => {
		const form = step(loaded([source]), Message.ClickedEdit({ id: source.id }), type("name", ""))
		scene({ update, view }, given(form), expectView(text("Edit shop-prod")).toExist())
	})

	test("the description announces its hint, and its error once one shows", () => {
		const form = step(loaded([]), Message.ClickedKind({ kind: "clickhouse" }))
		scene(
			{ update, view },
			given(form),
			expectView(selector("#data-source-description")).toHaveAttr(
				"aria-describedby",
				"data-source-description-description",
			),
		)
		scene(
			{ update, view },
			given(step(form, Message.ClickedSubmit())),
			expectView(selector("#data-source-description")).toHaveAttr(
				"aria-describedby",
				"data-source-description-description data-source-description-error",
			),
		)
	})
})

it.effect("the list reads every page of sources, following next_cursor", () =>
	Effect.gen(function* () {
		const cursors = yield* Ref.make<ReadonlyArray<string | null>>([])
		const encode = Schema.encodeSync(V2DataSource)
		const second = Schema.decodeSync(V2DataSource)({
			...encode(source),
			id: encodePublicId(PublicIdPrefixes.dataSource, "7a2d3b5f-9e4c-4d8b-8f32-4c6e8a0b2d3f"),
			name: "shop-eu",
		})
		const pages = [
			{ data: [encode(source)], has_more: true, next_cursor: "page-2" },
			{ data: [encode(second)], has_more: false, next_cursor: null },
		]
		const http = HttpClient.make((request) =>
			Ref.modify(cursors, (seen) => [
				seen.length,
				[...seen, Option.getOrNull(UrlParams.getFirst(request.urlParams, "cursor"))],
			]).pipe(
				Effect.map((index) =>
					HttpClientResponse.fromWeb(
						request,
						Response.json({ object: "list", ...pages[Math.min(index, pages.length - 1)] }),
					),
				),
			),
		)
		const client = Layer.effect(
			MapleApiV2Client,
			HttpApiClient.make(MapleApiV2, { baseUrl: "https://api.test" }),
		).pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, http)))
		const sources = yield* listSources.pipe(Effect.provide(client))
		expect(Arr.map(sources, (row) => row.name)).toEqual(["shop-prod", "shop-eu"])
		expect(yield* Ref.get(cursors)).toEqual([null, "page-2"])
	}),
)
