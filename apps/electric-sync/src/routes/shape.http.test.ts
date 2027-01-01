import { assert, describe, it } from "@effect/vitest"
import {
	AuthorizationUnavailableError,
	OrganizationAccessDeniedError,
	UnauthorizedError,
} from "@maple/domain/http/tenant"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Exit, Layer, Option, Tracer } from "effect"
import { TenantResolver, type TenantResolverApi } from "../auth/TenantResolver"
import { ElectricNotConfigured, ElectricUpstreamError } from "../errors"
import {
	type ElectricCall,
	fixedTenantLayer,
	noTenantLayer,
	okUpstream,
	recordingElectricClient,
	syncRequest,
} from "../test-support"
import { ElectricSyncRouter } from "./shape.http"

/** The handler's own behaviour, with the upstream and the session both replaced by stubs. */
const routes = (options: {
	readonly calls?: Array<ElectricCall>
	readonly respond?: () => ReturnType<Parameters<typeof recordingElectricClient>[0]["respond"]>
	readonly ensureConfigured?: Effect.Effect<void, ElectricNotConfigured>
	readonly orgId?: string
	readonly authenticated?: boolean
	readonly tenantFailure?: UnauthorizedError | OrganizationAccessDeniedError | AuthorizationUnavailableError
	readonly permissions?: Policy.Grants
	readonly tracer?: Tracer.Tracer
}) => {
	const { tenantFailure } = options
	return ElectricSyncRouter.pipe(
		Layer.provide(
			recordingElectricClient({
				calls: options.calls ?? [],
				respond: options.respond ?? (() => Effect.succeed(okUpstream())),
				...(options.ensureConfigured ? { ensureConfigured: options.ensureConfigured } : undefined),
			}),
		),
		Layer.provide(
			tenantFailure !== undefined
				? Layer.succeed(TenantResolver, {
						resolve: () => Effect.fail(tenantFailure),
					} satisfies TenantResolverApi)
				: options.authenticated === false
					? noTenantLayer
					: fixedTenantLayer(options.orgId ?? "org_live", options.permissions),
		),
		(layer) =>
			options.tracer ? Layer.merge(layer, Layer.succeed(Tracer.Tracer, options.tracer)) : layer,
	)
}

const recordingTracer = () => {
	const ended: Array<{
		readonly name: string
		readonly failed: boolean
		readonly status?: unknown
		readonly errorType?: unknown
	}> = []
	const tracer = Tracer.make({
		span(options) {
			const span = new Tracer.NativeSpan(options)
			const origEnd = span.end.bind(span)
			span.end = (endTime, exit) => {
				ended.push({
					name: span.name,
					failed: Exit.isFailure(exit),
					status: span.attributes.get("http.response.status_code"),
					errorType: span.attributes.get("error.type"),
				})
				origEnd(endTime, exit)
			}
			return span
		},
	})
	return { ended, tracer }
}

it.effect("shape route: a served shape", () =>
	Effect.gen(function* () {
		/** The point of the whole proxy: the org the bearer resolved to is the org the upstream is scoped by. */
		{
			// scopes the upstream call to the org the session resolved to
			const calls: Array<ElectricCall> = []
			yield* syncRequest(
				routes({ calls, orgId: "org_from_bearer" }),
				"/api/sync/shape?shape=dashboards&offset=-1",
			)

			assert.lengthOf(calls, 1)
			assert.strictEqual(calls[0]?.orgId, "org_from_bearer")
			assert.strictEqual(calls[0]?.request.shape, "dashboards")
		}
		{
			// passes a scoped shape's scope value through to the upstream
			const calls: Array<ElectricCall> = []
			yield* syncRequest(
				routes({ calls }),
				"/api/sync/shape?shape=investigation_v2&scope=inv_1&offset=-1",
			)
			assert.deepStrictEqual(calls[0]?.request.scope, { column: "id", value: "inv_1" })
		}

		/**
		 * The client-facing URL carries no org — it is byte-identical for every tenant,
		 * with the org derived from the bearer — so a shared cache keyed on it would
		 * serve one org's rows to another. This asserts the isolation survives all the
		 * way out of the handler, not just in the pure header helper.
		 */
		{
			// cache-isolates the response on the way out
			const { headers } = yield* syncRequest(
				routes({
					respond: () =>
						Effect.succeed(
							okUpstream({
								headers: {
									"cache-control": "public, max-age=60",
									"content-length": "14",
									"electric-handle": "h1",
								},
							}),
						),
				}),
				"/api/sync/shape?shape=dashboards&offset=-1",
			)

			assert.strictEqual(headers.get("vary"), "Authorization")
			assert.strictEqual(headers.get("cache-control"), "private, max-age=60")
			// The cursor header must survive, or the client cannot advance.
			assert.strictEqual(headers.get("electric-handle"), "h1")
		}
	}),
)

