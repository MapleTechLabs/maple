import { expect, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, ConfigProvider, Context, Effect, Layer, Result, Schema } from "effect"
import { OrgId, PortableDashboardDocument, RoleName, UserId } from "@maple/domain/http"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { Env } from "@maple/backend-platform/Env"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"
import { makeEvalRuntime, markdown, runToolDirect } from "../../__evals__/eval-runtime"
import { installFakeWarehouse, restoreWarehouse } from "../../__evals__/fake-warehouse"

const freshDb = useFreshTestDb()

const config = ConfigProvider.layer(
	ConfigProvider.fromUnknown({
		TINYBIRD_HOST: "https://api.tinybird.co",
		TINYBIRD_TOKEN: "test-token",
		MAPLE_AUTH_MODE: "self_hosted",
		MAPLE_ROOT_PASSWORD: "test-root-password",
		MAPLE_DEFAULT_ORG_ID: "default",
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
	}),
)

const SQL = "SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)"

/** A custom role that builds dashboards, with or without raw SQL. */
const layerFor = (permissions: Policy.Grants) =>
	Layer.mergeAll(
		DashboardPersistenceService.layer.pipe(
			Layer.provide(freshDb().layer),
			Layer.provide(Env.layer),
			Layer.provide(config),
		),
		Layer.succeed(CurrentMcpTenant, {
			orgId: Schema.decodeSync(OrgId)("org_raw_sql"),
			userId: Schema.decodeSync(UserId)("user_raw_sql"),
			roles: [Schema.decodeSync(RoleName)("org:custom")],
			permissions,
			authMode: "clerk",
		}),
	)

// The registry's requirements name every tool's services; these tools reach only the ones above.
const withoutUnreachedServices = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
	Effect.provide(effect, Context.makeUnsafe<R>(new Map()))

const call = (name: string, params: unknown) =>
	executeRegisteredMcpToolUnscoped(name, params, "mcp").pipe(Effect.result, withoutUnreachedServices)

const sqlBoard = (name: string) =>
	new PortableDashboardDocument({
		name,
		timeRange: { type: "relative", value: "12h" },
		widgets: [
			{
				id: "w-sql",
				visualization: "stat",
				dataSource: { kind: "raw_sql", sql: SQL },
				display: {},
				layout: { x: 0, y: 0, w: 3, h: 4 },
			},
		],
	})

const DASHBOARDS_ONLY: Policy.Grants = ["telemetry:read", "dashboards:edit"]
const WITH_SQL: Policy.Grants = [...DASHBOARDS_ONLY, "query:sql"]

const refusal = (result: Result.Result<unknown, { readonly _tag: string; readonly message: string }>) =>
	Result.isFailure(result) ? { _tag: result.failure._tag, message: result.failure.message } : "saved"

const denied = {
	_tag: "@maple/mcp/errors/McpAuthInvalidError",
	message: Policy.denialFor("query:sql").message,
}

