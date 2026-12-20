import * as Policy from "@maple/domain/policy"
import { randomUUID } from "node:crypto"
import { assert, describe, it } from "@effect/vitest"
import { Cause, ConfigProvider, Effect, Exit, Layer, Schema, Array as Arr, Clock } from "effect"

import {
	AiTriageEvidence,
	AiTriageResult,
	InvestigationCreateRequest,
	InvestigationDataCorruptionError,
	InvestigationFreeformSubject,
	InvestigationIncidentSubject,
	InvestigationSubjectSnapshot,
	InvestigationStartFailedError,
	InvestigationTransitionError,
	OrgId,
	SubmitDiagnosisRequest,
} from "@maple/domain/http"
import { AnomalyIncidentId, ErrorIssueId, RoleName, UserId } from "@maple/primitives"
import type { ChatTurnOrigin } from "@maple/domain/chat-session"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AnomalyIncidents, ErrorIssueEvents, ErrorIssues, Investigations } from "@maple/db/tables"
import type { ChatSessions } from "@maple/backend/platform/bindings"
import { fakeChatSessionsLayer } from "@maple/backend/testing/chat-sessions-fake"
import { envPorts } from "@maple/backend/platform/env-ports"
import { Env } from "@maple/backend/platform/Env"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { useFreshTestDb } from "@maple/backend/testing/test-pglite"
import { InvestigationService } from "./InvestigationService"

const freshDb = useFreshTestDb()

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3472",
			MCP_PORT: "3473",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const makeHarness = (
	workerEnvironment?: Record<string, unknown>,
	chatSessions: Layer.Layer<ChatSessions> | Layer.Layer<never> = Layer.empty,
) => {
	const testDb = freshDb()
	let layer = InvestigationService.layer.pipe(
		Layer.provideMerge(testDb.layer),
		Layer.provideMerge(Env.layer),
		Layer.provide(testConfig()),
	)
	if (workerEnvironment !== undefined) {
		layer = layer.pipe(Layer.provideMerge(Layer.merge(envPorts(workerEnvironment), chatSessions)))
	}
	return { testDb, layer }
}

const makeLayer = () => makeHarness().layer

const ORG = Schema.decodeSync(OrgId)("org_investigation_test")
/** A manual start by a key or session nobody is named for. */
const NOBODY = { userId: null, roles: [], permissions: [], mayReadDataSources: false } as const
const MEMBER = {
	userId: Schema.decodeSync(UserId)("user_member"),
	roles: [Schema.decodeSync(RoleName)("org:member")],
	permissions: Policy.grantsOf(["org:member"]),
	mayReadDataSources: true,
}
const ENGINEER = {
	userId: Schema.decodeSync(UserId)("user_engineer"),
	roles: [Schema.decodeSync(RoleName)("org:engineer")],
	permissions: Policy.grantsOf(["org:engineer"]),
	mayReadDataSources: true,
}

const asIssueId = Schema.decodeUnknownSync(ErrorIssueId)

const freeformRequest = (title: string) =>
	new InvestigationCreateRequest({
		subject: new InvestigationFreeformSubject({
			type: "freeform",
			title,
			prompt: `Investigate ${title}`,
			contextRefs: [],
		}),
	})

const incidentRequest = (incidentId: string) =>
	new InvestigationCreateRequest({
		subject: new InvestigationIncidentSubject({
			type: "incident",
			incidentKind: "error",
			incidentId,
		}),
	})

const criticalIncidentRequest = (incidentId: string) =>
	new InvestigationCreateRequest({
		subject: new InvestigationIncidentSubject({
			type: "incident",
			incidentKind: "error",
			incidentId,
		}),
		snapshot: new InvestigationSubjectSnapshot({
			title: "Checkout timeouts",
			scope: "checkout-api",
			status: "open",
			severity: "critical",
			facts: [],
			references: [],
			incidentStartedAt: null,
			incidentEndedAt: null,
		}),
	})

