import { assert, describe, it } from "@effect/vitest"
import { aiCreditsUsd } from "@maple/domain/billing"
import { OrgId, UserId } from "@maple/primitives"
import { VcsRepositoryId } from "@maple/domain/http/vcs"
import {
	DEFAULT_AUDIT_MODELS,
	type SecurityAuditRunId,
	type SecurityAuditTargetId,
} from "@maple/domain/security-audit"
import type {
	AgentUsage,
	AuditEvent,
	CoverageUnit,
	EstimatedSeverity,
	Finding,
	RunMetadata,
} from "@maple/security-audit"
import { Effect, Layer, Number as Num, Option, Order, Schema, Array as Arr, Record as Rec } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import { TestClock } from "effect/testing"
import { useFreshTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { expectedAgentUsd } from "./audit-budget"
import { type OrgSpendCheck, SecurityAuditStore, type SecurityAuditStoreApi } from "./SecurityAuditStore"

const freshDb = useFreshTestDb()

/** Saves whose findings carry no estimated severity. */
const NO_ESTIMATES: ReadonlyMap<string, EstimatedSeverity> = new Map()

const orgA = Schema.decodeSync(OrgId)("org_a")
const orgB = Schema.decodeSync(OrgId)("org_b")
const user = Schema.decodeSync(UserId)("user_a")
/** A spend check no test reaches, for tests about the plan's invocations. */
const NO_SPEND_LIMIT: OrgSpendCheck = {
	since: 0,
	limitUsd: Number.MAX_SAFE_INTEGER,
	creditsLeftUsd: null,
	sandboxFeeUsd: 0,
	role: "hunter",
	expectedUsd: expectedAgentUsd(DEFAULT_AUDIT_MODELS.us),
}

const withStore = <A, E>(body: (store: SecurityAuditStoreApi, db: TestDb) => Effect.Effect<A, E>) => {
	const db = freshDb()
	return Effect.gen(function* () {
		const store = yield* SecurityAuditStore
		return yield* body(store, db)
	}).pipe(Effect.provide(SecurityAuditStore.layer.pipe(Layer.provide(db.layer))))
}

const confirmed = (fingerprint: string, overall: "low" | "high" = "high"): Finding => ({
	verdict: "confirmed",
	fingerprint,
	title: `Finding ${fingerprint}`,
	description: "rollKey looks the key up by id alone.",
	root_cause: "missing org predicate",
	intended_behavior: "scoped to the caller's org",
	trace: [],
	evidence: [],
	conditions: [],
	execution: { attacker_perspective: "member", payloads: [], instructions: [], observed_result: "rolled" },
	remediation: { strategy: "filter by org" },
	severity: {
		likelihood: { score: "medium", reason: "needs an id" },
		impact: { score: "high", reason: "cross-tenant" },
		overall_severity: overall,
	},
	confidence: { score: "high", reason: "reproduced" },
})

const rejected = (fingerprint: string): Finding => ({
	verdict: "rejected",
	fingerprint,
	title: `Claim ${fingerprint}`,
	description: "claimed bypass",
	trace: [],
	evidence: [],
	claimed_root_cause: "unchecked id",
	reason: "the gateway filters by org",
})

const lead = (fingerprint: string): Finding => ({
	verdict: "needs_validation",
	fingerprint,
	title: `Lead ${fingerprint}`,
	description: "rollKey may look the key up by id alone.",
	trace: [],
	evidence: [],
	claimed_root_cause: "unchecked id",
	blockers: ["whether the gateway filters by org is deployment configuration"],
	validation_plan: { deployment: "owner checks the gateway's key routes" },
})

type Score = EstimatedSeverity["overall_severity"]

/** Estimates by fingerprint, each with that overall severity. */
const estimates = (entries: Record<string, Score>): ReadonlyMap<string, EstimatedSeverity> =>
	new Map(
		Arr.map(Rec.toEntries(entries), ([fingerprint, overall]) => [
			fingerprint,
			{
				likelihood: { score: "medium", reason: "reachable by a member" },
				impact: { score: overall, reason: "if the gateway does not filter" },
				overall_severity: overall,
			},
		]),
	)

const unit = (coverageId: string, status: CoverageUnit["status"], wave: number): CoverageUnit => ({
	coverage_id: coverageId,
	canonical_refs: { surface: "s", boundary: "b", subsystem: "sub", attack_class: "ac" },
	surface: "s",
	boundary: "b",
	subsystem: "sub",
	attack_class: "ac",
	starting_paths: ["src/a.ts"],
	ordinary_attack_class_block: null,
	selected_companion_blocks: [],
	excluded_blocks: [],
	prior_status: "none",
	attempts: [],
	wave,
	status,
	agent_id: status === "planned" ? null : `hunter-${coverageId}`,
	reviewed_paths: [],
	local_checks: [],
	result_fingerprints: [],
	unresolved: [],
})

/** A target in `org` with one run started at `sourceRef`; returns the target and run ids. */
const seedRun = (
	store: SecurityAuditStoreApi,
	org: OrgId,
	sourceRef: string,
	targetId?: SecurityAuditTargetId,
) =>
	Effect.gen(function* () {
		const scoped = store.forOrg(org)
		const target =
			targetId ??
			(yield* scoped.createTarget({ repository: "acme/api", branch: "main", createdBy: user })).id
		// One run in progress per target: the earlier one finishes before the next starts.
		const running = yield* scoped.listRuns({ targetId: target, statuses: ["in_progress"] })
		yield* Effect.forEach(running, (r) => scoped.finishRun(r.id, { status: "complete" }), {
			discard: true,
		})
		const run = yield* scoped.startRun({ targetId: target, kind: "baseline", sourceRef })
		return { targetId: target, runId: run.id }
	})

/** What a run that ran to its end leaves behind: metadata, reports and a ledger. */
const persistRunState = (
	store: SecurityAuditStoreApi,
	org: OrgId,
	runId: SecurityAuditRunId,
	scopePaths: ReadonlyArray<string> = [],
) =>
	Effect.gen(function* () {
		const scoped = store.forOrg(org)
		yield* scoped.saveMetadata({
			run_id: runId,
			repo: "acme/api",
			target: "acme/api@main",
			source_ref: "sha-1",
			profile: "deep",
			scope_paths: scopePaths,
			budget: 40,
			execution_policy: "sandboxed-source-and-local-only",
			execution: { _tag: "Unavailable", blocker: "no sandbox" },
			prior_runs: [],
			run_status: "complete",
		})
		yield* scoped.saveReports(runId, { report: "r", findingsDetail: "d", needsValidation: "n" })
		yield* scoped.saveLedger(runId, [unit("u1", "covered", 1)])
	})

describe("SecurityAuditStore ledger", () => {
	it.effect("replaces the run's units on every save, so a replayed save changes nothing", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const { runId } = yield* seedRun(store, orgA, "sha-1")
				const scoped = store.forOrg(orgA)
				yield* scoped.saveLedger(runId, [unit("u1", "planned", 1), unit("u2", "planned", 1)])
				const next = [unit("u1", "covered", 1), unit("u3", "in_progress", 2)]
				yield* scoped.saveLedger(runId, next)
				yield* scoped.saveLedger(runId, next)
				const units = yield* scoped.listUnits(runId)
				assert.deepStrictEqual(
					Arr.map(units, (u) => [u.coverageId, u.status, u.wave, u.agentId]),
					[
						["u1", "covered", 1, "hunter-u1"],
						["u3", "in_progress", 2, "hunter-u3"],
					],
				)
				assert.deepStrictEqual(units[1]?.unit, next[1])
			}),
		),
	)
})

describe("SecurityAuditStore findings lifecycle", () => {
	it.effect("opens new fingerprints and keeps them open while later runs still find them", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const first = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(
					first.runId,
					[confirmed("f1", "high"), rejected("f2")],
					NO_ESTIMATES,
				)
				const second = yield* seedRun(store, orgA, "sha-2", first.targetId)
				yield* scoped.saveFindings(second.runId, [confirmed("f1", "low")], NO_ESTIMATES)

				const findings = yield* scoped.listFindings(first.targetId)
				const f1 = Option.getOrUndefined(Arr.findFirst(findings, (f) => f.fingerprint === "f1"))
				assert.deepStrictEqual(
					[
						f1?.status,
						f1?.overallSeverity,
						f1?.firstSeenRunId,
						f1?.lastSeenRunId,
						f1?.firstSeenRef,
						f1?.lastSeenRef,
					],
					["open", "low", first.runId, second.runId, "sha-1", "sha-2"],
				)
				const f2 = Option.getOrUndefined(Arr.findFirst(findings, (f) => f.fingerprint === "f2"))
				assert.deepStrictEqual(
					[f2?.verdict, f2?.overallSeverity, f2?.lastSeenRunId],
					["rejected", null, first.runId],
				)
			}),
		),
	)

	it.effect("reopens a fixed finding that comes back, but never a dismissed or accepted one", () =>
		withStore((store, db) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const first = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(
					first.runId,
					[confirmed("fixed"), confirmed("dismissed"), confirmed("accepted")],
					NO_ESTIMATES,
				)
				const revalidation = yield* seedRun(store, orgA, "sha-2", first.targetId)
				const marked = yield* scoped.markFixed(
					first.targetId,
					["fixed", "dismissed"],
					revalidation.runId,
				)
				// The dismissal and the acceptance are a person's decision, made outside the engine.
				yield* Effect.promise(() =>
					db.pglite.query(
						`UPDATE security_audit_findings SET status = CASE fingerprint WHEN 'dismissed' THEN 'dismissed' ELSE 'accepted_risk' END WHERE fingerprint IN ('dismissed', 'accepted')`,
					),
				)
				const afterFix = yield* scoped.listFindings(first.targetId)
				assert.deepStrictEqual(
					[
						marked,
						Option.getOrUndefined(Arr.findFirst(afterFix, (f) => f.fingerprint === "fixed"))
							?.fixedRunId,
					],
					[2, revalidation.runId],
				)

				const regression = yield* seedRun(store, orgA, "sha-3", first.targetId)
				yield* scoped.saveFindings(
					regression.runId,
					[confirmed("fixed"), confirmed("dismissed"), confirmed("accepted")],
					NO_ESTIMATES,
				)
				const findings = yield* scoped.listFindings(first.targetId)
				assert.deepStrictEqual(
					Rec.fromEntries(
						Arr.map(findings, (f) => [f.fingerprint, [f.status, f.fixedRunId, f.lastSeenRef]]),
					),
					{
						fixed: ["open", null, "sha-3"],
						dismissed: ["dismissed", revalidation.runId, "sha-3"],
						accepted: ["accepted_risk", null, "sha-3"],
					},
				)
			}),
		),
	)

	it.effect("a resave of the run replaces its findings and drops lifecycle rows only it had opened", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const first = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(first.runId, [confirmed("kept")], NO_ESTIMATES)
				const second = yield* seedRun(store, orgA, "sha-2", first.targetId)
				yield* scoped.saveFindings(
					second.runId,
					[confirmed("kept"), confirmed("draft")],
					NO_ESTIMATES,
				)
				yield* scoped.saveFindings(second.runId, [confirmed("kept")], NO_ESTIMATES)
				const findings = yield* scoped.listFindings(first.targetId)
				assert.deepStrictEqual(
					Arr.map(findings, (f) => [f.fingerprint, f.firstSeenRunId]),
					[["kept", first.runId]],
				)
			}),
		),
	)
})

