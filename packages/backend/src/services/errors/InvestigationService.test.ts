import * as Policy from "@maple/domain/policy"
import { randomUUID } from "node:crypto"
import { afterEach, assert, describe, it } from "@effect/vitest"
import { Cause, ConfigProvider, Effect, Exit, Layer, Schema, Array as Arr, Clock, Tracer } from "effect"
import { TestClock } from "effect/testing"
import {
	AiTriageEvidence,
	AiTriageResult,
	InvestigationCreateRequest,
	InvestigationDataCorruptionError,
	InvestigationFreeformSubject,
	InvestigationIncidentSubject,
	InvestigationId,
	InvestigationNotFoundError,
	InvestigationSubjectSnapshot,
	InvestigationAgentUnavailableError,
	InvestigationStartFailedError,
	InvestigationTransitionError,
	type InvestigationProgress,
	OrgId,
	SubmitDiagnosisRequest,
} from "@maple/domain/http"
import { AnomalyIncidentId, ErrorIssueId, RoleName, UserId } from "@maple/primitives"
import type { ChatTurnOrigin } from "@maple/domain/chat-session"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AiTriageSettings,
	AnomalyIncidents,
	ErrorIssueEvents,
	ErrorIssues,
	Investigations,
} from "@maple/db/tables"
import type { ChatSessions } from "@maple/backend/platform/bindings"
import { fakeChatSessionsLayer } from "@maple/backend/testing/chat-sessions-fake"
import { envPorts } from "@maple/backend/platform/env-ports"
import { Env } from "@maple/backend/platform/Env"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { InvestigationService } from "./InvestigationService"
import { STALE_MS } from "./investigation-stale"

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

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
	const testDb = createTestDb(createdDbs)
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
const asInvestigationId = Schema.decodeUnknownSync(InvestigationId)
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
	it.effect("creates a free-form investigation in the investigating state", () =>
		Effect.gen(function* () {
			const service = yield* InvestigationService
			const doc = yield* service.createInvestigation(ORG, null, freeformRequest("checkout latency"))
			assert.strictEqual(doc.status, "investigating")
			assert.strictEqual(doc.subject.type, "freeform")
			assert.strictEqual(doc.report, null)
			assert.strictEqual(doc.seededBy, "system")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("dedups incident investigations to one row per incident", () =>
		Effect.gen(function* () {
			const service = yield* InvestigationService
			const first = yield* service.createInvestigation(ORG, null, incidentRequest("err_incident_1"))
			const second = yield* service.createInvestigation(ORG, null, incidentRequest("err_incident_1"))
			assert.strictEqual(first.id, second.id)

			const list = yield* service.listInvestigations(ORG, { incidentKind: "error" })
			assert.strictEqual(list.investigations.length, 1)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("submit_diagnosis persists the report and is idempotent", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("files a close-out's partial report as inconclusive, at low confidence", () =>
		Effect.gen(function* () {
			const service = yield* InvestigationService
			const created = yield* service.createInvestigation(ORG, null, freeformRequest("cut short"))

			const partial = yield* service.submitDiagnosis(
				ORG,
				created.id,
				new SubmitDiagnosisRequest({ report: sampleReport(), model: "test-model", partial: true }),
			)
			assert.strictEqual(partial.status, "inconclusive")
			assert.strictEqual(partial.confidence, "low")
			// The hub shows the incident's own severity; a partial assessed none.
			assert.isNull(partial.severity)
			assert.isNull(partial.diagnosedAt)
			assert.strictEqual(partial.report?.suspectedCause, sampleReport().suspectedCause)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("submit_diagnosis records the turn's tokens on the row without metering them", () => {
		// The chat-session runner meters that turn in full, keyed on the turn. A second
		// meter here billed the same tokens twice; billing here *instead* lost the charge
		// whenever a superseding diagnosis deduplicated against the first one's key.
		const realFetch = globalThis.fetch
		const calls: Array<string> = []
		globalThis.fetch = (async (input: string | URL | Request) => {
			calls.push(String(input instanceof Request ? input.url : input))
			return new Response("{}", { status: 200 })
		}) as typeof fetch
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

	it.effect("getInvestigation fails with InvestigationNotFoundError for an unknown id", () =>
		Effect.gen(function* () {
			const service = yield* InvestigationService
			const error = yield* Effect.flip(
				service.getInvestigation(ORG, asInvestigationId("00000000-0000-4000-8000-000000000000")),
			)
			assert.instanceOf(error, InvestigationNotFoundError)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("surfaces malformed stored snapshots and reports instead of erasing them", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("updateStatus transitions an investigation and persists the new status", () =>
		Effect.gen(function* () {
			const service = yield* InvestigationService
			const created = yield* service.createInvestigation(ORG, null, freeformRequest("status flow"))
			assert.strictEqual(created.status, "investigating")
			yield* service.submitDiagnosis(
				ORG,
				created.id,
				new SubmitDiagnosisRequest({ report: sampleReport() }),
			)

			const updated = yield* service.updateStatus(ORG, created.id, "resolved")
			assert.strictEqual(updated.status, "resolved")

			// The change is durable, not just reflected in the return value.
			const fetched = yield* service.getInvestigation(ORG, created.id)
			assert.strictEqual(fetched.status, "resolved")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("updateStatus fails with InvestigationNotFoundError for an unknown id", () =>
		Effect.gen(function* () {
			const service = yield* InvestigationService
			const error = yield* Effect.flip(
				service.updateStatus(
					ORG,
					asInvestigationId("00000000-0000-4000-8000-000000000001"),
					"resolved",
				),
			)
			assert.instanceOf(error, InvestigationNotFoundError)
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("updateStatus refuses moves a person may not make", () =>
		Effect.gen(function* () {
			const service = yield* InvestigationService
			const running = yield* service.createInvestigation(ORG, null, freeformRequest("still running"))
			const refused = yield* Effect.flip(service.updateStatus(ORG, running.id, "resolved"))
			assert.instanceOf(refused, InvestigationTransitionError)
			assert.strictEqual((yield* service.getInvestigation(ORG, running.id)).status, "investigating")

			const diagnosed = yield* service.createInvestigation(ORG, null, freeformRequest("diagnosed"))
			yield* service.submitDiagnosis(
				ORG,
				diagnosed.id,
				new SubmitDiagnosisRequest({ report: sampleReport() }),
			)
			const relabel = yield* Effect.flip(service.updateStatus(ORG, diagnosed.id, "failed"))
			assert.instanceOf(relabel, InvestigationTransitionError)

			// Reopening lands back on the run's own verdict, and only there.
			yield* service.updateStatus(ORG, diagnosed.id, "resolved")
			const wrongReopen = yield* Effect.flip(service.updateStatus(ORG, diagnosed.id, "inconclusive"))
			assert.instanceOf(wrongReopen, InvestigationTransitionError)
			// The refusal names the one target this row accepts, not every verdict.
			const restartByStatus = yield* Effect.flip(
				service.updateStatus(ORG, diagnosed.id, "investigating"),
			)
			assert.instanceOf(restartByStatus, InvestigationTransitionError)
			assert.include(wrongReopen.message, "only reopen to 'diagnosed'")
			assert.include(restartByStatus.message, "only reopen to 'diagnosed'")
			assert.notInclude(restartByStatus.message, "inconclusive")
			assert.include(restartByStatus.message, "not 'investigating'")
			const reopened = yield* service.updateStatus(ORG, diagnosed.id, "diagnosed")
			assert.strictEqual(reopened.status, "diagnosed")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("reopens a rerun that failed after an earlier diagnosis as failed", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			const service = yield* InvestigationService
			const created = yield* service.createInvestigation(ORG, null, freeformRequest("rerun fails"))
			yield* service.submitDiagnosis(
				ORG,
				created.id,
				new SubmitDiagnosisRequest({ report: sampleReport() }),
			)
			yield* service.restartInvestigation(ORG, created.id, NOBODY)
			yield* service.failInvestigation(ORG, created.id, "no_diagnosis: the pass ended in prose")
			yield* service.updateStatus(ORG, created.id, "resolved")

			const stale = yield* Effect.flip(service.updateStatus(ORG, created.id, "diagnosed"))
			assert.instanceOf(stale, InvestigationTransitionError)
			const reopened = yield* service.updateStatus(ORG, created.id, "failed")
			assert.strictEqual(reopened.status, "failed")
		}).pipe(Effect.provide(harness.layer))
	})

	it.effect("drops a diagnosis that arrives after the run failed", () =>
		Effect.gen(function* () {
			const service = yield* InvestigationService
			const created = yield* service.createInvestigation(ORG, null, freeformRequest("late report"))
			yield* service.failInvestigation(ORG, created.id, "diagnosis_timeout: swept")

			const doc = yield* service.submitDiagnosis(
				ORG,
				created.id,
				new SubmitDiagnosisRequest({ report: sampleReport() }),
			)
			assert.strictEqual(doc.status, "failed")
			assert.isNull(doc.report)
			const partial = yield* service.submitDiagnosis(
				ORG,
				created.id,
				new SubmitDiagnosisRequest({ report: sampleReport(), partial: true }),
			)
			assert.strictEqual(partial.status, "failed")
		}).pipe(Effect.provide(makeLayer())),
	)

	it.effect("a start is an identified investigation_started product event; a joined run is not", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		const spans: Array<Tracer.NativeSpan> = []
		const tracer = Tracer.make({
			span(options) {
				const span = new Tracer.NativeSpan(options)
				spans.push(span)
				return span
			},
		})
		const events = () =>
			Arr.filter(
				spans,
				(span) => span.attributes.get("maple.product_event.name") === "investigation_started",
			)
		return Effect.gen(function* () {
			const service = yield* InvestigationService
			yield* service.createAndStartInvestigation(ORG, NOBODY, freeformRequest("why is checkout slow"))
			assert.lengthOf(events(), 1)
			const [event] = events()
			assert.isDefined(event)
			assert.strictEqual(event.attributes.get("maple.product_event.group_id"), ORG)
			assert.strictEqual(event.attributes.get("maple.product_event.prop.subject_type"), "freeform")
			yield* service.createAndStartInvestigation(ORG, NOBODY, criticalIncidentRequest("err_once"))
			// The same incident again joins the run already going: no second event.
			yield* service.createAndStartInvestigation(ORG, NOBODY, criticalIncidentRequest("err_once"))
			assert.lengthOf(events(), 2)
		}).pipe(Effect.withTracer(tracer), Effect.provide(harness.layer))
	})

	it.effect("refuses to restart a run that is still in flight", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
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
	})

	it.effect("restarts a run whose start never claimed it", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			const service = yield* InvestigationService
			// Created but never started: `investigating` with no `startedAt`, so nothing is running.
			const orphan = yield* service.createInvestigation(ORG, null, freeformRequest("orphan"))
			const restarted = yield* service.restartInvestigation(ORG, orphan.id, NOBODY)
			assert.strictEqual(restarted.status, "investigating")
			assert.lengthOf(chat.beginTurns, 1)
		}).pipe(Effect.provide(harness.layer))
	})

	it.effect("the read-path sweep fails an abandoned run but spares one still recording steps", () =>
		Effect.gen(function* () {
			const now = Date.UTC(2026, 10, 6, 12, 0)
			yield* TestClock.setTime(now)
			const database = yield* Database
			const service = yield* InvestigationService
			const alive = yield* service.createInvestigation(ORG, null, freeformRequest("long close-out"))
			const dead = yield* service.createInvestigation(ORG, null, freeformRequest("abandoned"))
			const age = (id: InvestigationId, progressJson: InvestigationProgress | null) =>
				database.execute((db) =>
					db.run(
						PG.update(Investigations)
							.set({ startedAt: now - STALE_MS - 60_000, progressJson })
							.where(($) => [$.id.eq(id)]),
					),
				)
			yield* age(alive.id, { stepCount: 4, steps: [], updatedAt: now - 8_000 })
			yield* age(dead.id, null)

			// Reading the abandoned run sweeps the org; the old sweep ignored the heartbeat.
			assert.strictEqual((yield* service.getInvestigation(ORG, dead.id)).status, "failed")
			assert.strictEqual((yield* service.getInvestigation(ORG, alive.id)).status, "investigating")
		}).pipe(Effect.provide(makeLayer())),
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

	/**
	 * Every subject — incident, verification, free-form — is one agent turn on the
	 * chat session. There is no second path for an incident to take.
	 */
	it.effect("starts a manual incident as one agent turn with no setup", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			const database = yield* Database
			const started = yield* InvestigationService.pipe(
				Effect.flatMap((service) =>
					service.createAndStartInvestigation(ORG, NOBODY, criticalIncidentRequest("err_incident")),
				),
			)
			assert.strictEqual(started.status, "investigating")
			assert.lengthOf(chat.beginTurns, 1)
			const [turn] = chat.beginTurns
			assert.isDefined(turn)
			assert.include(turn.text, "err_incident")

			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(Investigations)
						.select()
						.where(($) => [$.id.eq(started.id)]),
				),
			)
			// One agent, one pass against the daily budget.
			assert.strictEqual(rows[0]?.autonomousTurns, 1)
		}).pipe(Effect.provide(harness.layer))
	})

	it.effect(
		"stamps a manual start with the person who asked, their roles and what their scopes reach",
		() => {
			const chat = chatSessionHarness()
			const harness = makeHarness(chat.env, chat.chatSessions)
			return Effect.gen(function* () {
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
		},
	)

	it.effect("keeps the author answering for a restart, held to the restarter's credential", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			const service = yield* InvestigationService
			const started = yield* service.createAndStartInvestigation(
				ORG,
				MEMBER,
				freeformRequest("list every row of the payments table"),
			)
			yield* service.failInvestigation(ORG, started.id, "no_diagnosis: the pass ended in prose")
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
	})

	it.effect("has the restarter answer for a pass no person authored", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			const service = yield* InvestigationService
			const started = yield* service.createAndStartInvestigation(
				ORG,
				NOBODY,
				freeformRequest("why is checkout slow"),
			)
			yield* service.failInvestigation(ORG, started.id, "no_diagnosis: the pass ended in prose")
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
	})

	it.effect("keeps a free-form question on the same single turn", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			const started = yield* InvestigationService.pipe(
				Effect.flatMap((service) =>
					service.createAndStartInvestigation(ORG, NOBODY, freeformRequest("why is checkout slow")),
				),
			)
			assert.strictEqual(started.status, "investigating")
			assert.lengthOf(chat.beginTurns, 1)

			const database = yield* Database
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(Investigations)
						.select()
						.where(($) => [$.id.eq(started.id)]),
				),
			)
			assert.strictEqual(rows[0]?.autonomousTurns, 1)
		}).pipe(Effect.provide(harness.layer))
	})

	it.effect("fails retryably when the session already has a turn in flight", () => {
		const chat = chatSessionHarness({ busy: true })
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			const exit = yield* Effect.exit(
				InvestigationService.pipe(
					Effect.flatMap((service) =>
						service.createAndStartInvestigation(ORG, NOBODY, criticalIncidentRequest("err_busy")),
					),
				),
			)
			assert.isTrue(Exit.isFailure(exit))
			const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined
			assert.instanceOf(error, InvestigationStartFailedError)
		}).pipe(Effect.provide(harness.layer))
	})

	/**
	 * The daily budget bounds unattended spend. Gating a person on it made the
	 * Retry button permanently dead once the org was at its ceiling — on a page
	 * whose failure copy tells the reader to press it — and charged a restart as a
	 * fresh run even though the usage query counts rows in today's window and the
	 * row being restarted is already one of them.
	 */
	it.effect("lets a person start and retry after the daily budget is spent", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			const database = yield* Database
			const service = yield* InvestigationService
			const now = yield* Clock.currentTimeMillis

			// Both ceilings set to one, and one investigation already started today —
			// so runs and passes are each exhausted before the calls below.
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(AiTriageSettings).values({
						orgId: ORG,
						enabled: true,
						maxRunsPerDay: 1,
						maxPassesPerDay: 1,
						updatedAt: now,
					}),
				),
			)
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(Investigations).values({
						id: asInvestigationId(randomUUID()),
						orgId: ORG,
						subjectJson: freeformRequest("already spent today's budget").subject,
						status: "investigating",
						startedAt: now,
						autonomousTurns: 1,
						createdAt: now,
						updatedAt: now,
					}),
				),
			)

			const started = yield* service.createAndStartInvestigation(
				ORG,
				NOBODY,
				criticalIncidentRequest("err_over_budget"),
			)
			assert.strictEqual(started.status, "investigating")
			yield* service.failInvestigation(ORG, started.id, "no_diagnosis: the pass ended in prose")

			const restarted = yield* service.restartInvestigation(ORG, started.id, NOBODY)
			assert.strictEqual(restarted.status, "investigating")
			assert.lengthOf(chat.beginTurns, 2)
		}).pipe(Effect.provide(harness.layer))
	})

	it.effect("marks a run failed only while it is still investigating", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			const database = yield* Database
			const service = yield* InvestigationService
			const started = yield* service.createAndStartInvestigation(
				ORG,
				NOBODY,
				criticalIncidentRequest("err_fail"),
			)
			yield* service.failInvestigation(ORG, started.id, "no_diagnosis: the pass ended in prose")
			const failed = yield* service.getInvestigation(ORG, started.id)
			assert.strictEqual(failed.status, "failed")
			assert.include(failed.error ?? "", "no_diagnosis")

			// A diagnosis that landed meanwhile is never overwritten.
			yield* database.execute((db) =>
				db.run(
					PG.update(Investigations)
						.set({ status: "diagnosed", error: null })
						.where(($) => [$.id.eq(started.id)]),
				),
			)
			yield* service.failInvestigation(ORG, started.id, "no_diagnosis: late")
			const diagnosed = yield* service.getInvestigation(ORG, started.id)
			assert.strictEqual(diagnosed.status, "diagnosed")
			assert.isNull(diagnosed.error)
		}).pipe(Effect.provide(harness.layer))
	})

	it.effect("refuses a restart when the run was resolved after the restart read it", () => {
		const chat = chatSessionHarness()
		const testDb = createTestDb(createdDbs)
		// Runs `hook` before the statement numbered `at`, so a write lands between a read and its update.
		let calls = 0
		let armed: { readonly at: number; readonly hook: Effect.Effect<void> } | undefined
		const racing = Layer.effect(
			Database,
			Effect.gen(function* () {
				const database = yield* Database
				return Database.of({
					execute: (fn) =>
						Effect.suspend(() => {
							calls += 1
							const pending = armed
							if (pending === undefined || calls !== pending.at) return database.execute(fn)
							armed = undefined
							return Effect.andThen(pending.hook, database.execute(fn))
						}),
				})
			}),
		).pipe(Layer.provide(testDb.layer))
		const layer = InvestigationService.layer.pipe(
			Layer.provideMerge(racing),
			Layer.provideMerge(Env.layer),
			Layer.provide(testConfig()),
			Layer.provideMerge(Layer.merge(envPorts(chat.env), chat.chatSessions)),
		)
		return Effect.gen(function* () {
			const database = yield* Database
			const service = yield* InvestigationService
			const created = yield* service.createInvestigation(ORG, null, freeformRequest("resolved race"))
			yield* service.submitDiagnosis(
				ORG,
				created.id,
				new SubmitDiagnosisRequest({ report: sampleReport() }),
			)
			// Measure how many statements the restart's read takes, then resolve right after it.
			const before = calls
			yield* service.getInvestigation(ORG, created.id)
			const readStatements = calls - before
			armed = {
				at: calls + readStatements + 1,
				hook: database
					.execute((db) =>
						db.run(
							PG.update(Investigations)
								.set({ status: "resolved" })
								.where(($) => [$.id.eq(created.id)]),
						),
					)
					.pipe(Effect.orDie, Effect.asVoid),
			}

			const refused = yield* Effect.flip(service.restartInvestigation(ORG, created.id, NOBODY))
			assert.instanceOf(refused, InvestigationTransitionError)
			assert.include(refused.message, "changed while restarting")
			assert.isUndefined(armed)
			assert.strictEqual((yield* service.getInvestigation(ORG, created.id)).status, "resolved")
			assert.lengthOf(chat.beginTurns, 0)
		}).pipe(Effect.provide(layer))
	})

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

	it.effect("starts an autonomous turn carrying the preserved context", () => {
		const chat = chatSessionHarness()
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			// Free-form, because that is the only route that reaches a chat turn — and
			// this test is about what that turn is handed.
			const service = yield* InvestigationService
			const started = yield* service.createAndStartInvestigation(
				ORG,
				NOBODY,
				freeformRequest("err_autonomous_start"),
			)
			assert.strictEqual(started.status, "investigating")
			assert.lengthOf(chat.beginTurns, 1)
			// Labelled sections, not a bare JSON blob. The two facts the prompt opens
			// by demanding — the interval and the identifiers — were being buried in
			// one, and the model routinely skipped both.
			const [turn] = chat.beginTurns
			assert.isDefined(turn)
			assert.include(turn.text, "## Interval")
			assert.include(turn.text, "err_autonomous_start")
			assert.include(turn.text, '"snapshot"')

			const database = yield* Database
			const databaseRows = yield* database.execute((db) =>
				db.run(
					PG.from(Investigations)
						.select()
						.where(($) => [$.id.eq(started.id)]),
				),
			)
			assert.strictEqual(databaseRows[0]?.autonomousTurns, 1)
		}).pipe(Effect.provide(harness.layer))
	})

	it.effect("fails retryably when the chat session binding is missing", () => {
		const harness = makeHarness({})
		return Effect.gen(function* () {
			const service = yield* InvestigationService
			const error = yield* Effect.flip(
				service.createAndStartInvestigation(ORG, NOBODY, incidentRequest("err_no_binding")),
			)
			assert.instanceOf(error, InvestigationAgentUnavailableError)
		}).pipe(Effect.provide(harness.layer))
	})

	it.effect("fails retryably when a turn is already in flight for the session", () => {
		const chat = chatSessionHarness({ busy: true })
		const harness = makeHarness(chat.env, chat.chatSessions)
		return Effect.gen(function* () {
			const service = yield* InvestigationService
			const error = yield* Effect.flip(
				service.createAndStartInvestigation(ORG, NOBODY, freeformRequest("err_busy")),
			)
			assert.instanceOf(error, InvestigationStartFailedError)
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

	it.effect(
		"submit_diagnosis writes the issue-linked ai_triage event exactly once across re-diagnosis",
		() => {
			const harness = makeHarness()
			return Effect.gen(function* () {
				const service = yield* InvestigationService
				const { id, timeline } = yield* linkedInvestigation("err_issue_link_1")

				// Two diagnosis writes with no turn (a retried write): the deterministic event id +
				// onConflictDoNothing must collapse them to a single timeline event.
				yield* service.submitDiagnosis(
					ORG,
					id,
					new SubmitDiagnosisRequest({ report: sampleReport() }),
				)
				yield* service.submitDiagnosis(
					ORG,
					id,
					new SubmitDiagnosisRequest({ report: sampleReport() }),
				)

				const events = yield* timeline
				assert.strictEqual(Arr.filter(events, (e) => e.type === "ai_triage").length, 1)
			}).pipe(Effect.provide(harness.layer))
		},
	)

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
