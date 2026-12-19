/**
 * The agent registry's invariants: a mode with no agent is a runtime `undefined` in the middle of
 * a turn, which is cheap to assert here and expensive to debug live.
 */
import {
	type ChatConnectorOrigin,
	type ChatTurnOrigin,
	ChatConnectorId,
	ChatConversationKey,
	ChatMode,
	connectorSessionId,
	makeChatSessionId,
} from "@maple/domain/chat-session"
import { evaluatePermission } from "@maple/domain/permission"
import * as Policy from "@maple/domain/policy"
import { ExternalUserId, OrgId, RoleName, UserId } from "@maple/primitives"
import { Effect, Schema, Array as Arr } from "effect"
import { assert, describe, it } from "vitest"
import type { McpToolExecutorApi } from "../mcp/dispatcher"
import { noRepositoryWarmup } from "../../test/chat/tool-executor"
import { mapleToolCatalogFor } from "../mcp/tools/registry"
import { DASHBOARD_AUTHORING_TOOLS } from "./approval-permission"
import { MUTATING_TOOL_NAMES } from "./permissions"
import type { TenantContext } from "@maple/domain/http"
import type { McpToolSurface } from "@maple/domain/mcp-manifest"
import { AGENTS, agentForSession } from "./agents"
import { profileForTenant, profileForTurn, toolSurfaceForApproval } from "./profiles"

import { buildChatToolkit } from "./maple-toolkit"

/** A connector id, not a real one: the engine never learns which chat platform it answers in. */
const CONNECTOR = Schema.decodeSync(ChatConnectorId)("testchat")
const CONVERSATION = Schema.decodeSync(ChatConversationKey)("c1")

/** Someone the host could not resolve to a Maple user: a connector with no account linking. */
const ANONYMOUS_ORIGIN: ChatConnectorOrigin = {
	kind: "connector",
	connectorId: CONNECTOR,
	workspaceId: "w1",
	externalUserId: Schema.decodeSync(ExternalUserId)("u-1"),
	displayName: "Ada",
}

/** The same asker on a connector that links accounts, resolved to their Maple user. */
const CONNECTOR_ORIGIN: ChatTurnOrigin = {
	...ANONYMOUS_ORIGIN,
	actingUserId: Schema.decodeSync(UserId)("user_ada"),
}

describe("AGENTS", () => {
	it("names an agent for every wire mode", () => {
		// `AGENTS` is keyed by `ChatMode`, so the compiler covers the keys; this pins that the record's
		// key IS the agent's name, which `agentForSession` relies on.
		for (const mode of ChatMode.literals) {
			assert.equal(AGENTS[mode].name, mode)
		}
	})
})

describe("agentForSession", () => {
	it("maps a session id to its mode's agent", () => {
		assert.equal(agentForSession(makeChatSessionId("org_1", "tab")).name, "default")
		assert.equal(agentForSession(makeChatSessionId("org_1", "pr-123")).name, "pr-review")
		assert.equal(agentForSession(makeChatSessionId("org_1", "inv-abc")).name, "investigate")
		// A connector thread is an ordinary chat conversation; its ORIGIN is what differs.
		assert.equal(
			agentForSession(connectorSessionId(Schema.decodeSync(OrgId)("org_1"), CONNECTOR, CONVERSATION))
				.name,
			"default",
		)
	})
})

/**
 * What a turn's origin decides, through the toolkit a run actually builds. A connector proposes
 * mutations exactly as the app does, but runs on a surface that is not internal — so the
 * agents-only tools never enter its catalog. Both directions, so neither can pass vacuously.
 */