describe("SecurityAuditStore estimated severity", () => {
	it.effect("hands a later run each estimated lead's level, and only this org's", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const first = yield* seedRun(store, orgA, "sha-1")
				yield* store
					.forOrg(orgA)
					.saveFindings(
						first.runId,
						[lead("scored"), lead("unscored"), confirmed("conf", "high")],
						estimates({ scored: "critical" }),
					)
				assert.deepStrictEqual(
					[...(yield* store.forOrg(orgA).listRunFindingEstimates(first.runId))],
					[["scored", "critical"]],
				)
				assert.strictEqual((yield* store.forOrg(orgB).listRunFindingEstimates(first.runId)).size, 0)
			}),
		),
	)

	it.effect(
		"stores a lead's estimate on its run and tracked rows, the latest run's on the tracked one",
		() =>
			withStore((store) =>
				Effect.gen(function* () {
					const scoped = store.forOrg(orgA)
					const first = yield* seedRun(store, orgA, "sha-1")
					// An estimate handed in for a confirmed finding is not one: only leads carry estimates.
					yield* scoped.saveFindings(
						first.runId,
						[lead("lead"), confirmed("conf", "high")],
						estimates({ lead: "high", conf: "low" }),
					)
					const second = yield* seedRun(store, orgA, "sha-2", first.targetId)
					yield* scoped.saveFindings(second.runId, [lead("lead")], estimates({ lead: "medium" }))

					const severities = (
						rows: ReadonlyArray<{
							readonly fingerprint: string
							readonly estimatedSeverity: Score | null
						}>,
					) => Rec.fromEntries(Arr.map(rows, (f) => [f.fingerprint, f.estimatedSeverity]))
					assert.deepStrictEqual(severities(yield* scoped.listRunFindingViews(first.runId)), {
						lead: "high",
						conf: null,
					})
					assert.deepStrictEqual(severities(yield* scoped.listFindings(first.targetId)), {
						lead: "medium",
						conf: null,
					})
					// The record stays the skill's own shape: the estimate lives in its column only.
					assert.deepStrictEqual(yield* scoped.listRunFindings(second.runId), [lead("lead")])
				}),
			),
	)

	it.effect(
		"orders a run's findings by effective severity, confirmed before estimated at the same one",
		() =>
			withStore((store) =>
				Effect.gen(function* () {
					const scoped = store.forOrg(orgA)
					const { runId } = yield* seedRun(store, orgA, "sha-1")
					yield* scoped.saveFindings(
						runId,
						[
							rejected("a-rejected"),
							lead("b-unestimated"),
							confirmed("c-low", "low"),
							lead("d-high"),
							confirmed("e-high", "high"),
							lead("f-critical"),
						],
						estimates({ "d-high": "high", "f-critical": "critical" }),
					)
					const rows = yield* scoped.listRunFindingViews(runId)
					assert.deepStrictEqual(
						Arr.map(rows, (f) => f.fingerprint),
						["f-critical", "e-high", "d-high", "c-low", "b-unestimated", "a-rejected"],
					)
				}),
			),
	)
})

describe("SecurityAuditStore run findings", () => {
	it.effect("lists each run's own record and severity with the target's shared triage", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const first = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(
					first.runId,
					[rejected("a-claim"), confirmed("b-low", "low"), confirmed("c-shared", "high")],
					NO_ESTIMATES,
				)
				const second = yield* seedRun(store, orgA, "sha-2", first.targetId)
				yield* scoped.saveFindings(second.runId, [confirmed("c-shared", "low")], NO_ESTIMATES)
				yield* scoped.setFindingStatus(first.targetId, "c-shared", "dismissed", "test fixture", user)

				const view = (runId: SecurityAuditRunId) =>
					scoped
						.listRunFindingViews(runId)
						.pipe(
							Effect.map((rows) =>
								Arr.map(rows, (f) => [
									f.fingerprint,
									f.verdict,
									f.overallSeverity,
									f.record.verdict === "confirmed"
										? f.record.severity.overall_severity
										: null,
									f.status,
									f.firstSeenRunId,
									f.lastSeenRunId,
								]),
							),
						)
				assert.deepStrictEqual(
					[yield* view(first.runId), yield* view(second.runId)],
					[
						[
							["c-shared", "confirmed", "high", "high", "dismissed", first.runId, second.runId],
							["b-low", "confirmed", "low", "low", "open", first.runId, first.runId],
							["a-claim", "rejected", null, null, "open", first.runId, first.runId],
						],
						[["c-shared", "confirmed", "low", "low", "dismissed", first.runId, second.runId]],
					],
				)
				assert.deepStrictEqual(yield* store.forOrg(orgB).listRunFindingViews(first.runId), [])
			}),
		),
	)

	it.effect("reads a finding the target does not track as open and first seen in the run", () =>
		withStore((store, db) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { targetId, runId } = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(runId, [confirmed("f1")], NO_ESTIMATES)
				yield* rawSql(db, `DELETE FROM security_audit_findings WHERE fingerprint = 'f1'`)
				const run = yield* scoped.getRun(runId)
				const startedAt = Option.getOrThrow(run).startedAt

				const [f1] = yield* scoped.listRunFindingViews(runId)
				assert.deepStrictEqual(
					[
						f1?.targetId,
						f1?.status,
						f1?.statusReason,
						f1?.statusChangedBy,
						f1?.statusChangedAt,
						f1?.firstSeenRunId,
						f1?.lastSeenRunId,
						f1?.firstSeenRef,
						f1?.lastSeenRef,
						f1?.fixedRunId,
						f1?.createdAt,
						f1?.updatedAt,
					],
					[
						targetId,
						"open",
						null,
						null,
						null,
						runId,
						runId,
						"sha-1",
						"sha-1",
						null,
						startedAt,
						startedAt,
					],
				)
			}),
		),
	)

	it.effect("counts each run's findings by severity and verdict, zeros for a run with none", () =>
		withStore((store, db) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const first = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(
					first.runId,
					[
						confirmed("h1", "high"),
						confirmed("h2", "high"),
						confirmed("l1", "low"),
						rejected("r1"),
						lead("e1"),
					],
					estimates({ e1: "high" }),
				)
				// Rows an engine wrote directly: a confirmed one without a severity, and an unverified one.
				yield* rawSql(
					db,
					`INSERT INTO security_audit_run_findings (run_id, fingerprint, org_id, verdict, overall_severity, record)
					 VALUES ($1, 'n1', $2, 'confirmed', null, '{}'::jsonb), ($1, 'v1', $2, 'needs_validation', null, '{}'::jsonb)`,
					[first.runId, orgA],
				)
				const empty = yield* seedRun(store, orgA, "sha-2", first.targetId)
				const zeros = {
					critical: 0,
					high: 0,
					medium: 0,
					low: 0,
					informational: 0,
					unverified: 0,
					needsValidation: 0,
					rejected: 0,
				}

				// The estimated lead counts under its estimate and as unverified; the one without, apart.
				assert.deepStrictEqual(yield* scoped.countRunFindings([first.runId, empty.runId]), {
					[first.runId]: {
						...zeros,
						high: 3,
						unverified: 1,
						low: 1,
						informational: 1,
						needsValidation: 1,
						rejected: 1,
					},
					[empty.runId]: zeros,
				})
				assert.deepStrictEqual(yield* store.forOrg(orgB).countRunFindings([first.runId]), {
					[first.runId]: zeros,
				})
				assert.deepStrictEqual(yield* scoped.countRunFindings([]), {})
			}),
		),
	)
})

