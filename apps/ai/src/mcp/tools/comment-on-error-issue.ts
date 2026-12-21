import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { Effect, Schema, String as Str, Option } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { resolveActorId } from "../lib/resolve-actor"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { issueIdParam, issueNotFound, persistenceFailed } from "./error-issue-shared"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"

export function registerCommentOnErrorIssueTool(server: McpToolRegistrar) {
	server.define({
		name: "comment_on_error_issue",
		title: "Comment on Error Issue",
		description:
			"Add a comment to an issue's timeline. Use `kind=agent_note` for automated reasoning steps: they stay in the audit log but the UI styles them apart from human comments. Commenting renews your lease if you hold one.",
		parameters: Schema.Struct({
			issue_id: issueIdParam(),
			body: P.text("Comment text, markdown"),
			kind: P.optionalOneOf(
				["comment", "agent_note"],
				"`comment` for something a person should read, `agent_note` for an automated reasoning step",
			),
			visibility: P.optionalOneOf(
				["internal", "public"],
				"Who can see the comment; `internal` keeps it to the org's own members",
			),
		}),
		hints: { readOnly: false, destructive: false, idempotent: false },
		permission: "error_issues:triage",
		phrases: ["Commenting on an issue"],
		handler: Effect.fn("McpTool.commentOnErrorIssue")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			if (Str.trim(params.body).length === 0) {
				return yield* new McpInvalidInputError({
					message: "Comment body must not be empty.",
					parameter: "body",
				})
			}
			const kind = params.kind ?? "comment"

			const actorId = yield* resolveActorId(tenant)
			const workflow = yield* ErrorIssueWorkflowService
			const event = yield* workflow
				.commentOnIssue(tenant.orgId, actorId, params.issue_id, params.body, {
					kind,
					...Option.match(Option.fromUndefinedOr(params.visibility), {
						onNone: () => undefined,
						onSome: (visibility) => ({ visibility }),
					}),
				})
				.pipe(
					Effect.catchTags({
						"@maple/http/errors/ErrorIssueNotFoundError": issueNotFound,
						"@maple/http/errors/ErrorPersistenceError":
							persistenceFailed("comment_on_error_issue"),
					}),
				)

			return {
				eventId: event.id,
				issueId: event.issueId,
				type: kind,
				actorId: event.actor?.id ?? null,
				actor: event.actor?.agentName ?? event.actor?.userId ?? actorId,
			}
		}),
		render: (output) => ({
			title: "Comment added",
			blocks: [
				doc.fields([
					["Issue", output.issueId],
					["Kind", output.type],
					["Actor", output.actor],
				]),
			],
		}),
	})
}
