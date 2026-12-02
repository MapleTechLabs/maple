import { BillingBalance, BillingCustomer, BillingSubscription } from "@maple/domain/http"

// Customers for every billing banner the shell draws, shared by the Foldkit baselines, the native
// port's parity test and its Story tests.

export const DAY = 24 * 60 * 60 * 1000
export const NOW = Date.UTC(2027, 0, 15, 12)

const balance = (usage: number, granted = 100) =>
	new BillingBalance({
		granted,
		usage,
		remaining: Math.max(0, granted - usage),
		unlimited: false,
		overageAllowed: false,
	})

const onTrial = (daysLeft: number, usage: { logs: number; traces?: number }) =>
	new BillingCustomer({
		id: "org_1",
		subscriptions: [
			new BillingSubscription({ planId: "trial", status: "active", trialEndsAt: NOW + daysLeft * DAY }),
		],
		balances: {
			logs: balance(usage.logs),
			...(usage.traces === undefined ? {} : { traces: balance(usage.traces) }),
		},
	})

const onStartup = (logsUsage: number, extra: { pastDue?: boolean } = {}) =>
	new BillingCustomer({
		id: "org_1",
		subscriptions: [
			new BillingSubscription({
				planId: "startup",
				status: "active",
				plan: { name: "Startup" },
				...(extra.pastDue === true ? { pastDue: true } : {}),
			}),
		],
		balances: { logs: balance(logsUsage) },
	})

export interface BannerState {
	readonly name: string
	readonly customer: BillingCustomer | null
	readonly isQuotaApproachingDismissed: boolean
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
				new BillingSubscription({ planId: "trial", status: "expired", trialEndsAt: NOW - DAY }),
			],
		}),
		isQuotaApproachingDismissed: false,
	},
	{ name: "past-due", customer: onStartup(10, { pastDue: true }), isQuotaApproachingDismissed: false },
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
	{ name: "trial-quiet", customer: onTrial(9, { logs: 10 }), isQuotaApproachingDismissed: false },
]
