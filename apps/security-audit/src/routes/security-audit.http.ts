import { HttpApiBuilder } from "effect/http-api"
import * as SecureRandom from "effect/crypto/SecureRandom"
import {
	MapleSecurityAuditApi,
	SecurityAuditCreditsUsedUpError,
	SecurityAuditRepositoryTooLargeError,
	SecurityAuditFindingNotFoundError,
	SecurityAuditNotInPlanError,
	SecurityAuditPersistenceError,
	SecurityAuditRepositoryNotConnectedError,
	SecurityAuditRunInProgressError,
	SecurityAuditRunNotInProgressError,
	SecurityAuditSameModelsError,
	type SecurityAuditSettings,
	SecurityAuditSpendLimitReachedError,
	SecurityAuditTargetDisabledError,
	SecurityAuditTargetExistsError,
	SecurityAuditStartError,
} from "@maple/domain/http"
import { IsoDateTimeString } from "@maple/primitives"
import {
	SecurityAuditRunId,
	securityAuditSpendWindow,
	type SecurityAuditWorkflowPayload,
} from "@maple/domain/security-audit"
import type { SecurityAuditRunRow, SecurityAuditTargetRow } from "@maple/db/tables"
import { Array as Arr, Clock, DateTime, Effect, Layer, Number as Num, Option, Schema } from "effect"
import { recordHttpAudit } from "@maple/backend-core/audit/AuditLogService"
import { SecurityAuditWorkflowStarter } from "@maple/backend-platform/bindings"
import { minimumRunUsd } from "@maple/backend-security/security-audit/audit-budget"
import { securityAuditLimits } from "@maple/backend-security/security-audit/limits"
import { AiCredits } from "@maple/backend-core/billing/AiCredits"
import { SecurityAuditRepositorySize } from "@maple/backend-security/security-audit/SecurityAuditRepositorySize"
import { hostedSizeViolations, refusalReason } from "../security-audit/repo-size"
import { loadLlmSettings, securityAuditModelIds } from "@maple/ai-platform/llm"
import {
	type SecurityAuditOrgStore,
	securityAuditRunView,
	securityAuditTargetView,
} from "@maple/backend-security/security-audit/SecurityAuditStore"
import {
	orUnavailable,
	SecurityAuditAccess,
} from "@maple/backend-security/security-audit/SecurityAuditAccess"

/** Verification on the hunter's model shares the hunter's blind spots: refused as the caller's to fix. */
const requireDistinctModels = (discovery: string, validation: string) =>
	discovery === validation
		? Effect.fail(
				new SecurityAuditSameModelsError({
					message:
						"Verification must run on a different model than hunting, so it does not share the hunter's blind spots.",
					model: discovery,
				}),
			)
		: Effect.void

const decodeRunId = Schema.decodeSync(SecurityAuditRunId)
const decodeIso = Schema.decodeSync(IsoDateTimeString)