describe("SecurityAuditStore triage survives a resave", () => {
	it.effect("a resave that drops a finding this run opened keeps it once a person triaged it", () =>
		withStore((store, db) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const run = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(
					run.runId,
					[confirmed("triaged"), confirmed("draft")],
					NO_ESTIMATES,
				)
				yield* Effect.promise(() =>
					db.pglite.query(
						`UPDATE security_audit_findings SET status = 'dismissed' WHERE fingerprint = 'triaged'`,
					),
				)
				yield* scoped.saveFindings(run.runId, [], NO_ESTIMATES)
				const findings = yield* scoped.listFindings(run.targetId)
				assert.deepStrictEqual(
					Arr.map(findings, (f) => [f.fingerprint, f.status]),
					[["triaged", "dismissed"]],
				)
			}),
		),
	)
})

describe("SecurityAuditStore runs and events", () => {
	it.effect("appends events in order, keeping each agent's usage", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.recordEvent(runId, { _tag: "Phase", phase: "recon", detail: "4 agents" })
				yield* TestClock.adjust("1 millis")
				yield* scoped.recordEvent(runId, {
					_tag: "Agent",
					role: "hunter",
					agentId: "hunter-u1",
					outcome: "ok",
					usage: { inputTokens: 1200, outputTokens: 300, costUsd: 0.25 },
				})
				// Events in one millisecond order by id; these are sequential in time.
				yield* TestClock.adjust("1 millis")
				yield* scoped.recordEvent(runId, { _tag: "Note", message: "budget reserved" })
				const events = yield* scoped.listEvents(runId)
				assert.deepStrictEqual(
					Arr.map(events, (e) => [
						e.kind,
						e.role,
						e.agentId,
						e.outcome,
						e.inputTokens,
						e.outputTokens,
						e.detail,
					]),
					[
						[
							"Phase",
							null,
							null,
							null,
							null,
							null,
							{ message: null, phase: "recon", detail: "4 agents", costUsd: null },
						],
						[
							"Agent",
							"hunter",
							"hunter-u1",
							"ok",
							1200,
							300,
							{ message: null, phase: null, detail: null, costUsd: 0.25 },
						],
						[
							"Note",
							null,
							null,
							null,
							null,
							null,
							{ message: "budget reserved", phase: null, detail: null, costUsd: null },
						],
					],
				)
			}),
		),
	)

	it.effect("carries metadata, usage and the final status onto the run", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "sha-1")
				const metadata: RunMetadata = {
					run_id: runId,
					repo: "acme/api",
					target: "acme/api@main",
					source_ref: "sha-1",
					profile: "standard",
					scope_paths: ["src/auth"],
					budget: 40,
					execution_policy: "sandboxed-source-and-local-only",
					execution: { _tag: "Unavailable", blocker: "no sandbox" },
					prior_runs: [],
					run_status: "complete",
				}
				yield* scoped.saveMetadata(metadata)
				// The engine's status is its own; the row stays in progress until the run settles.
				const unsettled = Option.getOrThrow(yield* scoped.getRun(runId))
				assert.deepStrictEqual([unsettled.status, unsettled.finishedAt], ["in_progress", null])
				yield* scoped.saveArchitecture(runId, "# Architecture")
				const usage = { invocations: 3, inputTokens: 150, outputTokens: 15, costUsd: 0.5 }
				// Written twice, as a retried settle step would: totals are set, never added.
				yield* scoped.setUsage(runId, usage)
				yield* scoped.setUsage(runId, usage)
				yield* scoped.finishRun(runId, { status: "incomplete", reason: "budget exhausted" })
				const run = Option.getOrThrow(yield* scoped.getRun(runId))
				assert.deepStrictEqual(
					[run.profile, run.scopePaths, run.budget, run.metadata, run.architectureMd],
					["standard", ["src/auth"], 40, metadata, "# Architecture"],
				)
				assert.deepStrictEqual(
					[run.invocationsSpent, run.inputTokens, run.outputTokens, run.costUsd],
					[3, 150, 15, 0.5],
				)
				assert.deepStrictEqual(
					[run.status, run.incompleteReason, run.finishedAt === null],
					["incomplete", "budget exhausted", false],
				)
			}),
		),
	)

	it.effect("refuses a target that names another org's repository", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const repositoryId = Schema.decodeSync(VcsRepositoryId)(SecureRandom.uuidV4Unsafe())
				const refused = yield* Effect.flip(
					store.forOrg(orgA).createTarget({
						repository: "acme/api",
						branch: "main",
						createdBy: user,
						vcsRepositoryId: repositoryId,
					}),
				)
				assert.strictEqual(refused.message, "Repository is not connected to this org")
			}),
		),
	)

	it.effect("a store for one org cannot read or write another org's runs", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const a = yield* seedRun(store, orgA, "sha-1")
				yield* store.forOrg(orgA).saveFindings(a.runId, [confirmed("f1")], NO_ESTIMATES)
				const other = store.forOrg(orgB)
				const run = yield* other.getRun(a.runId)
				const runs = yield* other.listRuns()
				const findings = yield* other.listFindings(a.targetId)
				const ledgerWrite = yield* Effect.flip(other.saveLedger(a.runId, [unit("u1", "planned", 1)]))
				const findingsWrite = yield* Effect.flip(other.saveFindings(a.runId, [], NO_ESTIMATES))
				const startOnTarget = yield* Effect.flip(
					other.startRun({ targetId: a.targetId, kind: "manual", sourceRef: "x" }),
				)
				assert.deepStrictEqual([Option.isNone(run), runs.length, findings.length], [true, 0, 0])
				assert.match(ledgerWrite.message, /not found/)
				assert.match(findingsWrite.message, /not found/)
				assert.match(startOnTarget.message, /not found/)
				// Org A's run kept its finding.
				const own = yield* store.forOrg(orgA).listFindings(a.targetId)
				assert.deepStrictEqual(
					Arr.map(own, (f) => f.fingerprint),
					["f1"],
				)
			}),
		),
	)
})

describe("SecurityAuditStore replays", () => {
	it.effect("a clean resave of a run removes its findings and only the lifecycle rows it opened", () =>
		withStore((store, db) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const first = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(first.runId, [confirmed("earlier")], NO_ESTIMATES)
				const second = yield* seedRun(store, orgA, "sha-2", first.targetId)
				yield* scoped.saveFindings(
					second.runId,
					[confirmed("earlier"), confirmed("new")],
					NO_ESTIMATES,
				)
				yield* scoped.saveFindings(second.runId, [], NO_ESTIMATES)
				const perRun = yield* Effect.promise(() =>
					db.pglite.query<{ run_id: string; fingerprint: string }>(
						"SELECT run_id, fingerprint FROM security_audit_run_findings ORDER BY run_id, fingerprint",
					),
				)
				const findings = yield* scoped.listFindings(first.targetId)
				assert.deepStrictEqual(
					Arr.map(perRun.rows, (r) => [r.run_id, r.fingerprint]),
					[[first.runId, "earlier"]],
				)
				assert.deepStrictEqual(
					Arr.map(findings, (f) => [f.fingerprint, f.firstSeenRunId]),
					[["earlier", first.runId]],
				)
			}),
		),
	)

	it.effect("recording the same event twice, as a replayed step does, stores it once", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "sha-1")
				const agent = (outcome: "ok" | "failed"): AuditEvent => ({
					_tag: "Agent",
					role: "critic",
					agentId: "critic-w1",
					outcome,
					usage: { inputTokens: 10, outputTokens: 2 },
				})
				const note: AuditEvent = { _tag: "Note", message: "budget reserved" }
				yield* scoped.recordEvent(runId, agent("ok"))
				// Events in one millisecond order by id; these are sequential in time.
				yield* TestClock.adjust("1 millis")
				yield* scoped.recordEvent(runId, note)
				yield* TestClock.adjust("1 millis")
				yield* scoped.recordEvent(runId, agent("ok"))
				yield* TestClock.adjust("1 millis")
				yield* scoped.recordEvent(runId, note)
				yield* TestClock.adjust("1 millis")
				yield* scoped.recordEvent(runId, agent("failed"))
				const events = yield* scoped.listEvents(runId)
				assert.deepStrictEqual(
					Arr.map(events, (e) => [e.kind, e.agentId, e.outcome]),
					[
						["Agent", "critic-w1", "ok"],
						["Note", null, null],
						["Agent", "critic-w1", "failed"],
					],
				)
			}),
		),
	)
})

