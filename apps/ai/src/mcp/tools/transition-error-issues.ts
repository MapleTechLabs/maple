import type { McpToolRegistrar } from "./types"
import { Number as Num, Effect, Schema, Array as Arr, Option } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { resolveActorId } from "../lib/resolve-actor"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import { TO_STATE_ALIASES, toStateParam } from "./error-issue-shared"
import { MAX_BATCH_ISSUES, decodeIssueIds, runIssueBatch } from "./error-issue-batch"
import { transitionIssueFrom } from "./transition-error-issue"

export function registerTransitionErrorIssuesTool(server: McpToolRegistrar) {
	server.define({
		name: "transition_error_issues",
		title: "Transition Error Issues",
		description: `Batch form of transition_error_issue, same rules: up to ${MAX_BATCH_ISSUES} issues to one state, one note on each. Each issue is checked on its own; a refused move or bad id fails only that issue.`,
		aliases: TO_STATE_ALIASES,
		parameters: Schema.Struct({
			issue_ids: P.list(`Error issue IDs from list_error_issues, at most ${MAX_BATCH_ISSUES}`),
			to_state: toStateParam("Target state for every issue"),
			note: P.optionalText("Reasoning or context, stored on every issue's timeline with the move"),
			snooze_until: P.optionalTimestamp(
				"For a `wontfix` move: time after which new occurrences reopen each issue as `triage`",
			),
		}),
		hints: { readOnly: false, destructive: false, idempotent: true },
		permission: "error_issues:triage",
		phrases: ["Updating several issues' status"],
		handler: Effect.fn("McpTool.transitionErrorIssues")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const entries = yield* decodeIssueIds(params.issue_ids, "issue_ids")
			const actorId = yield* resolveActorId(tenant)
			const results = yield* runIssueBatch(entries, (id) =>
				transitionIssueFrom(tenant.orgId, actorId, id, params.to_state, {
					...Option.match(Option.fromUndefinedOr(params.note), {
						onNone: () => undefined,
						onSome: (note) => ({ note }),
					}),
					...Option.match(Option.fromUndefinedOr(params.snooze_until), {
						onNone: () => undefined,
						onSome: (snooze_until) => ({ snoozeUntil: snooze_until }),
					}),
				}).pipe(
					Effect.map(({ issue, fromState }) => ({
						fromState,
						workflowState: issue.workflowState,
					})),
				),
			)
			const succeeded = Arr.filter(results, (result) => result.ok).length
			return {
				toState: params.to_state,
				succeeded,
				failed: Num.subtract(results.length, succeeded),
				results,
				...Option.match(Option.fromUndefinedOr(params.note), {
					onNone: () => undefined,
					onSome: (note) => ({ note }),
				}),
			}
		}),
		render: (output) => {
			const failures = Arr.filter(output.results, (result) => !result.ok)
			return {
				title: "Error issues transitioned",
				blocks: [
					doc.fields([
						["Target", output.toState],
						["Moved", String(output.succeeded)],
						["Failed", String(output.failed)],
						["Note", output.note],
					]),
					...(failures.length === 0
						? []
						: [
								doc.table(
									["Issue", "Error"],
									Arr.map(failures, (result) => [result.id, result.error ?? ""]),
								),
							]),
				],
			}
		},
	})
}
