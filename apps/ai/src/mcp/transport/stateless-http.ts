/**
 * Maple's stateless Streamable HTTP transport for MCP.
 *
 * Effect's `McpServer.layerHttp` keeps negotiated sessions in a Map created per
 * layer build — per isolate on Workers — and answers any request carrying a
 * session id it does not hold with a bare 404. A session issued by one isolate
 * is therefore unusable from the next, which is every request after
 * `initialize` on a Worker. The map is also never pruned on the HTTP path, so
 * each `initialize` leaks its session for the isolate's life.
 *
 * This transport keeps Effect's MCP server — the tools, prompts, resources and
 * protocol adapters are all still its own — and replaces only the seam that
 * carries sessions: `RpcServer.Protocol` plus the route that feeds it. Each
 * request is self-contained. When a client sends anything other than
 * `initialize`, we drive a synthetic `initialize` on the same ephemeral client
 * first, so the server has the negotiated profile it needs, and drop its reply
 * before answering.
 *
 * The server itself is run with `HttpRouter` omitted from its context, which is
 * the whole trick: `isHttp` is `serviceOption(HttpRouter)`, so without it the
 * server files sessions under the client id — which the disconnect finalizer
 * deletes when the request scope closes — instead of under a session id, which
 * nothing ever deletes, and it reads headers off the message rather than the
 * live request. No `mcp-session-id` is issued, so clients never send one back
 * and the 404 branch cannot be reached. See `layerStatelessMcpServer`.
 */
import {
	Number as Num,
	Context,
	Deferred,
	Duration,
	Effect,
	Exit,
	Layer,
	Option,
	Predicate,
	Queue,
	Ref,
	Schema,
	Scope,
	Array as Arr,
	String as Str,
} from "effect"
import { McpProtocol, McpSchema, McpServer } from "effect/ai"
import { nonInterruptCause } from "@maple/backend-platform/describe-cause"
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http"
import { RpcSerialization, RpcServer } from "effect/rpc"
import {
	constEof,
	type FromClientEncoded,
	type FromServerEncoded,
	RequestId,
	type RequestEncoded,
} from "effect/rpc/RpcMessage"
import {
	MCP_EXECUTOR_BUILD_ATTRIBUTE,
	type McpToolExecutorBuildKind,
	type McpToolsUnavailableError,
} from "../executor-loader"
import { McpQueryBudgetError } from "../tools/types"
import { CurrentMcpRequestTenant } from "../tenant"
import type { TenantContext } from "@maple/domain/http"
import { mcpCaller, mcpMessageTracer, withMetaTraceContext } from "./span-conventions"
import { canonicalToolCall, retiredOutputKey } from "../tools/tool-name-aliases"

/**
 * JSON-RPC id for the `initialize` this transport synthesises. Namespaced so it
 * cannot collide with a client's own id, and matched again on the way out to
 * drop the reply the client never asked for.
 */
const SYNTHETIC_INITIALIZE_ID = "__maple/mcp/synthetic-initialize"

/**
 * Client identity reported for a synthesised handshake. It is Maple's own
 * transport talking, not the caller — the caller's identity travels on the
 * credential, which the authorization middleware has already resolved.
 */
const SYNTHETIC_CLIENT_INFO = { name: "maple-stateless-transport", version: "1" }

/**
 * How long a `tools/call` may run before the transport stops it and answers for it. Clients give
 * up on a call that sends nothing for 300 s (Claude Code), so the server answers well before that.
 */
export class McpToolCallDeadline extends Context.Reference<{
	readonly deadline: Duration.Duration
	/** How long an interrupted tool gets to unwind before its answer is written without it. */
	readonly interruptGrace: Duration.Duration
}>("@maple/ai/mcp/McpToolCallDeadline", {
	defaultValue: () => ({ deadline: Duration.seconds(120), interruptGrace: Duration.seconds(5) }),
}) {}

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))

