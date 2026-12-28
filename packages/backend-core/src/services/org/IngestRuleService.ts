import { randomUUID } from "node:crypto"
import {
	IngestRuleNotFoundError,
	IngestRulePersistenceError,
	IngestRuleValidationError,
	type OrgId,
} from "@maple/domain/http"
import {
	INGEST_RULE_LIMITS,
	ingestRuleProblems,
	orgRegexBudgetProblem,
	regexBudgetUsed,
	type IngestRule,
	type IngestRuleSpec,
} from "@maple/domain/ingest-rules"
import { IngestRuleId } from "@maple/primitives"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	OrgIngestRuleSettings,
	OrgIngestRuleStats,
	OrgIngestRules,
	type OrgIngestRuleRow,
} from "@maple/db/tables"
import {
	Number as Num,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { Database, type DatabaseError } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import type { MapleDb } from "@maple/db/client"

export interface IngestRuleInput {
	readonly name: string
	readonly enabled?: boolean
	readonly position?: number
	readonly spec: IngestRuleSpec
}

/** Totals over a window; `dropped_bytes` is what the rules kept off the bill. */
export interface IngestRuleCounts {
	readonly matched: number
	readonly dropped: number
	readonly droppedBytes: number
	readonly redactedValues: number
	/** Logs in which a parse rule's step failed. */
	readonly parseFailed: number
}

export interface IngestRuleStatsWindow {
	readonly rules: ReadonlyArray<
		IngestRuleCounts & {
			readonly ruleId: IngestRuleId
			readonly signals: ReadonlyArray<IngestRuleCounts & { readonly signal: string }>
		}
	>
	readonly signals: ReadonlyArray<IngestRuleCounts & { readonly signal: string }>
	/** Per rule and UTC hour; only for windows up to `HOURLY_MAX_MS`. */
	readonly hourly: ReadonlyArray<
		IngestRuleCounts & { readonly ruleId: IngestRuleId; readonly bucket: number }
	>
}

const ZERO_COUNTS: IngestRuleCounts = {
	matched: 0,
	dropped: 0,
	droppedBytes: 0,
	redactedValues: 0,
	parseFailed: 0,
}

const addCounts = (left: IngestRuleCounts, right: IngestRuleCounts): IngestRuleCounts => ({
	matched: Num.sum(left.matched, right.matched),
	dropped: Num.sum(left.dropped, right.dropped),
	droppedBytes: Num.sum(left.droppedBytes, right.droppedBytes),
	redactedValues: Num.sum(left.redactedValues, right.redactedValues),
	parseFailed: Num.sum(left.parseFailed, right.parseFailed),
})

export const HOURLY_MAX_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60), 1000)

/** An undefined field leaves the rule's value as it is. */
export interface IngestRulePatch {
	readonly name?: string | undefined
	readonly enabled?: boolean | undefined
	readonly position?: number | undefined
	readonly spec?: IngestRuleSpec | undefined
}

const toPersistenceError = (error: DatabaseError) =>
	new IngestRulePersistenceError({ message: error.message })
const decodeRuleId = Schema.decodeUnknownSync(IngestRuleId)

const rowToRule = (row: OrgIngestRuleRow): IngestRule => ({
	id: row.id,
	name: row.name,
	enabled: row.enabled,
	position: row.position,
	spec: row.specJson,
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
})

/** What the HTTP schema checks, again here so MCP and other callers cannot skip it. */
const fieldProblems = (fields: {
	readonly name?: string | undefined
	readonly position?: number | undefined
}): ReadonlyArray<string> => [
	...(fields.name !== undefined &&
	(Str.trim(fields.name).length === 0 || Str.trim(fields.name).length > INGEST_RULE_LIMITS.nameLength)
		? [`the name must be 1 to ${INGEST_RULE_LIMITS.nameLength} characters`]
		: []),
	...(fields.position !== undefined &&
	(!Number.isInteger(fields.position) ||
		fields.position < 0 ||
		fields.position > INGEST_RULE_LIMITS.maxPosition)
		? [`position is a whole number from 0 to ${INGEST_RULE_LIMITS.maxPosition}`]
		: []),
]

