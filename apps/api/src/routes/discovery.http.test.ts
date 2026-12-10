import { afterAll, describe, expect, it } from "@effect/vitest"
import { MAPLE_MCP_SERVER_NAME } from "@maple/domain/mcp-manifest"
import { ConfigProvider, Effect, Layer, Schema, Array as Arr, Record as Rec } from "effect"
import { HttpRouter, HttpServerResponse } from "effect/http"
import { Env } from "@maple/backend/platform/Env"
import { DiscoveryRouter, NotFoundRouter } from "./discovery.http"

const API_ORIGIN = "https://api.maple.test"

const envLive = Env.layer.pipe(
	Layer.provide(
		ConfigProvider.layer(
			ConfigProvider.fromUnknown({
				TINYBIRD_HOST: "https://api.tinybird.co",
				TINYBIRD_TOKEN: "test-token",
				MAPLE_AUTH_MODE: "self_hosted",
				MAPLE_ROOT_PASSWORD: "test-root-password",
				MAPLE_DEFAULT_ORG_ID: "default",
				MAPLE_API_BASE_URL: `${API_ORIGIN}/`,
				MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 4).toString("base64"),
				MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			}),
		),
	),
)

// A registered route that must keep winning over the catch-all.
const ProbeRouter = HttpRouter.use((router) =>
	Effect.gen(function* () {
		yield* router.add("GET", "/probe", HttpServerResponse.text("probe"))
		yield* router.add("GET", "/things/:id", HttpServerResponse.text("thing"))
	}),
)

const { handler, dispose } = HttpRouter.toWebHandler(
	Layer.mergeAll(DiscoveryRouter, NotFoundRouter, ProbeRouter).pipe(Layer.provide(envLive)),
	{ disableLogger: true },
)
afterAll(() => dispose())

/** The parts of the OpenAPI document these tests read; every path item holds only operations. */
const decodeOpenApiDocument = Schema.decodeUnknownSync(
	Schema.Struct({
		openapi: Schema.String,
		servers: Schema.Unknown,
		externalDocs: Schema.Struct({ url: Schema.String }),
		paths: Schema.Record(
			Schema.String,
			Schema.Record(
				Schema.String,
				Schema.Struct({
					operationId: Schema.optionalKey(Schema.Unknown),
					description: Schema.optionalKey(Schema.Unknown),
				}),
			),
		),
	}),
)

const decodeErrorMessage = Schema.decodeUnknownSync(
	Schema.Struct({ error: Schema.Struct({ message: Schema.String }) }),
)

const get = (path: string, init?: RequestInit) =>
	handler(
		new Request(`https://api.example.com${path}`, {
			headers: { host: "api.example.com", "x-forwarded-proto": "https" },
			...init,
		}),
	)

describe("DiscoveryRouter", () => {
	it("serves the v2 OpenAPI document as JSON at /openapi.json and /v2/openapi.json", async () => {
		for (const path of ["/openapi.json", "/v2/openapi.json"]) {
			const response = await get(path)
			expect(response.status).toBe(200)
			expect(response.headers.get("content-type")).toContain("application/json")
			const doc = decodeOpenApiDocument(await response.json())
			expect(doc.openapi).toMatch(/^3\.1\./)
			expect(doc.servers).toEqual([{ url: API_ORIGIN, description: "Production" }])
			expect(doc.externalDocs.url).toBe(`${API_ORIGIN}/v2/docs`)
			expect(Rec.keys(doc.paths).length).toBeGreaterThan(20)
			const operations = Arr.flatMap(Rec.values(doc.paths), (item) => Rec.values(item))
			for (const operation of operations) {
				expect(operation.operationId).toEqual(expect.any(String))
				expect(operation.description).toEqual(expect.any(String))
			}
		}
	})

	it("serves the MCP server.json manifest under /.well-known", async () => {
		for (const path of ["/.well-known/mcp.json", "/.well-known/mcp/server.json"]) {
			const response = await get(path)
			expect(response.status).toBe(200)
			expect(response.headers.get("content-type")).toContain("application/json")
			const manifest = await response.json()
			expect(manifest).toMatchObject({
				name: MAPLE_MCP_SERVER_NAME,
				remotes: [expect.objectContaining({ type: "streamable-http", url: `${API_ORIGIN}/mcp` })],
			})
		}
	})

	// The manifest tells clients where to send a Maple bearer token and is served
	// publicly cacheable, so it must never be built from headers a client sets.
	it("ignores forged forwarded headers when building the MCP manifest", async () => {
		const response = await handler(
			new Request("https://api.example.com/.well-known/mcp.json", {
				headers: {
					host: "attacker.example",
					"x-forwarded-host": "attacker.example",
					"x-forwarded-proto": "https",
				},
			}),
		)
		const manifest = await response.json()
		expect(JSON.stringify(manifest)).not.toContain("attacker.example")
		expect(manifest).toMatchObject({ remotes: [{ url: `${API_ORIGIN}/mcp` }] })
	})

	it("answers the bare origin with a JSON index", async () => {
		const response = await get("/")
		expect(response.status).toBe(200)
		const index = await response.json()
		expect(index).toMatchObject({
			openapi: `${API_ORIGIN}/openapi.json`,
			mcp: { endpoint: `${API_ORIGIN}/mcp` },
		})
	})
})

describe("NotFoundRouter", () => {
	it("returns the v2 error envelope for an unmatched path on any method", async () => {
		for (const method of ["GET", "POST", "DELETE"]) {
			const response = await get("/v2/does-not-exist?x=1", { method })
			expect(response.status).toBe(404)
			expect(response.headers.get("content-type")).toContain("application/json")
			const body = await response.json()
			expect(body).toMatchObject({
				error: {
					_tag: "@maple/http/v2/RouteNotFoundError",
					type: "not_found_error",
					code: "route_not_found",
					retryable: false,
					recovery: "fix_request",
				},
			})
			const { message } = decodeErrorMessage(body).error
			expect(message).toContain(`${method} /v2/does-not-exist`)
			expect(message).toContain(`${API_ORIGIN}/openapi.json`)
			expect(message).toContain(`${API_ORIGIN}/v2/docs`)
		}
	})

	it("ignores forged host and forwarded headers when building 404 doc links", async () => {
		const response = await handler(
			new Request("https://api.example.com/v2/does-not-exist", {
				headers: {
					host: "attacker.example",
					"x-forwarded-host": "attacker.example",
					"x-forwarded-proto": "http",
				},
			}),
		)
		expect(response.status).toBe(404)
		const { message } = decodeErrorMessage(await response.json()).error
		expect(message).not.toContain("attacker.example")
		expect(message).toContain(`${API_ORIGIN}/openapi.json`)
		expect(message).toContain(`${API_ORIGIN}/v2/docs`)
	})

	it("never shadows a registered static or parametric route", async () => {
		expect(await (await get("/probe")).text()).toBe("probe")
		expect(await (await get("/things/42")).text()).toBe("thing")
	})
})
