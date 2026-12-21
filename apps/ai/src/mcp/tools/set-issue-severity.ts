import type { McpToolRegistrar } from "./types"
import { Effect, Schema, Option } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { resolveActor } from "../lib/resolve-actor"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { issueIdParam, issueNotFound, persistenceFailed } from "./error-issue-shared"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"
import { IssueSeverity } from "@maple/domain/http"

export function registerSetIssueSeverityTool(server: McpToolRegistrar) {
	server.define({
		name: "set_issue_severity",
		title: "Set Issue Severity",
		description:
			"Set or clear the triage severity of an issue. Severity drives escalation routing. An agent identity writes with `ai` precedence and never overwrites a severity a human set by hand; the result says whether it applied. A human session writes a sticky manual override.",
		parameters: Schema.Struct({
			issue_id: issueIdParam(),
			severity: P.oneOf([...IssueSeverity.literals, "none"], "Target severity; `none` clears it"),
			note: P.optionalText("Reasoning or context, stored on the severity event"),
		}),
		hints: { readOnly: false, destructive: false, idempotent: true },
		permission: "error_issues:triage",
		phrases: ["Setting issue severity"],
		handler: Effect.fn("McpTool.setIssueSeverity")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const target = params.severity === "none" ? null : params.severity

			const { actorId, isAgent } = yield* resolveActor(tenant)
			// Agent identities (pinned via API key/header or derived from the MCP client name)
			// write with "ai" precedence so they never clobber a human's manual override.
			const source: "ai" | "manual" = isAgent ? "ai" : "manual"
			const workflow = yield* ErrorIssueWorkflowService
			const issue = yield* workflow
				.setSeverity(tenant.orgId, actorId, params.issue_id, target, {
					...Option.match(Option.fromUndefinedOr(params.note), {
						onNone: () => undefined,
						onSome: (note) => ({ note }),
					}),
					source,
				})
				.pipe(
					Effect.catchTags({
						"@maple/http/errors/ErrorIssueNotFoundError": issueNotFound,
						"@maple/http/errors/ErrorPersistenceError": persistenceFailed("set_issue_severity"),
					}),
				)

			return {
				id: issue.id,
				severity: issue.severity,
				severitySource: issue.severitySource,
				applied: issue.severity === target,
				workflowState: issue.workflowState,
				serviceName: issue.serviceName,
				...Option.match(Option.fromUndefinedOr(params.note), {
					onNone: () => undefined,
					onSome: (note) => ({ note }),
				}),
			}
		}),
		render: (output) => ({
			title: output.applied
				? "Issue severity updated"
				: "Severity not applied (manual override in place)",
			blocks: [
				doc.fields([
					["ID", output.id],
					[
						"Severity",
						`${output.severity ?? "unset"}${output.severitySource ? ` (${output.severitySource})` : ""}`,
					],
					["State", output.workflowState],
					["Service", output.serviceName],
					["Note", output.note],
				]),
			],
		}),
	})
}
