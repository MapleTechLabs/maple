import type { McpToolRegistrar } from "./types"
import { Effect, Option, Record as Rec, Schema, Array as Arr, String as Str } from "effect"
import { CurrentMcpTenant } from "../tenant"
import * as P from "../lib/params"
import { untrustedText } from "../lib/format"
import { doc } from "../lib/tool-doc"
import { actorLabel, issueIdParam, issueNotFound, persistenceFailed } from "./error-issue-shared"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"

const MAX_EVENTS = 500

/** Event payloads are stored as jsonb, so this only fails for a row that was never JSON. */
const decodePayload = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/** What an event says: a comment's or note's text as it is, any other stored value beside its name. */
const eventDetail = (payload: Readonly<Record<string, Schema.Json>>): string => {
	const parts = Arr.flatMap(Rec.toEntries(payload), ([key, value]) =>
		value === null || typeof value === "object"
			? []
			: [key === "body" || key === "note" ? String(value) : `${key}: ${value}`],
	)
	return parts.length === 0 ? "" : untrustedText(Arr.join(parts, "; "), 400)
}

export function registerListErrorIssueEventsTool(server: McpToolRegistrar) {
	server.define({
		name: "list_error_issue_events",
		title: "List Error Issue Events",
		description:
			"List the audit-log events for an issue (state transitions, claims, comments, agent notes, fix proposals) in reverse-chronological order.",
		parameters: Schema.Struct({
			issue_id: issueIdParam(),
			limit: P.limit({ default: 100, max: MAX_EVENTS, noun: "events" }),
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Reading issue history"],
		handler: Effect.fn("McpTool.listErrorIssueEvents")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const workflow = yield* ErrorIssueWorkflowService
			const response = yield* workflow
				.listIssueEvents(tenant.orgId, params.issue_id, { limit: params.limit })
				.pipe(
					Effect.catchTags({
						"@maple/http/errors/ErrorIssueNotFoundError": issueNotFound,
						"@maple/http/errors/ErrorPersistenceError":
							persistenceFailed("list_error_issue_events"),
					}),
				)

			return {
				issueId: params.issue_id,
				limit: params.limit,
				total: response.events.length,
				events: Arr.map(response.events, (e) => ({
					id: e.id,
					type: e.type,
					fromState: e.fromState,
					toState: e.toState,
					actorId: e.actor?.id ?? null,
					createdAt: e.createdAt,
					payload: Option.getOrElse(decodePayload(e.payload), () => ({})),
					actor: actorLabel(e.actor),
				})),
			}
		}),
		render: (output) => ({
			title: "Issue events",
			scope: [["Issue", output.issueId]],
			...(output.total === 0
				? { empty: { message: "No events recorded for this issue." } }
				: undefined),
			blocks:
				output.total === 0
					? []
					: [
							doc.text(`Total: ${output.total}`),
							doc.table(
								["Time", "Type", "From", "To", "Actor", "Detail"],
								Arr.map(output.events, (e) => [
									Str.slice(0, 19)(e.createdAt),
									e.type,
									e.fromState ?? "—",
									e.toState ?? "—",
									e.actor,
									eventDetail(e.payload),
								]),
							),
						],
			// Newest first: a full page means older events were left out.
			...(output.total >= output.limit
				? {
						truncation: {
							shown: output.total,
							noun: "most recent events",
							...(output.limit < MAX_EVENTS
								? {
										next: doc.next(
											"list_error_issue_events",
											{ issue_id: output.issueId, limit: MAX_EVENTS },
											"older events",
										),
									}
								: undefined),
						},
					}
				: undefined),
		}),
	})
}
