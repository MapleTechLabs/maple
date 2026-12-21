import { describe, expect, it } from "vitest"
import {
	auditActionLabel,
	auditActions,
	auditMetadataValueLabel,
	AuditResources,
	auditResourceLabel,
	auditToolCallerLabel,
	isAuditAccessAction,
} from "./audit-actions"
import { internalAgentLabel } from "./system-agents"
import { Record as Rec, String as Str, Option } from "effect"

it("audit action labels", () => {
	// labels every action in the catalog with a readable sentence, not the raw action
	const actions = auditActions()
	expect.soft(actions.length).toBeGreaterThan(0)
	for (const action of actions) {
		const label = auditActionLabel(action)
		expect.soft(label, action).not.toBeNull()
		expect.soft(label, action).not.toContain("_")
		expect.soft(label, action).not.toContain(".")
		const first = label?.[0]
		expect
			.soft(first, action)
			.toBe(Option.getOrUndefined(Option.map(Option.fromUndefinedOr(first), Str.toUpperCase)))
	}

	// labels every resource type in the catalog
	for (const type of Rec.keys(AuditResources)) {
		expect.soft(auditResourceLabel(type), type).not.toBeNull()
	}

	// returns null for an action or resource this build does not declare
	expect.soft(auditActionLabel("dashboard.exploded")).toBeNull()
	expect.soft(auditActionLabel("toString")).toBeNull()
	expect.soft(auditResourceLabel("spaceship")).toBeNull()
})

describe("access actions", () => {
	it("counts reading a key as access and replacing it as a change", () => {
		expect(isAuditAccessAction("aws_connection.events_key_read")).toBe(true)
		expect(isAuditAccessAction("aws_connection.stream_key_read")).toBe(true)
		expect(isAuditAccessAction("gcp_connector.push_secret_read")).toBe(true)
		expect(isAuditAccessAction("planetscale_integration.webhook_secret_read")).toBe(true)
		expect(isAuditAccessAction("ingest_key.private_read")).toBe(true)
		expect(isAuditAccessAction("audit_log.read")).toBe(true)
		expect(isAuditAccessAction("ingest_key.rolled")).toBe(false)
		expect(isAuditAccessAction("alert_incident.acknowledged")).toBe(false)
		expect(isAuditAccessAction("recommendation.dismissed")).toBe(false)
		expect(isAuditAccessAction("aws_connection.events_key_rotated")).toBe(false)
		expect(isAuditAccessAction("aws_connection.updated")).toBe(false)
	})
})

it("names for Maple's own agents and codes", () => {
	// says which Maple agent called a tool, and keeps MCP for a customer's own client
	expect.soft(auditToolCallerLabel("chat", "pr-review")).toBe("Maple code review")
	expect.soft(auditToolCallerLabel("chat", "investigate")).toBe("Maple investigation")
	expect.soft(auditToolCallerLabel("chat", null)).toBe("Maple agent")
	expect.soft(auditToolCallerLabel("chat", "toString")).toBe("Maple agent")
	expect.soft(auditToolCallerLabel("bot", null)).toBe("Maple bot")
	expect.soft(auditToolCallerLabel("bot_anonymous", null)).toBe("Maple bot")
	expect.soft(auditToolCallerLabel("mcp", null)).toBe("MCP tool")

	// puts internal metadata codes in words and leaves everything else as recorded
	expect.soft(auditMetadataValueLabel("surface", "chat")).toBe("Maple agent")
	expect.soft(auditMetadataValueLabel("surface", "bot_anonymous")).toBe("Maple bot")
	expect.soft(auditMetadataValueLabel("agent", "pr-review")).toBe("Maple code review")
	expect.soft(auditMetadataValueLabel("context", "mcp.run_sql")).toBe("run_sql tool")
	expect.soft(auditMetadataValueLabel("context", "somethingNew")).toBeNull()
	expect.soft(auditMetadataValueLabel("tool", "chat")).toBeNull()

	// names a chat connector's agent after its platform
	expect.soft(internalAgentLabel("chat-connector-slack")).toBe("Maple bot in Slack")
	expect.soft(internalAgentLabel("maple-triage-agent")).toBe("Maple Triage")
	expect.soft(internalAgentLabel("chat-connector-")).toBeNull()
	expect.soft(internalAgentLabel("my-agent")).toBeNull()
})
