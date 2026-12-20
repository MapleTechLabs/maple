import { optional } from "./optional-source"
import * as PG from "@maple-dev/effect-orm/postgres"
import type { MapleDb, MapleDbError } from "@maple/db/client"
import {
	AlertRules,
	ChatWorkspaces,
	Dashboards,
	OAuthConnections,
	OrgSupportChannels,
	VcsInstallations,
} from "@maple/db/tables"
import { isActivePlanSubscription } from "@maple/domain/billing"
import { BillingCustomerId, OrgId } from "@maple/domain/http"
import { Context, Effect, Option, String as Str, Array as Arr, Number as Num } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { readCancellationReviewConfig } from "./config"
import { ensureOk, subscriptionsOf } from "@maple/backend-core/billing/autumn-client"
import { AutumnClient } from "@maple/backend-core/billing/autumn-http"
import { stripeCustomerIdOf } from "@maple/backend-core/billing/billing-profile"
import { IntegrationInventoryService } from "@maple/backend-integrations/IntegrationInventoryService"
import { OnboardingService } from "@maple/backend-core/org/OnboardingService"
import { OrganizationService } from "@maple/backend-core/org/OrganizationService"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import { isMapleStaff } from "./evidence-company"
import { OTHER_ORGS_SHOWN, type OrgLinks, type OtherOrg } from "./report"

/** Members whose other orgs are looked up: one Clerk call each. */
const OTHER_ORGS_MEMBER_LIMIT = 10

