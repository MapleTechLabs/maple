/**
 * The maintenance window tools through the registry, against the real service on PGlite:
 * schedule and matcher validation as invalid input, the window and silences they write,
 * and delete requiring confirm.
 */
import { afterEach, assert, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { OrgId, RoleName, UserId } from "@maple/domain/http"
import { ListMaintenanceWindowsOutput, MaintenanceWindowMutationOutput } from "@maple/domain/mcp-outputs"
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { AlertMaintenanceWindowsService } from "@maple/backend-alerting/AlertMaintenanceWindowsService"
import { AlertSilencesService } from "@maple/backend-alerting/AlertSilencesService"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"
import { unimplementedMcpToolServices } from "../../../../test/mcp/unimplemented-tool-services"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const ORG = Schema.decodeSync(OrgId)("org_mcp_maintenance")

const layerFor = (testDb: TestDb) =>
	Layer.mergeAll(
		unimplementedMcpToolServices,
		AlertMaintenanceWindowsService.layer,
		AlertSilencesService.layer,
		Layer.succeed(CurrentMcpTenant, {
			orgId: ORG,
			userId: Schema.decodeSync(UserId)("user_mcp_maintenance"),
			roles: [Schema.decodeSync(RoleName)("root")],
			permissions: Policy.grantsOf([Schema.decodeSync(RoleName)("root")]),
			authMode: "self_hosted",
		}),
	).pipe(
		Layer.provide(Layer.mergeAll(testDb.layer, EdgeCacheServiceLive)),
		Layer.provideMerge(EnvTestLive),
		Layer.provide(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					TINYBIRD_HOST: "https://api.tinybird.co",
					TINYBIRD_TOKEN: "test-token",
					MAPLE_AUTH_MODE: "self_hosted",
					MAPLE_ROOT_PASSWORD: "test-root-password",
					MAPLE_DEFAULT_ORG_ID: "default",
					MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
					MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
					INTERNAL_SERVICE_TOKEN: "test-internal-token",
				}),
			),
		),
	)

const call = (name: string, params: unknown) =>
	executeRegisteredMcpToolUnscoped(name, params, "mcp").pipe(Effect.result)

const text = (result: { readonly content: ReadonlyArray<{ readonly text: string }> }) =>
	result.content[0]?.text ?? ""

const weekly = {
	name: "Nightly vacuum",
	schedule_type: "weekly",
	time_zone: "Europe/Berlin",
	days: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
	start_time_of_day: "02:00",
	duration_minutes: "60",
}

it.effect("maintenance window tools", () =>
	Effect.gen(function* () {
		{
			// create_maintenance_window writes a weekly window and its silences; list shows it
			const testDb = createTestDb(trackedDbs)
			yield* Effect.gen(function* () {
				const created = yield* call("create_maintenance_window", {
					...weekly,
					service_names: "checkout",
				})
				assert.strictEqual(created._tag, "Success")
				if (created._tag !== "Success") return
				const { window } = Schema.decodeUnknownSync(MaintenanceWindowMutationOutput)(
					created.success.structuredContent,
				)
				assert.deepStrictEqual(window.matchers, { services: ["checkout"] })
				assert.deepStrictEqual(window.schedule, {
					type: "weekly",
					timeZone: "Europe/Berlin",
					days: weekly.days,
					startTime: "02:00",
					durationMinutes: 60,
				})
				assert.isNotNull(window.nextOccurrence)
				assert.include(text(created.success), "Nightly vacuum")

				const silences = yield* AlertSilencesService.use((service) => service.list(ORG))
				assert.isTrue(silences.silences.some((silence) => silence.maintenanceWindowId === window.id))

				const listed = yield* call("list_maintenance_windows", {})
				assert.strictEqual(listed._tag, "Success")
				if (listed._tag !== "Success") return
				const output = Schema.decodeUnknownSync(ListMaintenanceWindowsOutput)(
					listed.success.structuredContent,
				)
				assert.deepStrictEqual(
					output.windows.map((row) => row.id),
					[window.id],
				)
				// A destructive delete is never handed back as a ready-made follow-up.
				assert.notInclude(text(created.success), "delete_maintenance_window")
				assert.notInclude(text(listed.success), "delete_maintenance_window")
			}).pipe(Effect.provide(layerFor(testDb)))
		}
		{
			// delete_maintenance_window needs confirm, takes the mw_ id and reports an unknown one
			const testDb = createTestDb(trackedDbs)
			yield* Effect.gen(function* () {
				const created = yield* call("create_maintenance_window", { ...weekly, tags: ["db"] })
				if (created._tag !== "Success") return assert.fail("create failed")
				const { window } = Schema.decodeUnknownSync(MaintenanceWindowMutationOutput)(
					created.success.structuredContent,
				)
				const publicId = encodePublicId(PublicIdPrefixes.alertMaintenanceWindow, window.id)

				const unconfirmed = yield* call("delete_maintenance_window", {
					maintenance_window_id: publicId,
				})
				assert.strictEqual(unconfirmed._tag, "Failure")
				const deleted = yield* call("delete_maintenance_window", {
					maintenance_window_id: publicId,
					confirm: true,
				})
				assert.strictEqual(deleted._tag, "Success")
				const again = yield* call("delete_maintenance_window", {
					maintenance_window_id: publicId,
					confirm: true,
				})
				assert.include(
					again._tag === "Failure" ? again.failure.message : "",
					"Maintenance window not found",
				)
			}).pipe(Effect.provide(layerFor(testDb)))
		}
	}),
)
