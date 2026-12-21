import type { McpToolRegistrar } from "./types"
import { Effect, Schema, Option } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { resolveActorId } from "../lib/resolve-actor"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import {
	TO_STATE_ALIASES,
	issueIdParam,
	issueNotFound,
	leaseConflict,
	optionalToStateParam,
	persistenceFailed,
	transitionRefused,
} from "./error-issue-shared"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"

export function registerReleaseErrorIssueTool(server: McpToolRegistrar) {
	server.define({
		name: "release_error_issue",
		title: "Release Error Issue",
		description:
			"Give up the lease you hold on an error issue, optionally moving it to another workflow state. Without `to_state`, an `in_progress` issue goes back to `todo` and any other state is kept. Fails if another agent holds the lease.",
		aliases: { transition_to: "to_state", ...TO_STATE_ALIASES },
		parameters: Schema.Struct({
			issue_id: issueIdParam(),
			to_state: optionalToStateParam(
				"State to leave the issue in",
				"Default: `todo` if the issue is `in_progress`, otherwise unchanged",
			),
			note: P.optionalText("Reasoning or context, stored on the release event"),
		}),
		hints: { readOnly: false, destructive: false, idempotent: false },
		permission: "error_issues:triage",
		phrases: ["Releasing an issue"],
		handler: Effect.fn("McpTool.releaseErrorIssue")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const actorId = yield* resolveActorId(tenant)
			const workflow = yield* ErrorIssueWorkflowService
			const issue = yield* workflow
				.releaseIssue(tenant.orgId, actorId, params.issue_id, {
					...Option.match(Option.fromUndefinedOr(params.to_state), {
						onNone: () => undefined,
						onSome: (to_state) => ({ transitionTo: to_state }),
					}),
					...Option.match(Option.fromUndefinedOr(params.note), {
						onNone: () => undefined,
						onSome: (note) => ({ note }),
					}),
				})
				.pipe(
					Effect.catchTags({
						"@maple/http/errors/ErrorIssueNotFoundError": issueNotFound,
						"@maple/http/errors/ErrorIssueLeaseConflictError": leaseConflict,
						"@maple/http/errors/ErrorIssueTransitionError": transitionRefused("to_state"),
						"@maple/http/errors/ErrorPersistenceError": persistenceFailed("release_error_issue"),
					}),
				)

			return { id: issue.id, workflowState: issue.workflowState, previousLeaseHolderActorId: actorId }
		}),
		render: (output) => ({
			title: "Error issue released",
			blocks: [
				doc.fields([
					["ID", output.id],
					["State", output.workflowState],
				]),
			],
		}),
	})
}
