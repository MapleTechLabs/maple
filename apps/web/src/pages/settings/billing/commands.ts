/** The Billing tab's writes, its checkout-return wait and the reads it asks for again. */
import { Command } from "effect/ui"
import { OrgId } from "@maple/domain"
import {
	AttachRequest,
	BillingLinkRejectedError,
	CustomerPortalRequest,
	LinkBillingOrgRequest,
} from "@maple/domain/http"
import { NetworkErrorBody } from "@maple/web-data/lib/error-messages"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Duration, Effect, Schema } from "effect"
import { trackProduct } from "../../../data/analytics"
import { BillingCustomerCache } from "../../../data/billing-customer"
import {
	buildCheckoutSuccessUrl,
	CHECKOUT_CONFIRM_POLL_MS,
	CHECKOUT_CONFIRM_TIMEOUT_MS,
} from "../../../kit/billing/checkout-return"
import { updateFeatureControls } from "./controls"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { AiCreditUsageTag } from "../../../queries/ai-credits"
import {
	BillingAccountTag,
	BillingAccountUsageTag,
	BillingDailyTag,
	BillingInvoicesTag,
	BillingPlansTag,
	BillingProfileTag,
	BillingRuleStatsTag,
	BillingUsageTag,
} from "../../../queries/settings-billing"
import { SettingsCustomerTag } from "../../../queries/settings-session"
import { BillingTabMessage as Msg, SpendFeatureId, USAGE_HEADING_ID } from "./model"

/** The reads the tab can ask for again, by name. */
export const BillingRead = Schema.Literals([
	"customer",
	"plans",
	"usage",
	"daily",
	"aiUsage",
	"account",
	"invoices",
	"profile",
	"accountUsage",
	"ruleStats",
])
export type BillingRead = typeof BillingRead.Type

const TAGS = {
	customer: SettingsCustomerTag,
	plans: BillingPlansTag,
	usage: BillingUsageTag,
	daily: BillingDailyTag,
	aiUsage: AiCreditUsageTag,
	account: BillingAccountTag,
	invoices: BillingInvoicesTag,
	profile: BillingProfileTag,
	accountUsage: BillingAccountUsageTag,
	ruleStats: BillingRuleStatsTag,
} as const

/** Every read the account decides: a link change makes them another org's. */
export const ALL_BILLING_READS: ReadonlyArray<BillingRead> = BillingRead.literals

/** The invalidated query reads this cache: a kept customer would hide what was just bought. */
export const dropCustomerFor =
	(cache: Pick<BillingCustomerCache["Service"], "drop">) =>
	({ reads }: { readonly reads: ReadonlyArray<BillingRead> }) =>
		Arr.contains(reads, "customer") ? cache.drop : Effect.void

/** Reads `reads` again (Retry, a plan change, a checkout poll). */
export class RefreshBilling extends Command.Service<RefreshBilling>()("billing/Refresh", {
	args: { reads: Schema.Array(BillingRead) },
	invalidates: ({ reads }) => Arr.map(reads, (read) => TAGS[read]),
}) {
	static readonly layer = this.toLayer(Effect.map(BillingCustomerCache, dropCustomerFor))
}

/** The portal changes the customer, its eligibility and its invoices; the tab reads them again before leaving. */
export class OpenBillingPortal extends Command.Service<OpenBillingPortal>()("billing/OpenPortal", {
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				client.billing
					.openCustomerPortal({
						payload: new CustomerPortalRequest({ returnUrl: window.location.href }),
					})
					.pipe(
						Effect.match({
							onSuccess: ({ url }) => Msg.OpenedPortal({ url }),
							onFailure: (error) =>
								Msg.FailedPortal({
									error: toLoadFailure(error).message || "Couldn't open the billing portal",
								}),
						}),
					),
		),
	)
}

/** Checkout and the portal leave the app. */
export class RedirectToBilling extends Command.Service<RedirectToBilling>()("billing/Redirect", {
	args: { url: Schema.String },
}) {
	static readonly layer = this.toLayer(({ url }) =>
		Effect.sync(() => {
			window.location.href = url
		}),
	)
}

export class SaveBillingCap extends Command.Service<SaveBillingCap>()("billing/SaveCap", {
	args: { featureId: SpendFeatureId, label: Schema.String, overageLimit: Schema.NullOr(Schema.Number) },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ featureId, label, overageLimit }) =>
					client.billing
						.updateBillingControls({
							payload: updateFeatureControls({ featureId, overageLimit }),
						})
						.pipe(
							Effect.match({
								onSuccess: () => Msg.SavedCap({ featureId, label }),
								onFailure: (error) =>
									Msg.FailedSaveCap({ featureId, error: toLoadFailure(error).message }),
							}),
						),
		),
	)
}

