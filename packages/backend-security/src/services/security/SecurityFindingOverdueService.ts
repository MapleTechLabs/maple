/**
 * The daily overdue check: for each org that names destinations in its due-date policy, tells
 * them once when an open finding passes its due date. A later due date (moved by hand or by a
 * policy change) can notify again; the claim in `SecurityFindingTrackingStore` keeps it once.
 */
import type { SecurityFindingEntry } from "@maple/domain/http"
import type { AlertDestinationId, OrgId } from "@maple/primitives"
import { Number as Num, Array as Arr, Clock, Context, DateTime, Effect, Layer } from "effect"
import { OrgProductService } from "@maple/backend-core/org/OrgProductService"
import { NotificationDispatcher } from "@maple/backend-notifications/NotificationDispatcher"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend-core/auth/system-tenant"
import { DependencyScanReader } from "@maple/backend-security/dependency-scan/DependencyScanService"
import { SecurityFindingsService } from "./SecurityFindingsService"
import { SecurityFindingTrackingStore } from "./SecurityFindingTrackingStore"

/** The hourly cron acts in this UTC hour only, which makes the check daily. */
export const OVERDUE_CHECK_HOUR_UTC = 8
/** Notices sent per org and run, most severe first; sent ones drop out, so the rest go next day. */
export const MAX_NOTICES_PER_RUN = 500

export interface OverdueTickResult {
	readonly skipped: boolean
	readonly orgs: number
	readonly notified: number
	readonly orgFailures: number
	/** Orgs with a policy that have neither the `securityPosture` rollout nor a security plan. */
	readonly orgsDisabled: number
	/** Destinations that failed a notice; a notice no destination took is retried next run. */
	readonly failedDeliveries: number
}

interface OrgRun {
	readonly notified: number
	readonly failedDeliveries: number
	readonly failed: boolean
	readonly disabled: boolean
}

export interface SecurityFindingOverdueServiceApi {
	/** `force` runs outside the daily hour (tests, a manual run). */
	readonly runTick: (options?: { readonly force?: boolean }) => Effect.Effect<OverdueTickResult>
}

export class SecurityFindingOverdueService extends Context.Service<
	SecurityFindingOverdueService,
	SecurityFindingOverdueServiceApi
