import type * as Policy from "@maple/domain/policy"
import * as Clerk from "@distilled.cloud/clerk"
import { FetchHttpClient, HttpClient } from "effect/http"
import { UPTIME_MONITORS_FEATURE_ID } from "@maple/domain/billing"
import { trackFeatureUsageOrFail } from "@maple/backend-core/billing/autumn-tracker"
import { AutumnClient } from "@maple/backend-core/billing/autumn-http"
import { settleMemberStorage } from "@maple/backend-core/billing/storage-metering"
import { ownBillingCustomer } from "@maple/backend-core/billing/billing-customer"
import { cancelOwnPlans } from "@maple/backend-core/billing/cancel-own-plans"
import { queueOrgPageRemovals } from "@maple/backend-alerting/status-pages/outbox"
import {
	removeOrgMonitors,
	uptimeMonitorUsageKey,
} from "@maple/backend-alerting/uptime/uptime-monitor-removal"
import {
	DeleteOrganizationResponse,
	OrganizationForbiddenError,
	OrganizationPersistenceError,
	OrganizationProviderError,
	type OrgId,
} from "@maple/domain/http"
import {
	DELETION_RESERVATION_TTL_MS,
	lockBillingLinks,
	lockBillingForOrgDeletion,
	unlinkForOrgDeletion,
} from "@maple/backend-core/billing/billing-link-rows"
import * as PG from "@maple-dev/effect-orm/postgres"
import * as Tables from "@maple/db/tables"
import { Array as Arr, Clock, Context, Effect, Layer, Number as Num, Option } from "effect"
import { OrgEraserClusterWake } from "@maple/backend-platform/cluster-wake"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { Env } from "@maple/backend-platform/Env"
import { IntegrationOffboardingService } from "@maple/backend-integrations/IntegrationOffboardingService"
import { OrganizationRegionService } from "@maple/backend-core/org/OrganizationRegionService"
import { ORG_DELETE_REGISTRY, requireOrganizationAdmin } from "@maple/backend-core/org/OrganizationService"
import { EnterpriseSsoService } from "@maple/backend-core/org/enterprise-sso/EnterpriseSsoService"
import {
	namesConversations,
	purgeConversationRows,
	queueOrgErasures,
} from "@maple/backend-lifecycle/org-erasure"
import { clerkModeApi } from "@maple/auth"

const toPersistenceError = (error: unknown) =>
	new OrganizationPersistenceError({
		message: error instanceof Error ? error.message : "Organization persistence failed",
	})

/** One Autumn call per monitor runs under the billing lock, so they overlap. */
const MONITOR_CREDIT_CONCURRENCY = 10

type PurgedTable = (typeof ORG_DELETE_REGISTRY.orgScoped)[number]

export interface OrganizationDeletionServiceApi {
	readonly delete: (
		orgId: OrgId,
		permissions: Policy.Grants,
	) => Effect.Effect<
		DeleteOrganizationResponse,
		OrganizationForbiddenError | OrganizationPersistenceError | OrganizationProviderError
	>
}

/**
 * Deleting an organization: its grants at each vendor, its rows, then the Clerk organization.
 * What it holds outside Postgres is queued for erasure (`org-erasure.ts`) and erased later.
 * Apart from `OrganizationService` because other Workers build that one for its reads, and
 * only the api holds the integrations' credentials this needs.
 */
export class OrganizationDeletionService extends Context.Service<
	OrganizationDeletionService,
	OrganizationDeletionServiceApi
