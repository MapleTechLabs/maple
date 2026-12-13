/**
 * Maple's own durable chat transport.
 *
 *   GET  /api/chat/sessions/:sessionId/history          materialized transcript + resume cursor
 *   POST /api/chat/sessions/:sessionId/messages         submit a prompt, start the turn
 *   GET  /api/chat/sessions/:sessionId/events?cursor=N  resumable SSE tail
 *   POST /api/chat/sessions/:sessionId/abort            stop the running turn
 *
 * These are a raw `HttpRouter` rather than `HttpApi` endpoints because the event stream is SSE:
 * `HttpApi` models request/response pairs with a decoded success type, and there is no honest way
 * to describe an open-ended `text/event-stream` in that shape. The cost of dropping out of
 * `HttpApi` is that status mapping is hand-rolled, so every failure below names its own status —
 * including auth, which is why `resolveSession` catches the tenant-resolution errors explicitly
 * instead of letting them escape the raw router as a 500.
 *
 * **Tenancy.** The org is recovered from the session id (`"<orgId>:<tabId>"`) and matched against
 * the caller's resolved tenant. It is never taken from a body or header, so a client cannot address
 * another org's conversation by asking nicely.
 *
 * **Lifetime.** No handler here runs a turn. `beginTurn` starts it inside the Durable Object, which
 * owns its own lifetime; a turn forked off this request would be cancelled the moment the 202 was
 * written.
 */
import { floor } from "@maple/math"
import {
	ChatHistoryResponse,
	ChatSendRequest,
	ChatSendResponse,
	encodeChatTurnTenant,
	MAX_CHAT_SEND_TEXT_CHARS,
	chatSessionKind,
	orgIdFromChatSessionId,
	originForTenant,
	type ChatTurnTenantEncoded,
} from "@maple/domain/chat-session"
import {
	durableObjectFailure,
	type ChatSessionCallError,
	type ChatSessionClient,
} from "@maple/domain/chat-session-stub"
import { ChatSessions } from "@maple/backend/platform/bindings"
import {
	Number as Num,
	Array as Arr,
	Context,
	Effect,
	Layer,
	Option,
	Result,
	Schema,
	Stream,
	String as Str,
} from "effect"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { AuthService } from "@maple/backend/services/auth/AuthService"
import { Env } from "@maple/backend/platform/Env"
import { readBoundedText } from "@maple/backend/http/bounded-body"
import { resolveChatSessionTenantContext } from "../mcp/lib/resolve-tenant"
import type { TenantContext } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const json = (body: unknown, status = 200) =>
	HttpServerResponse.text(encodeJson(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	})

const problem = (message: string, status: number) => json({ message }, status)

const encodeHistory = Schema.encodeUnknownSync(ChatHistoryResponse)
const encodeSend = Schema.encodeUnknownSync(ChatSendResponse)
const decodeSendRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(ChatSendRequest))
/** Room for the longest allowed text JSON-escaped (6 bytes a char at worst), so the read stays bounded. */
const MAX_SEND_BODY_BYTES = Num.sum(Num.multiply(MAX_CHAT_SEND_TEXT_CHARS, 6), 1024)

/**
 * A Durable Object call that did not complete.
 *
 * DO stubs reject on overload, on eviction mid-call, and when a request exceeds its limits.
 * `Effect.promise` would promote those to defects: a 500 with no domain error, and, in the turn
 * path, a defect escaping into a recovery handler that fails the same way. The runtime's own
 * error stays in `cause` and on the call's span; the HTTP body never carries it.
 */
class ChatSessionUnavailableError extends Schema.TaggedError<ChatSessionUnavailableError>()(
	"@maple/ai/chat/ChatSessionUnavailableError",
	{
		operation: Schema.String,
		method: Schema.String,
		retryable: Schema.Boolean,
		overloaded: Schema.Boolean,
		detail: Schema.String,
		cause: Schema.Defect(),
	},
) {
	override get message(): string {
		return `Chat session ${this.operation} is temporarily unavailable: ${this.detail}`
	}
}