const make = Effect.gen(function* () {
	const reviewConfig = yield* readCancellationReviewConfig
	const database = yield* Database
	const organizations = yield* OrganizationService
	const members = yield* OrgMembersService
	const onboarding = yield* OnboardingService
	const autumn = yield* AutumnClient
	const inventory = yield* IntegrationInventoryService
	const clerkOrgUrl = (orgId: string) =>
		Option.match(reviewConfig.MAPLE_CLERK_DASHBOARD_URL, {
			onSome: (base) => `${Str.replace(/\/+$/, "")(base)}/organizations/${orgId}`,
			onNone: () => `https://dashboard.clerk.com/last-active?path=organizations/${orgId}`,
		})

	/** `customer` is Autumn's raw customer, null when it could not be read. */
	const orgLinks = (orgId: string, customer: unknown): OrgLinks => ({
		clerk: clerkOrgUrl(orgId),
		autumn: `https://app.useautumn.com/customers/${encodeURIComponent(orgId)}`,
		stripe: Option.match(stripeCustomerIdOf(customer), {
			onNone: () => null,
			onSome: (customerId) => `https://dashboard.stripe.com/customers/${customerId}`,
		}),
	})

	const count = (
		query: (orm: MapleDb) => Effect.Effect<ReadonlyArray<{ readonly count: number }>, MapleDbError>,
	) => database.execute((db) => query(db)).pipe(Effect.map((rows) => rows[0]?.count ?? 0))

	const readOrg = (orgId: OrgId) =>
		Effect.all(
			{
				info: organizations.retrieve(orgId),
				// Clerk-less deployments have no member directory; the count is then unknown.
				members: members.listMembers(orgId).pipe(
					Effect.map(
						(
							list,
						): ReadonlyArray<{ userId: string; email: string; name: string | null }> | null =>
							list,
					),
					Effect.orElseSucceed(() => null),
				),
				state: onboarding.findState(orgId).pipe(Effect.map(Option.getOrNull)),
				supportChannels: count((orm) =>
					orm.run(
						PG.from(OrgSupportChannels)
							.select(() => ({ count: PG.count() }))
							.where(($) => [$.orgId.eq(orgId), $.slackChannelId.isNotNull()]),
					),
				),
			},
			{ concurrency: 4 },
		)

	const readAdoption = (orgId: OrgId) =>
		Effect.all(
			{
				dashboards: count((orm) =>
					orm.run(
						PG.from(Dashboards)
							.select(() => ({ count: PG.count() }))
							.where(($) => [$.orgId.eq(orgId)]),
					),
				),
				alertRules: count((orm) =>
					orm.run(
						PG.from(AlertRules)
							.select(() => ({ count: PG.count() }))
							.where(($) => [$.orgId.eq(orgId)]),
					),
				),
				oauth: count((orm) =>
					orm.run(
						PG.from(OAuthConnections)
							.select(() => ({ count: PG.count() }))
							.where(($) => [$.orgId.eq(orgId), $.revokedAt.isNull()]),
					),
				),
				vcs: count((orm) =>
					orm.run(
						PG.from(VcsInstallations)
							.select(() => ({ count: PG.count() }))
							.where(($) => [$.orgId.eq(orgId), $.status.eq("active")]),
					),
				),
				chat: count((orm) =>
					orm.run(
						PG.from(ChatWorkspaces)
							.select(() => ({ count: PG.count() }))
							.where(($) => [$.orgId.eq(orgId)]),
					),
				),
			},
			// One socket per event: these run one after another on it either way.
			{ concurrency: 1 },
		).pipe(
			Effect.map(({ oauth, vcs, chat, ...counts }) => ({
				...counts,
				integrations: Num.sumAll([oauth, vcs, chat]),
			})),
		)

	/**
	 * Orgs the members also belong to: a customer moving to another org is not
	 * leaving. Maple staff are skipped: their other orgs are the customers they help.
	 */
	const readOtherOrgs = (orgId: OrgId, people: ReadonlyArray<{ userId: string; email: string }>) =>
		Effect.forEach(
			Arr.filter(people, (person) => !isMapleStaff(person.email)).slice(0, OTHER_ORGS_MEMBER_LIMIT),
			(person) =>
				members
					.listOrganizationsOf(person.userId)
					.pipe(Effect.map((orgs) => Arr.map(orgs, (org) => ({ org, email: person.email })))),
			{ concurrency: 4 },
		).pipe(
			Effect.map((perPerson) => {
				const byOrg = new Map<string, Omit<OtherOrg, "links" | "billing">>()
				for (const { org, email } of perPerson.flat()) {
					if (org.orgId === orgId) continue
					const seen = byOrg.get(org.orgId)
					byOrg.set(org.orgId, {
						orgId: org.orgId,
						name: org.name,
						createdAtMs: org.createdAtMs,
						membersCount: org.membersCount,
						sharedMembers: [...(seen?.sharedMembers ?? []), email],
					})
				}
				return [...byOrg.values()].sort((a, b) => Num.subtract(b.createdAtMs, a.createdAtMs))
			}),
			// Only the orgs the report shows. Every Maple org already has an Autumn
			// customer from the app's own reads, and this never creates a Stripe one.
			Effect.flatMap((orgs) =>
				Effect.forEach(
					orgs,
					(org, index) =>
						(index < OTHER_ORGS_SHOWN
							? optional(
									"otherOrgBilling",
									autumn
										// Each org's own customer: the report is about the orgs themselves.
										.getOrCreateCustomer(BillingCustomerId.make(org.orgId), {
											expand: [],
										})
										.pipe(Effect.flatMap(ensureOk)),
								)
							: Effect.succeed(null)
						).pipe(
							Effect.map((customer): OtherOrg => ({
								...org,
								links: orgLinks(org.orgId, customer),
								billing:
									customer === null
										? null
										: {
												plan:
													Option.getOrUndefined(
														Arr.findFirst(
															subscriptionsOf(customer),
															isActivePlanSubscription,
														),
													)?.planId ?? null,
											},
							})),
						),
					{ concurrency: 3 },
				),
			),
		)

	const readIntegrations = (orgId: OrgId) =>
		inventory.list(orgId).pipe(Effect.map((listed) => listed.integrations))
	return { readOrg, readAdoption, orgLinks, readOtherOrgs, readIntegrations }
})

export class CancellationAccount extends Context.Service<CancellationAccount>()(
	"@maple/backend/services/CancellationAccount",
	{ make },
) {}
