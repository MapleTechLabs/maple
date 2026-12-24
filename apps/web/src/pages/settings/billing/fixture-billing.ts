/** The Billing tab's fixture data: a paid customer and its cycle, for the baselines, parity and story tests. */
import {
	AiCreditUsageResponse,
	BillingAccount,
	BillingAccountUsageResponse,
	BillingCustomer,
	BillingInvoice,
	BillingProfile,
	BillingUsage,
	CatalogPlan,
	DailySpendResponse,
} from "@maple/domain/http"
import { OrgId } from "@maple/domain"
import { Number as Num, DateTime, Array as Arr, Schema, String as Str } from "effect"

const DAY = 86_400_000
/** The cycle around the settings fixtures' clock (2026-11-20 12:00 UTC). */
export const BILLING_CYCLE_START = Date.UTC(2026, 10, 1)
export const BILLING_CYCLE_END = Num.sum(BILLING_CYCLE_START, Num.multiply(30, DAY))

export const billingPlans = () =>
	Schema.decodeSync(Schema.Array(CatalogPlan))([
		{
			id: "startup",
			name: "Startup",
			price: { amount: 39, interval: "month" },
			items: [
				{ featureId: "logs", included: 100, price: { amount: 0.15 } },
				{ featureId: "traces", included: 100, price: { amount: 0.15 } },
				{ featureId: "metrics", included: 100, price: { amount: 0.15 } },
				{ featureId: "browser_sessions", included: 5_000, price: { amount: 0.002 } },
				{ featureId: "ai_credits", included: 1, price: { amount: 1 } },
			],
		},
	])

export const paidCustomer = (caps: ReadonlyArray<{ featureId: string; overageLimit: number }> = []) => {
	const base: typeof BillingCustomer.Encoded = {
		id: "org_parity",
		subscriptions: [
			{
				planId: "startup",
				status: "active",
				addOn: false,
				currentPeriodStart: BILLING_CYCLE_START,
				currentPeriodEnd: BILLING_CYCLE_END,
			},
		],
		balances: {
			logs: { granted: 100 },
			traces: { granted: 100 },
			metrics: { granted: 100 },
			browser_sessions: { granted: 5_000 },
			ai_credits: { granted: 1 },
		},
	}
	const spendLimits = Arr.map(caps, (cap) => ({ ...cap, enabled: true }))
	return Schema.decodeSync(BillingCustomer)(
		caps.length === 0 ? base : { ...base, billingControls: { spendLimits } },
	)
}

/** The no-card trial, nine days left: hard caps, logs at 86 GB of 100. */
export const trialCustomer = (nowMs: number) =>
	Schema.decodeSync(BillingCustomer)({
		id: "org_parity",
		subscriptions: [
			{
				planId: "trial",
				plan: {
					id: "trial",
					name: "Free trial",
					price: null,
					items: [
						{ featureId: "logs", included: 100 },
						{ featureId: "traces", included: 100 },
						{ featureId: "metrics", included: 100 },
					],
				},
				status: "active",
				addOn: false,
				trialEndsAt: Num.sum(nowMs, Num.multiply(9, DAY)),
				currentPeriodStart: Num.subtract(nowMs, Num.multiply(5, DAY)),
				currentPeriodEnd: Num.sum(nowMs, Num.multiply(9, DAY)),
			},
		],
		balances: {
			logs: { granted: 100, usage: 86, overageAllowed: false },
			traces: { granted: 100, usage: 31, overageAllowed: false },
			metrics: { granted: 100, usage: 7, overageAllowed: false },
		},
	})

export const billingUsage = (aiCredits = 0) =>
	Schema.decodeSync(BillingUsage)({
		total: {
			logs: { sum: 142.6 },
			traces: { sum: 61.2 },
			metrics: { sum: 18.4 },
			browser_sessions: { sum: 3_120 },
			ai_credits: { sum: aiCredits },
		},
	})

