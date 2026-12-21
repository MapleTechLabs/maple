import { BillingBalance, BillingCustomer, BillingSubscription } from "@maple/domain/http"
import { Number as Num, Record as Rec } from "effect"

// Customers for every billing banner the shell draws, shared by the Foldkit baselines, the native
// port's parity test and its Story tests.

export const DAY = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
export const NOW = Date.UTC(2027, 0, 15, 12)

const balance = (usage: number, granted = 100) =>
	new BillingBalance({
		granted,
		usage,
		remaining: Num.ReducerMax.combine(0, Num.subtract(granted, usage)),
		unlimited: false,
		overageAllowed: false,
	})

const onTrial = (daysLeft: number, balances: Readonly<Record<string, number>>) =>
	new BillingCustomer({
		id: "org_1",
		subscriptions: [
			new BillingSubscription({
				planId: "trial",
				status: "active",
				trialEndsAt: Num.sum(NOW, Num.multiply(daysLeft, DAY)),
			}),
		],
		balances: Rec.map(balances, (usage) => balance(usage)),
	})

const onStartup = (logsUsage: number, pastDue = false) =>
	new BillingCustomer({
		id: "org_1",
		subscriptions: [
			new BillingSubscription({
				planId: "startup",
				status: "active",
				plan: { name: "Startup" },
				pastDue,
			}),
		],
		balances: { logs: balance(logsUsage) },
	})

export interface BannerState {
	readonly name: string
	readonly customer: BillingCustomer | null
	readonly isQuotaApproachingDismissed: boolean
	readonly isTrialOfferDismissed?: boolean
	/** Defaults to true. */
	readonly canManageBilling?: boolean
}

/** Every branch `billingBanners` draws, named for its `__parity__/billing-<name>.html` baseline. */
export const BANNER_STATES: ReadonlyArray<BannerState> = [
	{ name: "unknown", customer: null, isQuotaApproachingDismissed: false },
	{ name: "quiet", customer: onStartup(10), isQuotaApproachingDismissed: false },
	{
		name: "lapsed",
		customer: new BillingCustomer({
			id: "org_1",
			subscriptions: [
				new BillingSubscription({ planId: "startup", status: "expired", plan: { name: "Startup" } }),
			],
		}),
		isQuotaApproachingDismissed: false,
	},
	{
		name: "trial-ended",
		customer: new BillingCustomer({
			id: "org_1",
			subscriptions: [
				new BillingSubscription({
					planId: "trial",
					status: "expired",
					trialEndsAt: Num.subtract(NOW, DAY),
				}),
			],
		}),
		isQuotaApproachingDismissed: false,
	},
	{ name: "past-due", customer: onStartup(10, true), isQuotaApproachingDismissed: false },
	{ name: "quota-approaching", customer: onStartup(85), isQuotaApproachingDismissed: false },
	{ name: "quota-approaching-dismissed", customer: onStartup(85), isQuotaApproachingDismissed: true },
	{ name: "quota-over", customer: onStartup(100), isQuotaApproachingDismissed: false },
	{
		name: "trial-capped",
		customer: onTrial(9, { logs: 100, traces: 100 }),
		isQuotaApproachingDismissed: false,
	},
	{ name: "trial-last-days", customer: onTrial(2, { logs: 10 }), isQuotaApproachingDismissed: false },
	{ name: "trial-last-day", customer: onTrial(1, { logs: 10 }), isQuotaApproachingDismissed: false },
	{ name: "trial-approaching", customer: onTrial(9, { logs: 85 }), isQuotaApproachingDismissed: false },
	{
		name: "trial-approaching-dismissed",
		customer: onTrial(9, { logs: 85 }),
		isQuotaApproachingDismissed: true,
	},
	// Only onboarding's test trace: far too little to ask for a card over.
	{ name: "trial-quiet", customer: onTrial(9, { traces: 0.0001 }), isQuotaApproachingDismissed: false },
	{ name: "trial-flowing", customer: onTrial(9, { logs: 10 }), isQuotaApproachingDismissed: false },
	{
		name: "trial-flowing-dismissed",
		customer: onTrial(9, { logs: 10 }),
		isQuotaApproachingDismissed: false,
		isTrialOfferDismissed: true,
	},
	{
		name: "trial-flowing-member",
		customer: onTrial(9, { logs: 10 }),
		isQuotaApproachingDismissed: false,
		canManageBilling: false,
	},
]
