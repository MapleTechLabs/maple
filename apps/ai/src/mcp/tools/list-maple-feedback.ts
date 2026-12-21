import { DateTime, Effect, Schema, Option } from "effect"
import { AgentFeedbackImpact, AgentFeedbackKind, OrgId } from "@maple/domain/http"
import { AgentFeedbackPublicId } from "@maple/domain/http/v2"
import { parseWarehouseDateTime } from "@maple/query-engine"
import { AgentFeedbackService } from "@maple/backend-observability/feedback/AgentFeedbackService"
import { CurrentAuditActor } from "@maple/backend-core/auth/audit-actor"
import { McpAuthInvalidError, McpInvalidInputError, McpNotReadyError, type McpToolRegistrar } from "./types"
import { CurrentMcpTenant } from "../tenant"
import * as P from "../lib/params"
import { untrustedText } from "../lib/format"
import { doc } from "../lib/tool-doc"

const TOOL = "list_maple_feedback"
const encodePublicId = Schema.encodeSync(AgentFeedbackPublicId)
const decodeOrgId = Schema.decodeUnknownOption(OrgId)
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))

/**
 * The Maple team's triage view of `send_maple_feedback` and `POST /v2/agent_feedback`. Listed on
 * every surface like any public tool, but `AgentFeedbackService.triage` refuses all but admins of
 * `MAPLE_INTERNAL_ORG_ID`, and this handler refuses any caller but a person or API key on the
 * public `/mcp` transport: Maple's own agents and the bot never carry customer feedback text.
 */
export function registerListMapleFeedbackTool(server: McpToolRegistrar) {
	server.define({
		name: TOOL,
		title: "List Maple Feedback",
		description:
			"Maple team admins only: read the feedback agents sent about Maple (send_maple_feedback, POST /v2/agent_feedback) across every organization, newest first, with the full reason and details. Refused for any other organization.",
		parameters: Schema.Struct({
			kind: P.optionalOneOf(AgentFeedbackKind.literals, "Only this kind of feedback"),
			impact: P.optionalOneOf(AgentFeedbackImpact.literals, "Only this impact"),
			start_time: P.optionalWindowBound("Only feedback sent at or after this time"),
			related_to: P.optionalText(
				"Only feedback whose related tool, endpoint or page contains this text (case-insensitive)",
			),
			org_id: P.optionalText("Only feedback from this organization (`org_…`)"),
			limit: P.limit({ default: 50, max: 200, noun: "reports" }),
		}),
		aliases: { since: "start_time" },
		hints: { readOnly: true },
		// Summary, reason and details are free text from whoever sent the report.
		untrustedOutput: true,
		permission: "agent_feedback:triage",
		phrases: ["Reading agent feedback"],
		handler: Effect.fn("McpTool.listMapleFeedback")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const actor = yield* CurrentAuditActor
			if (actor === undefined || actor.type === "system") {
				return yield* new McpAuthInvalidError({
					message: `\`${TOOL}\` is for the Maple team over the MCP transport, not for Maple's own agents.`,
					reason: "insufficient_scope",
				})
			}
			const orgId =
				params.org_id === undefined
					? undefined
					: yield* Effect.fromOption(decodeOrgId(params.org_id)).pipe(
							Effect.mapError(
								() =>
									new McpInvalidInputError({
										message: "org_id must be an organization id such as `org_…`.",
										parameter: "org_id",
									}),
							),
						)
			const sinceMs = Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(params.start_time), parseWarehouseDateTime),
			)

			const service = yield* AgentFeedbackService
			const reports = yield* service
				.triage(tenant, {
					kind: params.kind,
					impact: params.impact,
					sinceMs,
					relatedTo: params.related_to,
					orgId,
					limit: params.limit,
				})
				.pipe(
					Effect.catchTags({
						"@maple/http/errors/AgentFeedbackTriageForbiddenError": (error) =>
							new McpAuthInvalidError({ message: error.message, reason: "insufficient_scope" }),
						"@maple/http/errors/AgentFeedbackPersistenceError": () =>
							new McpNotReadyError({
								message: "Feedback could not be read right now.",
								retryAfterSeconds: 5,
							}),
					}),
				)

			return {
				reports: reports.map((report) => ({
					id: encodePublicId(report.id),
					orgId: report.orgId,
					userId: report.userId,
					kind: report.kind,
					impact: report.impact,
					summary: report.summary,
					reason: report.reason,
					details: report.details,
					relatedTo: report.relatedTo,
					agentType: report.agent.type,
					agentName: report.agent.name,
					agentModel: report.agent.model,
					agentVersion: report.agent.version,
					source: report.source,
					createdAt: iso(report.createdAtMs),
				})),
				limit: params.limit,
				filters: {
					...Option.match(Option.fromUndefinedOr(params.kind), {
						onNone: () => undefined,
						onSome: (kind) => ({ kind }),
					}),
					...Option.match(Option.fromUndefinedOr(params.impact), {
						onNone: () => undefined,
						onSome: (impact) => ({ impact }),
					}),
					...Option.match(Option.fromUndefinedOr(sinceMs), {
						onNone: () => undefined,
						onSome: (sinceMs) => ({ startTime: iso(sinceMs) }),
					}),
					...Option.match(Option.fromUndefinedOr(params.related_to), {
						onNone: () => undefined,
						onSome: (related_to) => ({ relatedTo: related_to }),
					}),
					...Option.match(Option.fromUndefinedOr(orgId), {
						onNone: () => undefined,
						onSome: (orgId) => ({ orgId }),
					}),
				},
			}
		}),
		render: (output) => ({
			title: `Maple feedback: ${output.reports.length} report${output.reports.length === 1 ? "" : "s"}`,
			...(output.reports.length === 0
				? { empty: { message: "No feedback matches these filters." }, blocks: [] }
				: {
						blocks: [
							doc.table(
								["Sent", "Kind", "Impact", "Related to", "Org", "Agent", "Summary"],
								output.reports.map((report) => [
									report.createdAt,
									report.kind,
									report.impact ?? "-",
									report.relatedTo ?? "-",
									report.orgId,
									[report.agentName, report.agentModel].filter(Boolean).join(" · ") ||
										report.agentType,
									report.summary,
								]),
							),
							...output.reports.flatMap((report) => [
								doc.heading(`${report.id}: ${untrustedText(report.summary)}`),
								doc.untrusted(report.reason),
								...(report.details === null ? [] : [doc.untrusted(report.details)]),
							]),
							...(output.reports.length === output.limit
								? [
										doc.text(
											`Showing the newest ${output.limit}. Narrow with start_time, kind, impact or related_to to see older reports.`,
										),
									]
								: []),
						],
					}),
		}),
	})
}
