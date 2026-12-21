import { String as Str, Option } from "effect"
import type { AuditActorType, AuditLogSource, SessionImpersonation } from "@maple/domain/http"
import { CONNECTOR_TENANT_USER_ID, type ChatMode, type ChatTurnOrigin } from "@maple/domain/chat-session"
import { mapleAgentLabel } from "@maple/domain/audit-actions"
import { chatConnectorAgentName } from "@maple/domain/system-agents"
import type { ActorId, ApiKeyId, OrgId, UserId } from "@maple/primitives"
import type { AuditActorInfo } from "@maple/backend-core/auth/audit-actor"

/** The credential-holder behind an audited action, as known at the call site. */
export interface AuditActorRef {
	readonly type: AuditActorType
	readonly userId?: UserId
	readonly apiKeyId?: ApiKeyId
	readonly actorId?: ActorId
	readonly label?: string
}

export interface AuditAttribution {
	readonly actor: AuditActorRef
	readonly source: AuditLogSource
}

/** Bound on one forensic origin field — a platform id or a display name, not a payload. */
const MAX_ORIGIN_FIELD_CHARS = 200

const clip = (value: string): string =>
	value.length > MAX_ORIGIN_FIELD_CHARS ? `${Str.slice(0, MAX_ORIGIN_FIELD_CHARS)(value)}…` : value

/**
 * Who was behind a chat-platform turn. The external identity answers the
 * question an auditor asks of such an entry — which person, in which workspace
 * — and it is forensic context, never an identity Maple resolves anything by.
 */
export const originMetadata = (origin: ChatTurnOrigin | undefined) =>
	origin?.kind === "connector"
		? {
				connector: clip(origin.connectorId),
				workspace_id: clip(origin.workspaceId),
				external_user_id: clip(origin.externalUserId),
				display_name: clip(origin.displayName),
			}
		: undefined

/** Who is acting behind an impersonated session, stamped onto audited reads and mutations. */
export const impersonationMetadata = (impersonation: SessionImpersonation | undefined) =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(impersonation), (impersonation) => ({
			impersonator_id: impersonation.actorId,
			impersonation_session_id: impersonation.sessionId,
		})),
	)

/** The tenant facts attribution needs; both `TenantContext` and `TenantSchema` satisfy it. */
export interface AuditTenant {
	readonly orgId: OrgId
	readonly userId: UserId
	readonly actorId?: ActorId | undefined
	readonly mcpClientName?: string | undefined
	readonly turnOrigin?: ChatTurnOrigin | undefined
	readonly chatMode?: ChatMode | undefined
	readonly impersonation?: SessionImpersonation | undefined
}

/**
 * Attribute an action performed under `tenant`. The credential and surface
 * come from the auth layer's `CurrentAuditActor` when one set it; an agent
 * tenant (pinned `actorId`) is recorded as the agent acting on the user's
 * behalf; nothing set means a dashboard session, never a guessed credential.
 *
 * An agent turn is attributed by its origin instead, because who acted is not
 * something the surface it arrived on can answer: Maple's own unattended pass
 * is `system`, and a chat-platform turn is the connector's agent actor.
 */
export const auditAttribution = (tenant: AuditTenant, info: AuditActorInfo | undefined): AuditAttribution => {
	const origin = tenant.turnOrigin
	// Maple acting on its own, through an internal token or a pass nobody is reading.
	if (info?.type === "system" || origin?.kind === "autonomous") {
		// Named for the agent pass that ran ("Maple code review"), so it does not read as a bare "System".
		const label = tenant.chatMode !== undefined ? mapleAgentLabel(tenant.chatMode) : null
		return { actor: { type: "system", ...(label !== null ? { label } : undefined) }, source: "system" }
	}
	// A person on a chat platform, holding that platform's identity and no Maple
	// user: the connector's agent is the actor, and who asked is metadata. The
	// label is set even when the actor row could not be resolved, so such an entry
	// still says which connector it came from.
	//
	// Unless they linked. A connector that can prove who clicked runs the change as the Maple user
	// behind that chat account, and the tenant then carries a real user id instead of the
	// placeholder — so the entry names the person, and the connector stays on it as metadata.
	if (origin?.kind === "connector" && tenant.userId === CONNECTOR_TENANT_USER_ID) {
		return {
			actor: {
				type: "agent",
				...Option.match(Option.fromUndefinedOr(tenant.actorId), {
					onNone: () => undefined,
					onSome: (actorId) => ({ actorId }),
				}),
				label: chatConnectorAgentName(origin.connectorId),
			},
			source: "chat_platform",
		}
	}
	if (tenant.actorId !== undefined) {
		return {
			actor: {
				type: "agent",
				actorId: tenant.actorId,
				userId: tenant.userId,
				...Option.match(Option.fromUndefinedOr(tenant.mcpClientName), {
					onNone: () => undefined,
					onSome: (mcpClientName) => ({ label: mcpClientName }),
				}),
			},
			source: info?.source ?? "mcp",
		}
	}
	return {
		actor: {
			type: info?.type ?? "user",
			userId: tenant.userId,
			...Option.match(Option.fromUndefinedOr(info?.apiKeyId), {
				onNone: () => undefined,
				onSome: (apiKeyId) => ({ apiKeyId }),
			}),
			...Option.match(Option.fromUndefinedOr(info?.label), {
				onNone: () => undefined,
				onSome: (label) => ({ label }),
			}),
		},
		source: info?.source ?? "dashboard",
	}
}
