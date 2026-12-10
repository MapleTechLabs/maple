import { assert, describe, it } from "@effect/vitest"
import { Effect } from "effect"
import { HttpServerRequest } from "effect/http"
import { forwardsToAi, forwardsToSecurityAudit, forwardToAi, forwardToSecurityAudit } from "./ai-forward"

/**
 * The predicates ARE the contract between api, maple-ai, and maple-security-audit: a path they
 * miss 404s from api's own router, and one they over-match never reaches api's routes at all.
 */
describe("forwardsToAi", () => {
	it("forwards the MCP transport and the chat surfaces", () => {
		for (const path of [
			"/mcp",
			"/mcp/",
			"//MCP/anything",
			"/mcp/anything",
			"/api/chat/sessions/org:tab/history",
			"/api/chat/sessions/org:tab/events",
			"/api/chat/sessions/org:tab/messages",
			"/api/chat/sessions/org:tab/abort",
			"/internal/chat/apply",
			"/internal/mcp/tools",
		]) {
			assert.isTrue(forwardsToAi("GET", path), path)
		}
	})

	it("does not forward security audit paths to maple-ai", () => {
		for (const [method, path] of [
			["POST", "/api/security-audit/targets"],
			["POST", "/api/security-audit/targets/t-1/runs"],
			["POST", "/api/security-audit/runs/run-1/cancel"],
			["PATCH", "/api/security-audit/targets/t-1/findings/abc"],
			["PUT", "/api/security-audit/settings"],
			["GET", "/api/security-audit/settings"],
			["GET", "/api/security-audit/targets"],
		] as const) {
			assert.isFalse(forwardsToAi(method, path), `${method} ${path}`)
		}
	})

	it("keeps every other path on api, including neighbours of the forwarded ones", () => {
		for (const path of [
			"/",
			"/health",
			"/mcp-something",
			"/mcpx",
			"/.well-known/oauth-protected-resource/mcp",
			"/oauth/authorize",
			"/api/chatter",
			"/api/chat",
			"/internal/chatty",
			"/internal/mcp",
			"/internal/mcpx",
			"/internal/ai-sessions",
			"/api/security-audit",
			"/api/security-auditx/targets",
			"/v2/errors",
		]) {
			assert.isFalse(forwardsToAi("POST", path), path)
		}
	})
})

describe("forwardsToSecurityAudit", () => {
	it("forwards security audit writes and its settings read, and keeps other reads on api", () => {
		for (const [method, path] of [
			["POST", "/api/security-audit/targets"],
			["POST", "/api/security-audit/targets/t-1/runs"],
			["POST", "/api/security-audit/runs/run-1/cancel"],
			["PATCH", "/api/security-audit/targets/t-1/findings/abc"],
			["PUT", "/api/security-audit/settings"],
			["GET", "/api/security-audit/settings"],
		] as const) {
			assert.isTrue(forwardsToSecurityAudit(method, path), `${method} ${path}`)
		}
		for (const path of [
			"/api/security-audit/targets",
			"/api/security-audit/runs",
			"/api/security-audit/runs/run-1",
			"/api/security-audit/runs/run-1/events",
			"/api/security-audit/runs/run-1/units",
			"/api/security-audit/runs/run-1/findings",
			"/api/security-audit/targets/t-1/findings",
		]) {
			assert.isFalse(forwardsToSecurityAudit("GET", path), path)
		}
		for (const path of ["/mcp", "/api/security-audit", "/api/security-auditx/targets", "/v2/errors"]) {
			assert.isFalse(forwardsToSecurityAudit("POST", path), path)
		}
	})
})

const echoFetcher = (seen: Array<Request>) =>
	({
		fetch: (input: RequestInfo | URL) => {
			if (input instanceof Request) seen.push(input)
			return Promise.resolve(new Response("forwarded", { status: 207 }))
		},
	}) as Fetcher

describe("forwardToAi", () => {
	it.effect("hands maple-ai this hop's span as traceparent, and keeps the rest of the request", () =>
		Effect.gen(function* () {
			const seen: Array<Request> = []
			const request = HttpServerRequest.fromWeb(
				new Request("https://api.maple.dev/mcp", {
					method: "POST",
					headers: { authorization: "Bearer key", "content-type": "application/json" },
					body: '{"method":"tools/list"}',
				}),
			)

			const response = yield* forwardToAi(echoFetcher(seen), request)
			const span = yield* Effect.currentSpan

			assert.strictEqual(response.status, 207)
			const forwarded = seen[0]
			assert.isDefined(forwarded)
			assert.strictEqual(forwarded.method, "POST")
			assert.strictEqual(forwarded.headers.get("authorization"), "Bearer key")
			assert.strictEqual(new URL(forwarded.url).host, "api.maple.dev")
			assert.strictEqual(forwarded.headers.get("traceparent"), `00-${span.traceId}-${span.spanId}-01`)
			assert.strictEqual(yield* Effect.promise(() => forwarded.text()), '{"method":"tools/list"}')
		}).pipe(Effect.withSpan("test-root")),
	)

	it.effect("forwards unchanged when nothing is tracing", () =>
		Effect.gen(function* () {
			const seen: Array<Request> = []
			const request = HttpServerRequest.fromWeb(new Request("https://api.maple.dev/mcp"))

			yield* forwardToAi(echoFetcher(seen), request)

			assert.isNull(seen[0]?.headers.get("traceparent") ?? null)
		}),
	)
})

describe("forwardToSecurityAudit", () => {
	it.effect("forwards security audit writes with traceparent propagated", () =>
		Effect.gen(function* () {
			const seen: Array<Request> = []
			const request = HttpServerRequest.fromWeb(
				new Request("https://api.maple.dev/api/security-audit/settings", {
					method: "PUT",
					headers: { authorization: "Bearer session", "content-type": "application/json" },
					body: '{"monthlySpendLimitUsd":500}',
				}),
			)

			const response = yield* forwardToSecurityAudit(echoFetcher(seen), request)
			const span = yield* Effect.currentSpan

			assert.strictEqual(response.status, 207)
			const forwarded = seen[0]
			assert.isDefined(forwarded)
			assert.strictEqual(forwarded.method, "PUT")
			assert.strictEqual(forwarded.headers.get("traceparent"), `00-${span.traceId}-${span.spanId}-01`)
			assert.strictEqual(yield* Effect.promise(() => forwarded.text()), '{"monthlySpendLimitUsd":500}')
		}).pipe(Effect.withSpan("test-root")),
	)
})