const syntheticInitialize = (protocolVersion: string) => ({
	jsonrpc: "2.0",
	id: SYNTHETIC_INITIALIZE_ID,
	method: "initialize",
	params: {
		protocolVersion,
		capabilities: {},
		clientInfo: SYNTHETIC_CLIENT_INFO,
	},
})

/**
 * Drops the live request from a context that does not require it, which is the
 * signature that keeps `R` at `never` rather than widening it to `unknown`.
 */
const omitRequest = (context: Context.Context<never>): Context.Context<never> =>
	Context.omit(HttpServerRequest.HttpServerRequest)(context)

/**
 * Drops the router from the server's context. It is ambient rather than one of
 * the server's own requirements, so deleting it leaves those requirements — and
 * the effect's `R` — unchanged.
 */
const omitRouter = (
	context: Context.Context<McpServer.McpServer | RpcServer.Protocol>,
): Context.Context<McpServer.McpServer | RpcServer.Protocol> => Context.omit(HttpRouter.HttpRouter)(context)

const isInitializeMessage = (message: FromClientEncoded): boolean =>
	message._tag === "Request" && message.tag === "initialize"

/** How a 2026-07-28 client opens: no `initialize`, a stateless `server/discover`. */
const isDiscoverMessage = (message: FromClientEncoded): message is RequestEncoded =>
	message._tag === "Request" && message.tag === "server/discover"

/** The revision a `server/discover` claims in its `_meta`; the header no longer says, it was coerced. */
const discoverRequestedVersion = (message: RequestEncoded): string | undefined => {
	const meta = Predicate.isObject(message.payload) ? message.payload._meta : undefined
	const requested = Predicate.isObject(meta) ? meta["io.modelcontextprotocol/protocolVersion"] : undefined
	return Predicate.isString(requested) ? requested : undefined
}

const isToolMessage = (message: FromClientEncoded): boolean =>
	message._tag === "Request" && Str.startsWith("tools/")(message.tag)

const isToolCallMessage = (message: FromClientEncoded): boolean =>
	message._tag === "Request" && message.tag === "tools/call"

const toolsUnavailable = () =>
	HttpServerResponse.jsonUnsafe(
		{
			error: "service_unavailable",
			message: "MCP tools are temporarily unavailable; retry with backoff.",
		},
		{ status: 503, headers: { "cache-control": "no-store" } },
	)

/**
 * The server advertises `tools` in its `initialize` reply only once a tool is registered.
 * Registration is deferred to the first `tools/*` request, so the reply to a client's own
 * `initialize` states the capability here. Every other field is the server's.
 */
const withToolsCapability =
	(initializeIds: ReadonlySet<string | number>, instructions: string | undefined) =>
	(response: FromServerEncoded): FromServerEncoded => {
		if (response._tag !== "Exit" || response.exit._tag !== "Success") return response
		if (!initializeIds.has(response.requestId)) return response
		const result = response.exit.value
		if (!Predicate.isObject(result) || !Predicate.isObject(result.capabilities)) return response
		return {
			...response,
			exit: {
				_tag: "Success",
				value: {
					...result,
					capabilities: { tools: { listChanged: true }, ...result.capabilities },
					// The server's own instructions are the same for everyone; these are this caller's.
					...Option.match(Option.fromUndefinedOr(instructions), {
						onNone: () => undefined,
						onSome: (instructions) => ({ instructions }),
					}),
				},
			},
		}
	}

/**
 * A retired tool's answer in the shape its name published. The call ran as its replacement, whose
 * structured output holds the old answer under one key.
 */
const withRetiredOutput =
	(toolCalls: ReadonlyMap<string | number, string>) =>
	(response: FromServerEncoded): FromServerEncoded => {
		if (response._tag !== "Exit" || response.exit._tag !== "Success") return response
		const key = retiredOutputKey(toolCalls.get(response.requestId) ?? "")
		const result = response.exit.value
		if (key === undefined || !Predicate.isObject(result)) return response
		const structured = result.structuredContent
		if (!Predicate.isObject(structured) || !(key in structured)) return response
		return {
			...response,
			exit: { _tag: "Success", value: { ...result, structuredContent: structured[key] } },
		}
	}

