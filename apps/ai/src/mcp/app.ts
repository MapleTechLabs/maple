import { MAPLE_MCP_SERVER_VERSION } from "@maple/domain/mcp-manifest"
import { MAPLE_MCP_SERVER_INSTRUCTIONS, mcpServerInstructions } from "./server-instructions"
import {
	OrganizationFeatureFlagsService,
	type OrganizationFeatureFlagsRequirements,
} from "@maple/backend/services/org/OrganizationFeatureFlagsService"
import { McpProtocol, McpServer } from "effect/ai"
import { RpcSerialization } from "effect/rpc"
import { Cause, Effect, Layer, Option, Array as Arr, String as Str } from "effect"
import { Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { flagsInTime, McpToolRegistration } from "./server"
import { layerStatelessMcpHttp, layerStatelessMcpServer } from "./transport/stateless-http"
import { DebugErrorsPrompt } from "./prompts/debug-errors"
import { LatencyAnalysisPrompt } from "./prompts/latency-analysis"
import { IncidentTriagePrompt } from "./prompts/incident-triage"
import { MapleAppResource } from "./resources/maple-app"
import { InstructionsResource } from "./resources/instructions"
import { DataSourcesResource } from "./resources/data-sources"
import type { McpToolExecutorLoader } from "./executor-loader"
import { CurrentMcpRequestTenant, CurrentMcpTenant, toRequestTenantSchema } from "./tenant"
import { resolveHttpMcpTenant } from "./lib/resolve-tenant"
import { type AuditActorInfo, CurrentAuditActor } from "@maple/backend/services/auth/audit-actor"
import { provideRequestTenant } from "@maple/backend/services/auth/request-tenant"
import { ApiKeysService } from "@maple/backend/services/org/ApiKeysService"
import { ErrorActorsService } from "@maple/backend/services/errors/ErrorActorsService"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import {
	MCP_TOOLS_RATE_LIMIT_PERIOD_SECONDS,
	MCP_TOOLS_RATE_LIMIT_REQUESTS,
	McpToolRateLimiter,
} from "@maple/backend/services/auth/McpToolRateLimiter"
import { Env } from "@maple/backend/platform/Env"

const MCP_PROTOCOL_VERSION_HEADER = "mcp-protocol-version"

/**
 * The MCP protocol revisions this server implements, newest first: `initialize`
 * answers a registered revision the client asks for and falls back to the first
 * for any other. A client built on Effect (and gateways on it, such as
 * Executor's remote MCP proxy) speaks `2025-11-25` and `2026-07-28` and
 * refuses a server that answers an older revision, so a server on
 * `2025-06-18` alone is unreachable for it.
 */
const MCP_PROTOCOLS = [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18] as const

/** The revision a client naming none of the above is served: the newest. */
const NEGOTIATED_PROTOCOL = McpProtocol.v2025_11_25

/** Revision advertised back to clients during negotiation. */
const NEGOTIATED_PROTOCOL_VERSION = NEGOTIATED_PROTOCOL.protocolVersion

const SUPPORTED_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set(
	Arr.map(MCP_PROTOCOLS, (protocol) => protocol.protocolVersion),
)

/**
 * Coerces an unsupported `mcp-protocol-version` header onto the revision we
 * implement, so version negotiation can happen in the JSON-RPC body instead of
 * being pre-empted by a bare 400.
 *
 * McpServer rejects any header value outside its registry before it parses the
 * body, and rejects a mismatch again on every post-initialize request because
 * both revisions set `requiresVersionHeader`. Body-level negotiation is already
 * tolerant — `initialize` falls back to the first registered protocol — so the
 * header check is the only thing turning a newer client into a hard failure.
 *
 * That failure is invisible in two ways, which is why this went unnoticed: a
 * 4xx on a SERVER span is `Ok` by our semconv, and MCP clients such as
 * `@ai-sdk/mcp`, which defaults to `2025-11-25`, treat 400 as "wrong
 * transport" and retry over SSE, where a POST-only route
 * answers 405. The caller sees an opaque connection error, never a version
 * mismatch.
 *
 * A header coerced here names a registered revision, which the transport then
 * speaks for that request (see `layerStatelessMcpHttp`); a client that sends a
 * version we implement is untouched.
 */
const negotiateProtocolVersion = (request: HttpServerRequest.HttpServerRequest) => {
	const offered = request.headers[MCP_PROTOCOL_VERSION_HEADER]
	if (offered === undefined || SUPPORTED_PROTOCOL_VERSIONS.has(offered)) return request
	return request.modify({
		headers: Headers.set(request.headers, MCP_PROTOCOL_VERSION_HEADER, NEGOTIATED_PROTOCOL_VERSION),
	})
}

const mcpChallenge = (
	apiBaseUrl: string,
	invalid: boolean,
	message = "Authenticate with Maple to access this MCP server.",
) =>
	Effect.sync(() => {
		// The configured API origin, which is where the OAuth metadata is actually served.
		const resourceMetadata = `${Str.replace(/\/+$/, "")(apiBaseUrl)}/.well-known/oauth-protected-resource/mcp`
		const challenge = `Bearer ${Arr.join(
			[
				`resource_metadata="${resourceMetadata}"`,
				'scope="mcp:tools"',
				...(invalid ? ['error="invalid_token"'] : []),
			],
			", ",
		)}`
		return HttpServerResponse.jsonUnsafe(
			{ error: "unauthorized", message },
			{
				status: 401,
				headers: { "www-authenticate": challenge, "cache-control": "no-store" },
			},
		)
	})

const mcpUnavailable = () =>
	Effect.succeed(
		HttpServerResponse.jsonUnsafe(
			{
				error: "service_unavailable",
				message: "Authentication is temporarily unavailable; retry with backoff.",
			},
			{ status: 503, headers: { "cache-control": "no-store" } },
		),
	)

/**
 * Which credential an MCP request presented, as far as the transport can tell.
 * Mirrors the branches in `resolveMcpTenantContext`: a bearer is an API key or
 * OAuth token, and no bearer at all means a forwarded dashboard session.
 */
const mcpAuditActor = (headers: Record<string, string | undefined>): AuditActorInfo => {
	const authorization = headers["authorization"] ?? headers["Authorization"]
	return authorization === undefined || !Str.startsWith("bearer ")(Str.toLowerCase(authorization))
		? { type: "user", source: "mcp" }
		: { type: "api_key", source: "mcp" }
}

// Wording mirrors the v2 envelope's `V2RateLimited`; the body stays in this
// surface's `{ error, message }` shape like the 401/503 responses above.
const mcpRateLimited = () =>
	HttpServerResponse.jsonUnsafe(
		{
			error: "rate_limited",
			message: "Too many requests. Retry after the interval in the Retry-After header.",
		},
		{
			status: 429,
			headers: {
				"retry-after": String(MCP_TOOLS_RATE_LIMIT_PERIOD_SECONDS),
				"cache-control": "no-store",
			},
		},
	)

const McpAuthorizationMiddleware = HttpRouter.middleware<{ provides: CurrentMcpTenant }>()(
	Effect.gen(function* () {
		const apiKeys = yield* ApiKeysService
		const actors = yield* ErrorActorsService
		const auth = yield* AuthService
		const env = yield* Env
		const rateLimiter = yield* McpToolRateLimiter
		return (httpEffect) =>
			Effect.gen(function* () {
				const request = yield* HttpServerRequest.HttpServerRequest
				return yield* resolveHttpMcpTenant.pipe(
					Effect.provideService(ApiKeysService, apiKeys),
					Effect.provideService(ErrorActorsService, actors),
					Effect.provideService(AuthService, auth),
					Effect.provideService(Env, env),
					Effect.flatMap((tenant) =>
						Effect.gen(function* () {
							const outcome = yield* rateLimiter.check(tenant.rateLimitCredentialId)
							yield* Effect.annotateCurrentSpan({
								"maple.rate_limit.outcome": outcome,
								"maple.rate_limit.limit": MCP_TOOLS_RATE_LIMIT_REQUESTS,
								"maple.rate_limit.period_seconds": MCP_TOOLS_RATE_LIMIT_PERIOD_SECONDS,
							})
							if (outcome === "limited") return mcpRateLimited()
							return yield* Effect.provideService(httpEffect, CurrentMcpTenant, tenant).pipe(
								Effect.provideService(CurrentMcpRequestTenant, tenant),
								provideRequestTenant(toRequestTenantSchema(tenant)),
								// Without this an MCP mutation reads the reference's `undefined`
								// default and is audited as a dashboard session. The credential
								// kind is all this layer can see — `resolveMcpTenantContext`
								// returns the tenant, not the key it resolved — so the key id is
								// deliberately absent rather than guessed.
								Effect.provideService(CurrentAuditActor, mcpAuditActor(request.headers)),
							)
						}),
					),
					Effect.catchTags({
						"@maple/mcp/errors/McpAuthMissingError": () =>
							mcpChallenge(env.MAPLE_API_BASE_URL, false),
						// A malformed bearer gets its specific fix; other reasons keep the generic text.
						"@maple/mcp/errors/McpAuthInvalidError": (error) =>
							error.reason === "malformed_token" || error.reason === "insufficient_scope"
								? mcpChallenge(env.MAPLE_API_BASE_URL, true, error.message)
								: mcpChallenge(env.MAPLE_API_BASE_URL, true),
						"@maple/mcp/errors/McpAuthUnavailableError": mcpUnavailable,
						"@maple/mcp/errors/McpInvalidTenantError": () =>
							mcpChallenge(env.MAPLE_API_BASE_URL, true),
					}),
					Effect.provideService(
						HttpServerRequest.HttpServerRequest,
						negotiateProtocolVersion(request),
					),
				)
			})
	}),
)

// Maple's own transport, not `McpServer.layerHttp`: the upstream HTTP layer
// keeps sessions in an isolate-local map and 404s anything it did not issue,
// which on Workers is every request after `initialize`. See
// `transport/stateless-http.ts`.
// Behind the authorization middleware, so only an authorized `tools/*` request registers tools.
const McpTransportLive = Layer.unwrap(
	Effect.gen(function* () {
		const tools = yield* McpToolRegistration
		const featureFlags = yield* OrganizationFeatureFlagsService
		return layerStatelessMcpHttp({
			path: "/mcp",
			protocol: NEGOTIATED_PROTOCOL,
			protocols: MCP_PROTOCOLS,
			registerTools: tools.ensureRegistered,
			loadToolExecutor: tools.ensureExecutor,
			prewarmToolExecutor: tools.prewarmExecutor,
			// Unknown flags name no data source tool: one named here is one a model calls.
			instructionsFor: (tenant) =>
				Effect.map(flagsInTime(featureFlags, tenant.orgId), (flags) =>
					mcpServerInstructions({ dataSources: Option.isSome(flags) && flags.value.dataSources }),
				),
		})
	}),
).pipe(Layer.provide(RpcSerialization.layerJsonRpc()), Layer.provide(McpAuthorizationMiddleware.layer))

const McpHttpLive = layerStatelessMcpServer({
	name: "maple-observability",
	// Kept equal to the public `server.json` manifest (`@maple/domain/mcp-manifest`).
	version: MAPLE_MCP_SERVER_VERSION,
	instructions: MAPLE_MCP_SERVER_INSTRUCTIONS,
	protocols: MCP_PROTOCOLS,
}).pipe(Layer.provide(McpTransportLive))

type McpLiveLayer = Layer.Layer<
	never,
	Cause.IllegalArgumentError,
	| HttpRouter.HttpRouter
	| ApiKeysService
	| AuthService
	| OrganizationFeatureFlagsRequirements
	| ErrorActorsService
	| McpToolExecutorLoader
	| McpToolRateLimiter
>

/** The transport over one reading of the org rollout flags, which decide what an org is shown. */
export const mcpLiveWithFeatureFlags = (
	featureFlags: Layer.Layer<OrganizationFeatureFlagsService, never, OrganizationFeatureFlagsRequirements>,
): McpLiveLayer =>
	Layer.mergeAll(
		McpHttpLive,
		DebugErrorsPrompt,
		LatencyAnalysisPrompt,
		IncidentTriagePrompt,
		InstructionsResource,
		MapleAppResource,
		DataSourcesResource,
	).pipe(
		Layer.provide(McpToolRegistration.layer),
		Layer.provide(McpServer.McpServer.layer),
		Layer.provide(featureFlags),
	)

export const McpLive: McpLiveLayer = mcpLiveWithFeatureFlags(OrganizationFeatureFlagsService.layer)
