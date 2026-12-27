import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AgentFeedback as AgentFeedbackTable, type AgentFeedbackRow } from "@maple/db/tables"
import {
	AgentFeedbackImpact,
	AgentFeedbackKind,
	AgentFeedbackNotFoundError,
	AgentFeedbackPersistenceError,
	AgentFeedbackSource,
	type AgentFeedbackStatus,
	AgentFeedbackTriageForbiddenError,
	AgentType,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { AgentFeedbackId, type OrgId, type UserId } from "@maple/primitives"
import { Array as Arr, Clock, Context, Effect, Layer, Option, Schema, String as Str } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"

export interface AgentFeedback {
	readonly id: AgentFeedbackId
	readonly orgId: OrgId
	readonly userId: UserId
	readonly kind: AgentFeedbackKind
	readonly impact: AgentFeedbackImpact | null
	readonly summary: string
	readonly reason: string
	readonly details: string | null
	readonly relatedTo: string | null
	readonly agent: {
		readonly type: AgentType
		readonly name: string | null
		readonly model: string | null
		readonly version: string | null
	}
	readonly source: AgentFeedbackSource
	readonly createdAtMs: number
	/** Set once the Maple team marked it done. */
	readonly done: { readonly atMs: number; readonly by: UserId } | null
}

export interface SubmitAgentFeedbackInput {
	readonly kind: AgentFeedbackKind
	readonly impact?: AgentFeedbackImpact | undefined
	readonly summary: string
	readonly reason: string
	readonly details?: string | undefined
	readonly relatedTo?: string | undefined
	readonly agent: {
		readonly type: AgentType
		readonly name?: string | undefined
		readonly model?: string | undefined
		readonly version?: string | undefined
	}
	readonly source: AgentFeedbackSource
}

/** The Maple team's cross-org read. Every filter narrows; none set reads the newest across all orgs. */
export interface AgentFeedbackTriageFilter {
	readonly status?: AgentFeedbackStatus | undefined
	readonly kind?: AgentFeedbackKind | undefined
	readonly impact?: AgentFeedbackImpact | undefined
	readonly sinceMs?: number | undefined
	/** Case-insensitive substring of `related_to`. */
	readonly relatedTo?: string | undefined
	/** Case-insensitive substring of anything the agent wrote: summary, `related_to`, reason or details. */
	readonly search?: string | undefined
	readonly orgId?: OrgId | undefined
	/** The last report of the previous page: only older ones answer. */
	readonly before?: { readonly createdAtMs: number; readonly id: AgentFeedbackId } | undefined
	readonly limit: number
}

export interface AgentFeedbackTriageCaller {
	readonly orgId: OrgId
	readonly permissions: Policy.Grants
}

export interface AgentFeedbackServiceApi {
	readonly submit: (
		orgId: OrgId,
		userId: UserId,
		input: SubmitAgentFeedbackInput,
	) => Effect.Effect<AgentFeedback, AgentFeedbackPersistenceError>
	/** Newest first; `limit`/`offset` are the caller's page, lookahead included. */
	readonly list: (
		orgId: OrgId,
		page: { readonly limit: number; readonly offset: number },
	) => Effect.Effect<ReadonlyArray<AgentFeedback>, AgentFeedbackPersistenceError>
	/**
	 * Feedback from every org, newest first. Only an admin of `MAPLE_INTERNAL_ORG_ID` may call it;
	 * anyone else, or anyone while it is unset, is refused before the database is touched.
	 */
	readonly triage: (
		caller: AgentFeedbackTriageCaller,
		filter: AgentFeedbackTriageFilter,
	) => Effect.Effect<
		ReadonlyArray<AgentFeedback>,
		AgentFeedbackPersistenceError | AgentFeedbackTriageForbiddenError
	>
	/**
	 * Marks any org's report done or open again, behind the same gate as `triage`. A report already
	 * there is returned as it stands, with `changed: false`: the first person to mark it done stays.
	 */
	readonly setStatus: (
		caller: AgentFeedbackTriageCaller & { readonly userId: UserId },
		id: AgentFeedbackId,
		status: AgentFeedbackStatus,
	) => Effect.Effect<
		{ readonly feedback: AgentFeedback; readonly changed: boolean },
		AgentFeedbackPersistenceError | AgentFeedbackTriageForbiddenError | AgentFeedbackNotFoundError
	>
}

const makePersistenceError = makePersistenceErrorMapper(
	AgentFeedbackPersistenceError,
	"Agent feedback persistence failed",
)

const decodeId = Schema.decodeUnknownSync(AgentFeedbackId)
const decodeKind = Schema.decodeUnknownSync(AgentFeedbackKind)
const decodeImpact = Schema.decodeUnknownSync(Schema.NullOr(AgentFeedbackImpact))
const decodeAgentType = Schema.decodeUnknownSync(AgentType)
const decodeSource = Schema.decodeUnknownSync(AgentFeedbackSource)

/** Blank optional strings are stored as null, so "not said" has one spelling. */
const nonBlank = (value: string | undefined): string | null => {
	const trimmed = typeof value === "string" ? Str.trim(value) : undefined
	return trimmed === undefined || trimmed.length === 0 ? null : trimmed
}

/** A LIKE pattern for a substring typed by a person; none for a blank one. */
const containing = (value: string | undefined): Option.Option<string> =>
	Option.map(Option.fromNullOr(nonBlank(value)), (text) => `%${PG.escapeLike(text)}%`)

const toFeedback = (row: AgentFeedbackRow): AgentFeedback => ({
	id: decodeId(row.id),
	orgId: row.orgId,
	userId: row.userId,
	kind: decodeKind(row.kind),
	impact: decodeImpact(row.impact),
	summary: row.summary,
	reason: row.reason,
	details: row.details,
	relatedTo: row.relatedTo,
	agent: {
		type: decodeAgentType(row.agentType),
		name: row.agentName,
		model: row.agentModel,
		version: row.agentVersion,
	},
	source: decodeSource(row.source),
	createdAtMs: row.createdAt,
	done: row.doneAt === null || row.doneBy === null ? null : { atMs: row.doneAt, by: row.doneBy },
})

export class AgentFeedbackService extends Context.Service<AgentFeedbackService, AgentFeedbackServiceApi>()(
	"@maple/backend/services/feedback/AgentFeedbackService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const env = yield* Env
			const internalOrgId = Option.getOrUndefined(env.MAPLE_INTERNAL_ORG_ID)
			const dbExecute = makeDbExecute(database, "AgentFeedbackService", makePersistenceError)

			const submit = Effect.fn("AgentFeedbackService.submit")(function* (
				orgId: OrgId,
				userId: UserId,
				input: SubmitAgentFeedbackInput,
			) {
				const agentName = nonBlank(input.agent.name)
				yield* Effect.annotateCurrentSpan({
					orgId,
					"tenant.userId": userId,
					"maple.feedback.kind": input.kind,
					"maple.feedback.source": input.source,
					"maple.feedback.agent_type": input.agent.type,
					...(agentName !== null ? { "maple.feedback.agent_name": agentName } : undefined),
				})
				const now = yield* Clock.currentTimeMillis
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.insertInto(AgentFeedbackTable)
							.values({
								id: randomUUID(),
								orgId,
								userId,
								kind: input.kind,
								impact: input.impact ?? null,
								summary: Str.trim(input.summary),
								reason: Str.trim(input.reason),
								details: nonBlank(input.details),
								relatedTo: nonBlank(input.relatedTo),
								agentType: input.agent.type,
								agentName,
								agentModel: nonBlank(input.agent.model),
								agentVersion: nonBlank(input.agent.version),
								source: input.source,
								createdAt: now,
							})
							.returning(),
					),
				)
				const row = rows[0]
				if (row === undefined) {
					return yield* new AgentFeedbackPersistenceError({ message: "Insert returned no row" })
				}
				return toFeedback(row)
			})

			const list = Effect.fn("AgentFeedbackService.list")(function* (
				orgId: OrgId,
				page: { readonly limit: number; readonly offset: number },
			) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(AgentFeedbackTable)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.orderBy(["createdAt", "desc"], ["id", "desc"])
							.limit(page.limit)
							.offset(page.offset),
					),
				)
				return Arr.map(rows, toFeedback)
			})

			/** An admin of the Maple team's own organization; refused before the database is touched. */
			const requireTriage = Effect.fnUntraced(function* (caller: AgentFeedbackTriageCaller) {
				if (internalOrgId === undefined || caller.orgId !== internalOrgId) {
					return yield* new AgentFeedbackTriageForbiddenError({
						message: "Agent feedback across organizations is limited to the Maple team.",
					})
				}
				yield* Policy.check(
					caller.permissions,
					"agent_feedback:triage",
					(denial) => new AgentFeedbackTriageForbiddenError({ message: denial.message }),
				)
			})

			const triage = Effect.fn("AgentFeedbackService.triage")(function* (
				caller: AgentFeedbackTriageCaller,
				filter: AgentFeedbackTriageFilter,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId: caller.orgId,
					"maple.feedback.limit": filter.limit,
				})
				yield* requireTriage(caller)
				const given = Option.fromUndefinedOr
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(AgentFeedbackTable)
							.select()
							.where(($) =>
								Arr.getSomes([
									Option.map(given(filter.status), (status) =>
										status === "open" ? $.doneAt.isNull() : $.doneAt.isNotNull(),
									),
									Option.map(given(filter.orgId), (orgId) => $.orgId.eq(orgId)),
									Option.map(given(filter.kind), (kind) => $.kind.eq(kind)),
									Option.map(given(filter.impact), (impact) => $.impact.eq(impact)),
									Option.map(given(filter.sinceMs), (sinceMs) => $.createdAt.gte(sinceMs)),
									Option.map(containing(filter.relatedTo), (pattern) =>
										$.relatedTo.ilike(pattern),
									),
									Option.map(containing(filter.search), (pattern) =>
										PG.or(
											$.summary.ilike(pattern),
											$.relatedTo.ilike(pattern),
											$.reason.ilike(pattern),
											$.details.ilike(pattern),
										),
									),
									Option.map(given(filter.before), ({ createdAtMs, id }) =>
										PG.or(
											$.createdAt.lt(createdAtMs),
											PG.and($.createdAt.eq(createdAtMs), $.id.lt(id)),
										),
									),
								]),
							)
							.orderBy(["createdAt", "desc"], ["id", "desc"])
							.limit(filter.limit)
							.crossTenant(),
					),
				)
				yield* Effect.annotateCurrentSpan("result.rowCount", rows.length)
				return Arr.map(rows, toFeedback)
			})

			const setStatus = Effect.fn("AgentFeedbackService.setStatus")(function* (
				caller: AgentFeedbackTriageCaller & { readonly userId: UserId },
				id: AgentFeedbackId,
				status: AgentFeedbackStatus,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId: caller.orgId,
					"tenant.userId": caller.userId,
					"maple.feedback.id": id,
					"maple.feedback.status": status,
				})
				yield* requireTriage(caller)
				const now = yield* Clock.currentTimeMillis
				const updated = yield* dbExecute((db) =>
					db.run(
						PG.update(AgentFeedbackTable)
							.set(
								status === "done"
									? { doneAt: now, doneBy: caller.userId }
									: { doneAt: null, doneBy: null },
							)
							.where(($) => [
								$.id.eq(id),
								status === "done" ? $.doneAt.isNull() : $.doneAt.isNotNull(),
							])
							.crossTenant()
							.returning(),
					),
				)
				if (updated[0] !== undefined) return { feedback: toFeedback(updated[0]), changed: true }
				const current = yield* dbExecute((db) =>
					db.run(
						PG.from(AgentFeedbackTable)
							.select()
							.where(($) => [$.id.eq(id)])
							.limit(1)
							.crossTenant(),
					),
				)
				if (current[0] === undefined) {
					return yield* new AgentFeedbackNotFoundError({
						feedbackId: id,
						message: "No such report.",
					})
				}
				return { feedback: toFeedback(current[0]), changed: false }
			})

			return { submit, list, triage, setStatus } satisfies AgentFeedbackServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
