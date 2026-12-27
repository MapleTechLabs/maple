import * as Policy from "@maple/domain/policy"
import { assert, describe, it } from "@effect/vitest"
import { Effect, Layer, Order, Result, Schema, Array as Arr } from "effect"
import { TestClock } from "effect/testing"
import { OrgId, UserId } from "@maple/domain/http"
import { AgentFeedbackId } from "@maple/primitives"
import { useFreshTestDb } from "@maple/backend-testing/test-pglite"
import { testEnv } from "@maple/backend-vcs/__tests__/harness"
import { AgentFeedbackService } from "./AgentFeedbackService"

const freshDb = useFreshTestDb()

const ORG = Schema.decodeSync(OrgId)("org_feedback")
const OTHER_ORG = Schema.decodeSync(OrgId)("org_other")
const USER = Schema.decodeSync(UserId)("user_feedback")

const INTERNAL_ORG = Schema.decodeSync(OrgId)("org_maple_internal")
const INTERNAL_ADMIN = { orgId: INTERNAL_ORG, permissions: Policy.grantsOf(["org:admin"]) }

const provideWith =
	(env: Record<string, unknown>) =>
	<A, E>(effect: Effect.Effect<A, E, AgentFeedbackService>) =>
		effect.pipe(
			Effect.provide(
				AgentFeedbackService.layer.pipe(Layer.provide(Layer.mergeAll(freshDb().layer, testEnv(env)))),
			),
		)

const provide = provideWith({ MAPLE_INTERNAL_ORG_ID: INTERNAL_ORG })