describe("SecurityAuditStore triage", () => {
	it.effect("a dismissal keeps its reason and actor, survives the next run, and is org-scoped", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const first = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(first.runId, [confirmed("f1"), confirmed("f2")], NO_ESTIMATES)

				const foreign = yield* store
					.forOrg(orgB)
					.setFindingStatus(first.targetId, "f1", "accepted_risk", "not ours", user)
				const dismissed = yield* scoped.setFindingStatus(
					first.targetId,
					"f1",
					"dismissed",
					"test fixture only",
					user,
				)
				const missing = yield* scoped.setFindingStatus(first.targetId, "nope", "dismissed", "x", user)

				const next = yield* seedRun(store, orgA, "sha-2", first.targetId)
				yield* scoped.saveFindings(next.runId, [confirmed("f1"), confirmed("f2")], NO_ESTIMATES)
				const findings = yield* scoped.listFindings(first.targetId)

				assert.deepStrictEqual(
					[Option.isNone(foreign), Option.isNone(missing), Option.map(dismissed, (f) => f.status)],
					[true, true, Option.some("dismissed")],
				)
				assert.deepStrictEqual(
					Arr.map(findings, (f) => [f.fingerprint, f.status, f.statusReason, f.statusChangedBy]),
					[
						["f1", "dismissed", "test fixture only", user],
						["f2", "open", null, null],
					],
				)
			}),
		),
	)

	it.effect("reopening a fixed finding drops the run that fixed it", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const first = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(first.runId, [confirmed("f1")], NO_ESTIMATES)
				const revalidation = yield* seedRun(store, orgA, "sha-2", first.targetId)
				const [saved] = yield* scoped.listFindings(first.targetId)
				yield* TestClock.adjust("1 minute")
				yield* scoped.markFixed(first.targetId, ["f1"], revalidation.runId)

				yield* scoped.setFindingStatus(first.targetId, "f1", "open", "still reproduces", user)
				const findings = yield* scoped.listFindings(first.targetId)
				// The app shows `updatedAt` as "last seen", so only a run that saw the finding moves it.
				assert.strictEqual(findings[0]?.updatedAt, saved?.updatedAt)

				assert.deepStrictEqual(
					Arr.map(findings, (f) => [f.fingerprint, f.status, f.fixedRunId]),
					[["f1", "open", null]],
				)
			}),
		),
	)

	it.effect("lists the org's targets and runs by status, never another org's", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				// Each run settles before the next starts: a settled run keeps its first outcome.
				const done = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.finishRun(done.runId, { status: "complete" })
				const failed = yield* seedRun(store, orgA, "sha-2", done.targetId)
				yield* scoped.finishRun(failed.runId, { status: "failed", error: "boom" })
				yield* seedRun(store, orgA, "sha-3", done.targetId)
				const other = yield* seedRun(store, orgB, "sha-1")

				const finished = yield* scoped.listRuns({
					targetId: done.targetId,
					statuses: ["complete", "incomplete"],
				})
				const targets = yield* scoped.listTargets
				const foreignTarget = yield* scoped.getTarget(other.targetId)

				assert.deepStrictEqual(
					[
						Arr.map(finished, (r) => r.id),
						Arr.map(targets, (t) => t.id),
						Option.isNone(foreignTarget),
					],
					[[done.runId], [done.targetId], true],
				)
			}),
		),
	)
})

describe("SecurityAuditStore tolerant readers", () => {
	it.effect("skips stored units and findings an older schema wrote, keeping the rest", () =>
		withStore((store, db) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { targetId, runId } = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveLedger(runId, [unit("u1", "covered", 1)])
				yield* scoped.saveFindings(runId, [confirmed("f1"), confirmed("f2")], NO_ESTIMATES)
				// Shapes an earlier skill version wrote: a unit without its refs, a finding without a verdict.
				yield* Effect.promise(() =>
					db.pglite.query(
						`INSERT INTO security_audit_units (run_id, coverage_id, org_id, status, wave, agent_id, unit)
						 VALUES ($1, 'u0', $2, 'covered', 1, null, '{"coverage_id":"u0"}'::jsonb)`,
						[runId, orgA],
					),
				)
				yield* Effect.promise(() =>
					db.pglite.query(
						`INSERT INTO security_audit_run_findings (run_id, fingerprint, org_id, verdict, overall_severity, record)
						 VALUES ($1, 'f0', $2, 'confirmed', 'high', '{"fingerprint":"f0","title":"old"}'::jsonb)`,
						[runId, orgA],
					),
				)
				yield* Effect.promise(() =>
					db.pglite.query(
						`UPDATE security_audit_findings SET record = '{"fingerprint":"f2"}'::jsonb WHERE fingerprint = 'f2'`,
					),
				)

				const units = yield* scoped.listUnits(runId)
				const runFindings = yield* scoped.listRunFindings(runId)
				const findings = yield* scoped.listFindings(targetId)

				assert.deepStrictEqual(
					[
						Arr.map(units, (u) => u.coverageId),
						Arr.map(runFindings, (f) => f.fingerprint),
						Arr.map(findings, (f) => f.fingerprint),
					],
					[["u1"], ["f1", "f2"], ["f1"]],
				)
			}),
		),
	)
})

describe("SecurityAuditStore large ledgers", () => {
	it.effect("saves and resaves a ledger beyond one statement's bind limit", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "sha-1")
				const ledger = Array.from({ length: 1_200 }, (_, i) => unit(`u${i}`, "planned", 1))
				yield* scoped.saveLedger(runId, ledger)
				yield* scoped.saveLedger(
					runId,
					Arr.map(ledger, (u) => unit(u.coverage_id, "covered", 1)),
				)
				const units = yield* scoped.listUnits(runId)
				assert.deepStrictEqual(
					[units.length, new Set(Arr.map(units, (u) => u.status))],
					[1_200, new Set(["covered"])],
				)
			}),
		),
	)
})

/** Raw SQL against the store's database, for rows an older schema or a person wrote. */
const rawSql = (db: TestDb, sql: string, params: Array<unknown> = []) =>
	Effect.promise(() => db.pglite.query(sql, params))

describe("SecurityAuditStore run admission", () => {
	it.effect("runs one at a time per target, replays a start, and refuses a disabled target", () =>
		withStore((store, db) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { targetId, runId } = yield* seedRun(store, orgA, "sha-1")
				const replay = yield* scoped.startRun({ runId, targetId, kind: "manual", sourceRef: "x" })
				const second = yield* Effect.flip(
					scoped.startRun({ targetId, kind: "manual", sourceRef: "sha-2" }),
				)
				yield* scoped.finishRun(runId, { status: "complete" })
				yield* rawSql(db, `UPDATE security_audit_targets SET enabled = false WHERE id = $1`, [
					targetId,
				])
				const disabled = yield* Effect.flip(
					scoped.startRun({ targetId, kind: "manual", sourceRef: "sha-3" }),
				)
				assert.deepStrictEqual(
					[replay.id, replay.sourceRef, second._tag, disabled._tag],
					[
						runId,
						"sha-1",
						"@maple/backend/security-audit/RunInProgress",
						"@maple/backend/security-audit/TargetDisabled",
					],
				)
			}),
		),
	)

	it.effect("frees a target whose running run was abandoned for longer than any agent lasts", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { targetId, runId } = yield* seedRun(store, orgA, "sha-1")
				yield* TestClock.adjust("5 hours")
				const early = yield* Effect.flip(
					scoped.startRun({ targetId, kind: "manual", sourceRef: "sha-2" }),
				)
				yield* TestClock.adjust("2 hours")
				const next = yield* scoped.startRun({ targetId, kind: "manual", sourceRef: "sha-3" })
				const abandoned = Option.getOrThrow(yield* scoped.getRun(runId))
				assert.deepStrictEqual(
					[early._tag, next.status, abandoned.status, abandoned.finishedAt === null],
					["@maple/backend/security-audit/RunInProgress", "in_progress", "failed", false],
				)
			}),
		),
	)

	it.effect("keeps a long run that is still recording events", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { targetId, runId } = yield* seedRun(store, orgA, "sha-1")
				yield* TestClock.adjust("5 hours")
				yield* scoped.recordEvent(runId, { _tag: "Note", message: "still hunting" })
				yield* TestClock.adjust("2 hours")
				const refused = yield* Effect.flip(
					scoped.startRun({ targetId, kind: "manual", sourceRef: "sha-2" }),
				)
				const live = Option.getOrThrow(yield* scoped.getRun(runId))
				assert.deepStrictEqual(
					[refused._tag, live.status, live.finishedAt],
					["@maple/backend/security-audit/RunInProgress", "in_progress", null],
				)
			}),
		),
	)

	it.effect("refuses a second target for the same repository branch in the org only", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const input = { repository: "acme/api", branch: "main", createdBy: user }
				yield* store.forOrg(orgA).createTarget(input)
				const duplicate = yield* Effect.flip(store.forOrg(orgA).createTarget(input))
				const otherBranch = yield* store.forOrg(orgA).createTarget({ ...input, branch: "next" })
				const otherOrg = yield* store.forOrg(orgB).createTarget(input)
				assert.deepStrictEqual(
					[duplicate._tag, otherBranch.branch, otherOrg.orgId],
					["@maple/backend/security-audit/TargetExists", "next", orgB],
				)
			}),
		),
	)

	it.effect("carries forward the latest unscoped finished run, else the latest finished", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const target = yield* scoped.createTarget({
					repository: "acme/api",
					branch: "main",
					createdBy: user,
				})
				const start = (scopePaths: ReadonlyArray<string>, finish: boolean) =>
					Effect.gen(function* () {
						const run = yield* scoped.startRun({
							targetId: target.id,
							kind: "manual",
							sourceRef: "main",
							scopePaths,
						})
						if (finish) {
							yield* persistRunState(store, orgA, run.id, scopePaths)
							yield* scoped.finishRun(run.id, { status: "complete" })
						}
						return run.id
					})
				const none = yield* scoped.latestPriorRun(target.id)
				const scopedOnly = yield* start(["apps/api"], true)
				const onlyScoped = yield* scoped.latestPriorRun(target.id)
				const whole = yield* start([], true)
				yield* start(["apps/web"], true)
				yield* start([], false)
				const preferred = yield* scoped.latestPriorRun(target.id)
				assert.deepStrictEqual(
					[
						Option.isNone(none),
						Option.map(onlyScoped, (r) => r.id),
						Option.map(preferred, (r) => r.id),
					],
					[true, Option.some(scopedOnly), Option.some(whole)],
				)
			}),
		),
	)

	it.effect("carries on a cancelled run only when no finished run can be", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const alone = yield* seedRun(store, orgA, "sha-0")
				yield* persistRunState(store, orgA, alone.runId)
				yield* scoped.cancelRun(alone.runId, user)
				assert.deepStrictEqual(
					Option.map(yield* scoped.latestPriorRun(alone.targetId), (r) => r.id),
					Option.some(alone.runId),
				)
				const usable = yield* seedRun(store, orgA, "sha-1", alone.targetId)
				yield* persistRunState(store, orgA, usable.runId)
				yield* scoped.finishRun(usable.runId, { status: "complete" })
				// Partial state, then cancelled: newer, but its ledger says nothing about what is fixed.
				const cancelled = yield* seedRun(store, orgA, "sha-2", usable.targetId)
				yield* persistRunState(store, orgA, cancelled.runId)
				yield* scoped.cancelRun(cancelled.runId, user)
				// Finished without ever saving its ledger or reports.
				const empty = yield* seedRun(store, orgA, "sha-3", usable.targetId)
				yield* scoped.finishRun(empty.runId, { status: "incomplete", reason: "budget_exhausted" })
				const prior = yield* scoped.latestPriorRun(usable.targetId)
				assert.deepStrictEqual(
					Option.map(prior, (r) => r.id),
					Option.some(usable.runId),
				)
			}),
		),
	)
})