>()("@maple/backend/services/security/SecurityFindingOverdueService", {
	make: Effect.gen(function* () {
		const tracking = yield* SecurityFindingTrackingStore
		const findings = yield* SecurityFindingsService
		const dispatcher = yield* NotificationDispatcher
		const orgProduct = yield* OrgProductService

		const linkOf = (baseUrl: string, finding: SecurityFindingEntry) =>
			`${baseUrl}/security/findings?${new URLSearchParams({
				source: finding.source,
				status: "all",
				q: finding.findingKey,
			}).toString()}`

		/** Claims the notice, sends it, and gives the claim back when no destination took it. */
		const notifyOne = (
			orgId: OrgId,
			destinationIds: ReadonlyArray<AlertDestinationId>,
			finding: SecurityFindingEntry,
		) =>
			Effect.gen(function* () {
				if (finding.due === null) return { sent: false, failed: 0 }
				const dueAt = finding.due.at
				const ref = { source: finding.source, findingKey: finding.findingKey }
				const claimed = yield* tracking.claimOverdueNotice(orgId, ref, dueAt)
				if (!claimed) return { sent: false, failed: 0 }
				const { baseUrl } = yield* orgProduct.links(orgId)
				const result = yield* dispatcher.dispatch(orgId, destinationIds, {
					deliveryKey: `secfind:${orgId}:${finding.source}:${finding.findingKey}:overdue:${dueAt}`,
					ruleId: `${finding.source}:${finding.findingKey}`,
					ruleName: `Overdue security finding: ${finding.title}`,
					groupKey: finding.resource,
					signalType: "audit",
					severity: finding.severity === "critical" ? "critical" : "warning",
					comparator: "gte",
					threshold: dueAt,
					eventType: "trigger",
					incidentId: null,
					incidentStatus: "open",
					dedupeKey: `secfind:${orgId}:${finding.source}:${finding.findingKey}:overdue`,
					windowMinutes: 0,
					value: null,
					sampleCount: null,
					detail: `This ${finding.severity} finding was due on ${DateTime.formatIsoDateUtc(DateTime.makeUnsafe(dueAt))}`,
					linkUrl: linkOf(baseUrl, finding),
					// The due time is in the key, so a re-claimed notice sends the same body.
					occurredAtMs: dueAt,
				})
				if (result.failed > 0) {
					yield* Effect.logWarning("Security overdue notice failed for a destination").pipe(
						Effect.annotateLogs({
							orgId,
							findingKey: finding.findingKey,
							failedDestinations: Arr.join(
								Arr.flatMap(result.destinations, (d) =>
									d.status === "failed"
										? [`${d.destinationId}: ${d.error ?? "failed"}`]
										: [],
								),
								", ",
							),
						}),
					)
				}
				if (result.delivered === 0) {
					yield* tracking.releaseOverdueNotice(orgId, ref, dueAt)
					return { sent: false, failed: result.failed }
				}
				return { sent: true, failed: result.failed }
			})

		const runOrg = Effect.fn("SecurityFindingOverdueService.runOrg")(function* (
			orgId: OrgId,
			destinationIds: ReadonlyArray<AlertDestinationId>,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const tenant = systemTenant(orgId, ALERTING_SYSTEM_USER_ID)
			const overdue = yield* findings.overdueToNotify(tenant, MAX_NOTICES_PER_RUN)
			const sent = yield* Effect.forEach(
				overdue,
				(finding) => notifyOne(orgId, destinationIds, finding),
				{ concurrency: 4 },
			)
			const notified = Arr.filter(sent, (one) => one.sent).length
			const failedDeliveries = Arr.reduce(sent, 0, (sum, one) => Num.sum(sum, one.failed))
			yield* Effect.annotateCurrentSpan({
				"maple.security.overdue": overdue.length,
				"maple.security.notified": notified,
				"maple.security.failed_deliveries": failedDeliveries,
			})
			return { notified, failedDeliveries }
		})

		const runTick = Effect.fn("SecurityFindingOverdueService.runTick")(function* (options?: {
			readonly force?: boolean
		}) {
			const now = yield* Clock.currentTimeMillis
			if (
				options?.force !== true &&
				DateTime.getPartUtc(DateTime.makeUnsafe(now), "hour") !== OVERDUE_CHECK_HOUR_UTC
			) {
				return {
					skipped: true,
					orgs: 0,
					notified: 0,
					orgFailures: 0,
					orgsDisabled: 0,
					failedDeliveries: 0,
				}
			}
			const policies = yield* tracking.policiesWithOverdueDestinations.pipe(
				Effect.tapError((error) =>
					Effect.logWarning("Security overdue check could not read policies", error),
				),
				Effect.orElseSucceed(() => []),
			)
			// One org failing (a source down) never stops the others; an org out of the rollout is skipped.
			const results = yield* Effect.forEach(
				policies,
				({ orgId, policy }) =>
					runOrg(orgId, policy.overdueDestinationIds).pipe(
						Effect.map((run): OrgRun => ({ ...run, failed: false, disabled: false })),
						Effect.catchTag("@maple/http/errors/SecurityPostureDisabledError", () =>
							Effect.succeed<OrgRun>({
								notified: 0,
								failedDeliveries: 0,
								failed: false,
								disabled: true,
							}),
						),
						Effect.catch((error) =>
							Effect.logWarning("Security overdue check failed for an org", error).pipe(
								Effect.annotateLogs({ orgId }),
								Effect.as<OrgRun>({
									notified: 0,
									failedDeliveries: 0,
									failed: true,
									disabled: false,
								}),
							),
						),
					),
				{ concurrency: 2 },
			)
			return {
				skipped: false,
				orgs: policies.length,
				notified: Arr.reduce(results, 0, (sum, result) => Num.sum(sum, result.notified)),
				orgFailures: Arr.filter(results, (result) => result.failed).length,
				orgsDisabled: Arr.filter(results, (result) => result.disabled).length,
				failedDeliveries: Arr.reduce(results, 0, (sum, result) =>
					Num.sum(sum, result.failedDeliveries),
				),
			}
		})

		return { runTick } satisfies SecurityFindingOverdueServiceApi
	}),
}) {
	/** `Env`, `Database` and the warehouse come from the app root. */
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide([
			SecurityFindingTrackingStore.layer,
			SecurityFindingsService.layer.pipe(Layer.provide(DependencyScanReader.layer)),
			NotificationDispatcher.layer,
			OrgProductService.layer,
		]),
	)
}