it.effect("raw SQL on dashboards over MCP", () =>
	Effect.gen(function* () {
		// refuses a new dashboard with a raw SQL widget without query:sql
		yield* Effect.gen(function* () {
			const result = yield* call("create_dashboard", {
				name: "SQL",
				dashboard_json: JSON.stringify(sqlBoard("SQL")),
				validate: false,
			})
			expect(refusal(result)).toEqual(denied)
		}).pipe(Effect.provide(layerFor(DASHBOARDS_ONLY)))

		// saves it with query:sql
		yield* Effect.gen(function* () {
			const result = yield* call("create_dashboard", {
				name: "SQL",
				dashboard_json: JSON.stringify(sqlBoard("SQL")),
				validate: false,
			})
			expect(refusal(result)).toBe("saved")
		}).pipe(Effect.provide(layerFor(WITH_SQL)))

		// refuses adding a raw SQL widget without query:sql, and keeps the board's own SQL on other edits
		yield* Effect.gen(function* () {
			const persistence = yield* DashboardPersistenceService
			const tenant = yield* CurrentMcpTenant
			const { document } = yield* persistence.create(tenant.orgId, tenant.userId, sqlBoard("Existing"))

			const added = yield* call("add_dashboard_widget", {
				dashboard_id: document.id,
				panel_type: "stat",
				title: "Count",
				sql: SQL.replace("count()", "uniq(TraceId)"),
			})
			expect(refusal(added)).toEqual(denied)

			const renamed = yield* call("update_dashboard", {
				dashboard_id: document.id,
				name: "Renamed",
			})
			expect(refusal(renamed)).toBe("saved")
		}).pipe(Effect.provide(layerFor(DASHBOARDS_ONLY)))

		// refuses to inspect a raw SQL widget's data without query:sql, the stored SQL unrun
		yield* Effect.gen(function* () {
			const persistence = yield* DashboardPersistenceService
			const tenant = yield* CurrentMcpTenant
			const { document } = yield* persistence.create(tenant.orgId, tenant.userId, sqlBoard("Existing"))

			const inspected = yield* call("inspect_chart_data", {
				dashboard_id: document.id,
				widget_id: "w-sql",
			})
			expect(refusal(inspected)).toEqual(denied)
		}).pipe(Effect.provide(layerFor(["telemetry:read"])))

		// rejects invalid raw SQL on every widget mutation path without persisting to Postgres,
		// while keeping whole-document update_dashboard restores non-blocking
		yield* Effect.gen(function* () {
			const persistence = yield* DashboardPersistenceService
			const tenant = yield* CurrentMcpTenant
			const { document } = yield* persistence.create(tenant.orgId, tenant.userId, sqlBoard("Validated"))

			// SQL with $__timeFilter so it bypasses DashboardPersistenceService's time-bound check
			// and would persist straight to Postgres unless validateWidgetRenderability blocks it.
			const missingOrgSql = "SELECT count() AS value FROM traces WHERE $__timeFilter(Timestamp)"
			const invalidInput = {
				_tag: "@maple/mcp/errors/McpInvalidInputError",
			}

			// 1. add_dashboard_widget(data_source_json=...)
			const added = yield* call("add_dashboard_widget", {
				dashboard_id: document.id,
				panel_type: "stat",
				data_source_json: JSON.stringify({
					kind: "raw_sql",
					sql: missingOrgSql,
					displayType: "stat",
				}),
				display_json: JSON.stringify({ title: "Bad add" }),
			})
			expect(refusal(added)).toMatchObject(invalidInput)
			expect(Result.isFailure(added) ? added.failure.message : "").toContain("$__orgFilter")

			// 2. update_dashboard_widget(patch_json=...)
			const patched = yield* call("update_dashboard_widget", {
				dashboard_id: document.id,
				widget_id: "w-sql",
				patch_json: JSON.stringify({ dataSource: { sql: missingOrgSql } }),
			})
			expect(refusal(patched)).toMatchObject(invalidInput)
			expect(Result.isFailure(patched) ? patched.failure.message : "").toContain("$__orgFilter")

			// 3. update_dashboard_widget(widget_json=...)
			const updated = yield* call("update_dashboard_widget", {
				dashboard_id: document.id,
				widget_id: "w-sql",
				widget_json: JSON.stringify({
					id: "w-sql",
					visualization: "stat",
					dataSource: {
						kind: "raw_sql",
						sql: "DROP TABLE traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
					},
					display: {},
					layout: { x: 0, y: 0, w: 3, h: 4 },
				}),
			})
			expect(refusal(updated)).toMatchObject(invalidInput)
			expect(Result.isFailure(updated) ? updated.failure.message : "").toContain("not allowed")

			// 4. replace_dashboard_widgets(widgets_json=...)
			const replaced = yield* call("replace_dashboard_widgets", {
				dashboard_id: document.id,
				widgets_json: JSON.stringify([
					{
						id: "w-sql",
						visualization: "stat",
						dataSource: {
							kind: "raw_sql",
							sql: "SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) SETTINGS max_execution_time=3000",
						},
						display: {},
					},
				]),
			})
			expect(refusal(replaced)).toMatchObject(invalidInput)
			expect(Result.isFailure(replaced) ? replaced.failure.message : "").toContain(
				"SETTINGS is managed by Maple",
			)

			// 5. add_dashboard_widget with a valid primary query + invalid sparkline raw SQL
			const badSparkline = yield* call("add_dashboard_widget", {
				dashboard_id: document.id,
				panel_type: "stat",
				data_source_json: JSON.stringify({ kind: "raw_sql", sql: SQL, displayType: "stat" }),
				display_json: JSON.stringify({
					title: "Bad sparkline",
					sparkline: {
						enabled: true,
						dataSource: {
							kind: "raw_sql",
							sql: "SELECT $__nope(Timestamp), count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
							displayType: "line",
						},
					},
				}),
			})
			expect(refusal(badSparkline)).toMatchObject(invalidInput)
			expect(Result.isFailure(badSparkline) ? badSparkline.failure.message : "").toContain("sparkline")
			expect(Result.isFailure(badSparkline) ? badSparkline.failure.message : "").toContain(
				"Unknown macro",
			)

			// None of the rejected writes modified Postgres
			const persisted = yield* persistence.get(tenant.orgId, document.id)
			expect(persisted.document.widgets).toHaveLength(1)
			expect(persisted.document.widgets[0]?.dataSource).toEqual({ kind: "raw_sql", sql: SQL })

			// Whole-document restore through update_dashboard(dashboard_json=...) stays non-blocking
			const restoredBoard = new PortableDashboardDocument({
				name: "Restored",
				timeRange: { type: "relative", value: "12h" },
				widgets: [
					{
						id: "w-sql",
						visualization: "stat",
						dataSource: { kind: "raw_sql", sql: missingOrgSql },
						display: {},
						layout: { x: 0, y: 0, w: 3, h: 4 },
					},
				],
			})
			const restored = yield* call("update_dashboard", {
				dashboard_id: document.id,
				dashboard_json: JSON.stringify(restoredBoard),
				name: "Restored copy",
			})
			expect(refusal(restored)).toBe("saved")
			if (Result.isSuccess(restored)) {
				const structured = restored.success.structuredContent as {
					readonly dashboard: { readonly name: string }
					readonly renderWarnings: ReadonlyArray<string>
				}
				expect(Arr.join(structured.renderWarnings, " ")).toContain("$__orgFilter")
				// A name sent beside the JSON is applied over the JSON's own.
				expect(structured.dashboard.name).toBe("Restored copy")
			}
		}).pipe(Effect.provide(layerFor(WITH_SQL)))
	}),
)