describe("SecurityAuditStore lenient run and event reads", () => {
	it.effect("reads an older metadata, reports or event detail shape as null instead of failing", () =>
		withStore((store, db) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { targetId, runId } = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveReports(runId, { report: "r", findingsDetail: "d", needsValidation: "n" })
				yield* scoped.recordEvent(runId, { _tag: "Note", message: "kept" })
				yield* scoped.recordEvent(runId, { _tag: "Note", message: "old" })
				yield* rawSql(
					db,
					`UPDATE security_audit_runs SET metadata = '{"run_id":1}'::jsonb, reports = '{"report":["old"]}'::jsonb WHERE id = $1`,
					[runId],
				)
				yield* rawSql(
					db,
					`UPDATE security_audit_events SET detail = '{"text":"old"}'::jsonb WHERE detail->>'message' = 'old'`,
				)
				const run = yield* scoped.getRun(runId)
				const runs = yield* scoped.listRuns({ targetId })
				const events = yield* scoped.listEvents(runId)
				assert.deepStrictEqual(
					[
						Option.map(run, (r) => [r.metadata, r.reports]),
						Arr.map(runs, (r) => r.reports),
						Arr.sort(
							Arr.map(events, (e) => e.detail?.message ?? null),
							Order.mapInput(Order.String, (message: string | null) => String(message)),
						),
					],
					[Option.some([null, null]), [null], ["kept", null]],
				)
			}),
		),
	)

	it.effect("triages a finding whose stored record predates the current schema", () =>
		withStore((store, db) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { targetId, runId } = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(runId, [confirmed("f1")], NO_ESTIMATES)
				yield* rawSql(
					db,
					`UPDATE security_audit_findings SET record = '{"old":true}'::jsonb WHERE fingerprint = 'f1'`,
				)
				const triaged = yield* scoped.setFindingStatus(
					targetId,
					"f1",
					"dismissed",
					"duplicate of f0",
					user,
				)
				const missing = yield* scoped.setFindingStatus(targetId, "nope", "dismissed", "x", user)
				assert.deepStrictEqual(
					[Option.map(triaged, (t) => [t.status, t.statusReason]), Option.isNone(missing)],
					[Option.some(["dismissed", "duplicate of f0"]), true],
				)
			}),
		),
	)

	it.effect("pages events newest first by `beforeAt` and counts units by status in SQL", () =>
		withStore((store, db) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "sha-1")
				yield* Effect.forEach(
					[1, 2, 3, 4, 5],
					(i) =>
						rawSql(
							db,
							`INSERT INTO security_audit_events (id, run_id, org_id, at, kind, detail)
							 VALUES ($1, $2, $3, to_timestamp($4), 'Note', $5::jsonb)`,
							[
								`e${i}`,
								runId,
								orgA,
								i,
								JSON.stringify({
									message: `m${i}`,
									phase: null,
									detail: null,
									costUsd: null,
								}),
							],
						),
					{ discard: true },
				)
				yield* scoped.saveLedger(runId, [
					unit("u1", "covered", 1),
					unit("u2", "covered", 1),
					unit("u3", "planned", 1),
				])
				const newest = yield* scoped.listEvents(runId, { limit: 2 })
				const older = yield* scoped.listEvents(runId, { limit: 2, beforeAt: newest[0]?.at ?? 0 })
				const counts = yield* scoped.countUnits(runId)
				assert.deepStrictEqual(
					[Arr.map(newest, (e) => e.id), Arr.map(older, (e) => e.id), counts],
					[["e4", "e5"], ["e2", "e3"], { covered: 2, planned: 1 }],
				)
			}),
		),
	)
})

describe("SecurityAuditStore cancellation", () => {
	it.effect("cancels an in-progress run once, records who did it, and refuses a finished run", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const done = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.finishRun(done.runId, { status: "complete" })
				const { runId } = yield* seedRun(store, orgA, "sha-2", done.targetId)

				const cancelled = yield* scoped.cancelRun(runId, user)
				const again = yield* scoped.cancelRun(runId, user)
				const finished = yield* scoped.cancelRun(done.runId, user)
				const foreign = yield* store.forOrg(orgB).cancelRun(done.runId, user)
				const events = yield* scoped.listEvents(runId)

				assert.deepStrictEqual(
					Option.map(cancelled, (r) => [r.status, r.incompleteReason, r.finishedAt === null]),
					Option.some(["incomplete", "cancelled", false]),
				)
				assert.deepStrictEqual(
					[Option.isNone(again), Option.isNone(finished), Option.isNone(foreign)],
					[true, true, true],
				)
				assert.deepStrictEqual(
					Arr.map(events, (e) => [e.kind, e.detail?.message]),
					[["Note", `Run cancelled by ${user}`]],
				)
			}),
		),
	)

	it.effect("keeps a cancelled run cancelled when a late settle or metadata write arrives", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.cancelRun(runId, user)
				yield* scoped.saveMetadata({
					run_id: runId,
					repo: "acme/api",
					target: "acme/api@main",
					source_ref: "sha-1",
					profile: "deep",
					scope_paths: [],
					budget: 40,
					execution_policy: "sandboxed-source-and-local-only",
					execution: { _tag: "Unavailable", blocker: "no sandbox" },
					prior_runs: [],
					run_status: "complete",
				})
				yield* scoped.finishRun(runId, { status: "complete" })
				yield* scoped.finishRun(runId, { status: "failed", error: "interrupted" })
				const missing = yield* Effect.flip(
					scoped.finishRun(SecureRandom.uuidV4Unsafe(), { status: "complete" }),
				)

				const run = Option.getOrThrow(yield* scoped.getRun(runId))
				assert.deepStrictEqual(
					[run.status, run.incompleteReason, run.error, run.metadata],
					["incomplete", "cancelled", null, null],
				)
				assert.include(missing.message, "not found")
			}),
		),
	)
})

describe("SecurityAuditStore unit summaries", () => {
	it.effect("lists every unit leanly, keeping one stored under an older shape with null fields", () =>
		withStore((store, db) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveLedger(runId, [
					{ ...unit("u1", "candidate", 2), priority: 3, result_fingerprints: ["f1"] },
				])
				yield* Effect.promise(() =>
					db.pglite.query(
						`INSERT INTO security_audit_units (run_id, coverage_id, org_id, status, wave, agent_id, unit)
						 VALUES ($1, 'u0', $2, 'blocked', 1, null, '{"coverage_id":"u0"}'::jsonb),
						        ($1, 'u9', $2, 'not-a-status', 1, null, '{"coverage_id":"u9"}'::jsonb)`,
						[runId, orgA],
					),
				)

				const units = yield* scoped.listUnitSummaries(runId)
				const foreign = yield* store.forOrg(orgB).listUnitSummaries(runId)

				assert.deepStrictEqual(
					Arr.map(units, (u) => [u.coverageId, u.status, u.wave, u.fields?.subsystem ?? null]),
					[
						["u0", "blocked", 1, null],
						["u1", "candidate", 2, "sub"],
					],
				)
				assert.deepStrictEqual(
					[units[1]?.fields?.priority, units[1]?.fields?.result_fingerprints, foreign],
					[3, ["f1"], []],
				)
			}),
		),
	)
})