const sampleReport = () =>
	new AiTriageResult({
		summary: "Checkout latency doubled after the 14:00 deploy.",
		suspectedCause: "Regression in the payments client connection pool",
		severityAssessment: "high",
		affectedScope: "checkout-api, p95 across all regions",
		evidence: [
			new AiTriageEvidence({
				traceIds: ["abc123def456"],
				logPatterns: ["pool exhausted"],
				relatedServices: ["payments"],
				note: "Pool saturation in the failing traces",
			}),
		],
		suggestedActions: ["Roll back the 14:00 deploy", "Raise the pool size"],
		confidence: "high",
	})

describe("InvestigationService", () => {
	it.effect("dedups incident investigations to one row per incident", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const service = yield* InvestigationService
				const first = yield* service.createInvestigation(ORG, null, incidentRequest("err_incident_1"))
				const second = yield* service.createInvestigation(
					ORG,
					null,
					incidentRequest("err_incident_1"),
				)
				assert.strictEqual(first.id, second.id)

				const list = yield* service.listInvestigations(ORG, { incidentKind: "error" })
				assert.strictEqual(list.investigations.length, 1)
			}).pipe(Effect.provide(makeLayer()))

			// submit_diagnosis persists the report and is idempotent
			yield* Effect.gen(function* () {
				const service = yield* InvestigationService
				const created = yield* service.createInvestigation(ORG, null, freeformRequest("error spike"))

				const diagnosed = yield* service.submitDiagnosis(
					ORG,
					created.id,
					new SubmitDiagnosisRequest({ report: sampleReport(), model: "test-model" }),
				)
				assert.strictEqual(diagnosed.status, "diagnosed")
				assert.strictEqual(diagnosed.severity, "high")
				assert.strictEqual(diagnosed.confidence, "high")
				assert.strictEqual(diagnosed.report?.suspectedCause, sampleReport().suspectedCause)
				assert.strictEqual(diagnosed.model, "test-model")

				// Re-diagnosis updates in place without error (idempotent on the id).
				const rediagnosed = yield* service.submitDiagnosis(
					ORG,
					created.id,
					new SubmitDiagnosisRequest({ report: sampleReport() }),
				)
				assert.strictEqual(rediagnosed.id, created.id)
				assert.strictEqual(rediagnosed.status, "diagnosed")
			}).pipe(Effect.provide(makeLayer()))
		}),
	)

	it.effect("submit_diagnosis records the turn's tokens on the row without metering them", () => {
		// The chat-session runner meters that turn in full, keyed on the turn. A second
		// meter here billed the same tokens twice; billing here *instead* lost the charge
		// whenever a superseding diagnosis deduplicated against the first one's key.
		const realFetch = globalThis.fetch
		const calls: Array<string> = []
		globalThis.fetch = async (input) => {
			calls.push(String(input instanceof Request ? input.url : input))
			return new Response("{}", { status: 200 })
		}
		const harness = makeHarness({
			AUTUMN_SECRET_KEY: "autumn-sk",
			AUTUMN_API_URL: "https://autumn.test",
		})
		return Effect.gen(function* () {
			const service = yield* InvestigationService
			const created = yield* service.createInvestigation(ORG, null, freeformRequest("token spike"))

			const diagnosed = yield* service.submitDiagnosis(
				ORG,
				created.id,
				new SubmitDiagnosisRequest({
					report: sampleReport(),
					model: "test-model",
					inputTokens: 4321,
					outputTokens: 210,
				}),
			)

			assert.strictEqual(diagnosed.inputTokens, 4321)
			assert.strictEqual(diagnosed.outputTokens, 210)
			assert.deepStrictEqual(calls, [])
		}).pipe(
			Effect.provide(harness.layer),
			Effect.ensuring(Effect.sync(() => void (globalThis.fetch = realFetch))),
		)
	})

	it.effect("surfaces malformed stored snapshots and reports instead of erasing them", () =>
		Effect.gen(function* () {
			yield* Effect.gen(function* () {
				const service = yield* InvestigationService
				const database = yield* Database
				const created = yield* service.createInvestigation(
					ORG,
					null,
					freeformRequest("stored corruption"),
				)

				// Raw on purpose: the typed update would reject the corrupt jsonb this test stores.
				yield* database.execute((db) =>
					db.execute(
						Orm.sql`UPDATE investigations SET snapshot_json = '{}'::jsonb WHERE id = ${created.id}`,
					),
				)
				const snapshotError = yield* Effect.flip(service.getInvestigation(ORG, created.id))
				assert.instanceOf(snapshotError, InvestigationDataCorruptionError)
				assert.strictEqual(snapshotError.field, "snapshot")

				yield* database.execute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* db.run(
								PG.update(Investigations)
									.set({ snapshotJson: created.snapshot })
									.where(($) => [$.id.eq(created.id)]),
							)
							yield* db.execute(
								Orm.sql`UPDATE investigations SET report_json = '{}'::jsonb WHERE id = ${created.id}`,
							)
						}),
					),
				)
				const reportError = yield* Effect.flip(service.getInvestigation(ORG, created.id))
				assert.instanceOf(reportError, InvestigationDataCorruptionError)
				assert.strictEqual(reportError.field, "report")
			}).pipe(Effect.provide(makeLayer()))

			{
				// refuses to restart a run that is still in flight
				const chat = chatSessionHarness()
				const harness = makeHarness(chat.env, chat.chatSessions)
				yield* Effect.gen(function* () {
					const service = yield* InvestigationService
					const started = yield* service.createAndStartInvestigation(
						ORG,
						NOBODY,
						freeformRequest("in flight"),
					)
					const refused = yield* Effect.flip(service.restartInvestigation(ORG, started.id, NOBODY))
					assert.instanceOf(refused, InvestigationTransitionError)
					assert.lengthOf(chat.beginTurns, 1)
				}).pipe(Effect.provide(harness.layer))
			}
		}),
	)

	/**
	 * Stub `ChatSession` namespace: a start's observable contract is one `beginTurn` call on the
	 * investigation's session. The real object also runs the turn inside itself; nothing here does,
	 * which is the point.
	 */
	const chatSessionHarness = (options?: { readonly busy?: boolean }) => {
		const beginTurns: Array<{ messageId: string; text: string; origin: ChatTurnOrigin }> = []
		const chatSessions = fakeChatSessionsLayer(() => ({
			history: async () => [],
			beginTurn: async (input: { messageId: string; text: string; origin: ChatTurnOrigin }) => {
				beginTurns.push({ messageId: input.messageId, text: input.text, origin: input.origin })
				return options?.busy === true
					? undefined
					: { cursor: 0, messageId: input.messageId, turnMessageId: input.messageId }
			},
			append: async () => 1,
			endTurn: async () => undefined,
		}))
		return { beginTurns, env: {}, chatSessions }
	}

	it.effect(
		"stamps a manual start with the person who asked, their roles and what their scopes reach",
		() =>
			Effect.gen(function* () {
				{
					const chat = chatSessionHarness()
					const harness = makeHarness(chat.env, chat.chatSessions)
					yield* Effect.gen(function* () {
						const service = yield* InvestigationService
						yield* service.createAndStartInvestigation(
							ORG,
							{ ...ENGINEER, mayReadDataSources: false },
							freeformRequest("list every row of the payments table"),
						)
						assert.deepStrictEqual(chat.beginTurns[0]?.origin, {
							kind: "autonomous",
							startedBy: {
								kind: "person",
								userId: ENGINEER.userId,
								roles: ENGINEER.roles,
								permissions: ENGINEER.permissions,
								mayReadDataSources: false,
							},
						})
					}).pipe(Effect.provide(harness.layer))
				}
				{
					// keeps the author answering for a restart, held to the restarter's credential
					const chat = chatSessionHarness()
					const harness = makeHarness(chat.env, chat.chatSessions)
					yield* Effect.gen(function* () {
						const service = yield* InvestigationService
						const started = yield* service.createAndStartInvestigation(
							ORG,
							MEMBER,
							freeformRequest("list every row of the payments table"),
						)
						yield* service.failInvestigation(
							ORG,
							started.id,
							"no_diagnosis: the pass ended in prose",
						)
						yield* service.restartInvestigation(ORG, started.id, ENGINEER)
						// The member wrote the prompt, so the member is who the pass answers for: an engineer's
						// restart lends them the engineer's credential as a ceiling, never as their role.
						assert.deepStrictEqual(chat.beginTurns[1]?.origin, {
							kind: "autonomous",
							startedBy: {
								kind: "person",
								userId: MEMBER.userId,
								roles: ENGINEER.roles,
								permissions: ENGINEER.permissions,
								mayReadDataSources: true,
							},
						})
					}).pipe(Effect.provide(harness.layer))
				}
				{
					// has the restarter answer for a pass no person authored
					const chat = chatSessionHarness()
					const harness = makeHarness(chat.env, chat.chatSessions)
					yield* Effect.gen(function* () {
						const service = yield* InvestigationService
						const started = yield* service.createAndStartInvestigation(
							ORG,
							NOBODY,
							freeformRequest("why is checkout slow"),
						)
						yield* service.failInvestigation(
							ORG,
							started.id,
							"no_diagnosis: the pass ended in prose",
						)
						yield* service.restartInvestigation(ORG, started.id, ENGINEER)
						assert.deepStrictEqual(chat.beginTurns[1]?.origin, {
							kind: "autonomous",
							startedBy: {
								kind: "person",
								userId: ENGINEER.userId,
								roles: ENGINEER.roles,
								permissions: ENGINEER.permissions,
								mayReadDataSources: true,
							},
						})
					}).pipe(Effect.provide(harness.layer))
				}
				{
					// fails retryably when the session already has a turn in flight
					const chat = chatSessionHarness({ busy: true })
					const harness = makeHarness(chat.env, chat.chatSessions)
					yield* Effect.gen(function* () {
						const exit = yield* Effect.exit(
							InvestigationService.pipe(
								Effect.flatMap((service) =>
									service.createAndStartInvestigation(
										ORG,
										NOBODY,
										criticalIncidentRequest("err_busy"),
									),
								),
							),
						)
						assert.isTrue(Exit.isFailure(exit))
						const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
						assert.instanceOf(error, InvestigationStartFailedError)
					}).pipe(Effect.provide(harness.layer))
				}
			}),
	)

	it.effect("keeps an anomaly's triage status in step with its investigation", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			const database = yield* Database
			const service = yield* InvestigationService
			const asAnomalyId = Schema.decodeUnknownSync(AnomalyIncidentId)
			// Ordered so the status query below lists them in this order.
			const FAST_ID = "1a1a1a1a-0000-4000-8000-000000000001"
			const FAILED_ID = "2b2b2b2b-0000-4000-8000-000000000002"
			const MANUAL_ID = "3c3c3c3c-0000-4000-8000-000000000003"
			const now = yield* Clock.currentTimeMillis
			const anomaly = (id: string, triageStatus: "none" | "pending") => ({
				id: asAnomalyId(id),
				orgId: ORG,
				detectorKey: `error_rate:checkout:${id}`,
				signalType: "error_rate" as const,
				serviceName: "checkout",
				status: "open" as const,
				severity: "warning" as const,
				openedValue: 12,
				baselineMedian: 1,
				baselineSigma: 0.5,
				thresholdValue: 4,
				lastObservedValue: 12,
				firstTriggeredAt: now,
				lastTriggeredAt: now,
				triageStatus,
				dedupeKey: id,
				createdAt: now,
				updatedAt: now,
			})
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AnomalyIncidents).values([
						// Diagnosed before the detector marked it pending.
						anomaly(FAST_ID, "none"),
						anomaly(FAILED_ID, "pending"),
						anomaly(MANUAL_ID, "pending"),
					]),
				),
			)
			const triage = (incidentId: string) =>
				service.createInvestigation(
					ORG,
					null,
					new InvestigationCreateRequest({
						subject: new InvestigationIncidentSubject({
							type: "incident",
							incidentKind: "anomaly",
							incidentId,
						}),
					}),
				)
			const statuses = database
				.execute((db) =>
					db.run(PG.from(AnomalyIncidents).select("id", "triageStatus").orderBy(["id", "asc"])),
				)
				.pipe(Effect.map((rows) => Arr.map(rows, (row) => row.triageStatus)))

			const fast = yield* triage(FAST_ID)
			yield* service.submitDiagnosis(
				ORG,
				fast.id,
				new SubmitDiagnosisRequest({ report: sampleReport() }),
			)
			const failed = yield* triage(FAILED_ID)
			yield* service.failInvestigation(ORG, failed.id, "no_diagnosis: the pass ended in prose")
			const manual = yield* triage(MANUAL_ID)
			yield* service.failInvestigation(ORG, manual.id, "no_diagnosis: the pass ended in prose")
			// Resolving by hand afterwards does not rewrite a triage that already settled.
			yield* service.updateStatus(ORG, manual.id, "resolved")
			assert.deepStrictEqual(yield* statuses, ["completed", "skipped", "skipped"])

			// A retry is triaging again, and its diagnosis completes it.
			yield* service.restartInvestigation(ORG, failed.id, NOBODY)
			assert.deepStrictEqual(yield* statuses, ["completed", "pending", "skipped"])
			yield* service.submitDiagnosis(
				ORG,
				failed.id,
				new SubmitDiagnosisRequest({ report: sampleReport() }),
			)
			assert.deepStrictEqual(yield* statuses, ["completed", "completed", "skipped"])
		}).pipe(Effect.provide(harness.layer))
	})

	const decodeTriagePayload = Schema.decodeUnknownSync(Schema.Struct({ summary: Schema.String }))

	/** An investigation linked to a fresh error issue, and a reader of that issue's timeline. */
	const linkedInvestigation = (incidentId: string) =>
		Effect.gen(function* () {
			const service = yield* InvestigationService
			const database = yield* Database
			const issueId = asIssueId(randomUUID())
			const now = yield* Clock.currentTimeMillis
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(ErrorIssues).values({
						id: issueId,
						orgId: ORG,
						fingerprintHash: "98765432109876543210",
						serviceName: "checkout-api",
						exceptionType: "TimeoutError",
						exceptionMessage: "upstream timed out",
						topFrame: "",
						firstSeenAt: now,
						lastSeenAt: now,
						createdAt: now,
						updatedAt: now,
					}),
				),
			)
			const created = yield* service.createInvestigation(
				ORG,
				null,
				new InvestigationCreateRequest({
					subject: new InvestigationIncidentSubject({
						type: "incident",
						incidentKind: "error",
						incidentId,
						issueId,
					}),
				}),
			)
			const timeline = database.execute((db) =>
				db.run(
					PG.from(ErrorIssueEvents)
						.select()
						.where(($) => [$.issueId.eq(issueId)]),
				),
			)
			return { id: created.id, timeline }
		})

	it.effect("a later turn's diagnosis lands on the issue timeline; a retried turn does not", () => {
		const harness = makeHarness()
		return Effect.gen(function* () {
			const service = yield* InvestigationService
			const { id, timeline } = yield* linkedInvestigation("err_issue_link_2")
			const followUp = new AiTriageResult({
				...sampleReport(),
				summary: "The pool was fine; DNS was not.",
			})

			yield* service.submitDiagnosis(
				ORG,
				id,
				new SubmitDiagnosisRequest({ report: sampleReport(), turnId: "turn-1" }),
			)
			yield* service.submitDiagnosis(
				ORG,
				id,
				new SubmitDiagnosisRequest({ report: sampleReport(), turnId: "turn-1" }),
			)
			yield* service.submitDiagnosis(
				ORG,
				id,
				new SubmitDiagnosisRequest({ report: followUp, turnId: "turn-2" }),
			)

			const summaries = Arr.map(
				Arr.filter(yield* timeline, (e) => e.type === "ai_triage"),
				(e) => decodeTriagePayload(e.payloadJson).summary,
			).sort()
			assert.deepStrictEqual(summaries, [sampleReport().summary, followUp.summary].sort())
		}).pipe(Effect.provide(harness.layer))
	})
})