describe("AgentFeedbackService", () => {
	it.effect("stores the kind, agent and reason, and normalizes blank optionals to null", () =>
		provide(
			Effect.gen(function* () {
				const service = yield* AgentFeedbackService
				const feedback = yield* service.submit(ORG, USER, {
					kind: "bug",
					impact: "degraded",
					summary: "  search_traces ignores environment  ",
					reason: "Needed production-only traces.",
					details: "   ",
					relatedTo: "search_traces",
					agent: { type: "coding_agent", name: "claude-code", model: "claude-opus-5-5" },
					source: "mcp",
				})
				assert.strictEqual(feedback.kind, "bug")
				assert.strictEqual(feedback.impact, "degraded")
				assert.strictEqual(feedback.summary, "search_traces ignores environment")
				assert.strictEqual(feedback.details, null)
				assert.strictEqual(feedback.relatedTo, "search_traces")
				assert.deepStrictEqual(feedback.agent, {
					type: "coding_agent",
					name: "claude-code",
					model: "claude-opus-5-5",
					version: null,
				})
				assert.strictEqual(feedback.source, "mcp")
			}),
		),
	)

	it.effect("lists newest first, scoped to the org, with offset paging", () =>
		provide(
			Effect.gen(function* () {
				const service = yield* AgentFeedbackService
				const submit = (orgId: OrgId, summary: string) =>
					service.submit(orgId, USER, {
						kind: "feature_request",
						summary,
						reason: "Missing capability",
						agent: { type: "autonomous_agent" },
						source: "api",
					})
				yield* submit(ORG, "first")
				yield* TestClock.adjust("1 second")
				yield* submit(ORG, "second")
				yield* submit(OTHER_ORG, "elsewhere")

				const all = yield* service.list(ORG, { limit: 10, offset: 0 })
				assert.deepStrictEqual(
					Arr.map(all, (row) => row.summary),
					["second", "first"],
				)
				const page = yield* service.list(ORG, { limit: 1, offset: 1 })
				assert.deepStrictEqual(
					Arr.map(page, (row) => row.summary),
					["first"],
				)
			}),
		),
	)

	describe("triage", () => {
		const seed = Effect.gen(function* () {
			const service = yield* AgentFeedbackService
			yield* service.submit(ORG, USER, {
				kind: "bug",
				impact: "blocking",
				summary: "run_sql rejects a valid query",
				reason: "Needed a count",
				relatedTo: "run_sql",
				agent: { type: "coding_agent" },
				source: "mcp",
			})
			yield* service.submit(ORG, USER, {
				kind: "improvement",
				summary: "runXsql decoy",
				reason: "Matches only if `_` is a wildcard",
				relatedTo: "runXsql",
				agent: { type: "coding_agent" },
				source: "mcp",
			})
			yield* TestClock.adjust("1 hour")
			yield* service.submit(OTHER_ORG, USER, {
				kind: "documentation",
				impact: "minor",
				summary: "search_traces description is vague",
				reason: "Guessed the filter",
				details: "Asked for 100% of the traces",
				relatedTo: "Search_Traces",
				agent: { type: "chat_assistant" },
				source: "api",
			})
			return service
		})

		it.effect("reads every org's feedback, newest first, for Maple's internal org", () =>
			Effect.gen(function* () {
				yield* provide(
					Effect.gen(function* () {
						const service = yield* seed
						const all = yield* service.triage(INTERNAL_ADMIN, { limit: 10 })
						assert.deepStrictEqual(
							Arr.map(all, (row) => row.orgId),
							[OTHER_ORG, ORG, ORG],
						)
					}),
				)

				// narrows by kind, impact, since, org and a case-insensitive related_to
				yield* provide(
					Effect.gen(function* () {
						const service = yield* seed
						const summaries = (filter: Parameters<typeof service.triage>[1]) =>
							service
								.triage(INTERNAL_ADMIN, filter)
								.pipe(Effect.map((rows) => Arr.map(rows, (row) => row.summary)))
						assert.deepStrictEqual(yield* summaries({ limit: 10, kind: "bug" }), [
							"run_sql rejects a valid query",
						])
						assert.deepStrictEqual(yield* summaries({ limit: 10, impact: "minor" }), [
							"search_traces description is vague",
						])
						assert.deepStrictEqual(yield* summaries({ limit: 10, relatedTo: "search_" }), [
							"search_traces description is vague",
						])
						// `_` is a literal here, not a LIKE wildcard: the `runXsql` decoy stays out.
						assert.deepStrictEqual(yield* summaries({ limit: 10, relatedTo: "run_sql" }), [
							"run_sql rejects a valid query",
						])
						assert.deepStrictEqual(
							Arr.sort(yield* summaries({ limit: 10, orgId: ORG }), Order.String),
							["runXsql decoy", "run_sql rejects a valid query"],
						)
						const newest = yield* service.triage(INTERNAL_ADMIN, { limit: 1 })
						assert.deepStrictEqual(
							yield* summaries({ limit: 10, sinceMs: newest[0]?.createdAtMs }),
							["search_traces description is vague"],
						)
					}),
				)

				// refuses any other org, including one that sent feedback
				yield* provide(
					Effect.gen(function* () {
						const service = yield* seed
						const result = yield* Effect.result(
							service.triage(
								{ orgId: ORG, permissions: Policy.grantsOf(["org:admin"]) },
								{ limit: 10 },
							),
						)
						assert.isTrue(Result.isFailure(result))
						if (Result.isFailure(result)) {
							assert.strictEqual(
								result.failure._tag,
								"@maple/http/errors/AgentFeedbackTriageForbiddenError",
							)
						}
					}),
				)

				// refuses an internal-org seat below admin
				yield* provide(
					Effect.gen(function* () {
						const service = yield* seed
						yield* Effect.forEach(["org:analyst", "org:member", "org:engineer"], (role) =>
							Effect.result(
								service.triage(
									{ orgId: INTERNAL_ORG, permissions: Policy.grantsOf([role]) },
									{ limit: 10 },
								),
							).pipe(Effect.map((result) => assert.isTrue(Result.isFailure(result), role))),
						)
					}),
				)

				// refuses every org while MAPLE_INTERNAL_ORG_ID is unset
				yield* provideWith({})(
					Effect.gen(function* () {
						const service = yield* seed
						const result = yield* Effect.result(service.triage(INTERNAL_ADMIN, { limit: 10 }))
						assert.isTrue(Result.isFailure(result))
					}),
				)
			}),
		)

		it.effect("searches everything the agent wrote as literal text", () =>
			provide(
				Effect.gen(function* () {
					const service = yield* seed
					const summaries = (search: string) =>
						service
							.triage(INTERNAL_ADMIN, { limit: 10, search })
							.pipe(Effect.map(Arr.map((row) => row.summary)))
					assert.deepStrictEqual(yield* summaries("VALID query"), ["run_sql rejects a valid query"])
					assert.deepStrictEqual(yield* summaries("run_sql"), ["run_sql rejects a valid query"])
					assert.deepStrictEqual(yield* summaries("needed a"), ["run_sql rejects a valid query"])
					assert.deepStrictEqual(yield* summaries("%"), ["search_traces description is vague"])
					assert.strictEqual((yield* summaries("  ")).length, 3)
				}),
			),
		)

		it.effect("pages past reports sent in the same millisecond without a gap or a repeat", () =>
			provide(
				Effect.gen(function* () {
					const service = yield* seed
					const all = yield* service.triage(INTERNAL_ADMIN, { limit: 10 })
					const paged = yield* Effect.reduce(
						Arr.range(1, 4),
						() => [] as typeof all,
						(seen) =>
							service
								.triage(INTERNAL_ADMIN, { limit: 1, before: seen[seen.length - 1] })
								.pipe(Effect.map((page) => [...seen, ...page])),
					)
					assert.deepStrictEqual(paged, all)
				}),
			),
		)
	})

	describe("setStatus", () => {
		const MAINTAINER = { ...INTERNAL_ADMIN, userId: Schema.decodeSync(UserId)("user_maintainer") }
		const SECOND = { ...INTERNAL_ADMIN, userId: Schema.decodeSync(UserId)("user_second") }
		const submitted = Effect.gen(function* () {
			const service = yield* AgentFeedbackService
			const feedback = yield* service.submit(ORG, USER, {
				kind: "bug",
				summary: "run_sql rejects a valid query",
				reason: "Needed a count",
				agent: { type: "coding_agent" },
				source: "mcp",
			})
			return { service, id: feedback.id }
		})

		it.effect("marks another org's report done once, and open again", () =>
			provide(
				Effect.gen(function* () {
					const { service, id } = yield* submitted
					const count = (status: "open" | "done") =>
						service
							.triage(INTERNAL_ADMIN, { limit: 10, status })
							.pipe(Effect.map((rows) => rows.length))
					assert.deepStrictEqual([yield* count("open"), yield* count("done")], [1, 0])

					const first = yield* service.setStatus(MAINTAINER, id, "done")
					assert.isTrue(first.changed)
					assert.strictEqual(first.feedback.done?.by, MAINTAINER.userId)
					assert.deepStrictEqual([yield* count("open"), yield* count("done")], [0, 1])

					// A second admin's click does not take over who did it.
					yield* TestClock.adjust("1 minute")
					const second = yield* service.setStatus(SECOND, id, "done")
					assert.isFalse(second.changed)
					assert.deepStrictEqual(second.feedback.done, first.feedback.done)

					const reopened = yield* service.setStatus(SECOND, id, "open")
					assert.isTrue(reopened.changed)
					assert.strictEqual(reopened.feedback.done, null)
					assert.isFalse((yield* service.setStatus(SECOND, id, "open")).changed)
				}),
			),
		)

		it.effect("refuses everyone but an admin of Maple's org, and changes nothing", () =>
			provide(
				Effect.gen(function* () {
					const { service, id } = yield* submitted
					const callers = [
						{ ...MAINTAINER, orgId: ORG },
						{ ...MAINTAINER, permissions: Policy.grantsOf(["org:engineer"]) },
					]
					const tags = yield* Effect.forEach(callers, (caller) =>
						service.setStatus(caller, id, "done").pipe(
							Effect.flip,
							Effect.map((error) => error._tag),
						),
					)
					assert.deepStrictEqual(tags, [
						"@maple/http/errors/AgentFeedbackTriageForbiddenError",
						"@maple/http/errors/AgentFeedbackTriageForbiddenError",
					])
					const [row] = yield* service.triage(INTERNAL_ADMIN, { limit: 10 })
					assert.strictEqual(row?.done, null)
				}),
			),
		)

		it.effect("answers an unknown report with not found", () =>
			provide(
				Effect.gen(function* () {
					const { service } = yield* submitted
					const error = yield* Effect.flip(
						service.setStatus(
							MAINTAINER,
							Schema.decodeSync(AgentFeedbackId)("00000000-0000-4000-8000-000000000000"),
							"done",
						),
					)
					assert.strictEqual(error._tag, "@maple/http/errors/AgentFeedbackNotFoundError")
				}),
			),
		)
	})
})