/** The answer for a `tools/call` the deadline stopped, rendered as the dispatcher renders a budget failure. */
const deadlineExceededResult = (error: McpQueryBudgetError) => ({
	content: [{ type: "text", text: `Query too expensive: ${error.message}` }],
	isError: true,
})

const toolNameOf = (message: RequestEncoded): string =>
	Predicate.isObject(message.payload) && Predicate.isString(message.payload.name)
		? message.payload.name
		: "unknown"

/**
 * A `tools/call` naming a retired tool, turned into the call it means before the server looks the
 * tool up: its replacement's name, with the arguments the old name stood for.
 */
const withCanonicalToolCall = (message: FromClientEncoded): FromClientEncoded => {
	if (message._tag !== "Request" || message.tag !== "tools/call") return message
	if (!Predicate.isObject(message.payload)) return message
	const name = toolNameOf(message)
	const call = canonicalToolCall(name, message.payload.arguments)
	return call.name === name
		? message
		: { ...message, payload: { ...message.payload, name: call.name, arguments: call.input } }
}

const jsonRpcError = (id: string | number | null, code: number, message: string) =>
	HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id, error: { code, message } })

/** Media types a `content-type` / `accept` header offers, parameters stripped. */
const mediaTypes = (header: string | undefined): ReadonlyArray<string> =>
	header === undefined
		? []
		: Arr.map(Str.split(",")(header), (part) => Str.toLowerCase(Str.trim(Str.split(";")(part)[0])))

/**
 * Mirrors Effect's origin check: a request without an `Origin` is a non-browser
 * client and allowed, anything else must be on the allowlist.
 */
const isAllowedOrigin = (
	request: HttpServerRequest.HttpServerRequest,
	allowedOrigins: ReadonlyArray<string> | undefined,
): boolean => {
	const origin = request.headers["origin"]
	return origin === undefined || (allowedOrigins ?? []).includes(origin)
}

/**
 * The `RpcServer.Protocol` behind `McpServer.layer`, plus the POST route that
 * drives it. Modelled on `RpcServer.makeProtocolWithHttpEffect`, with the
 * session handling replaced by the synthetic handshake described above.
 */