/** One RPC, as its own span: a failure lands on it with the runtime's message and flags. */
const sessionCall = <A>(operation: string, call: Effect.Effect<A, ChatSessionCallError>) =>
	call.pipe(
		Effect.mapError((error) => {
			const failure = durableObjectFailure(error.cause)
			return new ChatSessionUnavailableError({
				operation,
				method: error.method,
				retryable: failure.retryable,
				overloaded: failure.overloaded,
				detail: failure.detail,
				cause: error.cause,
			})
		}),
		Effect.tapError((error) =>
			Effect.annotateCurrentSpan({
				"maple.chat.rpc.retryable": error.retryable,
				"maple.chat.rpc.overloaded": error.overloaded,
			}),
		),
		// One fixed span name; the operation is an attribute so span names stay low-cardinality.
		Effect.withSpan("ChatSession.rpc", {
			kind: "client",
			attributes: { "maple.chat.rpc.operation": operation },
		}),
	)

/**
 * Retry an idempotent read once when the runtime says the failure is transient. A stub that threw
 * may be broken, so the retry runs on a fresh one; an overloaded object is left alone.
 */
const readWithRetry = <A, R>(
	fresh: () => ChatSessionClient,
	read: (stub: ChatSessionClient) => Effect.Effect<A, ChatSessionUnavailableError, R>,
	first: ChatSessionClient,
) =>
	Effect.suspend(() => read(first)).pipe(
		Effect.catchIf(
			(error) => error.retryable && !error.overloaded,
			() => Effect.flatMap(Effect.sleep("100 millis"), () => read(fresh())),
		),
	)

/**
 * Answer a session call that failed: 503 with a generic body, the cause kept on the request's
 * span and in the log. A 503 the client cannot act on still says when to come back.
 */
const unavailable = (error: ChatSessionUnavailableError) =>
	Effect.as(
		Effect.andThen(
			Effect.annotateCurrentSpan({
				"maple.chat.failure.operation": error.operation,
				"maple.chat.failure.method": error.method,
				"maple.chat.failure.retryable": error.retryable,
				"maple.chat.failure.overloaded": error.overloaded,
				"maple.chat.failure.detail": error.detail,
			}),
			Effect.logWarning("Chat session call failed", error),
		),
		HttpServerResponse.setHeader(problem("The chat session is unavailable", 503), "retry-after", "1"),
	)

/** `/api/chat/sessions/<encoded id>/<action>` — the id may itself contain `:` and `/`-unsafe bytes. */
const sessionIdFromPath = (pathname: string): string | undefined => {
	const match = /^\/api\/chat\/sessions\/([^/]+)\/[a-z]+$/.exec(pathname)
	if (!match?.[1]) return undefined
	return Option.getOrUndefined(Option.liftThrowable(decodeURIComponent)(match[1]))
}

/**
 * The caller's identity, encoded for the Durable Object hop.
 *
 * Durable Object RPC serializes with structured clone, which refuses class instances — so what
 * crosses has to be a plain object, not a schema instance. Encoding here (rather than handing over
 * the branded values directly) also means the DO receives exactly the declared wire shape.
 */
const toChatTurnTenant = (tenant: TenantContext): ChatTurnTenantEncoded =>
	encodeChatTurnTenant({
		orgId: tenant.orgId,
		userId: tenant.userId,
		roles: tenant.roles,
		permissions: tenant.permissions,
		authMode: tenant.authMode,
		...(!(tenant.actorId === undefined) ? { actorId: tenant.actorId } : undefined),
	})

interface ResolvedSession {
	readonly sessionId: string
	readonly tenant: TenantContext
	readonly stub: ChatSessionClient
	/** A new stub for the same session, for a retry after the first one threw. */
	readonly fresh: () => ChatSessionClient
	readonly url: URL
}

/**
 * Resolve the session, authorising the caller against the org encoded in its id.
 * Returns an error response instead of the stub when anything does not line up.
 */
