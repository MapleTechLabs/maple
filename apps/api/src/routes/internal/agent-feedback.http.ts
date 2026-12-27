import { HttpApiBuilder } from "effect/http-api"
import { type AgentFeedbackReport, CurrentTenant, MapleInternalApi } from "@maple/domain/http"
import type { OrgId } from "@maple/primitives"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import type { OrgMember } from "@maple/backend-core/org/OrgMembersService"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import {
	type AgentFeedback,
	AgentFeedbackService,
} from "@maple/backend-observability/feedback/AgentFeedbackService"
import { EdgeCacheService, sharedAcrossPartitions } from "@maple/cache"
import { Array as Arr, Effect, Number as Num, Option, Schema, String as Str } from "effect"
import { orgMemberDirectory } from "@/routes/org-member-directory"

const DEFAULT_PAGE_LIMIT = 50

/** Names are decoration: whatever the directories have not answered by then shows as its id. */
const NAME_DEADLINE = "2 seconds"
const NAME_TTL_SECONDS = 3600
/** A page can wait on more cache reads than a Worker has connections, so one gets longer than the default. */
const NAME_READ_TIMEOUT_MS = 500
const NAME_LOOKUPS = 20

/** `<createdAt ms>:<report id>`; the query schema has already checked the pattern. */
const parseCursor = (cursor: string) => {
	const [createdAtMs, id] = Str.split(":")(cursor)
	return { createdAtMs: Number(createdAtMs), id: id ?? "" }
}

export const HttpAgentFeedbackTriageLive = HttpApiBuilder.group(
	MapleInternalApi,
	"agentFeedbackTriage",
	(handlers) =>
		Effect.gen(function* () {
			const feedback = yield* AgentFeedbackService
			const organizations = yield* OrganizationService
			const members = yield* OrgMembersService
			const edgeCache = yield* Effect.map(EdgeCacheService, sharedAcrossPartitions)

			const organizationName = (orgId: OrgId) =>
				edgeCache
					.getOrCompute(
						{
							bucket: "org-names",
							key: orgId,
							ttlSeconds: NAME_TTL_SECONDS,
							readTimeoutMs: NAME_READ_TIMEOUT_MS,
							// Null where no organization directory is configured.
							schema: Schema.NullOr(Schema.String),
						},
						Effect.map(organizations.retrieve(orgId), (organization) => organization.name),
					)
					.pipe(
						Effect.map(({ value }) => value),
						Effect.timeoutOrElse({ duration: NAME_DEADLINE, orElse: () => Effect.succeed(null) }),
						Effect.catchTag("@maple/http/errors/OrganizationProviderError", (error) =>
							Effect.logWarning("Organization name unavailable").pipe(
								Effect.annotateLogs({ orgId, error: error.message }),
								Effect.as(null),
							),
						),
					)

			/** The rows in wire form, with the names they need looked up once. */
			const toReports = Effect.fn("HttpAgentFeedbackTriage.toReports")(function* (
				mapleOrgId: OrgId,
				rows: ReadonlyArray<AgentFeedback>,
			) {
				const noMembers: ReadonlyMap<string, OrgMember> = new Map()
				const [names, directory] = yield* Effect.all(
					[
						Effect.forEach(
							Arr.dedupe(Arr.map(rows, (row) => row.orgId)),
							(orgId) =>
								organizationName(orgId).pipe(Effect.map((name) => [orgId, name] as const)),
							{ concurrency: NAME_LOOKUPS },
						).pipe(Effect.map((entries) => new Map(entries))),
						// Only Maple's own admins mark reports done, so its directory names them all.
						Arr.some(rows, (row) => row.done !== null)
							? orgMemberDirectory(members, mapleOrgId).pipe(
									Effect.timeoutOrElse({
										duration: NAME_DEADLINE,
										orElse: () => Effect.succeed(noMembers),
									}),
								)
							: Effect.succeed(noMembers),
					],
					{ concurrency: "unbounded" },
				)
				return Arr.map(
					rows,
					({ orgId, createdAtMs, done, source: _, ...row }): AgentFeedbackReport => ({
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
					}),
				)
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
						// After the read, so a refused one never shows as a read in the caller's audit log.
						yield* recordHttpAudit("agent_feedback.read", {
							metadata: { organizationId: query.organizationId ?? null },
						})
						const page = Arr.take(rows, limit)
						return {
							reports: yield* toReports(tenant.orgId, page),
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
						return { id: row.id, status: payload.status }
					}),
				)
		}),
)
