import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { resolveActorId } from "../lib/resolve-actor"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import {
	issueIdParam,
	issueNotFound,
	leaseConflict,
	persistenceFailed,
	transitionRefused,
} from "./error-issue-shared"
import { MAX_BATCH_ISSUES, decodeIssueIds, runIssueBatch } from "./error-issue-batch"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"

export function registerProposeFixTool(server: McpToolRegistrar) {
	server.define({
		name: "propose_fix",
		title: "Propose Fix",
		description: Arr.join(
			[
				"Record a proposed fix for an error issue and move it to `in_review`.",
				"Claims the issue and walks it there from wherever it is, so no claim_error_issue or transition_error_issue call is needed first; it fails if another agent holds the issue.",
				"Pass `pr_url` when you have just opened the PR: it is linked, and once it merges Maple verifies the fix against traffic and closes the issue itself. Use link_pull_request for a PR that already exists and needs no new proposal.",
				"Do not move the issue to `done` by hand.",
				"When one fix covers several issues, pass the others in `also_issue_ids`: each is claimed, linked and moved the same way, with per-issue results.",
			],
			" ",
		),
		parameters: Schema.Struct({
			issue_id: issueIdParam(),
			patch_summary: P.text("What the fix changes and why, in a few sentences"),
			pr_url: P.optionalText(
				"The GitHub pull request URL for the fix, e.g. https://github.com/owner/repo/pull/123. Anything else is rejected",
			),
			also_issue_ids: P.optionalList(
				`Other error issue IDs the same fix and PR resolve, at most ${MAX_BATCH_ISSUES}. A refusal on one of them does not undo the others`,
			),
			artifacts_json: P.optionalJson(
				Schema.Array(Schema.String),
				"JSON array of URLs backing the proposal (logs, traces, analysis docs)",
			),
		}),
		aliases: { summary: "patch_summary" },
		hints: { readOnly: false, destructive: false, idempotent: false, openWorld: true },
		permission: "error_issues:triage",
		phrases: ["Drafting a fix"],
		handler: Effect.fn("McpTool.proposeFix")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			if (Str.trim(params.patch_summary).length === 0) {
				return yield* new McpInvalidInputError({
					message: "patch_summary must not be empty.",
					parameter: "patch_summary",
				})
			}

			const others = Arr.filter(params.also_issue_ids ?? [], (id) => Str.trim(id) !== params.issue_id)
			const alsoEntries =
				others.length === 0 ? undefined : yield* decodeIssueIds(others, "also_issue_ids")
			const actorId = yield* resolveActorId(tenant)
			const errors = yield* ErrorsService
			const request = {
				patchSummary: params.patch_summary,
				...Option.match(Option.fromUndefinedOr(params.pr_url), {
					onNone: () => undefined,
					onSome: (pr_url) => ({ prUrl: pr_url }),
				}),
				artifacts: params.artifacts_json ?? [],
			}
			const issue = yield* errors.proposeFix(tenant.orgId, actorId, params.issue_id, request).pipe(
				Effect.catchTags({
					"@maple/http/errors/ErrorIssueNotFoundError": issueNotFound,
					"@maple/http/errors/ErrorIssueLeaseConflictError": leaseConflict,
					"@maple/http/errors/ErrorIssueTransitionError": transitionRefused("issue_id"),
					"@maple/http/errors/ErrorIssuePullRequestInvalidError": (error) =>
						Effect.fail(
							new McpInvalidInputError({ message: error.message, parameter: "pr_url" }),
						),
					"@maple/http/errors/ErrorPersistenceError": persistenceFailed("propose_fix"),
				}),
			)

			// After the primary succeeds, so a bad pr_url or a held issue fails before any of these.
			const also =
				alsoEntries === undefined
					? undefined
					: yield* runIssueBatch(alsoEntries, (id) =>
							errors
								.proposeFix(tenant.orgId, actorId, id, request)
								.pipe(Effect.map((other) => ({ workflowState: other.workflowState }))),
						)
			return {
				issueId: issue.id,
				workflowState: issue.workflowState,
				prUrl: params.pr_url ?? null,
				...Option.match(Option.fromUndefinedOr(also), {
					onNone: () => undefined,
					onSome: (also) => ({ also }),
				}),
			}
		}),
		// Say what happens next: "State: in_review" does not convey that nobody should touch
		// the issue again until the PR merges.
		render: (output) => ({
			title: "Fix proposed",
			blocks: [
				doc.fields([
					["Issue", output.issueId],
					["State", output.workflowState],
					["Held by", "you, until you release it or the issue closes"],
					["PR", output.prUrl ?? undefined],
				]),
				...(output.also === undefined
					? []
					: [
							doc.table(
								["Also", "Result"],
								Arr.map(output.also, (result) =>
									result.ok
										? [result.id, result.workflowState ?? "ok"]
										: [result.id, `failed: ${result.error ?? ""}`],
								),
							),
						]),
				doc.text(
					output.prUrl === null
						? "No PR attached, so nothing will verify this fix. Call link_pull_request when you open one."
						: "When that PR merges, Maple verifies the fix against real traffic and closes the issue if the error stopped. Don't transition it to 'done' yourself.",
				),
			],
		}),
	})
}