const resolveSession = Effect.fn("ChatSessionsRouter.resolveSession")(function* (
	request: HttpServerRequest.HttpServerRequest,
) {
	const url = new URL(request.url, "http://internal")
	const sessionId = sessionIdFromPath(url.pathname)
	if (!sessionId) return { ok: false, failure: problem("Malformed chat session id", 400) } as const

	const sessionOrgId = orgIdFromChatSessionId(sessionId)
	if (!sessionOrgId) return { ok: false, failure: problem("Malformed chat session id", 400) } as const

	// Unauthenticated and bad-credential requests are 401, not the 500 an uncaught `McpAuth*Error`
	// would produce out of a raw router. Session-only: API keys and MCP OAuth tokens are refused
	// here, since a turn from this route runs as an attended `app` turn.
	const resolved = yield* HttpServerRequest.toWeb(request).pipe(
		Effect.flatMap(resolveChatSessionTenantContext),
		Effect.result,
	)
	if (Result.isFailure(resolved)) {
		// The auth provider being away is retryable: a 401 would send the reader to sign in again.
		return resolved.failure._tag === "@maple/mcp/errors/McpAuthUnavailableError"
			? ({
					ok: false,
					failure: problem("Authentication is temporarily unavailable", 503),
				} as const)
			: ({ ok: false, failure: problem("Authentication required", 401) } as const)
	}
	const tenant: TenantContext = resolved.success

	if (tenant.orgId !== sessionOrgId) {
		// Deliberately 404, not 403: confirming that another org's conversation exists is itself
		// a leak.
		return { ok: false, failure: problem("Chat session not found", 404) } as const
	}

	// The dashboard's only conversation is an investigation's; bot threads and reviews have their own drivers.
	if (chatSessionKind(sessionId).mode !== "investigate") {
		return { ok: false, failure: problem("Chat session not found", 404) } as const
	}

	// The transcript quotes telemetry, so every call needs `telemetry:read`. A follow-up is also asking
	// Maple AI and driving the investigation (`investigations:run`): it can file a new diagnosis, and a
	// stop ends a running pass. Without those, the thread is read-only.
	const missing = Arr.findFirst(
		request.method === "GET"
			? (["telemetry:read"] as const)
			: (["telemetry:read", "ai:ask", "investigations:run"] as const),
		(permission) => !Policy.can(tenant.permissions, permission),
	)
	if (Option.isSome(missing)) {
		return { ok: false, failure: problem(Policy.denialFor(missing.value).message, 403) } as const
	}

	const sessions = yield* ChatSessions
	const fresh = () => sessions.session(sessionId)

	const session: ResolvedSession = { sessionId, tenant, stub: fresh(), fresh, url }
	return { ok: true, session } as const
})

const cursorParam = (url: URL): number => {
	const raw = Number(url.searchParams.get("cursor") ?? "0")
	return Number.isFinite(raw) && raw >= 0 ? floor(raw) : 0
}

