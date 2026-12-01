/**
 * The daily overdue check: for each org that names destinations in its due-date policy, tells
 * them once when an open finding passes its due date. A later due date (moved by hand or by a
 * policy change) can notify again; the claim in `SecurityFindingTrackingStore` keeps it once.
 */
import type { SecurityFindingEntry, SecurityFindingsListResponse } from "@maple/domain/http"
import type { AlertDestinationId, OrgId } from "@maple/primitives"
import { Array as Arr, Clock, Context, DateTime, Effect, Layer } from "effect"
import { Env } from "@maple/backend/platform/Env"
import { NotificationDispatcher } from "@maple/backend/services/alerts/NotificationDispatcher"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend/services/auth/system-tenant"
import { DependencyScanReader } from "@maple/backend/services/dependency-scan/DependencyScanService"
import { SecurityFindingsService } from "./SecurityFindingsService"
import { SecurityFindingTrackingStore } from "./SecurityFindingTrackingStore"

/** The hourly cron acts in this UTC hour only, which makes the check daily. */
export const OVERDUE_CHECK_HOUR_UTC = 8
/** Overdue findings read per org and run, most severe first; the rest wait a day. */
const MAX_PAGES = 10

export interface OverdueTickResult {
	readonly skipped: boolean
	readonly orgs: number
	readonly notified: number
	readonly orgFailures: number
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
		const env = yield* Env

		const linkOf = (finding: SecurityFindingEntry) =>
			`${env.MAPLE_APP_BASE_URL}/security/findings?${new URLSearchParams({
				source: finding.source,
				status: "all",
				q: finding.findingKey,
			}).toString()}`

		/** Every overdue open finding, a page at a time. */
		const overdueOf = (orgId: OrgId) => {
			const tenant = systemTenant(orgId, ALERTING_SYSTEM_USER_ID)
			const page = (
				offset: number,
				pages: number,
			): Effect.Effect<
				ReadonlyArray<SecurityFindingEntry>,
				Effect.Error<ReturnType<typeof findings.list>>
			> =>
				findings
					.list(tenant, { status: "open", overdue: true, limit: 200, offset })
					.pipe(
						Effect.flatMap((read: SecurityFindingsListResponse) =>
							read.nextOffset === null || pages + 1 >= MAX_PAGES
								? Effect.succeed(read.findings)
								: Effect.map(page(read.nextOffset, pages + 1), (rest) => [
										...read.findings,
										...rest,
									]),
						),
					)
			return page(0, 0)
		}

		const notifyOne = (
			orgId: OrgId,
			destinationIds: ReadonlyArray<AlertDestinationId>,
			finding: SecurityFindingEntry,
		) =>
			Effect.gen(function* () {
				if (finding.due === null) return false
				const ref = { source: finding.source, findingKey: finding.findingKey }
				const claimed = yield* tracking.claimOverdueNotice(orgId, ref, finding.due.at)
				if (!claimed) return false
				yield* dispatcher.dispatch(orgId, destinationIds, {
					deliveryKey: `secfind:${orgId}:${finding.source}:${finding.findingKey}:overdue:${finding.due.at}`,
					ruleId: `${finding.source}:${finding.findingKey}`,
					ruleName: `Overdue security finding: ${finding.title}`,
					groupKey: finding.resource,
					signalType: "audit",
					severity: finding.severity === "critical" ? "critical" : "warning",
					comparator: "gte",
					threshold: finding.due.at,
					eventType: "trigger",
					incidentId: null,
					incidentStatus: "open",
					dedupeKey: `secfind:${orgId}:${finding.source}:${finding.findingKey}:overdue`,
					windowMinutes: 0,
					value: null,
					sampleCount: null,
					linkUrl: linkOf(finding),
				})
				return true
			})

		const runOrg = Effect.fn("SecurityFindingOverdueService.runOrg")(function* (
			orgId: OrgId,
			destinationIds: ReadonlyArray<AlertDestinationId>,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const overdue = yield* overdueOf(orgId)
			const sent = yield* Effect.forEach(
				overdue,
				(finding) => notifyOne(orgId, destinationIds, finding),
				{
					concurrency: 4,
				},
			)
			const notified = Arr.filter(sent, (value) => value).length
			yield* Effect.annotateCurrentSpan({
				"maple.security.overdue": overdue.length,
				"maple.security.notified": notified,
			})
			return notified
		})

		const runTick = Effect.fn("SecurityFindingOverdueService.runTick")(function* (options?: {
			readonly force?: boolean
		}) {
			const now = yield* Clock.currentTimeMillis
			if (
				options?.force !== true &&
				DateTime.getPartUtc(DateTime.makeUnsafe(now), "hour") !== OVERDUE_CHECK_HOUR_UTC
			) {
				return { skipped: true, orgs: 0, notified: 0, orgFailures: 0 }
			}
			const policies = yield* tracking.policiesWithOverdueDestinations.pipe(
				Effect.tapError((error) =>
					Effect.logWarning("Security overdue check could not read policies", error),
				),
				Effect.orElseSucceed(() => []),
			)
			// One org failing (rollout off, a source down) never stops the others.
			const results = yield* Effect.forEach(
				policies,
				({ orgId, policy }) =>
					runOrg(orgId, policy.overdueDestinationIds).pipe(
						Effect.map((notified) => ({ notified, failed: false })),
						Effect.catch((error) =>
							Effect.logWarning("Security overdue check failed for an org", error).pipe(
								Effect.annotateLogs({ orgId }),
								Effect.as({ notified: 0, failed: true }),
							),
						),
					),
				{ concurrency: 2 },
			)
			return {
				skipped: false,
				orgs: policies.length,
				notified: Arr.reduce(results, 0, (sum, result) => sum + result.notified),
				orgFailures: Arr.filter(results, (result) => result.failed).length,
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
		]),
	)
}