describe("profileForTurn", () => {
	const orgId = Schema.decodeSync(OrgId)("org_test")
	const connectorSession = connectorSessionId(orgId, CONNECTOR, CONVERSATION)
	const appSession = makeChatSessionId(orgId, "tab")
	const tenant: TenantContext = {
		orgId,
		userId: Schema.decodeSync(UserId)("user_1"),
		roles: [],
		permissions: Policy.grantsOf([]),
		authMode: "self_hosted",
	}
	const executor: McpToolExecutorApi = {
		...noRepositoryWarmup,
		execute: (_tenant, name) => Effect.succeed({ content: [{ type: "text" as const, text: name }] }),
	}
	/** Exactly what `runChatTurn` builds, through the same policy. */
	const toolsFor = (sessionId: string, origin: ChatTurnOrigin) => {
		const profile = profileForTurn(agentForSession(sessionId), origin)
		return {
			profile,
			tools: buildChatToolkit(executor, tenant, profile.ruleset, profile.toolSurface, "record").toolkit
				.tools,
		}
	}

	it("keeps live capture tools out of connector chats", () => {
		const { tools } = toolsFor(connectorSession, CONNECTOR_ORIGIN)
		for (const name of ["create_probe", "investigate_probe", "assess_probe"])
			assert.notProperty(tools, name)
	})

	const appProfileFor = (permissions: Policy.Grants) =>
		profileForTenant(profileForTurn(agentForSession(appSession), { kind: "app" }), { permissions })

	it("proposes dashboard changes to an analyst and offers no other tool that changes data", () => {
		{
			const profile = appProfileFor(Policy.grantsOf(["org:analyst"]))
			const { tools } = buildChatToolkit(
				executor,
				tenant,
				profile.ruleset,
				profile.toolSurface,
				"record",
			).toolkit
			assert.property(tools, "search_traces")
			for (const name of MUTATING_TOOL_NAMES) {
				if (DASHBOARD_AUTHORING_TOOLS.has(name)) {
					assert.equal(evaluatePermission(profile.ruleset, name), "ask", name)
				} else {
					assert.notProperty(tools, name, `${name} was offered to an analyst`)
				}
			}
			assert.property(tools, "create_dashboard")
			// A member's turn proposes the changes a member may make, and not one needing more.
			const member = appProfileFor(Policy.grantsOf(["org:member"]))
			assert.equal(evaluatePermission(member.ruleset, "create_dashboard"), "ask")
			assert.equal(evaluatePermission(member.ruleset, "propose_fix"), "ask")
			assert.equal(evaluatePermission(member.ruleset, "manage_alert_destination"), "deny")
			// Live probes require a separate grant. An admin can approve all changes.
			const engineer = appProfileFor(Policy.grantsOf(["org:engineer"]))
			const admin = appProfileFor(Policy.grantsOf(["org:admin"]))
			for (const name of MUTATING_TOOL_NAMES) {
				assert.equal(evaluatePermission(admin.ruleset, name), "ask", name)
				assert.equal(
					evaluatePermission(engineer.ruleset, name),
					name === "create_probe" || name === "investigate_probe" || name === "stop_probe"
						? "deny"
						: "ask",
					name,
				)
			}
		}
		{
			// offers a custom role that only reads telemetry the read tools and no change at all
			const profile = appProfileFor(["telemetry:read", "ai:ask"])
			assert.equal(evaluatePermission(profile.ruleset, "search_traces"), "allow")
			for (const name of MUTATING_TOOL_NAMES) {
				assert.equal(evaluatePermission(profile.ruleset, name), "deny", name)
			}
			// Reads it does not hold are not offered either: raw SQL and the Security Center.
			assert.equal(evaluatePermission(profile.ruleset, "run_sql"), "deny")
			assert.equal(evaluatePermission(profile.ruleset, "list_security_findings"), "deny")
		}
		{
			// proposes no dashboard change to a custom role that acts through Maple AI but may not edit dashboards
			const profile = appProfileFor(
				Arr.filter(Policy.grantsOf(["org:admin"]), (permission) => permission !== "dashboards:edit"),
			)
			for (const name of MUTATING_TOOL_NAMES) {
				assert.equal(
					evaluatePermission(profile.ruleset, name),
					DASHBOARD_AUTHORING_TOOLS.has(name) ? "deny" : "ask",
					name,
				)
			}
		}
		{
			// offers query_data_source only to a turn whose query the service would run
			const offered = (caller: Pick<TenantContext, "roles" | "turnOrigin" | "turnStarter">) => {
				const origin = caller.turnOrigin ?? { kind: "app" }
				const session = origin.kind === "connector" ? connectorSession : appSession
				const profile = profileForTenant(profileForTurn(agentForSession(session), origin), {
					...caller,
					permissions: Policy.grantsOf(caller.roles),
				})
				return evaluatePermission(profile.ruleset, "query_data_source") !== "deny"
			}
			const roles = (name: string) => [Schema.decodeSync(RoleName)(name)]
			const autonomous = { kind: "autonomous" } as const
			assert.deepStrictEqual(
				{
					analyst: offered({ roles: roles("org:analyst") }),
					member: offered({ roles: roles("org:member") }),
					engineer: offered({ roles: roles("org:engineer") }),
					unlinkedConnector: offered({ roles: [], turnOrigin: CONNECTOR_ORIGIN }),
					producerPass: offered({
						roles: [],
						turnOrigin: autonomous,
						turnStarter: { kind: "producer" },
					}),
					memberStartedPass: offered({
						roles: [],
						turnOrigin: autonomous,
						turnStarter: { kind: "person", roles: roles("org:member") },
					}),
					engineerStartedPass: offered({
						roles: [],
						turnOrigin: autonomous,
						turnStarter: { kind: "person", roles: roles("org:engineer") },
					}),
					passNobodyStarted: offered({ roles: [], turnOrigin: autonomous }),
				},
				{
					analyst: false,
					member: false,
					engineer: true,
					unlinkedConnector: false,
					producerPass: true,
					memberStartedPass: false,
					engineerStartedPass: true,
					passNobodyStarted: false,
				},
			)
		}
		{
			// applies an approved change on a surface that admits it only for a named approver
			const agent = agentForSession(connectorSession)
			const admitsChanges = (surface: McpToolSurface) =>
				Arr.some(mapleToolCatalogFor(surface), (tool) => MUTATING_TOOL_NAMES.has(tool.name))
			const approver = ANONYMOUS_ORIGIN

			assert.isTrue(
				admitsChanges(toolSurfaceForApproval(agent, { approver, actingUserId: "user_ada" })),
				"a linked approver's change was not admitted",
			)
			assert.isTrue(
				admitsChanges(
					toolSurfaceForApproval(agentForSession(appSession), { approver: { kind: "app" } }),
				),
			)
			// Whatever let it through this far, the registry holds nothing for it to run.
			assert.isFalse(admitsChanges(toolSurfaceForApproval(agent, { approver })))
		}
	})

	it("denies the autonomous pass its mutations while leaving it the internal tools", () => {
		// Unchanged: the pass has no reader, so a gated tool is a wasted call.
		const { profile, tools } = toolsFor(makeChatSessionId(orgId, "inv-abc"), { kind: "autonomous" })
		assert.equal(profile.surface, "chat")
		assert.property(tools, "sandbox_exec")
		for (const name of MUTATING_TOOL_NAMES) assert.notProperty(tools, name)
	})
})
