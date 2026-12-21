import type { ChatSessionCallError } from "@maple/domain/chat-session-stub"
import { HttpApiBuilder } from "effect/http-api"
import {
	ChatApplyResponse,
	ChatToolExecutionError,
	ChatToolNotApplicableError,
	ChatToolNotFoundError,
	CurrentTenant,
	MapleAiApi,
} from "@maple/domain/http"
import { Effect, Option, Array as Arr } from "effect"
import { encodeChatTurnTenant, chatSessionKind, orgIdFromChatSessionId } from "@maple/domain/chat-session"
import { ChatSessions } from "@maple/backend-platform/bindings"
import { describeCause } from "@maple/backend-platform/describe-cause"
import * as Policy from "@maple/domain/policy"
import { approvalPermission, probeApprovalDenial } from "../../chat/approval-permission"

/** A session call that did not complete. It may have got as far as running the tool, so the copy hedges. */
const sessionCall = <A>(toolCallId: string, call: Effect.Effect<A, ChatSessionCallError>) =>
	call.pipe(
		Effect.tapError((error) =>
			Effect.logError("A chat approval could not reach its session").pipe(
				Effect.annotateLogs({ toolCallId, cause: describeCause(error.cause) }),
			),
		),
		Effect.mapError(
			() =>
				new ChatToolExecutionError({
					toolCallId,
					message: "Maple couldn't confirm the change — check the conversation.",
				}),
		),
	)

/**
 * `POST /internal/chat/apply` — decide an approval-gated proposal as the signed-in user, who needs
 * what approving its tool does (`approvalPermission`); the change runs with their permissions.
 *
 * By reference, through `ChatSession.settleProposal`: the session reads the tool and its arguments
 * out of its own log, refuses a call that is not an open proposal or is already decided, runs it
 * under this caller's tenant, and records the outcome as the call's `tool-result`.
 */
export const HttpChatLive = HttpApiBuilder.group(MapleAiApi, "chat", (handlers) =>
	handlers.handle("apply", ({ payload }) =>
		Effect.gen(function* () {
			const { sessionId, toolCallId, decision } = payload
			const tenant = yield* CurrentTenant.Context
			const notFound = new ChatToolNotFoundError({
				toolCallId,
				message: "This conversation has no proposal with that id.",
			})
			// Another org's conversation reads as missing: confirming it exists is itself a leak.
			if (orgIdFromChatSessionId(sessionId) !== tenant.orgId) return yield* notFound
			// Bot threads settle through their connector; the dashboard only decides investigations'.
			if (chatSessionKind(sessionId).mode !== "investigate") return yield* notFound

			const stub = (yield* ChatSessions).session(sessionId)

			// Deciding needs what approving the tool needs. The session refuses a call that is not an
			// open proposal on its own; the tool's name comes from its log, never from the caller.
			const transcript = yield* sessionCall(toolCallId, stub.history())
			const proposed = Arr.findFirst(
				Arr.flatMap(transcript, (message) => message.toolCalls),
				(c) => c.id === toolCallId && c.proposed === true,
			)
			if (Option.isSome(proposed)) {
				if (proposed.value.name === "investigate_probe" && decision === "approve") {
					const denial = probeApprovalDenial(tenant.permissions, tenant.namespaces)
					if (denial) return yield* new CurrentTenant.LimitedRoleError({ message: denial })
				} else if (proposed.value.name === "investigate_probe") {
					yield* Policy.check(
						tenant.permissions,
						"probes:manage",
						(denial) => new CurrentTenant.LimitedRoleError({ message: denial.message }),
					)
				}
				yield* Policy.check(
					tenant.permissions,
					approvalPermission(proposed.value.name),
					(denial) => new CurrentTenant.LimitedRoleError({ message: denial.message }),
				)
			}

			const outcome = yield* sessionCall(
				toolCallId,
				stub.settleProposal({
					sessionId,
					toolCallId,
					decision,
					approver: { kind: "app" },
					tenant: encodeChatTurnTenant({
						orgId: tenant.orgId,
						userId: tenant.userId,
						roles: tenant.roles,
						permissions: tenant.permissions,
						authMode: tenant.authMode,
					}),
				}),
			)
			if (outcome === "unknown") return yield* notFound
			if (outcome === "unconfirmed") {
				return yield* new ChatToolExecutionError({
					toolCallId,
					message:
						"Maple could not confirm the capture. Retry the same approval to check for a saved revision.",
				})
			}
			if (outcome === "busy") {
				return yield* new ChatToolNotApplicableError({
					toolCallId,
					message: "Wait for the current turn to finish, then approve the probe.",
				})
			}
			if (outcome === "settled") {
				return yield* new ChatToolNotApplicableError({
					toolCallId,
					message: "This change has already been decided.",
				})
			}

			// The answer is what the session recorded, read back as the chat-platform relay reads it.
			const messages = yield* sessionCall(toolCallId, stub.history())
			const call = Arr.findFirst(
				Arr.flatMap(messages, (message) => message.toolCalls),
				(c) => c.id === toolCallId,
			)
			return Option.match(call, {
				onNone: () => new ChatApplyResponse({ content: "" }),
				onSome: (found) =>
					new ChatApplyResponse({
						content: typeof found.output === "string" ? found.output : "",
						...(found.isError === true ? { isError: true } : undefined),
					}),
			})
		}),
	),
)
