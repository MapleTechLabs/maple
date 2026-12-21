import { afterEach, assert, describe, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { ConfigProvider, Effect, Layer, Schema, Array as Arr } from "effect"
import { ProbePersistenceError, ProbeVerification } from "@maple/domain/http/probes"
import { OrgId, RoleName, UserId } from "@maple/domain/http"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import {
	cleanupTestDbs,
	createTestDb,
	makeSwitchableDatabase,
	type TestDb,
} from "@maple/backend-testing/test-pglite"
import { ProbeService } from "@maple/backend-core/org/ProbeService"
import { fakeableWarehouseLayer, installFakeWarehouse, restoreWarehouse } from "../__evals__/fake-warehouse"
import { reconcileProbeApproval } from "../../chat/apply-proposal"
import { CurrentMcpTenant } from "../tenant"
import { TestClock } from "effect/testing"
import { executeRegisteredMcpToolUnscoped } from "./registry"
import { unimplementedMcpToolServices } from "../../../test/mcp/unimplemented-tool-services"

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3474",
			MCP_PORT: "3475",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const layerFor = (testDb: TestDb, roles: ReadonlyArray<string>) =>
	Layer.mergeAll(
		unimplementedMcpToolServices,
		ProbeService.layer,
		Layer.succeed(CurrentMcpTenant, {
			orgId: Schema.decodeSync(OrgId)("org_mcp_probes"),
			userId: Schema.decodeSync(UserId)("user_mcp_probes"),
			roles: Arr.map(roles, (role) => Schema.decodeSync(RoleName)(role)),
			permissions: Policy.grantsOf(Arr.map(roles, (role) => Schema.decodeSync(RoleName)(role))),
			authMode: "self_hosted",
		}),
	).pipe(
		Layer.provide(Layer.mergeAll(testDb.layer, EdgeCacheServiceLive, fakeableWarehouseLayer)),
		Layer.provideMerge(EnvTestLive),
		Layer.provide(testConfig()),
	)

const scope = { service: "payments", environment: "prod" }
const create = {
	...scope,
	target: "payments.charge",
	parameter: "provider",
	max_events: 5,
	duration_seconds: 60,
}
const call = (name: string, input: unknown) => executeRegisteredMcpToolUnscoped(name, input, "mcp")
describe("probe tools", () => {
	it.effect("requires an attended investigation and a fresh binding at approval time", () =>
		Effect.gen(function* () {
			const tenant = yield* CurrentMcpTenant
			const service = yield* ProbeService
			const input = {
				...scope,
				target: create.target,
				parameter: create.parameter,
				span_name: "payments.charge",
				root_operation: "POST /checkout",
				trace_id: "0123456789abcdef0123456789abcdef",
				if_supported: "Investigate provider latency.",
				if_refuted: "Review the retry policy.",
				question: "Which path is slow?",
			}
			const approve = (probeApprovalId = "p1") =>
				executeRegisteredMcpToolUnscoped("investigate_probe", input, "chat").pipe(
					Effect.provideService(CurrentMcpTenant, {
						...tenant,
						chatMode: "investigate",
						probeApprovalId,
						turnOrigin: { kind: "app" },
					}),
				)
			assert.include((yield* call("investigate_probe", input).pipe(Effect.flip))._tag, "NotFound")
			const denied = yield* executeRegisteredMcpToolUnscoped("investigate_probe", input, "chat").pipe(
				Effect.flip,
			)
			assert.include(denied.message, "Approve")
			const report = () =>
				service.report(tenant.orgId, {
					...scope,
					revision: 0,
					instance: "2580ee4e-d011-4c62-9eb3-3c568c0de9f0",
					targets: [
						{
							target: create.target,
							span_name: input.span_name,
							parameters: [create.parameter],
							bound: true,
						},
					],
				})
			yield* report()
			yield* TestClock.adjust("3 minutes")
			assert.include((yield* approve().pipe(Effect.flip)).message, "No recent SDK")
			yield* report()
			const event = { trace_id: input.trace_id, span_id: "0123456789abcdef" }
			// The warehouse now checks root uniqueness and operation in the delivery query.
			let matched = false
			installFakeWarehouse([
				{
					match: (sql) => sql.includes("maple.probe.revision"),
					rows: (sql) => {
						assert.include(sql, input.root_operation)
						return matched ? [event] : []
					},
				},
				{
					match: () => true,
					rows: () => [
						{
							trace_id: input.trace_id,
							operation: input.root_operation,
							parent: "",
							status: "Error",
							duration_ms: 52,
						},
						{
							trace_id: input.trace_id,
							operation: input.span_name,
							parent: "root",
							status: "Error",
							duration_ms: 48,
						},
					],
				},
			])
			assert.deepEqual((yield* approve()).structuredContent, {
				...scope,
				snapshot: {
					revision: 1,
					parameter: "provider",
					target: create.target,
					max_events: 5,
					expires_at_ms: 240000,
					span_name: input.span_name,
					root_operation: input.root_operation,
				},
			})
			assert.include((yield* approve("p2").pipe(Effect.flip)).message, "already active")
			assert.notProperty((yield* service.get(tenant.orgId, scope)).snapshot, "root_operation")
			const verify = () =>
				call("verify_probe", { ...scope, revision: 1 }).pipe(Effect.map((r) => r.structuredContent))
			assert.include(yield* verify(), { trace_id: null })
			matched = true
			assert.include(yield* verify(), { status: "delivered", ...event })
			yield* TestClock.adjust("61 seconds")
			// A refused or lost response must still recover this exact committed revision.
			const refusal = { output: "Expired during publication", isError: true }
			const recovered = yield* reconcileProbeApproval(tenant.orgId, "p1", input, refusal)
			assert.isFalse(recovered.isError)
			assert.deepEqual(recovered.probe, { ...input, revision: 1, expires_at_ms: 240000 })
			assert.deepEqual(yield* reconcileProbeApproval(tenant.orgId, "p2", input, refusal), refusal)
			const mismatch = yield* reconcileProbeApproval(
				tenant.orgId,
				"p1",
				{ ...input, parameter: "other" },
				refusal,
			)
			assert.isTrue(mismatch.unconfirmed)
			const unavailable = yield* reconcileProbeApproval(tenant.orgId, "p1", input, refusal).pipe(
				Effect.provide(
					Layer.mock(ProbeService)({
						reconcileApproval: () =>
							Effect.fail(new ProbePersistenceError({ message: "connection lost" })),
					}),
				),
			)
			assert.isTrue(unavailable.unconfirmed)
			assert.isUndefined(unavailable.probe)
			assert.deepEqual(
				(yield* approve()).structuredContent,
				yield* service.findApproval(tenant.orgId, scope, "p1"),
			)
			assert.deepEqual((yield* service.get(tenant.orgId, scope)).snapshot, {
				target: null,
				revision: 2,
			})
		}).pipe(
			Effect.ensuring(Effect.sync(restoreWarehouse)),
			Effect.provide(layerFor(createTestDb(trackedDbs), ["org:admin"])),
		),
	)

	it.effect("compares manual MCP captures without an investigation or a fixed root operation", () =>
		Effect.gen(function* () {
			const fast = {
				trace_id: "11111111111111111111111111111111",
				span_id: "2222222222222222",
				root_span_id: "3333333333333333",
				operation: "POST /charge",
				root_status: "Ok",
				root_duration_ms: 10,
				argument_group: "1",
			}
			const slow = {
				...fast,
				trace_id: "44444444444444444444444444444444",
				span_id: "5555555555555555",
				root_span_id: "6666666666666666",
				root_duration_ms: 40,
				argument_group: "2",
			}
			const samples = [fast]
			installFakeWarehouse([
				{
					match: (sql) => sql.includes("maple.probe.revision") && sql.includes("argument_group"),
					rows: () => samples,
				},
			])
			yield* call("create_probe", create)
			const input = { ...scope, revision: 1, comparison: { kind: "latency", threshold_ms: 40 } }
			const first = yield* call("verify_probe", input)
			const decode = Schema.decodeUnknownSync(ProbeVerification)
			const partial = decode(first.structuredContent)
			assert.equal(partial.status, "delivered")
			assert.isUndefined(partial.pair)
			assert.include(first.content[0]?.text ?? "", "No comparable pair yet")
			samples.push(slow)
			const complete = yield* call("verify_probe", input)
			const pair = decode(complete.structuredContent).pair
			assert.equal(pair?.reference.trace_id, fast.trace_id)
			assert.equal(pair?.affected.trace_id, slow.trace_id)
			assert.isFalse(pair?.argument_equal)
			assert.include(complete.content[0]?.text ?? "", "Different stored values")
			assert.notInclude(JSON.stringify(complete), "argument_group")
			yield* call("stop_probe", { ...scope, revision: 1 })
		}).pipe(
			Effect.ensuring(Effect.sync(restoreWarehouse)),
			Effect.provide(layerFor(createTestDb(trackedDbs), ["org:admin"])),
		),
	)

	it.effect("distinguishes observed configuration, binding, and stored evidence, even after stop", () => {
		const evidence = { trace_id: "1234567890abcdef1234567890abcdef", span_id: "1234567890abcdef" }
		let delivered = false
		installFakeWarehouse([
			{
				match: (sql) => sql.includes("maple.probe.revision") && sql.includes("org_mcp_probes"),
				rows: () => (delivered ? [evidence] : []),
			},
		])
		return Effect.gen(function* () {
			yield* TestClock.setTime(1_800_000_000_000)
			const service = yield* ProbeService
			const tenant = yield* CurrentMcpTenant
			const input = { ...scope, revision: 1 }
			const restricted = yield* call("verify_probe", input).pipe(
				Effect.provideService(CurrentMcpTenant, { ...tenant, permissions: ["probes:read"] }),
				Effect.flip,
			)
			assert.equal(restricted.message, Policy.denialFor("telemetry:read").message)
			const noTraces = yield* call("verify_probe", input).pipe(
				Effect.provideService(CurrentMcpTenant, { ...tenant, scopes: ["probes:read"] }),
				Effect.flip,
			)
			assert.include(noTraces.message, "traces:read")
			const verify = () =>
				call("verify_probe", input).pipe(Effect.map((result) => result.structuredContent))
			const report = (
				revision: number,
				bound: boolean,
				instance = "2580ee4e-d011-4c62-9eb3-3c568c0de9f0",
				parameter = "provider",
			) =>
				service.report(tenant.orgId, {
					...scope,
					revision,
					instance,
					targets: [{ target: create.target, parameters: [parameter], bound }],
				})
			yield* report(0, false)
			yield* call("create_probe", create)
			assert.include(yield* verify(), { status: "awaiting_sdk", trace_id: null })
			yield* report(1, false)
			yield* report(1, true, "2580ee4e-d011-4c62-9eb3-3c568c0de9f1", "currency")
			assert.include(yield* verify(), { status: "unbound", reporting_instances: 2, bound_instances: 0 })
			yield* report(1, true)
			yield* report(0, false)
			assert.include(yield* verify(), {
				status: "waiting_for_event",
				reporting_instances: 2,
				bound_instances: 1,
			})
			const inventory = yield* call("list_probe_targets", scope)
			assert.deepEqual(inventory.structuredContent, {
				...scope,
				instances: 2,
				truncated: false,
				targets: [
					{
						target: create.target,
						parameter: "provider",
						configured_instances: 1,
						bound_instances: 1,
					},
					{
						target: create.target,
						parameter: "currency",
						configured_instances: 1,
						bound_instances: 1,
					},
				],
			})
			yield* TestClock.adjust("10 seconds")
			yield* Effect.forEach(
				Array.from({ length: 100 }, (_, i) => i),
				(i) => report(0, false, "2580ee4e-d011-4c62-9eb3-" + String(i).padStart(12, "0")),
			)
			assert.include(yield* verify(), { reporting_instances: 2, bound_instances: 1, truncated: false })
			yield* call("stop_probe", input)
			yield* TestClock.adjust("1 second")
			assert.include(yield* service.verification(tenant.orgId, input), {
				active: false,
				end: 1_800_000_011_001,
			})
			assert.include(yield* verify(), { status: "ended_without_evidence", active: false })
			const invalid = yield* call("verify_probe", { ...scope, revision: 2 }).pipe(Effect.flip)
			assert.include(invalid.message, "No activation")
			yield* TestClock.adjust("3 minutes")
			assert.deepEqual((yield* call("list_probe_targets", scope)).structuredContent, {
				...scope,
				instances: 0,
				truncated: false,
				targets: [],
			})
			delivered = true
			assert.include(yield* verify(), {
				status: "delivered",
				active: false,
				reporting_instances: 0,
				...evidence,
			})
		}).pipe(
			Effect.provide(layerFor(createTestDb(trackedDbs), ["org:admin"])),
			Effect.ensuring(Effect.sync(restoreWarehouse)),
		)
	})
	it.effect("publishes, expires and stops exact revisions without replacing an active capture", () =>
		Effect.gen(function* () {
			const first = yield* call("create_probe", create)
			assert.deepEqual(first.structuredContent, {
				...scope,
				snapshot: {
					revision: 1,
					target: "payments.charge",
					parameter: "provider",
					max_events: 5,
					expires_at_ms: 60000,
				},
			})
			assert.deepEqual((yield* call("get_probe", scope)).structuredContent, first.structuredContent)
			assert.deepEqual((yield* call("get_probe", { ...scope, service: "other" })).structuredContent, {
				...scope,
				service: "other",
				snapshot: { revision: 0, target: null },
			})
			const conflict = yield* call("create_probe", create).pipe(Effect.flip)
			assert.include(conflict.message, "already active")
			yield* TestClock.adjust("60 seconds")
			assert.deepEqual((yield* call("get_probe", scope)).structuredContent, {
				...scope,
				snapshot: { revision: 2, target: null },
			})
			yield* call("create_probe", create)
			const stale = yield* call("stop_probe", { ...scope, revision: 1 }).pipe(Effect.flip)
			assert.include(stale.message, "no longer active")
			const off = yield* call("stop_probe", { ...scope, revision: 3 })
			assert.deepEqual(off.structuredContent, { ...scope, snapshot: { revision: 4, target: null } })
			assert.deepEqual((yield* call("get_probe", scope)).structuredContent, off.structuredContent)
		}).pipe(Effect.provide(layerFor(createTestDb(trackedDbs), ["org:admin"]))),
	)
	it.effect("does not claim a capture is active when publication consumed its lifetime", () => {
		const db = makeSwitchableDatabase(createTestDb(trackedDbs))
		db.state.afterCall = () => TestClock.setTime(1_000)
		return Effect.gen(function* () {
			const service = yield* ProbeService
			const org = Schema.decodeSync(OrgId)("org_mcp_probes")
			const user = Schema.decodeSync(UserId)("user_mcp_probes")
			const conflict = yield* service
				.publish(org, user, { ...create, duration_seconds: 1 })
				.pipe(Effect.flip)
			assert.include(conflict.message, "expired during publication")
			assert.deepEqual((yield* service.get(org, scope)).snapshot, { revision: 2, target: null })
		}).pipe(Effect.provide(ProbeService.layer.pipe(Layer.provide(db.layer))))
	})
	it.effect("rejects unsafe capture settings before writing", () =>
		Effect.gen(function* () {
			for (const bad of [
				{ duration_seconds: 601 },
				{ duration_seconds: 0 },
				{ max_events: 101 },
				{ max_events: 1.5 },
				{ parameter: "user.secret" },
				{ environment: "" },
			]) {
				const error = yield* call("create_probe", { ...create, ...bad }).pipe(Effect.flip)
				assert.include(error._tag, "McpDecodeError")
			}
			assert.deepEqual((yield* call("get_probe", scope)).structuredContent, {
				...scope,
				snapshot: { revision: 0, target: null },
			})
		}).pipe(Effect.provide(layerFor(createTestDb(trackedDbs), ["org:admin"]))),
	)
	it.effect("requires a management grant even on a direct MCP call", () =>
		Effect.gen(function* () {
			const error = yield* call("create_probe", create).pipe(Effect.flip)
			assert.equal(error.message, Policy.denialFor("probes:manage").message)
		}).pipe(Effect.provide(layerFor(createTestDb(trackedDbs), ["org:engineer"]))),
	)
})