/** Nineteen days of ingest: the chart draws its bands and a projection. */
export const billingDaily = (days = 19) =>
	Schema.decodeSync(DailySpendResponse)({
		days: Arr.makeBy(days, (index) => ({
			date: Str.slice(
				0,
				10,
			)(
				DateTime.formatIso(
					DateTime.makeUnsafe(Num.sum(BILLING_CYCLE_START, Num.multiply(index, DAY))),
				),
			),
			logsGB: 7.5,
			tracesGB: 3.2,
			metricsGB: 1,
			browserSessions: 160,
		})),
		cycleStart: BILLING_CYCLE_START,
		cycleEnd: BILLING_CYCLE_END,
	})

export const billingAiUsage = () =>
	Schema.decodeSync(AiCreditUsageResponse)({
		cycleStartMs: BILLING_CYCLE_START,
		cycleEndMs: BILLING_CYCLE_END,
		bySource: [],
		days: [],
		byModel: [],
		codeReview: null,
	})

export const billingInvoices = () =>
	Schema.decodeSync(Schema.Array(BillingInvoice))([
		{
			stripeId: "in_1",
			status: "paid",
			total: 52.4,
			currency: "usd",
			createdAt: Date.UTC(2026, 10, 1),
			planIds: ["startup"],
			hostedInvoiceUrl: "https://invoice.stripe.com/i/in_1",
		},
		{
			stripeId: "in_2",
			status: "open",
			total: 39,
			currency: "usd",
			createdAt: Date.UTC(2026, 9, 1),
			planIds: ["startup"],
		},
	])

export const billingProfile = () =>
	Schema.decodeSync(BillingProfile)({
		linked: true,
		name: "Acme Inc.",
		address: { line1: "1 Market Street", city: "San Francisco", postalCode: "94105", country: "US" },
		taxIds: [],
	})

const acme = { orgId: "org_acme", name: "Acme", imageUrl: null }

export const standaloneAccount = () =>
	Schema.decodeSync(BillingAccount)({
		orgId: "org_parity",
		role: "standalone",
		billingOrg: { ...acme, orgId: "org_parity" },
		members: [],
	})

export const memberAccount = () =>
	Schema.decodeSync(BillingAccount)({
		orgId: "org_parity",
		role: "member",
		billingOrg: acme,
		members: [],
	})

export const payerAccount = () =>
	Schema.decodeSync(BillingAccount)({
		orgId: "org_parity",
		role: "billing_org",
		billingOrg: { ...acme, orgId: "org_parity" },
		members: [
			{ orgId: "org_staging", name: "Acme Staging", imageUrl: null, linkedAt: Date.UTC(2026, 7, 14) },
			{ orgId: "org_eu", name: "Acme EU", imageUrl: null, linkedAt: Date.UTC(2026, 9, 3) },
		],
	})

export const billingAccountUsage = () =>
	Schema.decodeSync(BillingAccountUsageResponse)({
		cycleStartMs: BILLING_CYCLE_START,
		cycleEndMs: BILLING_CYCLE_END,
		orgs: [
			{
				orgId: "org_parity",
				logsGB: 120,
				tracesGB: 50,
				metricsGB: 15,
				browserSessions: 3_120,
				productEvents: 0,
			},
			{
				orgId: "org_staging",
				logsGB: 4.2,
				tracesGB: 1.1,
				metricsGB: 0.3,
				browserSessions: 0,
				productEvents: 0,
			},
			{
				orgId: "org_eu",
				logsGB: 18.4,
				tracesGB: 10.1,
				metricsGB: 3.1,
				browserSessions: 0,
				productEvents: 0,
			},
		],
	})

export const billingOrgChoices = () => [
	{ orgId: Schema.decodeSync(OrgId)("org_acme"), name: "Acme", imageUrl: "" },
	{ orgId: Schema.decodeSync(OrgId)("org_globex"), name: "Globex", imageUrl: "" },
]
