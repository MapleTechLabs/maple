import type { McpToolRegistrar } from "./types"
import { Effect, Schema, Array as Arr, Option } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { resolveActorId } from "../lib/resolve-actor"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"
import {
	TO_STATE_ALIASES,
	issueIdParam,
	issueNotFound,
	persistenceFailed,
	toStateParam,
	transitionRefused,
	validationFailed,
} from "./error-issue-shared"
import { ErrorsService } from "@maple/backend-errors/ErrorsService"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"
import { parseWarehouseDateTime } from "@maple/query-engine"
import {
	ErrorValidationError,
	WORKFLOW_TRANSITIONS,
	type ActorId,
	type ErrorIssueId,
	type OrgId,
	type WorkflowState,
} from "@maple/domain/http"

/**
 * One move, plus the state it started from: the service returns only the result, and a
 * caller (and the chat's approval summary) needs both ends.
 */
export const transitionIssueFrom = Effect.fn("McpTool.transitionIssueFrom")(function* (
	orgId: OrgId,
	actorId: ActorId,
	issueId: ErrorIssueId,
	toState: WorkflowState,
	opts: MoveOptions,
) {
	// Checked before any write: a claim step would otherwise move the issue and then fail here.
	if (opts.snoozeUntil !== undefined && !Number.isFinite(parseWarehouseDateTime(opts.snoozeUntil))) {
		return yield* new ErrorValidationError({
			message: "Invalid snoozeUntil timestamp",
			details: [opts.snoozeUntil],
		})
	}
	const workflow = yield* ErrorIssueWorkflowService
	const before = yield* workflow.requireIssue(orgId, issueId)
	const errors = yield* ErrorsService
	const moved = yield* moveThroughClaim(before.workflowState, toState, (to, moveOpts) =>
		errors.transitionIssue(orgId, actorId, issueId, to, moveOpts),
	)(opts)
	return { ...moved, fromState: before.workflowState }
})

type MoveOptions = {
	readonly note?: string
	readonly snoozeUntil?: string
	readonly expectedState?: WorkflowState
}

/**
 * The move to `to`, stepping through the claim first when {@link claimStep} says so. The
 * claim is a real move of its own (it takes the lease); the caller's note goes on the last one.
 */
export const moveThroughClaim =
	<A, E, R>(
		from: WorkflowState,
		to: WorkflowState,
		move: (to: WorkflowState, opts: MoveOptions) => Effect.Effect<A, E, R>,
	) =>
	(opts: MoveOptions) =>
		Effect.gen(function* () {
			const via = claimStep(from, to)
			if (via !== undefined) yield* move(via, { expectedState: from })
			// After a claim, the final move must still find the issue where the claim left it.
			const issue = yield* move(to, via === undefined ? opts : { ...opts, expectedState: via })
			return {
				issue,
				...Option.match(Option.fromUndefinedOr(via), {
					onNone: () => undefined,
					onSome: (via) => ({ via }),
				}),
			}
		})

/**
 * `in_review` is only reachable through `in_progress` (the claim), and agents asked for it
 * straight from `triage` or `todo`. Such a move steps through the claim instead of failing.
 */
export const claimStep = (from: WorkflowState, to: WorkflowState): "in_progress" | undefined =>
	from !== to &&
	to === "in_review" &&
	!WORKFLOW_TRANSITIONS[from].includes(to) &&
	WORKFLOW_TRANSITIONS[from].includes("in_progress") &&
	WORKFLOW_TRANSITIONS.in_progress.includes(to)
		? "in_progress"
		: undefined

export function registerTransitionErrorIssueTool(server: McpToolRegistrar) {
	server.define({
		name: "transition_error_issue",
		title: "Transition Error Issue",
		description: Arr.join(
			[
				"Move an error issue to another workflow state; for several at once use transition_error_issues.",
				"Moving to `in_progress` claims the issue; moving to a closed state ends your lease. `cancelled` is final.",
				"`regressed` (fixed error fired again) and `verifying` (linked PR merged, check running) are set by Maple and cannot be requested.",
				"Once a PR is linked, do not move the issue to `done`: the merge opens a verification window that closes it when the error stops.",
				"`in_review` from `triage` or `todo` claims the issue first (`in_progress`), and both moves are recorded.",
				"A refused move names the states allowed from the current one.",
			],
			" ",
		),
		aliases: TO_STATE_ALIASES,
		parameters: Schema.Struct({
			issue_id: issueIdParam(),
			to_state: toStateParam(),
			note: P.optionalText(
				"Reasoning or context, shown on the issue timeline with the move; no separate comment_on_error_issue call is needed",
			),
			snooze_until: P.optionalTimestamp(
				"For a `wontfix` move, or to change the snooze of an issue already in `wontfix`: time after which new occurrences reopen the issue as `triage`",
			),
		}),
		hints: { readOnly: false, destructive: false, idempotent: true },
		permission: "error_issues:triage",
		phrases: ["Updating an issue's status"],
		handler: Effect.fn("McpTool.transitionErrorIssue")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const actorId = yield* resolveActorId(tenant)
			const { issue, fromState, via } = yield* transitionIssueFrom(
				tenant.orgId,
				actorId,
				params.issue_id,
				params.to_state,
				{
					...Option.match(Option.fromUndefinedOr(params.note), {
						onNone: () => undefined,
						onSome: (note) => ({ note }),
					}),
					...Option.match(Option.fromUndefinedOr(params.snooze_until), {
						onNone: () => undefined,
						onSome: (snooze_until) => ({ snoozeUntil: snooze_until }),
					}),
				},
			).pipe(
				Effect.catchTags({
					"@maple/http/errors/ErrorIssueNotFoundError": issueNotFound,
					"@maple/http/errors/ErrorIssueTransitionError": transitionRefused("to_state"),
					"@maple/http/errors/ErrorValidationError": validationFailed("snooze_until"),
					"@maple/http/errors/ErrorPersistenceError": persistenceFailed("transition_error_issue"),
				}),
			)

			return {
				id: issue.id,
				workflowState: issue.workflowState,
				fromState,
				toState: issue.workflowState,
				...Option.match(Option.fromUndefinedOr(via), {
					onNone: () => undefined,
					onSome: (via) => ({ via }),
				}),
				assignedActorId: issue.assignedActor?.id ?? null,
				leaseHolderActorId: issue.leaseHolder?.id ?? null,
				snoozeUntil: issue.snoozeUntil,
				serviceName: issue.serviceName,
				exceptionType: issue.exceptionType,
				...Option.match(Option.fromUndefinedOr(params.note), {
					onNone: () => undefined,
					onSome: (note) => ({ note }),
				}),
			}
		}),
		render: (output) => ({
			title: "Error issue transitioned",
			blocks: [
				doc.fields([
					["ID", output.id],
					[
						"State",
						Arr.join(
							[
								output.fromState,
								...(output.via === undefined ? [] : [output.via]),
								output.workflowState,
							],
							" -> ",
						),
					],
					["Service", output.serviceName],
					["Exception", output.exceptionType],
					["Snoozed until", output.snoozeUntil ?? undefined],
					["Note", output.note],
				]),
			],
		}),
	})
}
