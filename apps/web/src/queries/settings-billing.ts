// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Billing tab's reads: plans, this cycle's usage and spend, who pays, invoices and details. */
import { OrgId } from "@maple/domain"
import {
	BillingAccount,
	BillingAccountUsageResponse,
	BillingInvoice,
	BillingNotConfiguredError,
	BillingProfile,
	BillingUsage,
	CatalogPlan,
	DailySpendResponse,
} from "@maple/domain/http"
import { V2IngestRuleStats } from "@maple/domain/http/v2"
import { Query } from "effect/ui"
import { NetworkErrorBody } from "@maple/web-data/lib/error-messages"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	Number as Num,
	Array as Arr,
	Cause,
	Clock,
	DateTime,
	Duration,
	Effect,
	Schema,
	String as Str,
} from "effect"
import { SPEND_FEATURES } from "../pages/settings/billing/spend"
import { MapleApiClient, MapleApiV2Client, MapleInternalApiClient } from "../platform/api-clients"
import { currentClerkUser } from "../platform/clerk"

export const BillingPlansTag = Query.Tag("billingPlans")
export const BillingUsageTag = Query.Tag("billingUsage")
export const BillingDailyTag = Query.Tag("billingDaily")
export const BillingAccountTag = Query.Tag("billingAccount")
export const BillingInvoicesTag = Query.Tag("billingInvoices")
export const BillingProfileTag = Query.Tag("billingProfile")
export const BillingAccountUsageTag = Query.Tag("billingAccountUsage")
export const BillingRuleStatsTag = Query.Tag("billingRuleStats")

/** Usage and plans gate every spend view: still pending after this, they read as unreachable. */
const READ_TIMEOUT = Duration.seconds(10)

const withinDeadline = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.timeoutOrElse(effect, { duration: READ_TIMEOUT, orElse: () => Effect.fail(NetworkErrorBody) })

/** A defect settles the read as a failure too, or it would shimmer forever. */
const settled = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	effect.pipe(
		Effect.mapError(toLoadFailure),
		Effect.catchDefect((defect) => Effect.fail(toLoadFailure(defect))),
	)

const orgArgs = { orgId: Schema.String }

export class ListBillingPlans extends Query.Service<ListBillingPlans>()("maple/ListBillingPlans", {
	args: orgArgs,
	success: Schema.Array(CatalogPlan),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [BillingPlansTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiClient,
			(client) => () =>
				client.billingPublic.listPlans().pipe(
					Effect.map((response) => response.plans),
					withinDeadline,
					settled,
				),
		),
	)
}

/** The metered features over the current cycle (the API resolves the window). */
export class ReadBillingUsage extends Query.Service<ReadBillingUsage>()("maple/ReadBillingUsage", {
	args: orgArgs,
	success: BillingUsage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [BillingUsageTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				client.billing
					.getUsage({ query: { featureId: [...SPEND_FEATURES] } })
					.pipe(withinDeadline, settled),
		),
	)
}

/** Every failure settles as a defect: the spend chart shows a failed read as the unexpected body. */
export class ReadDailySpend extends Query.Service<ReadDailySpend>()("maple/ReadDailySpend", {
	args: orgArgs,
	success: DailySpendResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [BillingDailyTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				client.billing
					.getDailySpend()
					.pipe(Effect.mapError((error) => toLoadFailure(Cause.die(error)))),
		),
	)
}

/** Which org pays for this one: it decides what else the tab may read. */
export class ReadBillingAccount extends Query.Service<ReadBillingAccount>()("maple/ReadBillingAccount", {
	args: orgArgs,
	success: BillingAccount,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [BillingAccountTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => client.billing.getBillingAccount().pipe(withinDeadline, settled),
		),
	)
}

