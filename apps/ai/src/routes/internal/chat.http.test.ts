// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
import { describe, expect, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { ChatApiGroup, CurrentTenant, ApiSchemaErrors, ApiUnexpectedErrors } from "@maple/domain/http"
import {
	ChatMessage,
	ChatToolCall,
	type ChatProposalOutcome,
	type ChatProposalSettlement,
} from "@maple/domain/chat-session"
import type { ChatSessionStub } from "@maple/domain/chat-session-stub"
import { fakeChatSessionsLayer } from "@maple/backend-testing/chat-sessions-fake"
import { envPorts } from "@maple/backend-platform/env-ports"
import { Array as Arr, Context, Effect, Layer } from "effect"
import { HttpRouter } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { HttpChatLive } from "./chat.http"
import { ApiErrorBoundaryLive } from "@maple/backend-platform/http/error-boundary"
import { checkEndpointAccess } from "@maple/backend-core/auth/endpoint-gate"

class ChatOnlyApi extends HttpApi.make("MapleAiApi")
	.add(ChatApiGroup)
	.middleware(ApiSchemaErrors)
	.middleware(ApiUnexpectedErrors) {}

const TENANT = new CurrentTenant.TenantSchema({
	orgId: "org_chat_approval" as CurrentTenant.TenantSchema["orgId"],
	userId: "user_chat_approval" as CurrentTenant.TenantSchema["userId"],
	roles: ["org:member" as CurrentTenant.TenantSchema["roles"][number]],
	permissions: Policy.grantsOf(["org:member"]),
	authMode: "clerk",
})

const SESSION_ID = `${TENANT.orgId}:inv-1`

/** Session auth as production runs it for `tenant`, the endpoint gate included. */
const authorizationAs = (tenant: CurrentTenant.TenantSchema) =>
	Layer.succeed(
		CurrentTenant.SessionAuthorization,
		CurrentTenant.SessionAuthorization.of({
			bearer: (httpEffect, options) =>
				checkEndpointAccess(tenant.permissions, options, () => Effect.void).pipe(
					Effect.andThen(Effect.provideService(httpEffect, CurrentTenant.Context, tenant)),
				),
		}),
	)

/** The transcript after the session recorded `result` as call_9's outcome, a call of `name`. */
const recorded = (
	result: {
		readonly output: string
		readonly isError?: boolean
	},
	name = "delete_alert_rule",
): ReadonlyArray<ChatMessage> => [
	new ChatMessage({
		id: "a1",
		role: "assistant",
		text: "",
		createdAt: 0,
		startSeq: 1,
		toolCalls: [
			new ChatToolCall({
				id: "call_9",
				name,
				input: {},
				proposed: true,
				...result,
			}),
		],
	}),
]

const makeHarness = (session: {
	readonly settle?: () => Promise<ChatProposalOutcome>
	readonly history?: ReadonlyArray<ChatMessage>
	readonly tenant?: CurrentTenant.TenantSchema
}) => {
	const settlements: Array<ChatProposalSettlement> = []
	const stub: Pick<ChatSessionStub, "settleProposal" | "history"> = {
		settleProposal: (input) => {
			settlements.push(input)
			return session.settle?.() ?? Promise.resolve("decided")
		},
		history: () =>
			Promise.resolve(
				session.history ?? recorded({ output: "Approved in Maple.\nAlert rule deleted." }),
			),
	}

	const routes = HttpApiBuilder.layer(ChatOnlyApi).pipe(
		Layer.provide(HttpChatLive),
		Layer.provide(ApiErrorBoundaryLive),
		Layer.provideMerge(authorizationAs(session.tenant ?? TENANT)),
		Layer.provideMerge(
			Layer.merge(
				envPorts({}),
				fakeChatSessionsLayer(() => stub),
			),
		),
	)
	const { handler, dispose } = HttpRouter.toWebHandler(routes as never, { disableLogger: true })

	const apply = async (body: Record<string, unknown>) => {
		const response = await handler(
			new Request("http://maple.test/internal/chat/apply", {
				method: "POST",
				headers: {
					authorization: "Bearer test-token",
					"content-type": "application/json",
				},
				body: JSON.stringify(body),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return {
			status: response.status,
			body: text.length === 0 ? null : (JSON.parse(text) as Record<string, unknown>),
		}
	}

	return { apply, dispose, settlements }
}

const byReference = (decision: "approve" | "deny") => ({
	sessionId: SESSION_ID,
	toolCallId: "call_9",
	decision,
})

describe("POST /internal/chat/apply", () => {
	it("keeps an unconfirmed probe approval retryable", async () => {
		const harness = makeHarness({
			history: recorded({ output: "" }, "investigate_probe"),
			tenant: new CurrentTenant.TenantSchema({
				...TENANT,
				permissions: Policy.grantsOf(["org:admin"]),
			}),
			settle: () => Promise.resolve("unconfirmed"),
		})
		try {
			const response = await harness.apply(byReference("approve"))
			expect(response.status).toBe(500)
			expect(JSON.stringify(response.body)).toContain("Retry the same approval")
		} finally {
			await harness.dispose()
		}
	})

	it("requires probe management before consuming an investigation approval", async () => {
		const harness = makeHarness({ history: recorded({ output: "" }, "investigate_probe") })
		try {
			const response = await harness.apply(byReference("approve"))
			expect(response.status).toBe(403)
			expect(JSON.stringify(response.body)).toContain(Policy.denialFor("probes:manage").message)
			expect(harness.settlements).toEqual([])
		} finally {
			await harness.dispose()
		}
	})

	it("refuses namespace-limited probe approvals before serializing the tenant", async () => {
		const harness = makeHarness({
			history: recorded({ output: "" }, "investigate_probe"),
			tenant: new CurrentTenant.TenantSchema({
				...TENANT,
				permissions: Policy.grantsOf(["org:admin"]),
				namespaces: ["checkout"],
			}),
		})
		try {
			const response = await harness.apply(byReference("approve"))
			expect(response.status).toBe(403)
			expect(harness.settlements).toEqual([])
		} finally {
			await harness.dispose()
		}
	})

	it("settles the proposal by reference, as the caller, and answers with what was recorded", async () => {
		{
			const harness = makeHarness({})
			try {
				const response = await harness.apply(byReference("approve"))

				expect(response).toEqual({
					status: 200,
					body: { content: "Approved in Maple.\nAlert rule deleted." },
				})
				expect(harness.settlements).toEqual([
					{
						sessionId: SESSION_ID,
						toolCallId: "call_9",
						decision: "approve",
						approver: { kind: "app" },
						// The caller's own tenant and permissions: the change runs as them, nothing granted here.
						tenant: {
							orgId: TENANT.orgId,
							userId: TENANT.userId,
							roles: ["org:member"],
							permissions: TENANT.permissions,
							authMode: "clerk",
						},
					},
				])
			} finally {
				await harness.dispose()
			}
		}
		{
			// refuses a decision from someone who may not act through Maple AI, without settling it
			const analyst = new CurrentTenant.TenantSchema({
				...TENANT,
				roles: ["org:analyst" as CurrentTenant.TenantSchema["roles"][number]],
				permissions: Policy.grantsOf(["org:analyst"]),
			})
			const harness = makeHarness({ tenant: analyst })
			try {
				const approved = await harness.apply(byReference("approve"))
				const denied = await harness.apply(byReference("deny"))

				expect([approved.status, denied.status]).toEqual([403, 403])
				expect(JSON.stringify(approved.body)).toContain(Policy.denialFor("ai:act").message)
				expect(harness.settlements).toEqual([])
			} finally {
				await harness.dispose()
			}
		}
		{
			// lets an analyst decide a dashboard change, which needs dashboards:edit
			const analyst = new CurrentTenant.TenantSchema({
				...TENANT,
				roles: ["org:analyst" as CurrentTenant.TenantSchema["roles"][number]],
				permissions: Policy.grantsOf(["org:analyst"]),
			})
			const harness = makeHarness({
				tenant: analyst,
				history: recorded({ output: "Approved in Maple.\nDashboard created." }, "create_dashboard"),
			})
			try {
				const response = await harness.apply(byReference("approve"))

				expect(response.status).toBe(200)
				expect(Arr.map(harness.settlements, (settlement) => settlement.decision)).toEqual(["approve"])
			} finally {
				await harness.dispose()
			}
		}
	})

	it.each([
		["missing", {}],
		["null", { decision: null }],
		["empty", { decision: "" }],
		["unrecognised", { decision: "yes" }],
	])("rejects a %s decision with a 400 and never settles", async (_label, decision) => {
		// A body with no explicit decision is refused at decode, so it can never approve a mutation.
		const harness = makeHarness({})
		try {
			const response = await harness.apply({
				tool: "delete_dashboard",
				input: { dashboard_id: "d_1" },
				sessionId: SESSION_ID,
				messageId: "a1",
				toolCallId: "call_9",
				...decision,
			})

			expect(response.status).toBe(400)
			expect(harness.settlements).toEqual([])
		} finally {
			await harness.dispose()
		}
	})

	it("answers 404 for another org's conversation without reaching it", async () => {
		{
			const harness = makeHarness({})
			try {
				const response = await harness.apply({
					...byReference("approve"),
					sessionId: "org_other:inv-1",
				})

				expect(response.status).toBe(404)
				expect(harness.settlements).toEqual([])
			} finally {
				await harness.dispose()
			}
		}
		{
			// answers 404 for a connector thread of the caller's own org without reaching it
			const harness = makeHarness({})
			try {
				const response = await harness.apply({
					...byReference("approve"),
					sessionId: `${TENANT.orgId}:bot-slack-C1`,
				})

				expect(response.status).toBe(404)
				expect(harness.settlements).toEqual([])
			} finally {
				await harness.dispose()
			}
		}
	})
})