/** `/api/security-audit/*`: targets, runs and findings for the caller's org, behind `securityAudit`. */
export const HttpSecurityAuditLive = HttpApiBuilder.group(
	MapleSecurityAuditApi,
	"securityAudit",
	(handlers) =>
		Effect.gen(function* () {
			const { readAccess, auditAccess, requireTarget, requireRun } = yield* SecurityAuditAccess
			const workflow = yield* SecurityAuditWorkflowStarter
			const credits = yield* AiCredits
			const repositorySize = yield* SecurityAuditRepositorySize
			const random = yield* SecureRandom.SecureRandom

			/**
			 * The org's spend limit, what it spent this UTC month, and its models (the org's picks, else
			 * the deployment's defaults, as this region serves them).
			 */
			const orgSettings = (store: SecurityAuditOrgStore) =>
				Effect.gen(function* () {
					const settings = yield* orUnavailable(store.getSettings)
					const row = Option.getOrNull(settings)
					const llm = yield* loadLlmSettings
					const now = yield* Clock.currentTimeMillis
					const window = securityAuditSpendWindow(now)
					const spentUsd = yield* orUnavailable(store.orgSpendUsd(window.since))
					const models = securityAuditModelIds(llm, {
						discovery: row?.discoveryModel ?? null,
						validation: row?.validationModel ?? null,
					})
					return {
						monthlySpendLimitUsd:
							row?.monthlySpendLimitUsd ??
							(yield* securityAuditLimits).defaultMonthlySpendLimitUsd,
						spentUsd,
						since: window.since,
						resetsAt: window.resetsAt,
						discoveryModel: models.discovery,
						validationModel: models.validation,
					} satisfies SecurityAuditSettings
				})

			/** Refuses a repository GitHub already reports as over the limit, before anything is cloned. */
			const refuseOversized = (orgId: SecurityAuditTargetRow["orgId"], repository: string) =>
				Effect.gen(function* () {
					const bytes = yield* repositorySize.bytes(orgId, repository)
					if (Option.isNone(bytes)) return
					const limits = yield* securityAuditLimits
					const violations = hostedSizeViolations(bytes.value, limits)
					if (violations.length === 0) return
					return yield* new SecurityAuditRepositoryTooLargeError({
						message: refusalReason(violations),
						repository,
					})
				})

			/** Marks a run whose Workflow never started as failed, so it does not read as running forever. */
			const failUnstarted = (
				store: SecurityAuditOrgStore,
				runId: SecurityAuditRunRow["id"],
				message: string,
			) =>
				store
					.finishRun(runId, {
						status: "failed",
						error: `The audit workflow did not start: ${message}`,
					})
					.pipe(
						Effect.catch((error) =>
							Effect.logError("Could not mark an unstarted security audit run failed").pipe(
								Effect.annotateLogs({ runId, error: error.message }),
							),
						),
						Effect.andThen(
							Effect.fail(
								new SecurityAuditStartError({
									message: "The audit could not start.",
									runId,
									cause: message,
								}),
							),
						),
					)

			/** How long a started run may be without an instance: its row is written before the instance. */
			const START_GRACE_MS = 600_000

			/**
			 * Settles the org's open runs whose Workflow is over without having settled them, so a run the
			 * platform killed neither blocks the next one, nor keeps money from it, nor loses its work.
			 */
			const settleDeadRuns = Effect.fn("HttpSecurityAudit.settleDeadRuns")(function* (
				store: SecurityAuditOrgStore,
			) {
				const now = yield* Clock.currentTimeMillis
				const open = yield* orUnavailable(store.listRuns({ statuses: ["in_progress"] }))
				const dead = yield* Effect.filter(
					Arr.filter(open, (run) => Num.subtract(now, run.startedAt) >= START_GRACE_MS),
					(run) => workflow.hasEnded(run.id),
					{ concurrency: 4 },
				)
				yield* Effect.annotateCurrentSpan("maple.security_audit.settled_dead_runs", dead.length)
				yield* Effect.forEach(
					dead,
					(run) =>
						orUnavailable(
							store.finishRun(run.id, {
								status: "interrupted",
								error: "The audit's workflow stopped before it finished.",
							}),
						),
					{ discard: true },
				)
			})

			/** Refuses a run the money left could not finish, before it spends any of it. */
			const refuseUnaffordable = Effect.fn("HttpSecurityAudit.refuseUnaffordable")(function* (
				store: SecurityAuditOrgStore,
				org: SecurityAuditSettings,
				creditsLeft: Option.Option<number>,
				models: Readonly<{ discovery: string; validation: string }>,
				profile: SecurityAuditTargetRow["profile"],
			) {
				const { sandboxFeeUsd } = yield* securityAuditLimits
				const neededUsd = minimumRunUsd(models, profile, sandboxFeeUsd)
				const committedUsd = yield* orUnavailable(store.orgCommittedUsd)
				const underLimit = Num.subtract(org.monthlySpendLimitUsd, org.spentUsd)
				const byCredits = Option.exists(creditsLeft, (left) => left < underLimit)
				const availableUsd = Num.ReducerMax.combine(
					0,
					Num.subtract(
						byCredits ? Option.getOrElse(creditsLeft, () => 0) : underLimit,
						committedUsd,
					),
				)
				yield* Effect.annotateCurrentSpan({
					"maple.security_audit.needed_usd": neededUsd,
					"maple.security_audit.available_usd": availableUsd,
				})
				if (availableUsd >= neededUsd) return
				const left = `$${availableUsd.toFixed(2)}`
				const running = committedUsd > 0 ? " after what the audits already running still need" : ""
				return yield* new SecurityAuditSpendLimitReachedError({
					message: byCredits
						? `An audit needs about $${neededUsd} in AI credits to finish. This organization has ${left} left${running}.`
						: `An audit needs about $${neededUsd} to finish. ${left} of the $${org.monthlySpendLimitUsd.toLocaleString("en-US")} monthly limit is left${running}. Raise the limit to start one.`,
					limitUsd: org.monthlySpendLimitUsd,
					spentUsd: org.spentUsd,
					resetsAt: decodeIso(DateTime.formatIso(DateTime.makeUnsafe(org.resetsAt))),
				})
			})

			return handlers
				.handle("createTarget", ({ payload }) =>
					Effect.gen(function* () {
						const { tenant, store } = yield* auditAccess
						if (payload.discoveryModel !== undefined || payload.validationModel !== undefined) {
							const org = yield* orgSettings(store)
							yield* requireDistinctModels(
								payload.discoveryModel ?? org.discoveryModel,
								payload.validationModel ?? org.validationModel,
							)
						}
						const repository = yield* orUnavailable(
							store.findConnectedRepository(payload.repository),
						)
						if (Option.isNone(repository)) {
							return yield* new SecurityAuditRepositoryNotConnectedError({
								message:
									"Security audits read GitHub repositories only. Connect this repository through the GitHub integration first.",
								repository: payload.repository,
							})
						}
						yield* refuseOversized(tenant.orgId, repository.value.fullName)
						const row = yield* orUnavailable(
							store.createTarget({
								...payload,
								repository: repository.value.fullName,
								vcsRepositoryId: repository.value.id,
								createdBy: tenant.userId,
							}),
						).pipe(
							Effect.catchTag("@maple/backend/security-audit/TargetExists", () =>
								Effect.fail(
									new SecurityAuditTargetExistsError({
										message: "This repository branch is already an audit target.",
									}),
								),
							),
						)
						return securityAuditTargetView(row)
					}).pipe(Effect.withSpan("HttpSecurityAudit.createTarget")),
				)
				.handle("getSettings", () =>
					Effect.gen(function* () {
						const { store } = yield* readAccess
						return yield* orgSettings(store)
					}).pipe(Effect.withSpan("HttpSecurityAudit.getSettings")),
				)
				.handle("updateSettings", ({ payload }) =>
					Effect.gen(function* () {
						const { tenant, store } = yield* auditAccess
						yield* requireDistinctModels(payload.discoveryModel, payload.validationModel)
						yield* orUnavailable(store.saveSettings({ ...payload, updatedBy: tenant.userId }))
						yield* recordHttpAudit("security_audit_settings.updated", {
							metadata: { ...payload },
						})
						return yield* orgSettings(store)
					}).pipe(Effect.withSpan("HttpSecurityAudit.updateSettings")),
				)
				.handle("startRun", ({ params, payload }) =>
					Effect.gen(function* () {
						const { tenant, store } = yield* auditAccess
						const target = yield* requireTarget(store, params.targetId)
						// The org's own limit first: it is the one an admin can raise right away.
						const org = yield* orgSettings(store)
						if (org.spentUsd >= org.monthlySpendLimitUsd) {
							return yield* new SecurityAuditSpendLimitReachedError({
								message: `This organization has spent its $${org.monthlySpendLimitUsd.toLocaleString("en-US")} monthly security audit limit.`,
								limitUsd: org.monthlySpendLimitUsd,
								spentUsd: org.spentUsd,
								resetsAt: decodeIso(DateTime.formatIso(DateTime.makeUnsafe(org.resetsAt))),
							})
						}
						yield* refuseOversized(tenant.orgId, target.repository)
						yield* settleDeadRuns(store)
						const prior = yield* orUnavailable(store.latestPriorRun(target.id))
						const uuid = yield* random.uuidV4()
						const runId = decodeRunId(uuid)
						// Paid in AI credits: the plan must include them, with some left or overage allowed under any cap.
						const creditsLeft = yield* credits.available(tenant.orgId).pipe(
							Effect.catchTags({
								"@maple/backend/billing/AiCreditsExhausted": (error) =>
									Effect.fail(
										error.resetsAt === null
											? new SecurityAuditNotInPlanError({ message: error.message })
											: new SecurityAuditCreditsUsedUpError({
													message: error.message,
													resetsAt: decodeIso(
														DateTime.formatIso(
															DateTime.makeUnsafe(error.resetsAt),
														),
													),
													capReached: error.reason === "cap_reached",
												}),
									),
								"@maple/backend/billing/AiCreditsUnavailable": (error) =>
									Effect.fail(
										new SecurityAuditPersistenceError({
											message:
												"Could not confirm the organization's plan with billing.",
											cause: error.message,
										}),
									),
							}),
						)
						// The target's models, else the org's, as this region serves them; fixed for the run.
						const llmSettings = yield* loadLlmSettings
						const models = securityAuditModelIds(llmSettings, {
							discovery: target.discoveryModel ?? org.discoveryModel,
							validation: target.validationModel ?? org.validationModel,
						})
						yield* refuseUnaffordable(store, org, creditsLeft, models, target.profile)
						// The branch for now; the Workflow pins the commit it resolves to before any agent runs.
						const run = yield* orUnavailable(
							store.startRun({
								runId,
								targetId: target.id,
								kind: "manual",
								sourceRef: target.branch,
								workflowInstanceId: runId,
								scopePaths: payload.scopePaths ?? target.scopePaths,
								// Unbounded: the org's spend limit stops the run, not a count.
								budget: null,
								discoveryModel: models.discovery,
								validationModel: models.validation,
							}),
						).pipe(
							Effect.catchTags({
								"@maple/backend/security-audit/RunInProgress": () =>
									Effect.fail(
										new SecurityAuditRunInProgressError({
											message: "This target already has an audit in progress.",
											targetId: target.id,
										}),
									),
								"@maple/backend/security-audit/TargetDisabled": () =>
									Effect.fail(
										new SecurityAuditTargetDisabledError({
											message: "This audit target is disabled.",
											targetId: target.id,
										}),
									),
							}),
						)
						const workflowPayload: SecurityAuditWorkflowPayload = {
							orgId: tenant.orgId,
							runId: run.id,
							repository: target.repository,
							ref: target.branch,
							profile: run.profile,
							scopePaths: run.scopePaths,
							budget: null,
							models,
							priorRunId: Option.match(prior, { onNone: () => null, onSome: (r) => r.id }),
						}
						yield* workflow
							.create(workflowPayload)
							.pipe(Effect.catch((error) => failUnstarted(store, run.id, error.message)))
						return securityAuditRunView(run)
					}).pipe(Effect.withSpan("HttpSecurityAudit.startRun")),
				)
				.handle("cancelRun", ({ params }) =>
					Effect.gen(function* () {
						const { tenant, store } = yield* auditAccess
						const run = yield* requireRun(store, params.runId)
						const notInProgress = new SecurityAuditRunNotInProgressError({
							message: "This audit run has already finished.",
							runId: run.id,
						})
						// Finished means settled: the engine may already say complete while settle has not run.
						if (run.finishedAt !== null) return yield* notInProgress
						// Stop the agents first; the row is only marked once nothing can still settle it.
						yield* workflow.cancel(run.id).pipe(
							Effect.catchTag("@maple/backend/platform/WorkflowCancelError", (error) =>
								Effect.fail(
									new SecurityAuditPersistenceError({
										message: "The audit could not be cancelled.",
										cause: error.message,
									}),
								),
							),
						)
						const cancelled = yield* orUnavailable(store.cancelRun(run.id, tenant.userId))
						// Settled between the read and the write: its own outcome stands.
						if (Option.isNone(cancelled)) return yield* notInProgress
						yield* recordHttpAudit("security_audit_run.cancelled", {
							metadata: { targetId: run.targetId, runId: run.id },
						})
						return securityAuditRunView(cancelled.value)
					}).pipe(Effect.withSpan("HttpSecurityAudit.cancelRun")),
				)
				.handle("updateFindingStatus", ({ params, payload }) =>
					Effect.gen(function* () {
						const { tenant, store } = yield* readAccess
						const updated = yield* orUnavailable(
							store.setFindingStatus(
								params.targetId,
								params.fingerprint,
								payload.status,
								payload.reason,
								tenant.userId,
							),
						)
						if (Option.isNone(updated)) {
							return yield* new SecurityAuditFindingNotFoundError({
								message: "This audit target has no finding with that fingerprint.",
								targetId: params.targetId,
								fingerprint: params.fingerprint,
							})
						}
						yield* recordHttpAudit("security_audit_finding.triaged", {
							metadata: {
								targetId: params.targetId,
								fingerprint: params.fingerprint,
								status: payload.status,
								reason: payload.reason,
							},
						})
						return { targetId: params.targetId, ...updated.value }
					}).pipe(Effect.withSpan("HttpSecurityAudit.updateFindingStatus")),
				)
		}),
).pipe(Layer.provide(SecureRandom.layerWebCrypto))
