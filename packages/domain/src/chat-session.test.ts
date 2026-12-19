import { Effect, Schema, Stream, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { OrgId } from "@maple/primitives"
import {
	ChatConnectorId,
	ChatConversationKey,
	ChatTurnTenant,
	chatSessionKind,
	connectorSessionId,
	connectorTurnTenant,
	CONNECTOR_TENANT_USER_ID,
	originForTenant,
	decodeChatTurnTenant,
	encodeChatTurnTenant,
	decodeChatEventOrThrow,
	decodeChatEventPayload,
	makeChatSessionId,
	orgIdFromChatSessionId,
	tabIdFromChatSessionId,
} from "./chat-session"
import { type ChatSessionRpc, chatSessionClient } from "./chat-session-stub"

describe("chatSessionClient", () => {
	const unused = () => Effect.die("not called")
	const rpc = (overrides: Partial<ChatSessionRpc<unknown>>): ChatSessionRpc<unknown> => ({
		cursor: unused,
		running: unused,
		history: unused,
		since: unused,
		subscribe: unused,
		append: unused,
		beginTurn: unused,
		settleProposal: unused,
		holdsTurn: unused,
		endTurn: unused,
		abort: unused,
		erase: unused,
		alarm: unused,
		...overrides,
	})

	it("reads the subscription's bytes whether alchemy decoded them into a Stream or not", async () => {
		const bytes = new TextEncoder().encode("id: 1\n\n")
		const asStream = rpc({ subscribe: () => Effect.succeed(Stream.make(bytes)) })
		const asReadable = rpc({
			subscribe: () => Effect.succeed(Stream.toReadableStream(Stream.make(bytes))),
		})
		for (const source of [asStream, asReadable]) {
			const chunks = await Effect.runPromise(
				chatSessionClient(source)
					.subscribe(0)
					.pipe(
						Effect.flatMap((body) =>
							Stream.runCollect(
								Stream.fromReadableStream({ evaluate: () => body, onError: String }),
							),
						),
					),
			)
			expect(chunks).toEqual([bytes])
		}
	})
})

const orgId = Schema.decodeSync(OrgId)
/** A connector id, not a real one: the domain never learns which chat platform it answers in. */
const connectorId = Schema.decodeSync(ChatConnectorId)("testchat")
const conversationKey = Schema.decodeSync(ChatConversationKey)("c1")

describe("chat session ids", () => {
	it("round-trips org and tab", () => {
		const id = makeChatSessionId("org_abc", "tab-1")
		expect(id).toBe("org_abc:tab-1")
		expect(orgIdFromChatSessionId(id)).toBe("org_abc")
		expect(tabIdFromChatSessionId(id)).toBe("tab-1")
	})

	it("keeps colons inside the tab id", () => {
		// The org is everything before the FIRST colon; a tab id is free to contain more.
		expect(orgIdFromChatSessionId("org_abc:pr-d1:w2")).toBe("org_abc")
		expect(tabIdFromChatSessionId("org_abc:pr-d1:w2")).toBe("pr-d1:w2")
	})

	it("denies ids that carry no resolvable org", () => {
		// Deny-by-default: neither of these may be treated as "the whole string is the org".
		expect(orgIdFromChatSessionId("no-colon")).toBeUndefined()
		expect(orgIdFromChatSessionId(":leading")).toBeUndefined()
	})

	it("derives the mode and the raw id from the tab prefix", () => {
		expect(chatSessionKind("o:tab-1")).toEqual({ mode: "default" })
		expect(chatSessionKind("o:inv-123")).toEqual({ mode: "investigate", rawId: "123" })
		expect(chatSessionKind("o:pr-r1")).toEqual({ mode: "pr-review", rawId: "r1" })
		expect(chatSessionKind("o:prr-r1")).toEqual({ mode: "pr-reply", rawId: "r1" })
		// A connector thread is an ordinary chat conversation someone is answering in from
		// elsewhere; what differs is the turn's origin, not the mode.
		expect(chatSessionKind("o:bot-testchat-c1")).toEqual({ mode: "default" })
	})

	it("builds a connector conversation's session id, org and prefix intact", () => {
		const id = connectorSessionId(orgId("org_abc"), connectorId, conversationKey)
		expect(id).toBe("org_abc:bot-testchat-c1")
		expect(orgIdFromChatSessionId(id)).toBe("org_abc")
	})

	it("refuses an id or key that would blur the tab", () => {
		// `-` is what the tab splits on, and nothing else escapes it — so both segments' charsets
		// are what keeps `bot-<connectorId>-<conversationKey>` unambiguous.
		const key = Schema.decodeUnknownSync(ChatConversationKey)
		for (const bad of ["has-dash", "has space", "", Str.repeat(129)("a")]) {
			expect(() => key(bad), bad).toThrow()
		}
		expect(key("C123.g:4_x")).toBe("C123.g:4_x")

		const id = Schema.decodeUnknownSync(ChatConnectorId)
		for (const bad of ["two-words", "Upper", "9lead", "has_underscore", "", Str.repeat(33)("a")]) {
			expect(() => id(bad), bad).toThrow()
		}
		expect(id("testchat2")).toBe("testchat2")
	})
})

describe("chat events", () => {
	it("still throws on demand, for producers that control both ends", () => {
		expect(() => decodeChatEventOrThrow(JSON.stringify({ type: "nope" }))).toThrow()
	})
})

describe("chat event storage codec", () => {
	it("rejects a stored payload that is not a known event", () => {
		expect(() => decodeChatEventPayload(JSON.stringify({ type: "nonsense" }), 1)).toThrow()
	})
})

describe("ChatTurnTenant", () => {
	it("crosses the Durable Object boundary as a structured-cloneable plain object", () => {
		// Load-bearing, not pedantry: Durable Object RPC serializes with structured clone, which
		// refuses class instances outright. As a `Schema.Class` this failed every `beginTurn` with
		// `DataCloneError: Could not serialize object of type "ChatTurnTenant"` — while `history()`
		// kept working, because it returns object literals. Only an end-to-end run caught it.
		const encoded = encodeChatTurnTenant({
			orgId: "org_1" as ChatTurnTenant["orgId"],
			userId: "user_1" as ChatTurnTenant["userId"],
			roles: [],
			authMode: "self_hosted",
		})

		expect(Object.getPrototypeOf(encoded)).toBe(Object.prototype)
		expect(() => structuredClone(encoded)).not.toThrow()
		expect(structuredClone(encoded)).toEqual(encoded)

		// And it round-trips back to branded values on the far side.
		const decoded = decodeChatTurnTenant(structuredClone(encoded))
		expect(decoded.orgId).toBe("org_1")
		expect(decoded.authMode).toBe("self_hosted")
	})

	it("runs a connector turn as an org-level tenant, with no roles and only telemetry:read", () => {
		const encoded = connectorTurnTenant(orgId("org_1"))

		expect(encoded).toStrictEqual({
			orgId: "org_1",
			userId: CONNECTOR_TENANT_USER_ID,
			roles: [],
			permissions: ["telemetry:read"],
			authMode: "self_hosted",
		})
		// The prototype, not `structuredClone`: Node clones a class instance happily and only
		// workerd raises `DataCloneError`, so the throw check above is the one that catches this
		// and a green `structuredClone` here would prove nothing.
		expect(Object.getPrototypeOf(encoded)).toBe(Object.prototype)
	})
})

describe("originForTenant", () => {
	it("reads Maple's own service token as an unattended pass, and everyone else as the app", () => {
		const app = { orgId: "org_1", userId: "user_1", roles: [], authMode: "self_hosted" } as const
		const pass = { ...app, userId: "internal-service" } as const
		expect(originForTenant(app)).toStrictEqual({ kind: "app" })
		expect(originForTenant(pass)).toStrictEqual({ kind: "autonomous" })
	})
})