export const ChatSessionsRouter = HttpRouter.use((router) =>
	Effect.gen(function* () {
		const random = yield* SecureRandom.SecureRandom
		yield* router.add("GET", "/api/chat/sessions/:sessionId/history", (request) =>
			Effect.gen(function* () {
				const resolved = yield* resolveSession(request)
				if (!resolved.ok) return resolved.failure
				const { stub, fresh } = resolved.session
				return yield* readWithRetry(
					fresh,
					(session) =>
						Effect.all(
							[
								sessionCall("history", session.history()),
								sessionCall("cursor", session.cursor()),
								sessionCall("running", session.running()),
							],
							{ concurrency: "unbounded" },
						),
					stub,
				).pipe(
					Effect.map(([messages, cursor, running]) =>
						json(
							encodeHistory(
								new ChatHistoryResponse({ messages: [...messages], cursor, running }),
							),
						),
					),
					Effect.catchTag("@maple/ai/chat/ChatSessionUnavailableError", unavailable),
				)
			}),
		)

		yield* router.add("POST", "/api/chat/sessions/:sessionId/messages", (request) =>
			Effect.gen(function* () {
				const resolved = yield* resolveSession(request)
				if (!resolved.ok) return resolved.failure
				const { sessionId, tenant, stub } = resolved.session
				const body = yield* readBoundedText(request, MAX_SEND_BODY_BYTES).pipe(
					Effect.orElseSucceed(() => ""),
				)
				const parsed = yield* decodeSendRequest(body).pipe(Effect.option)
				if (parsed._tag === "None" || Str.trim(parsed.value.text) === "") {
					return problem(
						`A non-empty \`text\` of at most ${MAX_CHAT_SEND_TEXT_CHARS} characters is required`,
						400,
					)
				}

				const messageId = yield* random.uuidV4()
				// Every caller here is a signed-in session, so this is `app`; `originForTenant` still
				// owns the read so an `internal-service` tenant could never be stamped attended.
				const turnTenant = toChatTurnTenant(tenant)
				// `beginTurn` claims the slot, records the user message AND starts the turn, all
				// inside the Durable Object. This request answers in milliseconds and deliberately
				// does not run the turn: anything forked off it here would be cancelled as soon as
				// the response was written.
				const claimed = yield* sessionCall(
					"beginTurn",
					stub.beginTurn({
						sessionId,
						messageId,
						text: parsed.value.text,
						tenant: turnTenant,
						origin: originForTenant(turnTenant),
					}),
				).pipe(Effect.result)

				if (Result.isFailure(claimed)) return yield* unavailable(claimed.failure)
				if (claimed.success === undefined) {
					return problem("A turn is already running for this conversation", 409)
				}

				return json(
					encodeSend(new ChatSendResponse({ cursor: claimed.success.cursor, messageId })),
					202,
				)
			}),
		)

		yield* router.add("GET", "/api/chat/sessions/:sessionId/events", (request) =>
			Effect.gen(function* () {
				const resolved = yield* resolveSession(request)
				if (!resolved.ok) return resolved.failure
				const { stub, url } = resolved.session
				const start = cursorParam(url)

				// Replay-then-tail as one stream, framed and pushed by the Durable Object itself.
				//
				// This route used to re-enter `stub.tail(cursor)` per batch, which put a
				// Worker→Durable Object round trip in front of every *visible* update in the
				// browser. `subscribe` is one RPC for the whole connection: the DO holds the write
				// end and enqueues frames as events land, so the RTT is paid at connect and the
				// cadence in the browser is the model's, not the network's.
				//
				// The DO closes the stream on `turn-end` or after its idle window. Both are
				// *reconnect* points, not the end of the conversation — the client resumes from the
				// cursor it built out of the `id:` fields.
				const body = yield* sessionCall("subscribe", stub.subscribe(start)).pipe(Effect.result)
				if (Result.isFailure(body)) return yield* unavailable(body.failure)

				const events = Stream.fromReadableStream({
					evaluate: () => body.success,
					onError: (cause) => cause,
				}).pipe(
					// A DO failure mid-stream ends the response cleanly; the client resumes from its
					// cursor, so a dropped subscription costs a reconnect, not the conversation.
					Stream.catch(() => Stream.empty),
				)

				return HttpServerResponse.stream(events, {
					headers: {
						"content-type": "text/event-stream; charset=utf-8",
						"cache-control": "no-cache, no-transform",
						// Some proxies buffer SSE without this; a buffered chat stream looks hung.
						"x-accel-buffering": "no",
					},
				})
			}),
		)

		yield* router.add("POST", "/api/chat/sessions/:sessionId/abort", (request) =>
			Effect.gen(function* () {
				const resolved = yield* resolveSession(request)
				if (!resolved.ok) return resolved.failure
				// No message id from the caller: the Durable Object knows which message holds the
				// turn, and a caller-supplied one named a message that never existed — so the
				// `turn-end` it recorded matched nothing and no client ever cleared its streaming
				// state.
				const aborted = yield* sessionCall("abort", resolved.session.stub.abort("user")).pipe(
					Effect.result,
				)
				if (Result.isFailure(aborted)) return yield* unavailable(aborted.failure)
				return HttpServerResponse.empty({ status: 204 })
			}),
		)
	}),
).pipe(
	// A raw router's handlers run in the request's own context; nothing carries the layer this
	// router was built from into them. The tenant resolver and the Durable Object lookup read
	// these per request, so hand them over from the build — reading them inside a handler
	// answered every chat request with a 500 ("Service not found") until 2026-09-08.
	// Only these three: the whole build context would also hand every request the isolate's Scope.
	HttpRouter.provideRequest(
		Layer.effectContext(
			Effect.map(
				Effect.context<AuthService | Env | ChatSessions>(),
				Context.pick(AuthService, Env, ChatSessions),
			),
		),
	),
	Layer.provide(SecureRandom.layerWebCrypto),
)