it.effect("shape route: rejections", () =>
	Effect.gen(function* () {
		{
			// 401s when the session does not resolve to a tenant
			const calls: Array<ElectricCall> = []
			const { status, body } = yield* syncRequest(
				routes({ calls, authenticated: false }),
				"/api/sync/shape?shape=dashboards&offset=-1",
			)
			assert.strictEqual(status, 401)
			assert.strictEqual(body, "Unauthorized")
			// An unauthenticated request must never reach Electric.
			assert.lengthOf(calls, 0)
		}
		{
			// 403s when organization access is denied and keeps the span Ok
			const calls: Array<ElectricCall> = []
			const { ended, tracer } = recordingTracer()
			const { status, body } = yield* syncRequest(
				routes({
					calls,
					tracer,
					tenantFailure: new OrganizationAccessDeniedError({
						message: "Not a member of this organization",
					}),
				}),
				"/api/sync/shape?shape=dashboards&offset=-1",
			)
			assert.strictEqual(status, 403)
			assert.strictEqual(body, "Not a member of this organization")
			assert.lengthOf(calls, 0)
			const shapeSpan = Option.getOrUndefined(
				Arr.findFirst(ended, (s) => s.name === "electric_sync.shape"),
			)
			assert.isDefined(shapeSpan)
			assert.isFalse(shapeSpan?.failed)
			assert.strictEqual(shapeSpan?.status, 403)
		}
		{
			// 503s when authorization is unavailable and fails the electric_sync.shape span
			const calls: Array<ElectricCall> = []
			const { ended, tracer } = recordingTracer()
			const { status, body } = yield* syncRequest(
				routes({
					calls,
					tracer,
					tenantFailure: new AuthorizationUnavailableError({ message: "Clerk outage" }),
				}),
				"/api/sync/shape?shape=dashboards&offset=-1",
			)
			assert.strictEqual(status, 503)
			assert.strictEqual(body, "Authentication is temporarily unavailable")
			assert.lengthOf(calls, 0)
			const shapeSpan = Option.getOrUndefined(
				Arr.findFirst(ended, (s) => s.name === "electric_sync.shape"),
			)
			assert.isDefined(shapeSpan)
			assert.isTrue(shapeSpan?.failed)
			assert.strictEqual(shapeSpan?.status, 503)
			assert.strictEqual(shapeSpan?.errorType, "AuthorizationUnavailable")
		}
		{
			// 400s a scoped shape that arrives without a scope
			const { status, body } = yield* syncRequest(
				routes({}),
				"/api/sync/shape?shape=investigation_v2&offset=-1",
			)
			assert.strictEqual(status, 400)
			assert.strictEqual(body, "Shape investigation_v2 requires a scope")
		}
	}),
)

describe("shape route: degradation", () => {
	const notConfigured = () => Effect.fail(new ElectricNotConfigured({ message: "no url" }))

	/**
	 * The gate sits ahead of auth deliberately: an unconfigured deploy answers 503
	 * to everyone. The web app's collections watch for that to degrade to their
	 * effect-atom fetches, and a 401 here would leave an unauthenticated client
	 * unable to tell "sync is off" from "your session expired".
	 */
	it.effect("503s before authenticating, so an unauthenticated client still sees degradation", () =>
		Effect.gen(function* () {
			const { status } = yield* syncRequest(
				routes({ authenticated: false, ensureConfigured: notConfigured() }),
				"/api/sync/shape?shape=dashboards&offset=-1",
			)
			assert.strictEqual(status, 503)
		}),
	)
})

describe("shape route: upstream failures", () => {
	it.effect("passes an upstream 5xx through with its status and body", () =>
		Effect.gen(function* () {
			const { status, body, headers } = yield* syncRequest(
				routes({
					respond: () =>
						Effect.fail(
							new ElectricUpstreamError({
								message: "Electric returned 503",
								status: 503,
								body: "electric exploded",
								headers: { "cache-control": "public, max-age=60" },
							}),
						),
				}),
				"/api/sync/shape?shape=dashboards&offset=-1",
			)
			assert.strictEqual(status, 503)
			assert.strictEqual(body, "electric exploded")
			// An error response is org-scoped too and must not be shared-cached.
			assert.strictEqual(headers.get("cache-control"), "private, max-age=60")
		}),
	)
})

it.effect("shape route: permissions", () =>
	Effect.gen(function* () {
		// refuses a telemetry shape to a role without telemetry:read, without calling Electric
		const calls: Array<ElectricCall> = []
		const { status } = yield* syncRequest(
			routes({ calls, permissions: ["billing:manage"] }),
			"/api/sync/shape?shape=alert_incidents&offset=-1",
		)
		assert.strictEqual(status, 403)
		assert.lengthOf(calls, 0)

		// refuses a configuration shape to that role too, and serves it with telemetry:read
		for (const shape of ["alert_rules", "api_keys", "alert_destinations_v2"]) {
			const refused = yield* syncRequest(
				routes({ permissions: ["billing:manage"] }),
				`/api/sync/shape?shape=${shape}&offset=-1`,
			)
			assert.strictEqual(refused.status, 403)
		}
		const served = yield* syncRequest(
			routes({ permissions: ["telemetry:read"] }),
			"/api/sync/shape?shape=alert_rules&offset=-1",
		)
		assert.strictEqual(served.status, 200)

		// serves the keys, and nothing else, to a role that may only create them, as GET /v2/api_keys does
		for (const permission of ["api_keys:create_mcp", "api_keys:create_restricted"] as const) {
			const statusOf = (shape: string) =>
				syncRequest(
					routes({ permissions: [permission] }),
					`/api/sync/shape?shape=${shape}&offset=-1`,
				).pipe(Effect.map(({ status }) => status))
			assert.strictEqual(yield* statusOf("api_keys"), 200)
			assert.strictEqual(yield* statusOf("alert_rules"), 403)
		}
	}),
)