describe("SecurityAuditStore writes after a run finished", () => {
	it.effect("turns every engine write to a cancelled run into a no-op, never an error", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const prior = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveFindings(prior.runId, [confirmed("f1")], NO_ESTIMATES)
				yield* scoped.finishRun(prior.runId, { status: "complete" })
				const { runId } = yield* seedRun(store, orgA, "sha-2", prior.targetId)
				yield* scoped.cancelRun(runId, user)

				// A replayed or still-running Workflow keeps writing after the cancel landed.
				yield* scoped.saveLedger(runId, [unit("u1", "covered", 1)])
				yield* scoped.saveFindings(runId, [confirmed("f1", "low"), confirmed("f2")], NO_ESTIMATES)
				yield* scoped.saveArchitecture(runId, "# late")
				yield* scoped.saveReports(runId, { report: "late", findingsDetail: "", needsValidation: "" })
				yield* scoped.setUsage(runId, {
					invocations: 99,
					inputTokens: 1,
					outputTokens: 1,
					costUsd: 9,
				})
				yield* scoped.recordEvent(runId, { _tag: "Phase", phase: "late", detail: "after cancel" })
				const fixed = yield* scoped.markFixed(prior.targetId, ["f1"], runId)

				const run = Option.getOrThrow(yield* scoped.getRun(runId))
				const findings = yield* scoped.listFindings(prior.targetId)
				assert.deepStrictEqual(
					[
						fixed,
						run.architectureMd,
						run.reports,
						run.invocationsSpent,
						(yield* scoped.listUnits(runId)).length,
						Arr.map(yield* scoped.listEvents(runId), (e) => e.kind),
					],
					[0, null, null, 0, 0, ["Note"]],
				)
				assert.deepStrictEqual(
					Arr.map(findings, (f) => [f.fingerprint, f.status, f.lastSeenRunId, f.overallSeverity]),
					[["f1", "open", prior.runId, "high"]],
				)
			}),
		),
	)

	it.effect("records a cancelled run's spend from its reservations and its agents' events", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "sha-1")
				const agent = (agentId: string, usage: AgentUsage): AuditEvent => ({
					_tag: "Agent",
					role: "hunter",
					agentId,
					outcome: "ok",
					usage,
				})
				const tokens = { inputTokens: 100, outputTokens: 10 }
				// hunter-4 reserved its invocation but was cancelled before it reported.
				yield* Effect.forEach(["hunter-1", "hunter-2", "hunter-3", "hunter-4"], (id) =>
					scoped.reserveOrgInvocation(runId, id, NO_SPEND_LIMIT),
				)
				yield* scoped.recordEvent(runId, agent("hunter-1", { ...tokens, costUsd: 0.25 }))
				yield* scoped.recordEvent(runId, agent("hunter-2", { ...tokens, costUsd: 0.5 }))
				// An agent whose price is unknown still counts its invocation and tokens.
				yield* scoped.recordEvent(runId, agent("hunter-3", tokens))
				yield* scoped.recordEvent(runId, { _tag: "Phase", phase: "wave", detail: "1" })

				const cancelled = yield* scoped.cancelRun(runId, user)
				assert.deepStrictEqual(
					Option.map(cancelled, (r) => [
						r.invocationsSpent,
						r.inputTokens,
						r.outputTokens,
						r.costUsd,
					]),
					Option.some([4, 300, 30, 0.75]),
				)
			}),
		),
	)

	it.effect("treats a run the engine marked complete but that has not settled as unfinished", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const scoped = store.forOrg(orgA)
				const { targetId, runId } = yield* seedRun(store, orgA, "sha-1")
				yield* scoped.saveMetadata({
					run_id: runId,
					repo: "acme/api",
					target: "acme/api@main",
					source_ref: "sha-1",
					profile: "deep",
					scope_paths: [],
					budget: 40,
					execution_policy: "sandboxed-source-and-local-only",
					execution: { _tag: "Unavailable", blocker: "no sandbox" },
					prior_runs: [],
					run_status: "complete",
				})
				const second = yield* Effect.flip(
					scoped.startRun({ targetId, kind: "manual", sourceRef: "main" }),
				)
				const prior = yield* scoped.latestPriorRun(targetId)
				const cancelled = yield* scoped.cancelRun(runId, user)

				assert.deepStrictEqual(
					[second._tag, Option.isNone(prior), Option.map(cancelled, (r) => r.incompleteReason)],
					["@maple/backend/security-audit/RunInProgress", true, Option.some("cancelled")],
				)
			}),
		),
	)
})

describe("SecurityAuditStore sandbox fee", () => {
	it.effect("adds each granted agent's fee to its run once, even when the grant is retried", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const a = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "abc")
				const fee = { ...NO_SPEND_LIMIT, sandboxFeeUsd: 0.25 }
				const grants = yield* Effect.forEach(
					["hunter-1", "hunter-2", "hunter-3", "hunter-1"],
					(agentId) => a.reserveOrgInvocation(runId, agentId, fee),
					{ concurrency: "unbounded" },
				)
				const run = yield* a.getRun(runId)
				assert.deepStrictEqual(
					[grants, Option.map(run, (r) => r.sandboxUsd), yield* a.orgSpendUsd(0)],
					[["granted", "granted", "granted", "granted"], Option.some(0.75), 0.75],
				)
			}),
		),
	)

	it.effect("reserves nothing for a run that already finished, and refuses another org's run", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const a = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "abc")
				yield* a.cancelRun(runId, user)
				const fee = { ...NO_SPEND_LIMIT, sandboxFeeUsd: 0.25 }
				const afterCancel = yield* a.reserveOrgInvocation(runId, "recon-1", fee)
				const crossOrg = yield* Effect.exit(
					store.forOrg(orgB).reserveOrgInvocation(runId, "recon-1", fee),
				)
				assert.deepStrictEqual(
					[afterCancel, crossOrg._tag, yield* a.orgSpendUsd(0)],
					["run_finished", "Failure", 0],
				)
			}),
		),
	)
})

