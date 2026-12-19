// Regression tests for the dashboard mutation pipeline against dashboards whose
// stored document has NO `tags` and NO `description` key.
//
// `DashboardDocument.{tags,description}` are `Schema.optionalKey(...)`: the
// Schema.Class constructor permits the key to be *absent* but rejects a present
// `undefined` ("Expected array, got undefined at [\"tags\"]"). Several rebuild
// sites used to forward `existing.tags` / `existing.description` straight into
// `new DashboardDocument({ ... })`, which is `undefined` for a tag-less /
// description-less dashboard — crashing every incremental MCP widget tool
// (add/update/remove/reorder) and metadata-only `update_dashboard` calls. These
// tests drive the real production paths and assert they succeed.

import { afterEach, assert, describe, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { ConfigProvider, Effect, Layer, Schema, Array as Arr } from "effect"
import { DashboardDocument, OrgId, PortableDashboardDocument, UserId } from "@maple/domain/http"
import { DashboardPersistenceService } from "@maple/backend/services/dashboards/DashboardPersistenceService"
import type { Database } from "@maple/backend/platform/DatabaseLive"
import { SharedDashboardService } from "@maple/backend/services/dashboards/SharedDashboardService"
import { Env } from "@maple/backend/platform/Env"

import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { dataSourceJson, widgetJson, withDashboardMutation } from "./dashboard-mutations"
import { CurrentMcpTenant } from "../tenant"

const trackedDbs: TestDb[] = []

afterEach(() => cleanupTestDbs(trackedDbs))

// MCP transport authentication resolves the tenant before dispatch. Tool tests
// inject that already-resolved context directly, matching both HTTP and RPC.
const INTERNAL_TOKEN = "test-internal-token"
const ORG = "org_no_tags"

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			MCP_PORT: "3473",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: INTERNAL_TOKEN,
		}),
	)

const makeLayer = (
	testDb: TestDb,
	persistence: Layer.Layer<
		DashboardPersistenceService,
		never,
		Database
	> = DashboardPersistenceService.layer,
) =>
	Layer.mergeAll(
		persistence,
		SharedDashboardService.layer,
		Layer.succeed(CurrentMcpTenant, {
			orgId: Schema.decodeSync(OrgId)(ORG),
			userId: Schema.decodeSync(UserId)("internal-service"),
			roles: [],
			permissions: Policy.grantsOf([]),
			authMode: "self_hosted",
		}),
	).pipe(Layer.provide(testDb.layer), Layer.provideMerge(Env.layer), Layer.provide(testConfig()))

const asOrgId = Schema.decodeUnknownSync(OrgId)
const asUserId = Schema.decodeUnknownSync(UserId)

type Widget = DashboardDocument["widgets"][number]

const widget = (id: string): Widget => ({
	id,
	visualization: "stat",
	dataSource: { kind: "route", endpoint: "test" },
	display: {},
	layout: { x: 0, y: 0, w: 3, h: 4 },
})

// A dashboard with NEITHER a `tags` nor a `description` key — the on-disk shape
// MCP/template-created dashboards can have. Both keys are simply omitted (absent,
// not `undefined`), which is the only shape the Schema.Class constructor accepts.
const seed = (): PortableDashboardDocument =>
	new PortableDashboardDocument({
		name: "Tag-less dashboard",
		timeRange: { type: "relative", value: "12h" },
		widgets: [],
	})

describe("dashboard mutations on tag-less / description-less dashboards", () => {
	it.effect("withDashboardMutation adds a widget without crashing on the absent tags key", () => {
		const testDb = createTestDb(trackedDbs)
		const layer = makeLayer(testDb)

		return Effect.gen(function* () {
			const persistence = yield* DashboardPersistenceService
			const {
				document: { id: dashboardId },
			} = yield* persistence.create(asOrgId(ORG), asUserId("seed-user"), seed())

			const dashboard = yield* withDashboardMutation(
				dashboardId,
				"update_dashboard_widget",
				(widgets) => Effect.succeed([...widgets, widget("w-new")]),
			)

			assert.strictEqual(dashboard.widgets.length, 1)

			const listed = yield* persistence.list(asOrgId(ORG))
			assert.strictEqual(listed.dashboards.length, 1)
			assert.deepStrictEqual(
				Arr.map(Arr.getUnsafe(listed.dashboards, 0).document.widgets, (w) => w.id),
				["w-new"],
			)
		}).pipe(Effect.provide(layer))
	})
})

// The payloads the OLD documentation taught. Each one is what an agent trained
// on the pre-v3 tool descriptions — or working from a stale transcript — still
// produces. The point is not that they fail (a union decode always failed);
// it is that the failure now NAMES the v3 replacement instead of dumping four
// per-arm decode errors.
describe("legacy v2 payloads get a corrective error", () => {
	// The parameter schemas the widget tools publish; a failure is what the registry reports.
	const decodeErrorOf = (json: string) =>
		Effect.flip(Schema.decodeEffect(dataSourceJson("test"))(json)).pipe(
			Effect.map((error) => error.message),
		)

	it.effect("a widget with endpoint/params on itself instead of a dataSource is named", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				Schema.decodeEffect(widgetJson("test"))(
					JSON.stringify({
						visualization: "chart",
						endpoint: "service_overview",
						params: {},
						display: {},
					}),
				),
			)
			assert.include(error.message, "has no `dataSource`")
			assert.include(error.message, '"kind":"route"')
		}),
	)

	it.effect("a genuinely malformed source keeps the raw decode error", () =>
		Effect.gen(function* () {
			const message = yield* decodeErrorOf('{"kind":"raw_sql"}')
			assert.notInclude(message, "legacy v2")
			assert.include(message, "sql")
		}),
	)
})