export class AttachBillingPlan extends Command.Service<AttachBillingPlan>()("billing/Attach", {
	args: { planId: Schema.String },
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ planId }) =>
					client.billing
						.attach({
							payload: new AttachRequest({
								planId,
								successUrl: buildCheckoutSuccessUrl(window.location.href, planId),
							}),
						})
						.pipe(
							Effect.match({
								onSuccess: ({ paymentUrl }) =>
									Msg.AttachedPlan({
										planId,
										paymentUrl:
											paymentUrl === undefined ||
											paymentUrl === null ||
											paymentUrl === ""
												? null
												: paymentUrl,
									}),
								onFailure: (error) =>
									Msg.FailedAttach({ error: toLoadFailure(error).message }),
							}),
						),
		),
	)
}

export class TrackBillingProduct extends Command.Service<TrackBillingProduct>()("billing/TrackProduct", {
	args: {
		event: Schema.Literals(["plan_checkout_started", "plan_checkout_returned"]),
		props: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Boolean])),
	},
}) {
	static readonly layer = this.toLayer(({ event, props }) => trackProduct(event, props))
}

/** "Set caps": the usage section scrolls into view. */
export class ScrollToBillingUsage extends Command.Service<ScrollToBillingUsage>()(
	"billing/ScrollToUsage",
	{},
) {
	static readonly layer = this.toLayer(() =>
		Effect.sync(() => {
			document.getElementById(USAGE_HEADING_ID)?.closest("section")?.parentElement?.scrollIntoView({
				behavior: "smooth",
				block: "start",
			})
		}),
	)
}

/** `CHECKOUT_CONFIRM_POLL_MS`: the customer is re-read this often while confirming. */
export const WaitCheckoutPoll = Command.make("billing/WaitPoll", {}, () =>
	Effect.sleep(Duration.millis(CHECKOUT_CONFIRM_POLL_MS)).pipe(Effect.as(Msg.ElapsedPoll())),
)

/** `CHECKOUT_CONFIRM_TIMEOUT_MS`: then the wait gives up with the timed-out notice. */
export const WaitCheckoutTimeout = Command.make("billing/WaitTimeout", {}, () =>
	Effect.sleep(Duration.millis(CHECKOUT_CONFIRM_TIMEOUT_MS)).pipe(Effect.as(Msg.ElapsedTimeout())),
)

const isLinkRejected = Schema.is(BillingLinkRejectedError)

/** Above the server's 10s budget for cancelling the org's own plans, plus a wait on the link lock. */
const LINK_TIMEOUT = Duration.seconds(30)

const withinLinkDeadline = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
	Effect.timeoutOrElse(effect, { duration: LINK_TIMEOUT, orElse: () => Effect.fail(NetworkErrorBody) })

/**
 * Either way every billing read goes again: a success moves them to another org, and a failure may
 * have landed after all, or another session may have changed the link.
 */
const LINK_READS = { invalidates: () => Arr.map(ALL_BILLING_READS, (read) => TAGS[read]) }

export class LinkBillingOrg extends Command.Service<LinkBillingOrg>()("billing/Link", {
	args: { billingOrgId: OrgId, orgName: Schema.String },
	success: Msg,
	...LINK_READS,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ billingOrgId, orgName }) =>
					client.billing
						.linkBillingOrg({ payload: new LinkBillingOrgRequest({ billingOrgId }) })
						.pipe(
							withinLinkDeadline,
							Effect.catchDefect((defect) => Effect.fail(toLoadFailure(defect))),
							Effect.match({
								onSuccess: () => Msg.LinkedOrg({ orgName }),
								onFailure: (error) =>
									Msg.FailedLink({
										rejection: isLinkRejected(error) ? error.message : null,
										error: toLoadFailure(error).message,
									}),
							}),
						),
		),
	)
}

export class UnlinkBillingOrg extends Command.Service<UnlinkBillingOrg>()("billing/Unlink", {
	args: { orgId: OrgId, isSelf: Schema.Boolean },
	success: Msg,
	...LINK_READS,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ orgId, isSelf }) =>
					client.billing.unlinkBillingOrg({ params: { orgId } }).pipe(
						withinLinkDeadline,
						Effect.catchDefect((defect) => Effect.fail(toLoadFailure(defect))),
						Effect.match({
							onSuccess: () => Msg.Unlinked({ isSelf }),
							onFailure: (error) =>
								Msg.FailedUnlink({
									error: isLinkRejected(error)
										? error.message
										: toLoadFailure(error).message,
								}),
						}),
					),
		),
	)
}