const validateFields = Effect.fnUntraced(function* (fields: {
	readonly name?: string | undefined
	readonly position?: number | undefined
}) {
	const problems = fieldProblems(fields)
	if (problems.length > 0) {
		return yield* new IngestRuleValidationError({
			message: `Invalid ingest rule: ${Arr.join(problems, "; ")}`,
			problems,
		})
	}
})

/** Serializes an org's rule writes (create, reorder, delete) within their transaction. */
const lockRules = (db: MapleDb, orgId: OrgId) =>
	db.execute(Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}), hashtext('ingest_rules'))`)

const validationError = (problem: string) =>
	new IngestRuleValidationError({ message: problem, problems: [problem] })

const validateSpec = Effect.fnUntraced(function* (spec: IngestRuleSpec) {
	const problems = ingestRuleProblems(spec)
	if (problems.length > 0) {
		return yield* new IngestRuleValidationError({
			message: `Invalid ingest rule: ${Arr.join(problems, "; ")}`,
			problems,
		})
	}
})

const randomSalt = () =>
	Arr.join(
		Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => Str.padStart(2, "0")(b.toString(16))),
		"",
	)

export class IngestRuleService extends Context.Service<IngestRuleService>()(
	"@maple/backend/services/IngestRuleService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "IngestRuleService", toPersistenceError)
			const list = Effect.fn("IngestRuleService.list")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan("orgId", orgId)
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(OrgIngestRules)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.orderBy(($) => [
								[$.position, "asc"],
								[$.createdAt, "asc"],
								[$.id, "asc"],
							]),
					),
				)
				return Arr.map(rows, rowToRule)
			})

			const get = Effect.fn("IngestRuleService.get")(function* (orgId: OrgId, ruleId: IngestRuleId) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.ingest_rule.id": ruleId })
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(OrgIngestRules)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.id.eq(ruleId)])
							.limit(1),
					),
				)
				const row = Option.fromNullishOr(rows[0])
				if (Option.isNone(row)) {
					return yield* new IngestRuleNotFoundError({ ruleId, message: "No such ingest rule." })
				}
				return rowToRule(row.value)
			})

			const create = Effect.fn("IngestRuleService.create")(function* (
				orgId: OrgId,
				input: IngestRuleInput,
			) {
				yield* Effect.annotateCurrentSpan("orgId", orgId)
				yield* validateFields(input)
				yield* validateSpec(input.spec)
				const now = yield* Clock.currentTimeMillis
				const id = decodeRuleId(randomUUID())
				yield* Effect.annotateCurrentSpan("maple.ingest_rule.id", id)
				// Count, regex budget and position under a per-org lock, so concurrent creates cannot
				// pass the caps or share a position.
				const refused = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* lockRules(db, orgId)
							const existing = yield* db.run(
								PG.from(OrgIngestRules)
									.select(($) => ({ position: $.position, specJson: $.specJson }))
									.where(($) => [$.orgId.eq(orgId)]),
							)
							if (existing.length >= INGEST_RULE_LIMITS.rulesPerOrg)
								return `An organization can have at most ${INGEST_RULE_LIMITS.rulesPerOrg} ingest rules`
							const budget = orgRegexBudgetProblem([
								...Arr.map(existing, (rule) => rule.specJson),
								input.spec,
							])
							if (budget !== null) return budget
							const lastPosition = Arr.reduce(existing, -1, (max, rule) =>
								Num.ReducerMax.combine(max, rule.position),
							)
							yield* db.run(
								PG.insertInto(OrgIngestRuleSettings)
									.values({ orgId, hashSalt: randomSalt(), createdAt: now })
									.onConflictDoNothing(),
							)
							yield* db.run(
								PG.insertInto(OrgIngestRules).values({
									id,
									orgId,
									name: Str.trim(input.name),
									enabled: input.enabled ?? true,
									position:
										input.position ??
										Num.ReducerMin.combine(
											Num.increment(lastPosition),
											INGEST_RULE_LIMITS.maxPosition,
										),
									specJson: input.spec,
									createdAt: now,
									updatedAt: now,
								}),
							)
							return null
						}),
					),
				)
				if (refused !== null) return yield* validationError(refused)
				return yield* get(orgId, id).pipe(
					Effect.catchTag("@maple/http/errors/IngestRuleNotFoundError", () =>
						Effect.fail(
							new IngestRulePersistenceError({ message: "Failed to create ingest rule" }),
						),
					),
				)
			})

			const update = Effect.fn("IngestRuleService.update")(function* (
				orgId: OrgId,
				ruleId: IngestRuleId,
				patch: IngestRulePatch,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.ingest_rule.id": ruleId })
				yield* get(orgId, ruleId)
				yield* validateFields(patch)
				const spec = patch.spec
				if (spec !== undefined) yield* validateSpec(spec)
				const now = yield* Clock.currentTimeMillis
				// A new spec is checked against the org's other rules under the same lock as create. An
				// org already past the budget may still shrink a rule.
				const refused = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							if (spec !== undefined) {
								yield* lockRules(db, orgId)
								const rules = yield* db.run(
									PG.from(OrgIngestRules)
										.select(($) => ({ id: $.id, specJson: $.specJson }))
										.where(($) => [$.orgId.eq(orgId)]),
								)
								const before = Arr.map(rules, (rule) => rule.specJson)
								const after = Arr.map(rules, (rule) =>
									rule.id === ruleId ? spec : rule.specJson,
								)
								const budget = orgRegexBudgetProblem(after)
								if (budget !== null && regexBudgetUsed(after) > regexBudgetUsed(before))
									return budget
							}
							yield* db.run(
								PG.update(OrgIngestRules)
									.set({
										updatedAt: now,
										name: Option.getOrUndefined(
											Option.map(Option.fromUndefinedOr(patch.name), Str.trim),
										),
										enabled: patch.enabled,
										position: patch.position,
										specJson: spec,
									})
									.where(($) => [$.orgId.eq(orgId), $.id.eq(ruleId)]),
							)
							return null
						}),
					),
				)
				if (refused !== null) return yield* validationError(refused)
				return yield* get(orgId, ruleId)
			})

			const remove = Effect.fn("IngestRuleService.delete")(function* (
				orgId: OrgId,
				ruleId: IngestRuleId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.ingest_rule.id": ruleId })
				const rows = yield* dbExecute((db) =>
					db.transaction(
						lockRules(db, orgId).pipe(
							Effect.andThen(
								db.run(
									PG.deleteFrom(OrgIngestRules)
										.where(($) => [$.orgId.eq(orgId), $.id.eq(ruleId)])
										.returning("id"),
								),
							),
						),
					),
				)
				if (rows.length === 0) {
					return yield* new IngestRuleNotFoundError({ ruleId, message: "No such ingest rule." })
				}
				return ruleId
			})

			// Postgres sums int8 as numeric, which drivers may hand back as a string.
			const counts = (row: {
				readonly matched: number | string | null
				readonly dropped: number | string | null
				readonly droppedBytes: number | string | null
				readonly redactedValues: number | string | null
				readonly parseFailed: number | string | null
			}): IngestRuleCounts => ({
				matched: Number(row.matched ?? 0),
				dropped: Number(row.dropped ?? 0),
				droppedBytes: Number(row.droppedBytes ?? 0),
				redactedValues: Number(row.redactedValues ?? 0),
				parseFailed: Number(row.parseFailed ?? 0),
			})

			const stats = Effect.fn("IngestRuleService.stats")(function* (
				orgId: OrgId,
				startMs: number,
				endMs: number,
			) {
				yield* Effect.annotateCurrentSpan({
					orgId,
					"maple.ingest_rule.window_ms": Num.subtract(endMs, startMs),
				})
				const [byRuleSignal, hourly] = yield* Effect.all(
					[
						dbExecute((db) =>
							db.run(
								PG.from(OrgIngestRuleStats)
									.select(($) => ({
										ruleId: $.ruleId,
										signal: $.signal,
										matched: PG.sum($.matched),
										dropped: PG.sum($.dropped),
										droppedBytes: PG.sum($.droppedBytes),
										redactedValues: PG.sum($.redactedValues),
										parseFailed: PG.sum($.parseFailed),
									}))
									.where(($) => [
										$.orgId.eq(orgId),
										$.bucket.gte(startMs),
										$.bucket.lt(endMs),
									])
									.groupBy("ruleId", "signal"),
							),
						),
						Num.subtract(endMs, startMs) > HOURLY_MAX_MS
							? Effect.succeed([])
							: dbExecute((db) =>
									db.run(
										PG.from(OrgIngestRuleStats)
											.select(($) => ({
												ruleId: $.ruleId,
												bucket: $.bucket,
												matched: PG.sum($.matched),
												dropped: PG.sum($.dropped),
												droppedBytes: PG.sum($.droppedBytes),
												redactedValues: PG.sum($.redactedValues),
												parseFailed: PG.sum($.parseFailed),
											}))
											.where(($) => [
												$.orgId.eq(orgId),
												$.bucket.gte(startMs),
												$.bucket.lt(endMs),
											])
											.groupBy("ruleId", "bucket")
											.orderBy(($) => [[$.bucket, "asc"]]),
									),
								),
					],
					{ concurrency: "unbounded" },
				)
				const cells = Arr.map(byRuleSignal, (row) => ({
					ruleId: row.ruleId,
					signal: row.signal,
					...counts(row),
				}))
				const totalsBy = <K extends string>(key: (cell: (typeof cells)[number]) => K) =>
					Arr.reduce(cells, new Map<K, IngestRuleCounts>(), (acc, cell) =>
						acc.set(key(cell), addCounts(acc.get(key(cell)) ?? ZERO_COUNTS, cell)),
					)
				const ruleTotals = totalsBy((cell) => cell.ruleId)
				const signalTotals = totalsBy((cell) => cell.signal)
				return {
					rules: Arr.map([...ruleTotals], ([ruleId, totals]) => ({
						ruleId,
						...totals,
						signals: Arr.flatMap(cells, ({ ruleId: owner, signal, ...cell }) =>
							owner === ruleId ? [{ signal, ...cell }] : [],
						),
					})),
					signals: Arr.map([...signalTotals], ([signal, totals]) => ({ signal, ...totals })),
					hourly: Arr.map(hourly, (row) => ({
						ruleId: row.ruleId,
						bucket: row.bucket,
						...counts(row),
					})),
				} satisfies IngestRuleStatsWindow
			})

			/** Positions 0..n-1 in one transaction; `ids` must be exactly the org's rules. */
			const reorder = Effect.fn("IngestRuleService.reorder")(function* (
				orgId: OrgId,
				ids: ReadonlyArray<IngestRuleId>,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.ingest_rule.count": ids.length })
				const now = yield* Clock.currentTimeMillis
				// Validate and write under the same per-org lock as create and delete, so the id list
				// cannot go stale between the check and the writes.
				const applied = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* lockRules(db, orgId)
							const existing = yield* db.run(
								PG.from(OrgIngestRules)
									.select(($) => ({ id: $.id }))
									.where(($) => [$.orgId.eq(orgId)]),
							)
							const known = new Set(Arr.map(existing, (rule) => rule.id))
							if (
								ids.length !== existing.length ||
								new Set(ids).size !== ids.length ||
								Arr.some(ids, (id) => !known.has(id))
							)
								return false
							yield* Effect.forEach(
								ids,
								(id, position) =>
									db.run(
										PG.update(OrgIngestRules)
											.set({ position, updatedAt: now })
											.where(($) => [$.orgId.eq(orgId), $.id.eq(id)]),
									),
								{ discard: true },
							)
							return true
						}),
					),
				)
				if (!applied) {
					const message = "Pass every ingest rule id exactly once"
					return yield* new IngestRuleValidationError({ message, problems: [message] })
				}
				return yield* list(orgId)
			})

			return { list, get, create, update, delete: remove, stats, reorder }
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
