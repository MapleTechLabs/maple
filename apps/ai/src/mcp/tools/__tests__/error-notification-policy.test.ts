import { randomUUID } from "node:crypto"
import * as Policy from "@maple/domain/policy"
import { expect, it } from "@effect/vitest"
import { Clock, Context, Effect, Layer, Schema, Array as Arr } from "effect"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations } from "@maple/db/tables"
import { AlertDestinationId, AlertPersistenceError, OrgId, RoleName, UserId } from "@maple/domain/http"
import { encodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import { GetErrorNotificationPolicyOutput } from "@maple/domain/mcp-outputs"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { AlertDestinationsService } from "@maple/backend-notifications/AlertDestinationsService"
import { ErrorPolicyService } from "@maple/backend-errors/ErrorPolicyService"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"

const ORG = Schema.decodeSync(OrgId)("org_policy_tools")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_policy_tools_other")
const USER = Schema.decodeSync(UserId)("user_policy_tools")
const asDestinationId = Schema.decodeUnknownSync(AlertDestinationId)
const DEST = asDestinationId(randomUUID())
const FOREIGN_DEST = asDestinationId(randomUUID())

const freshDb = useFreshTestDb()

const insertDestination = (id: AlertDestinationId, orgId: OrgId) =>
	Effect.gen(function* () {
		const database = yield* Database
		const now = yield* Clock.currentTimeMillis
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(AlertDestinations).values({
					id,
					orgId,
					name: `On-call ${orgId}`,
					type: "webhook",
					enabled: true,
					configJson: {},
					secretCiphertext: "ciphertext",
					secretIv: "iv",
					secretTag: "tag",
					createdAt: now,
					updatedAt: now,
					createdBy: USER,
					updatedBy: USER,
				}),
			),
		)
	})

const makeLayer = (namesFail = false) => {
	const database = freshDb().layer
	return Layer.mergeAll(
		ErrorPolicyService.layer.pipe(Layer.provide(database)),
		database,
		Layer.succeed(CurrentMcpTenant, {
			orgId: ORG,
			userId: USER,
			roles: [Schema.decodeSync(RoleName)("org:admin")],
			permissions: Policy.grantsOf(["org:admin"]),
			authMode: "self_hosted",
		} as never),
		Layer.succeed(AlertDestinationsService, {
			listDestinations: () =>
				namesFail
					? Effect.fail(new AlertPersistenceError({ message: "bad destination row" }))
					: Effect.succeed({
							destinations: [{ id: DEST, name: "On-call", type: "webhook", enabled: true }],
						}),
		} as never),
	)
}

// The registry's requirements name every tool's services; these tools reach only the ones above.
const withoutUnreachedServices = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
	Effect.provide(effect, Context.makeUnsafe<R>(new Map()))

const call = (name: string, params: unknown) =>
	executeRegisteredMcpToolUnscoped(name, params, "mcp").pipe(Effect.result, withoutUnreachedServices)

const readPolicy = Effect.gen(function* () {
	const result = yield* call("get_error_notification_policy", {})
	if (result._tag !== "Success") return yield* Effect.die(result.failure)
	return {
		output: Schema.decodeUnknownSync(GetErrorNotificationPolicyOutput)(result.success.structuredContent),
		text: result.success.content[0]?.text ?? "",
	}
})

const failureOf = (params: unknown) =>
	call("update_error_notification_policy", params).pipe(
		Effect.map((result) => (result._tag === "Failure" ? result.failure : undefined)),
	)

const setup = Effect.gen(function* () {
	yield* insertDestination(DEST, ORG)
	yield* insertDestination(FOREIGN_DEST, OTHER_ORG)
})

it.effect("error notification policy tools", () =>
	Effect.gen(function* () {
		// rejects another resource's REST id and another org's destination as invalid input
		yield* Effect.gen(function* () {
			yield* setup
			const dashboardId = encodePublicId(PublicIdPrefixes.dashboard, DEST)
			expect(yield* failureOf({ destination_ids: [dashboardId] })).toMatchObject({
				_tag: "@maple/mcp/errors/McpInvalidInputError",
				parameter: "destination_ids",
			})
			expect(yield* failureOf({ destination_ids: [FOREIGN_DEST] })).toMatchObject({
				_tag: "@maple/mcp/errors/McpInvalidInputError",
				parameter: "destination_ids",
			})
			expect((yield* readPolicy).output.updatedBy).toBe("system")
		}).pipe(Effect.provide(makeLayer()))

		// still reports a saved write when the destination names cannot be read
		yield* Effect.gen(function* () {
			yield* setup
			const result = yield* call("update_error_notification_policy", { destination_ids: [DEST] })
			if (result._tag !== "Success") return yield* Effect.die(result.failure)
			const output = Schema.decodeUnknownSync(GetErrorNotificationPolicyOutput)(
				result.success.structuredContent,
			)
			expect(output.destinationNamesUnavailable).toBe(true)
			expect(Arr.map(output.destinations, (d) => [d.id, d.name])).toEqual([[DEST, null]])
		}).pipe(Effect.provide(makeLayer(true)))

		// persists and renders environment_routes using REST ids or UUIDs
		yield* Effect.gen(function* () {
			yield* setup
			const publicId = encodePublicId(PublicIdPrefixes.alertDestination, DEST)
			yield* call("update_error_notification_policy", {
				destination_ids: [publicId],
				environment_routes: [{ environments: ["qa", "uat"], destination_ids: [publicId] }],
			})
			const policy = yield* readPolicy
			expect(policy.output.environmentRoutes).toEqual([
				{
					environments: ["qa", "uat"],
					destinationIds: [DEST],
					destinations: [{ id: DEST, publicId, name: "On-call", type: "webhook", enabled: true }],
				},
			])
			expect(policy.text).toContain("qa, uat -> On-call")
		}).pipe(Effect.provide(makeLayer()))

		// persists, renders, and clears environment and service scoping filters
		yield* Effect.gen(function* () {
			yield* setup
			const publicId = encodePublicId(PublicIdPrefixes.alertDestination, DEST)
			yield* call("update_error_notification_policy", {
				destination_ids: [publicId],
				environments: ["production", "PRODUCTION"],
				exclude_environments: ["qa", "preview-*"],
				services: ["checkout-api"],
				exclude_services: ["noisy-worker"],
			})
			const policy = yield* readPolicy
			expect(policy.output.environments).toEqual(["production"])
			expect(policy.output.excludeEnvironments).toEqual(["qa", "preview-*"])
			expect(policy.output.serviceNames).toEqual(["checkout-api"])
			expect(policy.output.excludeServiceNames).toEqual(["noisy-worker"])
			expect(policy.text).toContain("production")
			expect(policy.text).toContain("qa, preview-*")
			expect(policy.text).toContain("checkout-api")
			expect(policy.text).toContain("noisy-worker")

			// rejects blank scope patterns as invalid input on the offending parameter
			expect(yield* failureOf({ exclude_environments: ["   "] })).toMatchObject({
				_tag: "@maple/mcp/errors/McpInvalidInputError",
				parameter: "exclude_environments",
			})

			// passing [] clears a scoping list while leaving others untouched
			yield* call("update_error_notification_policy", {
				services: [],
			})
			const cleared = yield* readPolicy
			expect(cleared.output.environments).toEqual(["production"])
			expect(cleared.output.excludeEnvironments).toEqual(["qa", "preview-*"])
			expect(cleared.output.serviceNames).toEqual([])
			expect(cleared.output.excludeServiceNames).toEqual(["noisy-worker"])
		}).pipe(Effect.provide(makeLayer()))
	}),
)
