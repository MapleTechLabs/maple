import { assert, describe, it } from "@effect/vitest"
import { vi } from "vitest"
import { UserId } from "@maple/domain/http"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { Env } from "@maple/backend/platform/Env"
import { productOfRequestOrigin } from "@maple/backend/platform/app-origins"
import { AutumnClient } from "@maple/backend/services/billing/autumn-http"
import { OrganizationRegionService } from "./OrganizationRegionService"
import { OrganizationService } from "./OrganizationService"

// Clerk's API is faked before any import runs: every organization created is recorded.
const clerkApi = vi.hoisted(() => {
	const state = { created: [] as Array<unknown> }
	globalThis.fetch = async (input, init) => {
		const request = input instanceof Request ? input : new Request(String(input), init)
		const url = new URL(request.url)
		if (request.method === "POST" && url.pathname === "/v1/organizations") {
			const body: unknown = await request.json()
			state.created.push(body)
			return Response.json({
				object: "organization",
				id: "org_created",
				name: "Created",
				slug: "created",
				public_metadata: {},
				private_metadata: {},
				created_at: 0,
				updated_at: 0,
			})
		}
		return Response.json({ errors: [{ code: "resource_not_found" }] }, { status: 404 })
	}
	return state
})

const clerkMode = ConfigProvider.layer(
	ConfigProvider.fromUnknown({
		TINYBIRD_HOST: "https://api.tinybird.co",
		TINYBIRD_TOKEN: "test-token",
		TINYBIRD_SIGNING_KEY: "test-signing-key",
		TINYBIRD_WORKSPACE_ID: "test-workspace",
		MAPLE_AUTH_MODE: "clerk",
		CLERK_SECRET_KEY: "sk_test_products",
		MAPLE_DEFAULT_ORG_ID: "default",
		MAPLE_APP_BASE_URL: "https://app.maple.test",
		MAPLE_PRODUCTS: JSON.stringify([
			{
				id: "acme",
				name: "Acme",
				appUrl: "https://app.acme.test",
				emailFromName: "Acme",
				planIds: ["acme_team"],
			},
		]),
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
	}),
)

const envLive = Env.layer.pipe(Layer.provide(clerkMode))
const layer = Layer.merge(
	Layer.effect(OrganizationService, OrganizationService.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				envLive,
				Layer.mock(AutumnClient)({}),
				Layer.mock(OrganizationRegionService)({ region: "us" }),
			),
		),
	),
	envLive,
)

const user = Schema.decodeSync(UserId)("user_creator")

/** Creates an org as the organizations endpoint does for a request with `origin`. */
const createFrom = (origin: string | undefined) =>
	Effect.gen(function* () {
		const env = yield* Env
		const organizations = yield* OrganizationService
		clerkApi.created.length = 0
		yield* organizations.create(user, "Created", "eu", productOfRequestOrigin(origin, env))
		return clerkApi.created[0]
	}).pipe(Effect.provide(layer))

describe("OrganizationService.create", () => {
	it.effect("records the product of the app the request came from", () =>
		Effect.gen(function* () {
			const body = yield* createFrom("https://app.acme.test")
			assert.deepInclude(body, { public_metadata: { regions: ["eu"], product: "acme" } })
		}),
	)

	it.effect("writes no product for Maple's app, an unknown origin or none", () =>
		Effect.gen(function* () {
			for (const origin of [
				"https://app.maple.test",
				"https://app.acme.test.evil.com",
				"http://app.acme.test",
				undefined,
			]) {
				const body = yield* createFrom(origin)
				assert.deepInclude(body, { public_metadata: { regions: ["eu"] } }, String(origin))
			}
		}),
	)
})