export class ListBillingInvoices extends Query.Service<ListBillingInvoices>()("maple/ListBillingInvoices", {
	args: orgArgs,
	success: Schema.Array(BillingInvoice),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [BillingInvoicesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				client.billing.listInvoices().pipe(
					Effect.map((response) => response.invoices),
					settled,
				),
		),
	)
}

/** A profile read that failed: a deployment without Stripe reads differently from an outage. */
export const ProfileFailure = Schema.Struct({ isNotConfigured: Schema.Boolean, failure: LoadFailure })
export type ProfileFailure = typeof ProfileFailure.Type

const isNotConfigured = Schema.is(BillingNotConfiguredError)

const toProfileFailure = (error: unknown): ProfileFailure => ({
	isNotConfigured: isNotConfigured(error),
	failure: toLoadFailure(error),
})

/** A self-hosted API without Stripe answers every profile read with `BillingNotConfiguredError`. */
export class ReadBillingProfile extends Query.Service<ReadBillingProfile>()("maple/ReadBillingProfile", {
	args: orgArgs,
	success: BillingProfile,
	error: ProfileFailure,
	staleTime: "30 seconds",
	tags: [BillingProfileTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				client.billing.getBillingProfile().pipe(
					Effect.mapError(toProfileFailure),
					Effect.catchDefect((defect) => Effect.fail(toProfileFailure(defect))),
				),
		),
	)
}

/** Each org's volume this cycle; read only by a billing org with members. */
export class ReadBillingAccountUsage extends Query.Service<ReadBillingAccountUsage>()(
	"maple/ReadBillingAccountUsage",
	{
		args: orgArgs,
		success: BillingAccountUsageResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [BillingAccountUsageTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () => settled(client.billing.getBillingAccountUsage()),
		),
	)
}

/** Another org the viewer administers, which this org could be billed through. */
export const OrgChoice = Schema.Struct({ orgId: OrgId, name: Schema.String, imageUrl: Schema.String })
export type OrgChoice = typeof OrgChoice.Type

/** The viewer's other orgs where they are an admin: linking needs admin on both sides. */
export class ListBillingOrgChoices extends Query.Service<ListBillingOrgChoices>()(
	"maple/ListBillingOrgChoices",
	{
		args: orgArgs,
		success: Schema.Array(OrgChoice),
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(
		Effect.succeed(() =>
			currentClerkUser.pipe(
				Effect.map((user): ReadonlyArray<OrgChoice> => {
					const activeId = window.Clerk?.organization?.id
					return Arr.sort(
						Arr.map(
							Arr.filter(
								user.organizationMemberships ?? [],
								(membership) =>
									membership.role === "org:admin" &&
									membership.organization.id !== activeId,
							),
							({ organization }) => ({
								orgId: OrgId.make(organization.id),
								name: organization.name,
								imageUrl: organization.hasImage ? (organization.imageUrl ?? "") : "",
							}),
						),
						(a: OrgChoice, b: OrgChoice) => Str.localeCompare(b.name)(a.name),
					)
				}),
				settled,
			),
		),
	)
}

/** The stats endpoint reads at most 62 days back. */
const RULE_STATS_MAX_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(62, 24), 60), 60), 1000)

/** Bytes ingest rules dropped, from the cycle start to now. */
export class ReadBillingRuleStats extends Query.Service<ReadBillingRuleStats>()(
	"maple/ReadBillingRuleStats",
	{
		args: { orgId: Schema.String, startMs: Schema.Number },
		success: V2IngestRuleStats,
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [BillingRuleStatsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ startMs }: { readonly startMs: number }) =>
					Effect.gen(function* () {
						const nowMs = yield* Clock.currentTimeMillis
						const start = DateTime.formatIso(
							DateTime.makeUnsafe(
								Num.ReducerMax.combine(startMs, Num.subtract(nowMs, RULE_STATS_MAX_MS)),
							),
						)
						return yield* client.ingestRules.stats({
							query: {
								start_time: start,
								end_time: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
							},
						})
					}).pipe(settled),
		),
	)
}