>()("@maple/backend/services/OrganizationDeletionService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const dbExecute = makeDbExecute(database, "OrganizationDeletionService", toPersistenceError)
		const env = yield* Env
		const regions = yield* OrganizationRegionService
		const sso = yield* EnterpriseSsoService
		const offboarding = yield* IntegrationOffboardingService
		const autumn = yield* AutumnClient
		const httpClient = yield* HttpClient.HttpClient

		const purgeOrgScopedRows = Effect.fn("OrganizationDeletionService.purgeOrgScopedRows")(function* (
			orgId: OrgId,
		) {
			// Public pages live on at the edge until the publisher drains these.
			yield* dbExecute((db) => queueOrgPageRemovals(db, orgId))
			// What the org holds outside Postgres is erased later by a cron, so a slow store never
			// holds up the delete. Conversations are queued as the rows naming them are deleted.
			const now = yield* Clock.currentTimeMillis
			yield* dbExecute((db) => queueOrgErasures(db, orgId, now))
			const purge = (column: "org_id" | "approved_org_id", tables: ReadonlyArray<PurgedTable>) =>
				Effect.forEach(
					tables,
					(table) =>
						dbExecute((db) =>
							column === "org_id" && namesConversations(table)
								? Effect.asVoid(purgeConversationRows(db, table, orgId, now))
								: Effect.asVoid(
										db.run(
											PG.deleteFrom(table).where(() => [
												PG.dynamicColumn(column).eq(orgId),
											]),
										),
									),
						),
					{ discard: true },
				)
			// Pending approvals first, so none is redeemed into a key after the keys are purged.
			yield* purge("approved_org_id", ORG_DELETE_REGISTRY.approvedOrgScoped)
			yield* purge("org_id", ORG_DELETE_REGISTRY.orgScoped)
			const eraserWake = yield* Effect.serviceOption(OrgEraserClusterWake)
			if (Option.isSome(eraserWake)) {
				yield* eraserWake.value.trigger({ _tag: "OrgErasure", orgId })
			}
		})

		const deleteClerkOrganization = Effect.fn("OrganizationDeletionService.deleteClerkOrganization")(
			function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan("orgId", orgId)
				// Not in Clerk auth mode: there is no directory to delete from.
				const clerk = Option.fromUndefinedOr(clerkModeApi(env))
				if (Option.isNone(clerk)) return

				yield* clerk.value
					.run(Clerk.deleteOrganization({ organization_id: orgId }))
					.pipe(
						Effect.mapError((error) => new OrganizationProviderError({ message: error.message })),
					)
			},
		)

		const deleteOrganization = Effect.fn("OrganizationDeletionService.delete")(function* (
			orgId: OrgId,
			permissions: Policy.Grants,
		) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			yield* requireOrganizationAdmin(permissions)
			const reservedAt = yield* Clock.currentTimeMillis
			// Under the billing-links advisory lock, verify no organizations bill through this one
			// and reserve it as deleting before external SSO/integration teardown so no concurrent
			// `BillingOrgService.link` can attach a new member during teardown and leave a live org
			// disconnected. Reclaim a stale reservation (> TTL) by refreshing `createdAt`, and fail
			// fast when another active deletion holds a fresh reservation.
			const acquired = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* lockBillingForOrgDeletion(db, orgId)
						const inserted = yield* db.run(
							PG.insertInto(Tables.OrgDeletionReservations)
								.values({ orgId, createdAt: reservedAt })
								.onConflictDoUpdate({
									target: ["orgId"],
									where: ($) =>
										$.createdAt.lt(Num.subtract(reservedAt, DELETION_RESERVATION_TTL_MS)),
									set: { createdAt: reservedAt },
								})
								.returning("orgId"),
						)
						return inserted.length > 0
					}),
				),
			)
			if (!acquired) {
				return yield* new OrganizationForbiddenError({
					message: "This organization is already being deleted.",
				})
			}
			const releaseReservation = dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* lockBillingLinks(db)
						yield* db.run(
							PG.deleteFrom(Tables.OrgDeletionReservations).where(($) => [
								$.orgId.eq(orgId),
								$.createdAt.eq(reservedAt),
							]),
						)
					}),
				),
			).pipe(
				Effect.ignore({
					log: "Warn",
					message: "Failed to release organization deletion reservation",
				}),
			)
			// A failure or interruption anywhere in the reserved deletion releases our timestamp-scoped
			// reservation, so a retry need not wait for its TTL. If `purgeOrgScopedRows` already deleted
			// the row, this matches 0 rows.
			return yield* Effect.gen(function* () {
				// The purge drops the storage not billed yet, which the org that pays for this one still owes.
				const [link] = yield* dbExecute((db) =>
					db.run(
						PG.from(Tables.OrgBillingLinks)
							.select("billingOrgId")
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
				)
				if (link !== undefined)
					yield* settleMemberStorage(orgId).pipe(
						Effect.provideService(Database, database),
						Effect.provideService(HttpClient.HttpClient, httpClient),
						Effect.mapError(
							(error) =>
								new OrganizationProviderError({
									message: `Could not bill the storage used so far: ${error.message}`,
								}),
						),
					)
				// Before anything is removed: nobody could stop the plan of a deleted org.
				yield* cancelOwnPlans(autumn, orgId).pipe(
					Effect.mapError(
						(error) =>
							new OrganizationProviderError({
								message: `Could not cancel the organization's plan: ${error.message}`,
							}),
					),
				)
				yield* sso.removeForDeletedOrganization(orgId).pipe(
					Effect.mapError(
						(error) =>
							new OrganizationProviderError({
								message: `Could not remove the organization's single sign-on: ${error.message}`,
							}),
					),
				)
				// One state under the link lock: the member check, the monitors' and the link's removal, and
				// the credit. Each monitor is credited under its own key, the one deleting it alone uses, so a
				// credit that outlived a failed commit counts once however the monitor goes in the end.
				yield* dbExecute((db) =>
					db.transaction(
						unlinkForOrgDeletion(
							db,
							orgId,
							Effect.fnUntraced(function* (payer) {
								const monitors = yield* removeOrgMonitors(db, orgId)
								yield* Effect.forEach(
									monitors,
									(monitorId) =>
										trackFeatureUsageOrFail({
											customerId: ownBillingCustomer(payer),
											featureId: UPTIME_MONITORS_FEATURE_ID,
											value: -1,
											idempotencyKey: uptimeMonitorUsageKey(monitorId, -1),
										}),
									{ concurrency: MONITOR_CREDIT_CONCURRENCY, discard: true },
								).pipe(
									Effect.provideService(HttpClient.HttpClient, httpClient),
									Effect.mapError(
										(error) =>
											new OrganizationProviderError({
												message: `Could not give back the organization's uptime monitor usage: ${error.message}`,
											}),
									),
								)
							}),
						),
					),
				)
				// After the last billing step that can refuse, so a refusal leaves integrations connected, and
				// before the row purge, which drops the tokens and ids each vendor is asked with.
				// Best effort: a vendor that is down keeps its grant, and never keeps the organization.
				const teardowns = yield* offboarding.teardown(orgId)
				const incompleteTeardowns = Arr.map(
					Arr.filter(teardowns, (teardown) => teardown.outcome !== "ok"),
					(teardown) => teardown.provider,
				)
				yield* purgeOrgScopedRows(orgId)
				yield* deleteClerkOrganization(orgId)
				// A cached "served here" would outlive the organization by up to an hour.
				yield* regions.forget(orgId)
				return new DeleteOrganizationResponse({
					deleted: true,
					...(incompleteTeardowns.length === 0 ? undefined : { incompleteTeardowns }),
				})
			}).pipe(Effect.onError(() => releaseReservation))
		})

		return { delete: deleteOrganization } satisfies OrganizationDeletionServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(IntegrationOffboardingService.layer),
		Layer.provide(EnterpriseSsoService.layer),
		Layer.provide(OrganizationRegionService.layer),
		Layer.provide(AutumnClient.layer),
		Layer.provide(FetchHttpClient.layer),
	)
}