export const layerStatelessMcpHttp = (options: {
	readonly path: HttpRouter.PathInput
	/** The revision served to a request that names none of `protocols`; its
	 * transport says whether JSON-RPC batches are accepted at all. */
	readonly protocol: McpProtocol.ProtocolAdapter
	/** Every revision the server answers. A request that names one in its
	 * `mcp-protocol-version` header is spoken to in that one, so its synthetic
	 * handshake and the server's own header check agree. Defaults to `protocol` alone. */
	readonly protocols?: ReadonlyArray<McpProtocol.ProtocolAdapter> | undefined
	readonly allowedOrigins?: ReadonlyArray<string> | undefined
	/** Registers the server's tools. Runs before any `tools/*` request, not up front: most
	 * requests never touch a tool. */
	readonly registerTools: Effect.Effect<void, McpToolsUnavailableError>
	/** Builds the tool executor before a `tools/call`; it dominates a cold call's CPU.
	 * `inline` marks the one request that paid for it, which the response then says. */
	readonly loadToolExecutor: Effect.Effect<McpToolExecutorBuildKind, McpToolsUnavailableError>
	/** Starts that build in the background on a request with no `tools/call`, so the isolate's
	 * first call finds it built. */
	readonly prewarmToolExecutor: Effect.Effect<void>
	/** The instructions a caller's own `initialize` is answered with, in place of the server's. */
	readonly instructionsFor?: ((tenant: TenantContext) => Effect.Effect<string>) | undefined
}): Layer.Layer<RpcServer.Protocol, never, RpcSerialization.RpcSerialization | HttpRouter.HttpRouter> =>
	Layer.effect(RpcServer.Protocol)(
		Effect.gen(function* () {
			const serialization = yield* RpcSerialization.RpcSerialization
			const router = yield* HttpRouter.HttpRouter
			const { deadline, interruptGrace } = yield* McpToolCallDeadline
			const deadlineError = (tool: string) =>
				new McpQueryBudgetError({
					message: `${tool} ran past the server's ${Duration.toSeconds(deadline)}s deadline and was stopped. Narrow the time window or add filters, then retry.`,
					pipeName: tool,
					setting: "mcp_tool_call_deadline",
				})

			const disconnects = yield* Queue.make<number>()
			let writeRequest_!: (clientId: number, message: FromClientEncoded) => Effect.Effect<void>
			// Resolved when the effect runs, not when it is built. Until the server's `run` starts,
			// `writeRequest_` returns a buffering effect, and one built before `run` swaps in the
			// real writer but run after it would buffer into a list nothing replays: the message
			// is lost, and a lost Eof leaves the request waiting forever.
			const writeRequest = (clientId: number, message: FromClientEncoded) =>
				Effect.suspend(() => writeRequest_(clientId, message))
			// RpcServer answers an Interrupt for a request that already finished on an ended client
			// with `Effect.interrupt`, which would otherwise take this request's fiber down with it.
			const interrupt = (clientId: number, requestId: RequestId) =>
				Effect.ignoreCause(writeRequest(clientId, { _tag: "Interrupt", requestId }))
			const nextClientId = yield* Ref.make(0)

			type Client = {
				readonly write: (response: FromServerEncoded) => Effect.Effect<void>
				readonly end: Effect.Effect<void>
			}
			const clients = new Map<number, Client>()
			const clientIds = new Set<number>()

			/**
			 * One HTTP POST: an ephemeral RPC client, the synthetic handshake when
			 * the body does not carry its own, then the client's messages.
			 *
			 * The request arrives as an argument rather than being read back out of
			 * the running fiber's context. This is one effect per isolate, shared by
			 * every request on it, and a request's body is a stream workerd ties to
			 * the invocation that received it — reaching into ambient state for that
			 * object is how a POST ends up reading a body it does not own
			 * ("Cannot perform I/O on behalf of a different request"). `add` hands
			 * the handler the same request the context carries, middleware included,
			 * so taking it as a value costs nothing and cannot go stale.
			 */
			const httpEffect = (
				request: HttpServerRequest.HttpServerRequest,
			): Effect.Effect<HttpServerResponse.HttpServerResponse, never, Scope.Scope> =>
				Effect.gen(function* () {
					const scope = yield* Scope.Scope
					const tracer = yield* Effect.tracer
					const tenant = yield* CurrentMcpRequestTenant
					const caller = mcpCaller(request, tenant?.userId, tenant?.orgId)
					// No session id is ever issued, so a client's leftover one is dropped: the server
					// would look the session up by that id instead of by this request's client.
					const requestHeaders = Arr.filter(
						// @effect-diagnostics-next-line preferEffectRecord:off -- not a record type; Rec.toEntries would need a cast
						Object.entries(request.headers),
						([name]) => name !== "mcp-session-id",
					)
					// A body that cannot be read is a request we can still answer as
					// JSON-RPC — the same `-32700` an undecodable body gets below.
					// `Effect.orDie` here made it a defect instead, which escaped every
					// boundary and left a bare 500 under `HTTP handler failed`.
					const body = yield* request.text.pipe(
						Effect.catchCauseFilter(nonInterruptCause, (cause) =>
							Effect.logError("MCP request body could not be read", cause).pipe(
								Effect.as(undefined),
							),
						),
					)
					if (body === undefined) return jsonRpcError(null, -32700, "Parse error")

					const id = yield* Ref.getAndUpdate(nextClientId, (n) => Num.increment(n))
					// An array rather than a queue: a deadline that fires mid-drain must not lose
					// the answers already written.
					const responses: Array<FromServerEncoded> = []
					const ended = yield* Deferred.make<void>()
					const requestIds: Array<RequestId> = []

					const client: Client = {
						// Notifications cannot ride a buffered JSON-RPC response, so they
						// are dropped exactly as Effect's own buffered client does.
						write: (response) =>
							response._tag === "Request" && response.isNotification === true
								? Effect.void
								: Effect.sync(() => {
										responses.push(response)
									}),
						end: Deferred.done(ended, Exit.void).pipe(Effect.asVoid),
					}

					yield* Scope.addFinalizerExit(scope, () => {
						clients.delete(id)
						clientIds.delete(id)
						Queue.offerUnsafe(disconnects, id)
						if (Deferred.isDoneUnsafe(ended)) return Effect.void
						return Effect.forEach(requestIds, (requestId) => interrupt(id, requestId), {
							discard: true,
						})
					})
					clients.set(id, client)
					clientIds.add(id)

					// The server is already running without `HttpRouter`; keeping the live
					// request out of the handler's context too is the other half of that
					// choice — `initialize` checks for it separately, and finding one is
					// what makes it mint a session id instead of filing the session under
					// this client. Everything the handlers need from the request travels
					// on the messages themselves, as `requestHeaders` below.
					// Each message gets a tracer that gives its server span the MCP conventions
					// (`span-conventions.ts`); the synthetic handshake's span is not recorded.
					const write = (message: FromClientEncoded, synthetic = false) =>
						Effect.updateContext(writeRequest(id, message), omitRequest).pipe(
							Effect.withTracer(mcpMessageTracer(tracer, message, caller, { synthetic })),
						)

					const parser = serialization.makeUnsafe()

					const decoded = Option.liftThrowable(
						() => parser.decode(body) as ReadonlyArray<FromClientEncoded>,
					)()
					if (decoded._tag === "None") {
						return jsonRpcError(null, -32700, "Parse error")
					}
					const messages = decoded.value
					// The revision this request speaks: the one it names (the auth middleware
					// has already coerced an unsupported name onto a registered one), else
					// the default. Every request is its own exchange, so this is also the
					// revision its synthetic handshake claims.
					const protocol = Arr.findFirst(
						options.protocols ?? [options.protocol],
						(candidate) => candidate.protocolVersion === request.headers["mcp-protocol-version"],
					).pipe(Option.getOrElse(() => options.protocol))
					if (messages.length > 1 && !protocol.runtime.transport.jsonRpc.acceptsBatches) {
						return HttpServerResponse.empty({ status: 400 })
					}

					// A 2026-07-28 client opens with `server/discover`, a revision this server does not
					// implement. Answer with that revision's own fallback signal, the standard
					// "unsupported protocol version" error naming what we do speak, in the shape every
					// client decodes. Routed into the negotiated revision instead, it is an unknown method,
					// and the RpcServer's error envelope carries a `_tag` that strict decoders such as
					// Effect's own McpClient refuse as a malformed message — which reads as a broken server
					// rather than a revision to step down from, so such a client never falls back.
					const discover = Arr.findFirst(messages, isDiscoverMessage)
					if (Option.isSome(discover)) {
						const supported = Arr.map(
							options.protocols ?? [options.protocol],
							(candidate) => candidate.protocolVersion,
						)
						const requested = discoverRequestedVersion(discover.value)
						return HttpServerResponse.jsonUnsafe(
							{
								jsonrpc: "2.0",
								id: discover.value.id,
								error: {
									code: McpSchema.UNSUPPORTED_PROTOCOL_VERSION_ERROR_CODE,
									message: `Unsupported protocol version: this server speaks ${Arr.join(supported, ", ")}.`,
									data: requested === undefined ? { supported } : { supported, requested },
								},
							},
							{ contentType: serialization.contentType },
						)
					}

					const registered = Arr.some(messages, isToolMessage)
						? yield* Effect.exit(options.registerTools)
						: Exit.void
					if (Exit.isFailure(registered)) {
						yield* Effect.logError("MCP tool registration failed", registered.cause)
						return toolsUnavailable()
					}
					const callsTool = Arr.some(messages, isToolCallMessage)
					if (!callsTool) yield* options.prewarmToolExecutor
					const loaded = callsTool
						? yield* Effect.exit(options.loadToolExecutor)
						: Exit.succeed(undefined)
					if (Exit.isFailure(loaded)) {
						yield* Effect.logError("MCP tool executor failed to load", loaded.cause)
						return toolsUnavailable()
					}
					const builtInline = loaded.value === "inline"
					if (loaded.value !== undefined) {
						yield* Effect.annotateCurrentSpan(MCP_EXECUTOR_BUILD_ATTRIBUTE, loaded.value)
					}
					if (builtInline) yield* Effect.annotateCurrentSpan("maple.mcp.tools_built", true)

					// The handshake the client did not send, so the server has a negotiated
					// profile for this exchange.
					if (!Arr.some(messages, isInitializeMessage)) {
						const initializeJson = yield* encodeJson(
							syntheticInitialize(protocol.protocolVersion),
							// oxlint-disable-next-line maple/no-effect-or-die -- encoding plain data to JSON cannot fail
						).pipe(Effect.orDie)
						const synthetic = parser.decode(initializeJson) as ReadonlyArray<FromClientEncoded>
						yield* Effect.forEach(synthetic, (message) => write(message, true), { discard: true })
					}

					yield* Effect.forEach(
						messages,
						(received) =>
							Effect.suspend(() => {
								// The caller's span in `params._meta` parents the server span; `RpcServer`
								// links the HTTP request's span instead.
								const message = withCanonicalToolCall(withMetaTraceContext(received))
								if (message._tag === "Request") {
									requestIds.push(RequestId(message.id))
									;(
										message as RequestEncoded & { headers: typeof requestHeaders }
									).headers = requestHeaders.concat(message.headers)
								}
								return write(message)
							}),
						{ discard: true },
					)

					yield* write(constEof)

					const toolCalls = new Map(
						Arr.flatMap(messages, (message) =>
							message._tag === "Request" && isToolCallMessage(message)
								? [[message.id, toolNameOf(message)] as const]
								: [],
						),
					)
					const finishedInTime =
						toolCalls.size === 0
							? yield* Effect.as(Deferred.await(ended), true)
							: yield* Deferred.await(ended).pipe(
									Effect.timeoutOption(deadline),
									Effect.map(Option.isSome),
								)
					// One message per request (2025-06-18 has no batches), so only tool calls are overdue.
					const overdue = new Map<string | number, McpQueryBudgetError>()
					if (!finishedInTime) {
						const answered = new Set<string | number>(
							Arr.flatMap(responses, (response) =>
								response._tag === "Exit" ? [response.requestId] : [],
							),
						)
						toolCalls.forEach((tool, requestId) => {
							if (!answered.has(requestId)) overdue.set(requestId, deadlineError(tool))
						})
						yield* Effect.annotateCurrentSpan({
							"maple.mcp.deadline_exceeded": true,
							"maple.mcp.deadline_ms": Duration.toMillis(deadline),
							"maple.mcp.error.category": "query_budget",
						})
						yield* Effect.forEach(
							overdue,
							([requestId, error]) =>
								Effect.logWarning("MCP tool call ran past the server deadline", error).pipe(
									Effect.andThen(interrupt(id, RequestId(requestId))),
								),
							{ discard: true },
						)
						// A tool that ignores its interrupt does not hold the answer hostage.
						yield* Deferred.await(ended).pipe(Effect.timeoutOption(interruptGrace), Effect.asVoid)
					}
					// The synthetic handshake is Maple's, not the caller's; its reply must
					// not reach the wire.
					const initializeIds = new Set(
						Arr.flatMap(messages, (message) =>
							message._tag === "Request" && isInitializeMessage(message) ? [message.id] : [],
						),
					)
					const instructions =
						initializeIds.size === 0 ||
						tenant === undefined ||
						options.instructionsFor === undefined
							? undefined
							: yield* options.instructionsFor(tenant)
					const visible = Arr.appendAll(
						Arr.map(
							Arr.filter(
								responses,
								(response) =>
									!(
										Predicate.hasProperty(response, "requestId") &&
										(response.requestId === SYNTHETIC_INITIALIZE_ID ||
											(response._tag === "Exit" && overdue.has(response.requestId)))
									),
							),
							(response) =>
								withRetiredOutput(toolCalls)(
									withToolsCapability(initializeIds, instructions)(response),
								),
						),
						Arr.map([...overdue], ([requestId, error]): FromServerEncoded => ({
							_tag: "Exit",
							requestId,
							exit: { _tag: "Success", value: deadlineExceededResult(error) },
						})),
					)
					return HttpServerResponse.text(parser.encode(visible) as string, {
						contentType: serialization.contentType,
					})
				})

			yield* router.add("POST", options.path, (request) => {
				if (!isAllowedOrigin(request, options.allowedOrigins)) {
					return Effect.succeed(HttpServerResponse.empty({ status: 403 }))
				}
				if (mediaTypes(request.headers["content-type"])[0] !== "application/json") {
					return Effect.succeed(HttpServerResponse.empty({ status: 415 }))
				}
				const accepted = mediaTypes(request.headers["accept"])
				if (!accepted.includes("application/json") || !accepted.includes("text/event-stream")) {
					return Effect.succeed(HttpServerResponse.empty({ status: 406 }))
				}
				return httpEffect(request)
			})

			const methodNotAllowed = (request: HttpServerRequest.HttpServerRequest) =>
				isAllowedOrigin(request, options.allowedOrigins)
					? Effect.succeed(HttpServerResponse.empty({ status: 405, headers: { allow: "POST" } }))
					: Effect.succeed(HttpServerResponse.empty({ status: 403 }))
			yield* Effect.forEach(
				["GET", "PUT", "PATCH", "DELETE", "OPTIONS"] as const,
				(method) => router.add(method, options.path, methodNotAllowed),
				{ discard: true },
			)

			return yield* RpcServer.Protocol.make((write) => {
				writeRequest_ = write
				return Effect.succeed({
					disconnects,
					send: (targetClientId: number, response: FromServerEncoded) => {
						const client = clients.get(targetClientId)
						return client ? client.write(response) : Effect.void
					},
					end: (targetClientId: number) => {
						const client = clients.get(targetClientId)
						return client ? client.end : Effect.void
					},
					clientIds: Effect.succeed(clientIds),
					initialMessage: Effect.succeedNone,
					supportsAck: false,
					supportsTransferables: false,
					// The caller's span arrives in `params._meta`, set on the message by
					// `withMetaTraceContext`; `RpcServer` makes it the parent and links ours.
					supportsSpanPropagation: true,
					supportsNotifications: false,
					codecFor: serialization.codecFor,
				})
			})
		}),
	)

/**
 * The MCP server, run with `HttpRouter` omitted from its context.
 *
 * `isHttp` inside the server is `serviceOption(HttpRouter)`, and it decides
 * where a negotiated session is filed: with a router in scope, under a freshly
 * minted session id that nothing ever deletes; without one, under the RPC client
 * id, which the disconnect finalizer releases with the request. This transport
 * wants the second, so the router — which `layerStatelessMcpHttp` still needs to
 * register its route — is kept out of the server's own context. The caller provides
 * `McpServer`, so tool registration can share the instance from outside the transport.
 */
export const layerStatelessMcpServer = (options: {
	readonly name: string
	readonly version: string
	readonly instructions?: string | undefined
	readonly protocols: readonly [McpProtocol.ProtocolAdapter, ...Array<McpProtocol.ProtocolAdapter>]
}) => Layer.effectDiscard(Effect.forkScoped(Effect.updateContext(McpServer.run(options), omitRouter)))
