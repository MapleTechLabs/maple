import { HttpApiBuilder } from "effect/http-api"
import { type AgentFeedbackReport, CurrentTenant, MapleInternalApi } from "@maple/domain/http"
import { AgentFeedbackId, type OrgId } from "@maple/primitives"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import type { OrgMember } from "@maple/backend-core/org/OrgMembersService"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import {
	type AgentFeedback,
	AgentFeedbackService,
} from "@maple/backend-observability/feedback/AgentFeedbackService"
import { Array as Arr, Effect, Number as Num, Option, Schema, String as Str } from "effect"
import { orgMemberDirectory } from "@/routes/org-member-directory"

const DEFAULT_PAGE_LIMIT = 50

/** Parallel organization lookups, one per distinct organization on a page. */
const ORGANIZATION_LOOKUPS = 8

const decodeId = Schema.decodeUnknownSync(AgentFeedbackId)

/** `<createdAt ms>:<report id>`; the query schema has already checked the shape. */
const parseCursor = (cursor: string) => {
	const [createdAtMs, id] = Str.split(":")(cursor)
	return { createdAtMs: Number(createdAtMs), id: decodeId(id) }
}

export const HttpAgentFeedbackTriageLive = HttpApiBuilder.group(
	MapleInternalApi,
	"agentFeedbackTriage",
	(handlers) =>
		Effect.gen(function* () {
			const feedback = yield* AgentFeedbackService
			const organizations = yield* OrganizationService
			const members = yield* OrgMembersService

			/** Names are decoration: a directory that does not answer leaves the id. */
			const organizationName = (orgId: OrgId) =>
				organizations.retrieve(orgId).pipe(
					Effect.map((organization) => organization.name),
					Effect.catchTag("@maple/http/errors/OrganizationProviderError", (error) =>
						Effect.logWarning("Organization name unavailable").pipe(
							Effect.annotateLogs({ orgId, error: error.message }),
							Effect.as(null),
						),
					),
				)

			/** What turns each of `rows` into its wire form, with the names those rows need looked up once. */
			const reportOf = Effect.fn("HttpAgentFeedbackTriage.reportOf")(function* (
				mapleOrgId: OrgId,
				rows: ReadonlyArray<AgentFeedback>,
			) {
				const orgIds = Arr.dedupe(Arr.map(rows, (row) => row.orgId))
				const [names, directory] = yield* Effect.all(
					[
						Effect.forEach(
							orgIds,
							(orgId) =>
								organizationName(orgId).pipe(Effect.map((name) => [orgId, name] as const)),
							{ concurrency: ORGANIZATION_LOOKUPS },
						).pipe(Effect.map((entries) => new Map(entries))),
						// Only Maple's own admins mark reports done, so its directory names them all.
						Arr.some(rows, (row) => row.done !== null)
							? orgMemberDirectory(members, mapleOrgId)
							: Effect.succeed<ReadonlyMap<string, OrgMember>>(new Map()),
					],
					{ concurrency: "unbounded" },
				)
				return ({ orgId, createdAtMs, done, ...row }: AgentFeedback): AgentFeedbackReport => ({
					...row,
					organization: { id: orgId, name: names.get(orgId) ?? null },
					createdAt: createdAtMs,
					done:
						done === null
							? null
							: {
									at: done.atMs,
									by: { id: done.by, name: directory.get(done.by)?.name ?? null },
								},
				})
			})

			return handlers
				.handle("list", ({ query }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const limit = query.limit ?? DEFAULT_PAGE_LIMIT
						const rows = yield* feedback.triage(tenant, {
							status: query.status,
							kind: query.kind,
							impact: query.impact,
							search: query.search,
							orgId: query.organizationId,
							before: Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(query.cursor), parseCursor),
							),
							limit: Num.increment(limit),
						})
						const page = Arr.take(rows, limit)
						const toReport = yield* reportOf(tenant.orgId, page)
						return {
							reports: Arr.map(page, toReport),
							nextCursor:
								rows.length > limit
									? Option.getOrNull(
											Option.map(
												Arr.last(page),
												(row) => `${row.createdAtMs}:${row.id}`,
											),
										)
									: null,
						}
					}),
				)
				.handle("update", ({ params, payload }) =>
					Effect.gen(function* () {
						const tenant = yield* CurrentTenant.Context
						const { feedback: row, changed } = yield* feedback.setStatus(
							tenant,
							params.id,
							payload.status,
						)
						if (changed) {
							yield* recordHttpAudit(
								payload.status === "done"
									? "agent_feedback.completed"
									: "agent_feedback.reopened",
								{ resourceId: row.id, metadata: { organizationId: row.orgId } },
							)
						}
						return (yield* reportOf(tenant.orgId, [row]))(row)
					}),
				)
		}),
)