it("allows unchanged legacy raw-SQL edits and declared $settings variables", async () => {
	installFakeWarehouse([{ match: () => true, rows: [{ value: 1 }] }])
	const rt = makeEvalRuntime()
	try {
		const legacySql =
			"SELECT count() AS value FROM traces WHERE $__orgFilter AND Timestamp >= now() - INTERVAL 7 DAY"
		const seed = await runToolDirect(rt, "create_dashboard", {
			name: "Legacy and vars",
			dashboard_json: JSON.stringify({
				name: "Legacy and vars",
				timeRange: { type: "relative", value: "12h" },
				variables: [
					{
						name: "settings",
						label: "Settings",
						type: "custom",
						options: [{ value: "api", label: "api" }],
						defaultValue: "api",
						includeAll: false,
					},
				],
				widgets: [
					{
						id: "w-legacy",
						visualization: "stat",
						dataSource: { kind: "raw_sql", sql: SQL },
						display: { title: "Original" },
						layout: { x: 0, y: 0, w: 3, h: 4 },
					},
				],
			}),
			validate: false,
		})
		expect(seed.isError).toBeUndefined()
		const dashboardId = (seed.structuredContent as { readonly dashboard: { readonly id: string } })
			.dashboard.id

		// Rewrite the stored row in Postgres to mimic a pre-time-bound legacy widget.
		const stored = await rt.testDb.pglite.query<{ payload_json: Record<string, unknown> }>(
			"SELECT payload_json FROM dashboards WHERE id = $1",
			[dashboardId],
		)
		const payload = stored.rows[0]?.payload_json as {
			widgets: Array<{ id: string; dataSource: { kind: string; sql: string } }>
		}
		payload.widgets[0]!.dataSource.sql = legacySql
		await rt.testDb.pglite.query("UPDATE dashboards SET payload_json = $1::jsonb WHERE id = $2", [
			JSON.stringify(payload),
			dashboardId,
		])

		// 1. Title-only edit on the legacy widget succeeds without touching its SQL.
		const renamed = await runToolDirect(rt, "update_dashboard_widget", {
			dashboard_id: dashboardId,
			widget_id: "w-legacy",
			title: "Renamed legacy",
		})
		expect(renamed.isError).toBeUndefined()
		expect(markdown(renamed)).toContain("Widget Updated")

		// 2. Editing the legacy widget's SQL to another unbounded query is still blocked.
		const editedInvalid = await runToolDirect(rt, "update_dashboard_widget", {
			dashboard_id: dashboardId,
			widget_id: "w-legacy",
			patch_json: JSON.stringify({
				dataSource: {
					sql: "SELECT count() AS value FROM traces WHERE $__orgFilter AND Timestamp >= now() - INTERVAL 1 DAY",
				},
			}),
		})
		expect(editedInvalid.isError).toBe(true)
		expect(markdown(editedInvalid)).toContain("$__timeFilter")

		// 3. replace_dashboard_widgets keeping the legacy widget's SQL unchanged succeeds.
		const replaced = await runToolDirect(rt, "replace_dashboard_widgets", {
			dashboard_id: dashboardId,
			widgets_json: JSON.stringify([
				{
					id: "w-legacy",
					visualization: "stat",
					dataSource: { kind: "raw_sql", sql: legacySql },
					display: { title: "Kept legacy" },
				},
			]),
		})
		expect(replaced.isError).toBeUndefined()
		expect(markdown(replaced)).toContain("Widgets Replaced")

		// 4. Adding a widget referencing declared `$settings` succeeds via both `data_source_json` and `sql`.
		const withVarSql =
			"SELECT count() AS value FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp) AND ServiceName = $settings"
		const addedViaJson = await runToolDirect(rt, "add_dashboard_widget", {
			dashboard_id: dashboardId,
			panel_type: "table",
			data_source_json: JSON.stringify({ kind: "raw_sql", sql: withVarSql, displayType: "table" }),
			display_json: JSON.stringify({ title: "By settings var" }),
		})
		expect(addedViaJson.isError).toBeUndefined()

		const addedViaShorthand = await runToolDirect(rt, "add_dashboard_widget", {
			dashboard_id: dashboardId,
			panel_type: "table",
			sql: withVarSql,
			display_json: JSON.stringify({ title: "By settings var shorthand" }),
		})
		expect(addedViaShorthand.isError).toBeUndefined()
	} finally {
		restoreWarehouse()
		await rt.dispose()
	}
})