describe("SecurityAuditStore org spend limit", () => {
	it.effect(
		"refuses an agent once the org's priced agents reach its limit, counting only its own org",
		() =>
			withStore((store) =>
				Effect.gen(function* () {
					const a = store.forOrg(orgA)
					const b = store.forOrg(orgB)
					const runA = (yield* seedRun(store, orgA, "abc")).runId
					const runB = (yield* seedRun(store, orgB, "abc")).runId
					const limit = { ...NO_SPEND_LIMIT, limitUsd: 5 }
					yield* a.reserveOrgInvocation(runA, "recon-1", { ...limit, role: "recon" })
					yield* a.recordAgentCost(runA, "recon-1", 3.5)
					const underLimit = yield* a.reserveOrgInvocation(runA, "hunter-1", limit)
					// 3.5 bills as 4.2 in AI credits, under the limit. A replayed cost write sets the same
					// value, it does not add it again.
					yield* a.recordAgentCost(runA, "hunter-1", 1.5)
					yield* a.recordAgentCost(runA, "hunter-1", 1.5)
					const atLimit = yield* a.reserveOrgInvocation(runA, "hunter-2", limit)
					// A grant from before the limit was reached is still honoured on retry.
					const retried = yield* a.reserveOrgInvocation(runA, "hunter-1", limit)
					const otherOrg = yield* b.reserveOrgInvocation(runB, "recon-1", limit)
					const laterMonth = yield* a.orgSpendUsd(1)
					assert.deepStrictEqual(
						{
							underLimit,
							atLimit,
							retried,
							otherOrg,
							spentA: yield* a.orgSpendUsd(0),
							spentB: yield* b.orgSpendUsd(0),
							laterMonth,
						},
						{
							underLimit: "granted",
							atLimit: "held",
							retried: "granted",
							otherOrg: "granted",
							spentA: aiCreditsUsd(5),
							spentB: 0,
							laterMonth: 0,
						},
					)
				}),
			),
	)

	it.effect("keeps money for a run's checks from its own hunters, agents at work and other runs", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const a = store.forOrg(orgA)
				const runA = (yield* seedRun(store, orgA, "abc")).runId
				const other = yield* a.createTarget({
					repository: "acme/other",
					branch: "main",
					createdBy: user,
				})
				const runB = (yield* a.startRun({
					targetId: other.id,
					kind: "manual",
					sourceRef: "main",
				})).id
				// Every agent is expected to cost $1 of credits, so the numbers below are agents.
				const each = 1 / 1.2 / 1.25
				const expectedUsd = {
					recon: each,
					synthesis: each,
					hunter: each,
					critic: each,
					"candidate-verifier": each,
					"record-verifier": each,
					formatter: each,
				}
				const check = { ...NO_SPEND_LIMIT, limitUsd: 5, expectedUsd }
				const hunt = { ...check, keep: { "candidate-verifier": 2 } }
				const verify = { ...check, role: "candidate-verifier" as const }
				// $5: three hunters at work and $2 kept use it up, so a fourth would eat into the checks.
				const hunters = yield* Effect.forEach(
					["hunter-1", "hunter-2", "hunter-3", "hunter-4"],
					(id) => a.reserveOrgInvocation(runA, id, hunt),
				)
				// Nothing is left beside what run A keeps, not even for a run that keeps nothing itself.
				const beside = yield* a.reserveOrgInvocation(runB, "hunter-1", check)
				const committed = yield* a.orgCommittedUsd
				// The checks spend what was kept for them.
				const checks = yield* Effect.forEach(["verify-1", "verify-2", "verify-3"], (id) =>
					a.reserveOrgInvocation(runA, id, verify),
				)
				// Two hunters that failed no longer count as at work, so their money is free again.
				yield* Effect.forEach(["hunter-1", "hunter-2"], (agentId) =>
					a.recordEvent(runA, { _tag: "Agent", role: "hunter", agentId, outcome: "failed" }),
				)
				const freed = yield* a.reserveOrgInvocation(runB, "hunter-2", check)
				assert.deepStrictEqual(
					{ hunters, beside, committed: Num.round(committed, 0), checks, freed },
					{
						hunters: ["granted", "granted", "granted", "held"],
						beside: "held",
						committed: 5,
						checks: ["granted", "granted", "held"],
						freed: "granted",
					},
				)
			}),
		),
	)

	it.effect("keeps no money for a run that went silent, and all of it for one still at work", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const a = store.forOrg(orgA)
				const { runId: silent } = yield* seedRun(store, orgA, "abc")
				yield* a.reserveOrgInvocation(silent, "hunter-1", {
					...NO_SPEND_LIMIT,
					keep: { "candidate-verifier": 5 },
				})
				const kept = yield* a.orgCommittedUsd
				yield* TestClock.adjust("5 hours")
				yield* a.recordEvent(silent, { _tag: "Note", message: "still here" })
				yield* TestClock.adjust("5 hours")
				const stillKept = yield* a.orgCommittedUsd
				yield* TestClock.adjust("2 hours")
				assert.isAbove(kept, 0)
				assert.deepStrictEqual([stillKept, yield* a.orgCommittedUsd], [kept, 0])
			}),
		),
	)

	it.effect("prices an answered agent whose cost write was lost from its own event before the check", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const a = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "abc")
				const limit = { ...NO_SPEND_LIMIT, limitUsd: 5 }
				yield* a.reserveOrgInvocation(runId, "recon-1", limit)
				// The agent answered and its event holds its cost, but recordAgentCost never landed.
				yield* a.recordEvent(runId, {
					_tag: "Agent",
					role: "recon",
					agentId: "recon-1",
					outcome: "ok",
					usage: { inputTokens: 100, outputTokens: 10, costUsd: 6 },
				})
				const next = yield* a.reserveOrgInvocation(runId, "hunter-1", limit)
				assert.deepStrictEqual([next, yield* a.orgSpendUsd(0)], ["held", aiCreditsUsd(6)])
			}),
		),
	)

	it.effect("counts what each checking phase got through, not what is still being checked", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const a = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "abc")
				// Phases are ordered by when they started, so the clock moves between them.
				const phase = (name: string, extra: { readonly total?: number } = {}) =>
					Effect.andThen(
						TestClock.adjust("1 second"),
						a.recordEvent(runId, { _tag: "Phase", phase: name, detail: "", ...extra }),
					)
				const answered = (agentId: string, outcome: "ok" | "discarded" = "ok") =>
					a.recordEvent(runId, { _tag: "Agent", role: "candidate-verifier", agentId, outcome })
				yield* phase("wave-1")
				yield* phase("validation-w1", { total: 2 })
				yield* Effect.forEach(["verify-w1-1", "verify-w1-2"], (id) => answered(id))
				yield* phase("candidate-validation", { total: 3 })
				yield* answered("verify-1")
				// Claim 2's answer was unusable and a retry is at work on it, so it is not done.
				yield* answered("verify-2", "discarded")
				// Claim 3 failed for good: nobody checked it, and a rescued answer did check claim 1.
				yield* answered("verify-3", "discarded")
				const progress = yield* a.runProgress(runId, [
					{ agentId: "verify-2-r1", role: "candidate-verifier", startedAt: 0 },
				])
				assert.deepStrictEqual(
					Arr.map(progress.phases, (p) => [p.phase, p.checked, p.total]),
					[
						["wave-1", null, null],
						["validation-w1", 2, 2],
						["candidate-validation", 1, 3],
					],
				)
				assert.isNotNull(progress.lastEventAt)
				// Another org's store sees none of it.
				const other = yield* store.forOrg(orgB).runProgress(runId, [])
				assert.deepStrictEqual(other, { phases: [], lastEventAt: null })
			}),
		),
	)

	it.effect("prices the run's last agent when the run settles, if its cost write was lost", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const a = store.forOrg(orgA)
				const { runId } = yield* seedRun(store, orgA, "abc")
				yield* a.reserveOrgInvocation(runId, "report-1", NO_SPEND_LIMIT)
				yield* a.recordEvent(runId, {
					_tag: "Agent",
					role: "recon",
					agentId: "report-1",
					outcome: "ok",
					usage: { inputTokens: 100, outputTokens: 10, costUsd: 2.5 },
				})
				yield* a.finishRun(runId, { status: "complete" })
				assert.strictEqual(yield* a.orgSpendUsd(0), aiCreditsUsd(2.5))
			}),
		),
	)

	it.effect(
		"tracks failed-attempt spend separately so reconcileRunCosts still recovers a lost success write",
		() =>
			withStore((store) =>
				Effect.gen(function* () {
					const a = store.forOrg(orgA)
					const { runId } = yield* seedRun(store, orgA, "abc")
					yield* a.reserveOrgInvocation(runId, "hunter-1", NO_SPEND_LIMIT)
					yield* a.recordFailedAttemptCost(runId, "hunter-1:fail:attempt-1", 1.25)
					yield* a.recordFailedAttemptCost(runId, "hunter-1:fail:attempt-2", 0.75)
					// Idempotent on the same attempt key.
					yield* a.recordFailedAttemptCost(runId, "hunter-1:fail:attempt-2", 0.75)
					assert.strictEqual(yield* a.failedAttemptSpendUsd(runId), 2)
					// The agent then succeeded on retry, recorded its Agent event, and lost recordAgentCost.
					yield* a.recordEvent(runId, {
						_tag: "Agent",
						role: "hunter",
						agentId: "hunter-1",
						outcome: "ok",
						usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.5 },
					})
					yield* a.finishRun(runId, { status: "complete" })
					// Both failed attempts ($2.00) and reconciled success ($0.50) are in orgSpendUsd.
					assert.strictEqual(yield* a.orgSpendUsd(0), aiCreditsUsd(2.5))
				}),
			),
	)

	it.effect(
		"excludes failed-attempt rows from cancelled invocationsSpent while including their costUsd",
		() =>
			withStore((store) =>
				Effect.gen(function* () {
					const a = store.forOrg(orgA)
					const { runId } = yield* seedRun(store, orgA, "abc")
					yield* a.reserveOrgInvocation(runId, "hunter-1", NO_SPEND_LIMIT)
					yield* a.recordFailedAttemptCost(runId, "hunter-1:fail:attempt-1", 1.25)
					const cancelled = yield* a.cancelRun(runId, user)
					assert.isTrue(Option.isSome(cancelled))
					if (Option.isSome(cancelled)) {
						assert.strictEqual(cancelled.value.invocationsSpent, 1)
						assert.strictEqual(cancelled.value.costUsd, 1.25)
					}
					// A late failed-attempt cost recorded after cancellation folds into run.costUsd once
					// without changing invocationsSpent, and duplicate retries with the same key are no-ops.
					yield* a.recordFailedAttemptCost(runId, "hunter-1:fail:attempt-2", 0.75)
					yield* a.recordFailedAttemptCost(runId, "hunter-1:fail:attempt-2", 0.75)
					const afterLate = yield* a.getRun(runId)
					assert.isTrue(Option.isSome(afterLate))
					if (Option.isSome(afterLate)) {
						assert.strictEqual(afterLate.value.invocationsSpent, 1)
						assert.strictEqual(afterLate.value.costUsd, 2)
					}
					assert.strictEqual(yield* a.orgSpendUsd(0), aiCreditsUsd(2))
				}),
			),
	)

	it.effect(
		"rolls existing failed-attempt spend into failed runs on error finalization without double-counting setUsage",
		() =>
			withStore((store) =>
				Effect.gen(function* () {
					const a = store.forOrg(orgA)
					// Case 1: workflow errors before settle (setUsage never ran) — existing failed attempt is rolled in.
					const { targetId, runId: errRunId } = yield* seedRun(store, orgA, "abc")
					yield* a.reserveOrgInvocation(errRunId, "hunter-1", NO_SPEND_LIMIT)
					yield* a.recordFailedAttemptCost(errRunId, "hunter-1:fail:attempt-1", 1.25)
					yield* a.finishRun(errRunId, { status: "failed", error: "saveReports exhausted retries" })
					const failedRow = yield* a.getRun(errRunId)
					assert.isTrue(Option.isSome(failedRow))
					if (Option.isSome(failedRow)) {
						assert.strictEqual(failedRow.value.status, "failed")
						assert.strictEqual(failedRow.value.invocationsSpent, 1)
						assert.closeTo(failedRow.value.costUsd ?? 0, 1.25, 1e-6)
					}
					// Late failed-attempt insert after finishRun still folds into the finished run.
					yield* a.recordFailedAttemptCost(errRunId, "hunter-1:fail:attempt-2", 0.5)
					const afterLate = yield* a.getRun(errRunId)
					assert.isTrue(Option.isSome(afterLate))
					if (Option.isSome(afterLate)) {
						assert.closeTo(afterLate.value.costUsd ?? 0, 1.75, 1e-6)
					}

					// Case 2: setUsage already ran during settle (including the $1.25 failed attempt), then a
					// later failure calls finishRun(failed) — preserve setUsage without counting $1.25 twice.
					const afterUsageRun = yield* a.startRun({ targetId, kind: "manual", sourceRef: "def" })
					const afterUsageRunId = afterUsageRun.id
					yield* a.reserveOrgInvocation(afterUsageRunId, "hunter-1", NO_SPEND_LIMIT)
					yield* a.recordFailedAttemptCost(afterUsageRunId, "hunter-1:fail:attempt-1", 1.25)
					yield* a.setUsage(afterUsageRunId, {
						invocations: 1,
						inputTokens: 100,
						outputTokens: 50,
						costUsd: 1.45,
					})
					yield* a.finishRun(afterUsageRunId, { status: "failed", error: "post-usage failure" })
					const afterUsageRow = yield* a.getRun(afterUsageRunId)
					assert.isTrue(Option.isSome(afterUsageRow))
					if (Option.isSome(afterUsageRow)) {
						assert.strictEqual(afterUsageRow.value.status, "failed")
						assert.strictEqual(afterUsageRow.value.invocationsSpent, 1)
						assert.strictEqual(afterUsageRow.value.inputTokens, 100)
						assert.strictEqual(afterUsageRow.value.outputTokens, 50)
						assert.closeTo(afterUsageRow.value.costUsd ?? 0, 1.45, 1e-6)
					}

					// Case 3: setUsage wrote invocations/tokens without costUsd, then finishRun(failed) runs —
					// existing.costUsd is still null, so both priced agent events and failed-attempt spend roll in.
					const unpricedUsageRun = yield* a.startRun({ targetId, kind: "manual", sourceRef: "ghi" })
					yield* a.reserveOrgInvocation(unpricedUsageRun.id, "hunter-1", NO_SPEND_LIMIT)
					yield* a.recordFailedAttemptCost(unpricedUsageRun.id, "hunter-1:fail:attempt-1", 1.25)
					yield* a.recordEvent(unpricedUsageRun.id, {
						_tag: "Agent",
						role: "hunter",
						agentId: "hunter-1",
						outcome: "ok",
						usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.35 },
					})
					yield* a.setUsage(unpricedUsageRun.id, {
						invocations: 1,
						inputTokens: 100,
						outputTokens: 50,
					})
					yield* a.finishRun(unpricedUsageRun.id, {
						status: "failed",
						error: "post-unpriced-usage",
					})
					const unpricedRow = yield* a.getRun(unpricedUsageRun.id)
					assert.isTrue(Option.isSome(unpricedRow))
					if (Option.isSome(unpricedRow)) {
						assert.strictEqual(unpricedRow.value.status, "failed")
						assert.strictEqual(unpricedRow.value.invocationsSpent, 1)
						assert.closeTo(unpricedRow.value.costUsd ?? 0, 1.6, 1e-6)
					}

					// Case 4: priced non-failed reservation without an Agent event + an agent with both
					// priced reservation and Agent event + an unpriced reservation with an Agent event +
					// failed attempt — each agent counted once, none dropped.
					const mixedRun = yield* a.startRun({ targetId, kind: "manual", sourceRef: "jkl" })
					// hunter-1: priced reservation $0.20, missing Agent event (e.g. recordEvent failed)
					yield* a.reserveOrgInvocation(mixedRun.id, "hunter-1", NO_SPEND_LIMIT)
					yield* a.recordAgentCost(mixedRun.id, "hunter-1", 0.2)
					yield* a.recordFailedAttemptCost(mixedRun.id, "hunter-1:fail:attempt-1", 1.25)
					// hunter-2: both priced reservation ($0.40) and Agent event ($0.40) -> counted once
					yield* a.reserveOrgInvocation(mixedRun.id, "hunter-2", NO_SPEND_LIMIT)
					yield* a.recordAgentCost(mixedRun.id, "hunter-2", 0.4)
					yield* a.recordEvent(mixedRun.id, {
						_tag: "Agent",
						role: "hunter",
						agentId: "hunter-2",
						outcome: "ok",
						usage: { inputTokens: 80, outputTokens: 20, costUsd: 0.4 },
					})
					// hunter-3: unpriced reservation + Agent event ($0.30) -> falls back to event
					yield* a.reserveOrgInvocation(mixedRun.id, "hunter-3", NO_SPEND_LIMIT)
					yield* a.recordEvent(mixedRun.id, {
						_tag: "Agent",
						role: "hunter",
						agentId: "hunter-3",
						outcome: "ok",
						usage: { inputTokens: 60, outputTokens: 15, costUsd: 0.3 },
					})
					yield* a.finishRun(mixedRun.id, { status: "failed", error: "event write failed" })
					const mixedRow = yield* a.getRun(mixedRun.id)
					assert.isTrue(Option.isSome(mixedRow))
					if (Option.isSome(mixedRow)) {
						assert.strictEqual(mixedRow.value.status, "failed")
						assert.strictEqual(mixedRow.value.invocationsSpent, 3)
						// 0.20 + 1.25 + 0.40 + 0.30 = 2.15
						assert.closeTo(mixedRow.value.costUsd ?? 0, 2.15, 1e-6)
					}
				}),
			),
	)

	it.effect(
		"reconciles unpriced agent costs on cancelRun, folds late recordAgentCost idempotently into finished runs, and rolls up usage on stale abandonment",
		() =>
			withStore((store) =>
				Effect.gen(function* () {
					const a = store.forOrg(orgA)

					// 1) cancelRun reconciles unpriced reservations from Agent events so orgSpendUsd agrees with run.costUsd.
					const { targetId, runId: cancelledRunId } = yield* seedRun(store, orgA, "cancel-sha")
					yield* a.reserveOrgInvocation(cancelledRunId, "hunter-1", NO_SPEND_LIMIT)
					yield* a.reserveOrgInvocation(cancelledRunId, "hunter-2", NO_SPEND_LIMIT)
					// hunter-1 answered and wrote an Agent event, but recordAgentCost never landed before cancel.
					yield* a.recordEvent(cancelledRunId, {
						_tag: "Agent",
						role: "hunter",
						agentId: "hunter-1",
						outcome: "ok",
						usage: { inputTokens: 120, outputTokens: 30, costUsd: 1.5 },
					})
					const cancelled = yield* a.cancelRun(cancelledRunId, user)
					assert.isTrue(Option.isSome(cancelled))
					if (Option.isSome(cancelled)) {
						assert.strictEqual(cancelled.value.invocationsSpent, 2)
						assert.closeTo(cancelled.value.costUsd ?? 0, 1.5, 1e-6)
					}
					assert.closeTo(yield* a.orgSpendUsd(0), aiCreditsUsd(1.5), 1e-6)

					// 2) Late recordAgentCost after cancelRun folds delta into finished run idempotently,
					// and replaying an already-reconciled agent cost does not double-count.
					yield* a.recordAgentCost(cancelledRunId, "hunter-1", 1.5)
					yield* a.recordAgentCost(cancelledRunId, "hunter-2", 0.75)
					yield* a.recordAgentCost(cancelledRunId, "hunter-2", 0.75)
					const afterLate = Option.getOrThrow(yield* a.getRun(cancelledRunId))
					assert.closeTo(afterLate.costUsd ?? 0, 2.25, 1e-6)
					assert.closeTo(yield* a.orgSpendUsd(0), aiCreditsUsd(2.25), 1e-6)

					// 3) Stale run abandonment reconciles unpriced reservations and persists rolled-up usage/cost.
					const staleRun = yield* a.startRun({
						targetId,
						kind: "manual",
						sourceRef: "stale-sha",
					})
					yield* a.reserveOrgInvocation(staleRun.id, "recon-1", NO_SPEND_LIMIT)
					yield* a.recordFailedAttemptCost(staleRun.id, "recon-1:fail:attempt-1", 0.4)
					yield* a.recordEvent(staleRun.id, {
						_tag: "Agent",
						role: "recon",
						agentId: "recon-1",
						outcome: "ok",
						usage: { inputTokens: 200, outputTokens: 50, costUsd: 0.6 },
					})
					yield* TestClock.adjust("49 hours")
					const next = yield* a.startRun({
						targetId,
						kind: "manual",
						sourceRef: "fresh-sha",
					})
					assert.strictEqual(next.status, "in_progress")
					const abandoned = Option.getOrThrow(yield* a.getRun(staleRun.id))
					assert.strictEqual(abandoned.status, "failed")
					assert.strictEqual(abandoned.invocationsSpent, 1)
					assert.strictEqual(abandoned.inputTokens, 200)
					assert.strictEqual(abandoned.outputTokens, 50)
					assert.closeTo(abandoned.costUsd ?? 0, 1.0, 1e-6)
					// Total org spend: 2.25 (cancelled) + 0.40 (failed attempt) + 0.60 (reconciled recon-1) = 3.25
					assert.closeTo(yield* a.orgSpendUsd(0), aiCreditsUsd(3.25), 1e-6)

					// 4) Replaying an already-priced reservation onto a finished run whose costUsd is still null
					// initializes costUsd via rollupRunUsage instead of overwriting null with 0.
					yield* a.finishRun(next.id, { status: "complete" })
					const replayRun = yield* a.startRun({
						targetId,
						kind: "manual",
						sourceRef: "replay-sha",
					})
					yield* a.reserveOrgInvocation(replayRun.id, "report-1", NO_SPEND_LIMIT)
					yield* a.recordAgentCost(replayRun.id, "report-1", 2.5)
					yield* a.finishRun(replayRun.id, { status: "complete" })
					const beforeReplay = Option.getOrThrow(yield* a.getRun(replayRun.id))
					assert.isNull(beforeReplay.costUsd)
					yield* a.recordAgentCost(replayRun.id, "report-1", 2.5)
					const afterReplay = Option.getOrThrow(yield* a.getRun(replayRun.id))
					assert.closeTo(afterReplay.costUsd ?? 0, 2.5, 1e-6)
				}),
			),
	)

	it.effect("saves an org's settings over its earlier ones, and never shows them to another org", () =>
		withStore((store) =>
			Effect.gen(function* () {
				const a = store.forOrg(orgA)
				const before = yield* a.getSettings
				yield* a.saveSettings({
					monthlySpendLimitUsd: 50,
					discoveryModel: "deepseek/deepseek-v4.1-flash-1214:nitro",
					validationModel: "anthropic/claude-sonnet-5.6",
					updatedBy: user,
				})
				const saved = yield* a.saveSettings({
					monthlySpendLimitUsd: 250,
					discoveryModel: "anthropic/claude-haiku-5.5",
					validationModel: "anthropic/claude-sonnet-5.6",
					updatedBy: user,
				})
				const read = yield* a.getSettings
				const otherOrg = yield* store.forOrg(orgB).getSettings
				assert.deepStrictEqual(
					[
						Option.isNone(before),
						saved.monthlySpendLimitUsd,
						Option.map(read, (row) => [row.monthlySpendLimitUsd, row.discoveryModel]),
						Option.isNone(otherOrg),
					],
					[true, 250, Option.some([250, "anthropic/claude-haiku-5.5"]), true],
				)
			}),
		),
	)
})
