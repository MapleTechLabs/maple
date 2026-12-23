import { describe, expect, it } from "vitest"
import { isStorageFeatureId } from "@maple/domain/storage-pricing"
import {
	AiCreditDay,
	AiCreditUsageResponse,
	BillingBalance,
	BillingControls,
	BillingCustomer,
	BillingSubscription,
	BillingSpendLimit,
	BillingUsageFeature,
	CatalogPlan,
	CatalogPlanItem,
	CatalogPlanItemPrice,
	CatalogPlanPrice,
	DailySpendResponse,
	DailyVolume,
	type BillingUsage,
} from "@maple/domain/http"
import {
	buildCumulativeSeries,
	buildSpendModel,
	costBreakdown,
	featureUnit,
	formatRateLabel,
	rateCaption,
	usageMeter,
} from "./spend"
import { billsStorage, maximumInvoiceCents, uncappedFeatures } from "./controls"
import { Array as Arr, Option, Record as Rec } from "effect"

// Mock builders construct only the consumed subset of each domain schema.
const CYCLE_START = Date.UTC(2026, 6, 1)
const CYCLE_END = Date.UTC(2026, 7, 1)
const NOW = Date.UTC(2026, 6, 29, 12)

const item = (featureId: string, included: number, amount: number, billingUnits?: number) =>
	new CatalogPlanItem({
		featureId,
		included,
		price: new CatalogPlanItemPrice(billingUnits === undefined ? { amount } : { amount, billingUnits }),
	})

const startupPlanWith = (items: ReadonlyArray<CatalogPlanItem>) =>
	new CatalogPlan({
		id: "startup",
		name: "Startup",
		price: new CatalogPlanPrice({ amount: 39, interval: "month" }),
		items,
	})

const startupPlan = startupPlanWith([
	item("logs", 100, 0.3),
	item("traces", 100, 0.3),
	item("metrics", 100, 0.3),
	item("profiles", 10, 0.6),
	// Storage per GB-month, billed per 0.01 GB-month, each signal with its own allowance.
	item("storage_traces", 100, 0.0015, 0.01),
	item("storage_logs", 100, 0.0015, 0.01),
	item("storage_metrics", 300, 0.0015, 0.01),
	item("storage_profiles", 10, 0.0015, 0.01),
	item("browser_sessions", 5_000, 0.002),
	// Billed per 1,000 events: `amount` is the price of one billing block.
	item("product_events", 1_000_000, 0.005, 1_000),
	// One credit is one dollar: $1 included, then $1 per credit.
	item("ai_credits", 1, 1),
])

type SubscriptionInput = Pick<BillingSubscription, "planId" | "status"> & Partial<BillingSubscription>

const buildCustomer = (
	overrides: {
		subscriptions?: ReadonlyArray<SubscriptionInput>
		balances?: Record<string, Partial<BillingBalance>>
		overageCaps?: Record<string, number>
	} = {},
): BillingCustomer =>
	new BillingCustomer({
		id: "cus_1",
		billingControls:
			overrides.overageCaps === undefined
				? null
				: new BillingControls({
						spendLimits: Arr.map(
							Rec.toEntries(overrides.overageCaps),
							([featureId, overageLimit]) =>
								new BillingSpendLimit({
									featureId,
									enabled: true,
									limitType: "absolute",
									overageLimit,
								}),
						),
					}),
		subscriptions: Arr.map(
			overrides.subscriptions ?? [
				{
					planId: "startup",
					status: "active",
					addOn: false,
					currentPeriodStart: CYCLE_START,
					currentPeriodEnd: CYCLE_END,
				},
			],
			(subscription) => new BillingSubscription(subscription),
		),
		balances: Rec.fromEntries(
			Arr.map(
				Rec.toEntries(
					overrides.balances ?? {
						logs: { granted: 100 },
						traces: { granted: 100 },
						metrics: { granted: 100 },
						profiles: { granted: 10 },
						browser_sessions: { granted: 5_000 },
						product_events: { granted: 1_000_000 },
					},
				),
				([featureId, balance]) => [featureId, new BillingBalance(balance)],
			),
		),
	})

const usageOf = (sums: Record<string, number>): BillingUsage["total"] =>
	Rec.fromEntries(
		Arr.map(Rec.toEntries(sums), ([featureId, sum]) => [featureId, new BillingUsageFeature({ sum })]),
	)

const usage = usageOf({
	logs: 390,
	traces: 140,
	metrics: 160,
	browser_sessions: 26_700,
})

const model = () => buildSpendModel({ customer: buildCustomer(), plans: [startupPlan], usage, nowMs: NOW })

describe("buildSpendModel", () => {
	it("prices base + overage and projects to cycle end", () => {
		{
			const result = model()
			if (result === null) throw new Error("expected a model")

			expect.soft(result.baseCents).toBe(3_900)
			expect.soft(result.overageCents).toBe(16_040)
			expect.soft(result.spendCents).toBe(19_940)
			// Usage extrapolates on elapsed time (28.5 of 31 days at noon on the
			// 29th) and is then priced; the base fee stays flat. Fractional elapsed on
			// purpose: rounding to whole days makes the projection jump at midnight.
			expect.soft(result.projectedCents).toBe(22_224)
			expect.soft(result.dayOfCycle).toBe(29)
			expect.soft(result.cycleDays).toBe(31)
			expect.soft(result.planName).toBe("Startup")
		}
		{
			// paces on this cycle's events when the balance still carries the trial
			const day = 86_400_000
			const paidStart = Date.UTC(2026, 6, 15)
			const customer = buildCustomer({
				subscriptions: [
					{
						planId: "startup",
						status: "active",
						addOn: false,
						currentPeriodStart: paidStart,
						currentPeriodEnd: paidStart + 30 * day,
					},
				],
				// Autumn didn't reset the balance at conversion: 280 GB of it is trial.
				balances: { logs: { granted: 100, usage: 320 } },
			})
			const result = buildSpendModel({
				customer,
				plans: [startupPlan],
				usage: usageOf({ logs: 40 }),
				nowMs: paidStart + 2 * day,
			})
			if (result === null) throw new Error("expected a model")

			expect.soft(result.dayOfCycle).toBe(3)
			// 320 GB + 40 GB/2 days × 28 days = 880 GB, 780 GB over at $0.30.
			// Pacing the whole balance over 2 days would have projected 4,800 GB.
			expect.soft(result.projectedCents).toBe(3_900 + 23_400)
		}
		{
			// never projects past the base fee when every overage cap is zero
			const day = 86_400_000
			const customer = buildCustomer({
				subscriptions: [
					{
						planId: "startup",
						status: "active",
						addOn: false,
						currentPeriodStart: CYCLE_START,
						currentPeriodEnd: CYCLE_START + 30 * day,
					},
				],
				balances: { logs: { granted: 100 }, traces: { granted: 100 } },
				overageCaps: { logs: 0, traces: 0, metrics: 0, browser_sessions: 0, product_events: 0 },
			})
			// 90 GB of logs in the first day paces to 2,700 GB: $780 uncapped.
			const result = buildSpendModel({
				customer,
				plans: [startupPlan],
				usage: usageOf({ logs: 90, traces: 10 }),
				nowMs: CYCLE_START + day,
			})
			if (result === null) throw new Error("expected a model")

			expect.soft(result.projectedCents).toBe(3_900)
		}
		{
			// projects a capped feature up to its cap
			const day = 86_400_000
			const customer = buildCustomer({
				subscriptions: [
					{
						planId: "startup",
						status: "active",
						addOn: false,
						currentPeriodStart: CYCLE_START,
						currentPeriodEnd: CYCLE_START + 30 * day,
					},
				],
				balances: { logs: { granted: 100 } },
				overageCaps: { logs: 200 },
			})
			const result = buildSpendModel({
				customer,
				plans: [startupPlan],
				usage: usageOf({ logs: 90 }),
				nowMs: CYCLE_START + day,
			})
			if (result === null) throw new Error("expected a model")

			// 200 GB cap × $0.30 on top of the $39 base.
			expect.soft(result.projectedCents).toBe(3_900 + 6_000)
		}
		{
			// names the top cost driver by overage dollars, not by volume
			const result = model()
			if (result === null) throw new Error("expected a model")

			// Sessions ingest 26,700 units vs logs' 390 GB, but logs cost more.
			expect.soft(result.topDriver?.featureId).toBe("logs")
			expect.soft(result.topDriver?.overageCents).toBe(8_700)
		}
	})

	it("reads usage from the balance meter, not the event aggregate, when the feature has a balance", () => {
		{
			// Autumn's aggregate window is a rolling cycle-length ending now, so on day 9
			// of a cycle it folds three weeks of the PREVIOUS cycle in. The balance's
			// `usage` is what the invoice is built from.
			const result = buildSpendModel({
				customer: buildCustomer({
					balances: {
						metrics: { granted: 100, usage: 379.75 },
						browser_sessions: { granted: 5_000, usage: 101_928 },
					},
				}),
				plans: [startupPlan],
				usage: usageOf({
					metrics: 433.98,
					browser_sessions: 401_015,
					// No balance for this one: the aggregate is all we have.
					product_events: 1_576,
				}),
				nowMs: NOW,
			})
			if (result === null) throw new Error("expected a model")
			const byId = Rec.fromEntries(Arr.map(result.features, (feature) => [feature.featureId, feature]))
			expect.soft(byId.metrics?.used).toBe(379.75)
			expect.soft(byId.metrics?.overageUnits).toBeCloseTo(279.75)
			expect.soft(byId.browser_sessions?.used).toBe(101_928)
			expect.soft(byId.browser_sessions?.overageUnits).toBe(96_928)
			expect.soft(byId.product_events?.used).toBe(1_576)
		}
		{
			// has no top driver while everything is within its allotment
			const result = buildSpendModel({
				customer: buildCustomer(),
				plans: [startupPlan],
				usage: usageOf({ logs: 10 }),
				nowMs: NOW,
			})
			expect.soft(result?.topDriver).toBeNull()
			expect.soft(result?.spendCents).toBe(3_900)
		}
		{
			// adds an active add-on to the base fee
			const byoc = new CatalogPlan({
				id: "bringyourowncloud",
				name: "Bring Your Own Cloud",
				addOn: true,
				price: new CatalogPlanPrice({ amount: 99 }),
				items: [],
			})

			const result = buildSpendModel({
				customer: buildCustomer({
					subscriptions: [
						{
							planId: "startup",
							status: "active",
							addOn: false,
							currentPeriodStart: CYCLE_START,
							currentPeriodEnd: CYCLE_END,
						},
						{ planId: "bringyourowncloud", status: "active", addOn: true },
					],
				}),
				plans: [startupPlan, byoc],
				usage,
				nowMs: NOW,
			})

			expect.soft(result?.baseCents).toBe(13_800)
			expect.soft(Arr.map(result?.addOns ?? [], (plan) => plan.id)).toEqual(["bringyourowncloud"])
		}
		{
			// marks a legacy plan absent from the catalog as partial
			const result = buildSpendModel({
				customer: buildCustomer({
					subscriptions: [{ planId: "legacy_pro", status: "active", addOn: false }],
				}),
				plans: [startupPlan],
				usage,
				nowMs: NOW,
			})
			expect.soft(result?.partial).toBe(true)
		}
		{
			// prices product events per event from a rate billed per 1,000
			const result = buildSpendModel({
				customer: buildCustomer(),
				plans: [startupPlan],
				usage: usageOf({ product_events: 1_400_000 }),
				nowMs: NOW,
			})
			if (result === null) throw new Error("expected a model")

			const events = Option.getOrUndefined(
				Arr.findFirst(result.features, (feature) => feature.featureId === "product_events"),
			)
			if (events === undefined) throw new Error("expected product_events")
			// 400,000 events over × $0.005 / 1,000 = $2, NOT 400,000 × $0.005.
			expect.soft(events.overageUnits).toBe(400_000)
			expect.soft(events.overageCents).toBe(200)
			expect.soft(events.ratePerUnit).toBeCloseTo(0.000005, 12)
			expect.soft(events.billingUnits).toBe(1_000)
			expect.soft(result.topDriver?.featureId).toBe("product_events")
		}
	})

	it("captions a feature with no rate in words, never a bare dash", () => {
		{
			const customer = buildCustomer({
				balances: {
					logs: { granted: 100, overageAllowed: false },
					traces: { granted: 100 },
					metrics: { granted: 100 },
					browser_sessions: { granted: 5_000 },
					product_events: { unlimited: true },
				},
			})
			const plan = startupPlanWith(
				Arr.filter(startupPlan.items, (planItem) => planItem.featureId !== "metrics"),
			)
			const result = buildSpendModel({ customer, plans: [plan], usage, nowMs: NOW })
			if (result === null) throw new Error("expected a model")
			const captions = Rec.fromEntries(
				Arr.map(result.features, (feature) => [feature.featureId, rateCaption(feature)]),
			)
			expect.soft(captions).toEqual({
				logs: "No overage",
				traces: "$0.30/GB",
				metrics: "Rate unavailable",
				profiles: "$0.60/GB",
				storage_traces: "$0.15/GB-month",
				storage_logs: "$0.15/GB-month",
				storage_metrics: "$0.15/GB-month",
				storage_profiles: "$0.15/GB-month",
				browser_sessions: "$0.002/session",
				product_events: "Included",
				ai_credits: "$1/credit",
			})
		}
		{
			// labels rates the way the price list quotes them
			const result = model()
			if (result === null) throw new Error("expected a model")
			const labels = Rec.fromEntries(
				Arr.map(result.features, (feature) => [feature.featureId, formatRateLabel(feature)]),
			)
			expect.soft(labels).toEqual({
				logs: "$0.30/GB",
				traces: "$0.30/GB",
				metrics: "$0.30/GB",
				profiles: "$0.60/GB",
				storage_traces: "$0.15/GB-month",
				storage_logs: "$0.15/GB-month",
				storage_metrics: "$0.15/GB-month",
				storage_profiles: "$0.15/GB-month",
				browser_sessions: "$0.002/session",
				product_events: "$5/1M events",
				ai_credits: "$1/credit",
			})
			expect.soft(featureUnit("ai_credits")).toBe("credits")
			expect.soft(featureUnit("product_events")).toBe("events")
			expect.soft(featureUnit("browser_sessions")).toBe("sessions")
			expect.soft(featureUnit("logs")).toBe("GB")
			expect.soft(featureUnit("profiles")).toBe("GB")
			expect.soft(featureUnit("storage_metrics")).toBe("GB-month")
		}
		{
			// falls back to the calendar month with no active subscription
			const result = buildSpendModel({
				customer: buildCustomer({ subscriptions: [] }),
				plans: [startupPlan],
				usage,
				nowMs: NOW,
			})
			expect.soft(result?.cycle.startMs).toBe(Date.UTC(2026, 6, 1))
			expect.soft(result?.baseCents).toBe(0)
		}
	})
})

describe("uptime monitors", () => {
	const plan = startupPlanWith([...startupPlan.items, item("uptime_monitors", 10, 0.5)])
	const withMonitors = (balance: Partial<BillingBalance>) =>
		buildSpendModel({
			customer: buildCustomer({ balances: { uptime_monitors: balance } }),
			plans: [plan],
			usage: undefined,
			nowMs: NOW,
		})

	it("bills each monitor past the included ones once, never paced by the day", () => {
		const model = withMonitors({ granted: 10, usage: 50, overageAllowed: true })
		if (model === null) throw new Error("expected a model")
		expect.soft(model.spendCents).toBe(5_900)
		expect.soft(model.projectedCents).toBe(5_900)
		expect.soft(Arr.map(costBreakdown(model), (line) => [line.label, line.cents])).toEqual([
			["Startup plan", 3_900],
			["40 uptime monitors past 10 included", 2_000],
			["Usage overage", 0],
		])
	})

	it("adds nothing within the allowance or on a plan that refuses the next monitor", () => {
		const spendOf = (balance: Partial<BillingBalance>) => withMonitors(balance)?.spendCents
		expect.soft(spendOf({ granted: 10, usage: 10, overageAllowed: true })).toBe(3_900)
		expect.soft(spendOf({ granted: 10, usage: 12, overageAllowed: false })).toBe(3_900)
	})
})

it("a scheduled cancellation ends the plan at the period's end, an ordinary plan renews", () => {
	const endsAt = (canceledAt: number | null) =>
		buildSpendModel({
			customer: buildCustomer({
				subscriptions: [
					{
						planId: "startup",
						status: "active",
						currentPeriodStart: CYCLE_START,
						currentPeriodEnd: CYCLE_END,
						canceledAt,
					},
				],
			}),
			plans: [startupPlan],
			usage,
			nowMs: NOW,
		})?.endsAtMs
	expect.soft(endsAt(NOW)).toBe(CYCLE_END)
	expect.soft(endsAt(null)).toBeNull()
})

describe("costBreakdown", () => {
	const byoc = new CatalogPlan({
		id: "bringyourowncloud",
		name: "Bring Your Own Cloud",
		addOn: true,
		price: new CatalogPlanPrice({ amount: 99, interval: "month" }),
		items: [],
	})
	const withAddOn = (addOn: Partial<BillingSubscription>) =>
		buildSpendModel({
			customer: buildCustomer({
				subscriptions: [
					{
						planId: "startup",
						status: "active",
						addOn: false,
						currentPeriodStart: CYCLE_START,
						currentPeriodEnd: CYCLE_END,
					},
					{ planId: "bringyourowncloud", status: "active", addOn: true, ...addOn },
				],
			}),
			plans: [startupPlan, byoc],
			usage,
			nowMs: NOW,
		})

	it("lists plan, add-on and one overage line that sum to the spend figure", () => {
		{
			const result = withAddOn({})
			if (result === null) throw new Error("expected a model")
			const lines = costBreakdown(result)

			expect.soft(Arr.map(lines, (line) => [line.label, line.cents])).toEqual([
				["Startup plan", 3_900],
				["Bring your own cloud add-on", 9_900],
				["Usage overage", result.overageCents],
			])
			expect.soft(Arr.reduce(lines, 0, (sum, line) => sum + (line.cents ?? 0))).toBe(result.spendCents)
			expect
				.soft(lines[2]?.detail)
				.toBe("Logs, traces, metrics and browser sessions past what's included, per feature in Usage")
		}
		{
			// multiplies an add-on by its quantity in both the breakdown and the spend
			const result = withAddOn({ quantity: 2 })
			if (result === null) throw new Error("expected a model")

			expect.soft(result.baseCents).toBe(3_900 + 2 * 9_900)
			expect.soft(costBreakdown(result)[1]?.cents).toBe(2 * 9_900)
		}
		{
			// keeps an add-on missing from the catalog as an unitemized charge and marks the spend partial
			const result = buildSpendModel({
				customer: buildCustomer({
					subscriptions: [
						{
							planId: "startup",
							status: "active",
							addOn: false,
							currentPeriodStart: CYCLE_START,
							currentPeriodEnd: CYCLE_END,
						},
						{ planId: "retired_addon", status: "active", addOn: true },
					],
				}),
				plans: [startupPlan],
				usage,
				nowMs: NOW,
			})
			if (result === null) throw new Error("expected a model")

			expect.soft(result.partial).toBe(true)
			expect.soft(result.baseCents).toBe(3_900)
			expect.soft(Arr.map(costBreakdown(result), (line) => [line.label, line.cents])).toEqual([
				["Startup plan", 3_900],
				["retired_addon add-on", null],
				["Usage overage", result.overageCents],
			])
		}
		{
			// stays complete for an add-on billed by usage alone
			const result = buildSpendModel({
				customer: buildCustomer({
					subscriptions: [
						{
							planId: "startup",
							status: "active",
							addOn: false,
							currentPeriodStart: CYCLE_START,
							currentPeriodEnd: CYCLE_END,
						},
						{ planId: "usage_addon", status: "active", addOn: true },
					],
				}),
				plans: [
					startupPlan,
					new CatalogPlan({
						id: "usage_addon",
						name: "Usage add-on",
						addOn: true,
						items: [new CatalogPlanItem({ featureId: "logs", included: 10 })],
					}),
				],
				usage,
				nowMs: NOW,
			})
			if (result === null) throw new Error("expected a model")

			expect.soft(result.partial).toBe(false)
			expect.soft(costBreakdown(result)[1]?.cents).toBe(0)
		}
		{
			// does not itemize fixed fees for a plan it cannot price
			const result = buildSpendModel({
				customer: buildCustomer({
					subscriptions: [{ planId: "legacy_pro", status: "active", addOn: false }],
				}),
				plans: [startupPlan],
				usage,
				nowMs: NOW,
			})
			if (result === null) throw new Error("expected a model")

			expect
				.soft(Arr.map(costBreakdown(result), (line) => line.cents))
				.toEqual([null, result.overageCents])
		}
	})
})

describe("buildCumulativeSeries", () => {
	const daily = (days: ReadonlyArray<{ date: string; logsGB: number }>): DailySpendResponse =>
		new DailySpendResponse({
			days: Arr.map(
				days,
				(day) =>
					new DailyVolume({
						date: day.date,
						logsGB: day.logsGB,
						tracesGB: 0,
						metricsGB: 0,
						browserSessions: 0,
					}),
			),
			cycleStart: CYCLE_START,
			cycleEnd: CYCLE_END,
		})

	// A model whose metered logs total equals the series' own sum, so these tests
	// exercise the accrual walk itself rather than the scaling above it.
	const unscaledModel = (loggedGB: number) => {
		const result = buildSpendModel({
			customer: buildCustomer(),
			plans: [startupPlan],
			usage: usageOf({ logs: loggedGB }),
			nowMs: NOW,
		})
		if (result === null) throw new Error("expected a model")
		return result
	}

	it("accrues overage only after the included allotment is crossed", () => {
		{
			const spendModel = unscaledModel(180)

			// 60 GB/day against a 100 GB allotment: day 1 is fully included, day 2
			// crosses at 120 GB (20 GB over = $6), day 3 adds another 60 GB ($18).
			const series = buildCumulativeSeries({
				daily: daily([
					{ date: "2026-07-01", logsGB: 60 },
					{ date: "2026-07-02", logsGB: 60 },
					{ date: "2026-07-03", logsGB: 60 },
				]),
				model: spendModel,
			})

			expect.soft(Arr.map(series, (point) => point.logs)).toEqual([0, 6, 24])
			// The base fee is owed on day 1, so it's a flat band, never a slope.
			expect.soft(Arr.map(series, (point) => point.base)).toEqual([39, 39, 39])
			expect.soft(series[2]?.total).toBe(63)
		}
		{
			// prices profiles past their 10 GB allotment at the profiles rate
			const spendModel = buildSpendModel({
				customer: buildCustomer(),
				plans: [startupPlan],
				usage: usageOf({ profiles: 30 }),
				nowMs: NOW,
			})
			if (spendModel === null) throw new Error("expected a model")

			const series = buildCumulativeSeries({
				daily: new DailySpendResponse({
					days: Arr.map(
						["2026-07-01", "2026-07-02", "2026-07-03"],
						(date) =>
							new DailyVolume({
								date,
								logsGB: 0,
								tracesGB: 0,
								metricsGB: 0,
								profilesGB: 10,
								browserSessions: 0,
							}),
					),
					cycleStart: CYCLE_START,
					cycleEnd: CYCLE_END,
				}),
				model: spendModel,
			})

			// Day 1 fills the allotment, then each 10 GB day adds $6 at $0.60/GB.
			expect.soft(Arr.map(series, (point) => point.profiles)).toEqual([0, 6, 12])
			expect.soft(Arr.map(series, (point) => point.logs)).toEqual([0, 0, 0])
		}
		{
			// is monotonic — a zero-ingest day holds the line flat instead of dipping
			const spendModel = unscaledModel(200)

			const series = buildCumulativeSeries({
				daily: daily([
					{ date: "2026-07-01", logsGB: 150 },
					{ date: "2026-07-02", logsGB: 0 },
					{ date: "2026-07-03", logsGB: 50 },
				]),
				model: spendModel,
			})

			expect.soft(Arr.map(series, (point) => point.logs)).toEqual([15, 15, 30])
		}
		{
			// stops the actual bands at today and carries the projection to the cycle end
			const spendModel = unscaledModel(0)

			const series = buildCumulativeSeries({
				daily: daily([
					{ date: "2026-07-28", logsGB: 0 },
					{ date: "2026-07-29", logsGB: 0 },
					{ date: "2026-07-30", logsGB: 0 },
					{ date: "2026-07-31", logsGB: 0 },
				]),
				model: spendModel,
			})

			expect.soft(Arr.map(series, (point) => point.future)).toEqual([false, false, true, true])
			// Future days carry no bands: a flat line to the end of the cycle would
			// read as "spend stops here" rather than "these days haven't happened".
			expect.soft(Arr.map(series, (point) => point.base)).toEqual([39, 39, null, null])
			expect.soft(Arr.map(series, (point) => point.total)).toEqual([39, 39, null, null])

			// Exactly two projection anchors — today's actual total and the projected
			// total on the last day — so the dashed segment is a straight line.
			expect
				.soft(Arr.map(series, (point) => point.projected))
				.toEqual([null, 39, null, spendModel.projectedCents / 100])
		}
		{
			// has no projection anchor when the series already ends today
			const spendModel = unscaledModel(0)

			const series = buildCumulativeSeries({
				daily: daily([
					{ date: "2026-07-28", logsGB: 0 },
					{ date: "2026-07-29", logsGB: 0 },
				]),
				model: spendModel,
			})

			expect.soft(Arr.map(series, (point) => point.projected)).toEqual([null, 39])
		}
	})

	it("scales the warehouse shape onto the metered total, so the chart matches the KPI", () => {
		{
			const spendModel = model()
			if (spendModel === null) throw new Error("expected a model")

			// The metered total for logs is 390 GB; the warehouse series here sums to
			// 39 GB (a 10x metering gap). The last point must still price 390 GB of
			// logs — 290 GB over the 100 GB allotment at $0.30 = $87 — or the chart
			// would contradict the "spend so far" card directly above it.
			const series = buildCumulativeSeries({
				daily: daily([
					{ date: "2026-07-01", logsGB: 13 },
					{ date: "2026-07-02", logsGB: 13 },
					{ date: "2026-07-03", logsGB: 13 },
				]),
				model: spendModel,
			})

			expect.soft(series[2]?.logs).toBeCloseTo(87, 6)
			// The daily shape survives the scaling — thirds of the cycle's overage.
			expect.soft(series[0]?.logs).toBeCloseTo(9, 6)
		}
		{
			// returns an empty series when the warehouse read is unavailable
			const spendModel = model()
			if (spendModel === null) throw new Error("expected a model")
			expect.soft(buildCumulativeSeries({ daily: undefined, model: spendModel })).toEqual([])
		}
	})
})

describe("usageMeter", () => {
	const meters = (balances: Record<string, Partial<BillingBalance>>, total: BillingUsage["total"]) => {
		const result = buildSpendModel({
			customer: buildCustomer({ balances }),
			plans: [startupPlan],
			usage: total,
			nowMs: NOW,
		})
		if (result === null) throw new Error("expected a model")
		return Rec.fromEntries(
			Arr.map(result.features, (feature) => [feature.featureId, usageMeter(feature)]),
		)
	}

	it("leaves an unlimited feature's bar empty instead of full", () => {
		{
			const result = meters(
				{ logs: { granted: 100 }, product_events: { unlimited: true } },
				usageOf({
					logs: 50,
					product_events: 2_000_000,
				}),
			)
			expect.soft(result.product_events).toEqual({ included: 0, overage: 0 })
			expect.soft(result.logs).toEqual({ included: 50, overage: 0 })
		}
		{
			// splits the bar at the allotment once usage runs past it
			const result = meters({ logs: { granted: 100 } }, usageOf({ logs: 400 }))
			expect.soft(result.logs).toEqual({ included: 25, overage: 75 })
		}
	})
})

describe("AI credits", () => {
	const dataBalances = {
		logs: { granted: 100 },
		traces: { granted: 100 },
		metrics: { granted: 100 },
		profiles: { granted: 10 },
		browser_sessions: { granted: 5_000 },
		product_events: { granted: 1_000_000 },
	}
	const withAi = (aiUsed: number, overageCaps: Record<string, number> = {}, plan = startupPlan) => {
		const result = buildSpendModel({
			customer: buildCustomer({
				balances: {
					...dataBalances,
					ai_credits: { granted: 1, usage: aiUsed, overageAllowed: true },
				},
				overageCaps,
			}),
			plans: [plan],
			usage: usageOf({ ai_credits: aiUsed }),
			nowMs: NOW,
		})
		if (result === null) throw new Error("expected a model")
		return result
	}
	const aiRow = (result: NonNullable<ReturnType<typeof buildSpendModel>>) =>
		Option.getOrThrow(Arr.findFirst(result.features, (feature) => feature.featureId === "ai_credits"))

	it("bills AI credits past the included $1 at $1 each, in the cycle total", () => {
		{
			const within = withAi(0.6)
			const over = withAi(5.5)
			expect.soft(aiRow(within).overageCents).toBe(0)
			expect.soft(aiRow(over).overageCents).toBe(450)
			expect.soft(over.spendCents - within.spendCents).toBe(450)
			expect.soft(over.topDriver?.featureId).toBe("ai_credits")
			expect.soft(costBreakdown(over).at(-1)?.detail).toContain("AI credits")
		}
		{
			// leaves the maximum invoice unbounded until AI overage has a cap too
			const dataCaps = {
				logs: 100,
				traces: 100,
				metrics: 100,
				profiles: 10,
				browser_sessions: 1_000,
				product_events: 0,
			}
			const uncapped = withAi(0, dataCaps)
			expect
				.soft(Arr.map(uncappedFeatures(uncapped, undefined), (feature) => feature.featureId))
				.toContain("ai_credits")
			// Storage has no cap, so this plan leaves it out to read the caps' ceiling.
			const withoutStorage = startupPlanWith(
				Arr.filter(startupPlan.items, (planItem) => !isStorageFeatureId(planItem.featureId)),
			)
			const capped = withAi(0, { ...dataCaps, ai_credits: 25 }, withoutStorage)
			const customer = buildCustomer({
				balances: { ...dataBalances, ai_credits: { granted: 1, overageAllowed: true } },
				overageCaps: { ...dataCaps, ai_credits: 25 },
			})
			// $39 base, 300 GB at $0.30, 10 GB of profiles at $0.60, 1,000 sessions at $0.002, and $25 of AI credits.
			expect.soft(maximumInvoiceCents(capped, customer)).toBe(3_900 + 9_000 + 600 + 200 + 2_500)
		}
		{
			// leaves the maximum invoice unbounded while storage past its allowance is billed
			const caps = {
				logs: 100,
				traces: 100,
				metrics: 100,
				profiles: 10,
				browser_sessions: 1_000,
				product_events: 0,
				ai_credits: 25,
			}
			const customer = buildCustomer({
				balances: { ...dataBalances, ai_credits: { granted: 1, overageAllowed: true } },
				overageCaps: caps,
			})
			expect.soft(maximumInvoiceCents(withAi(0, caps), customer)).toBeNull()
			// So the figure names storage as the reason, not an item it cannot price.
			expect.soft(uncappedFeatures(withAi(0, caps), customer)).toEqual([])
			expect.soft(billsStorage(withAi(0, caps))).toBe(true)
			const withoutStorage = startupPlanWith(
				Arr.filter(startupPlan.items, (planItem) => !isStorageFeatureId(planItem.featureId)),
			)
			expect.soft(billsStorage(withAi(0, caps, withoutStorage))).toBe(false)
		}
		{
			// draws the AI band from the daily AI spend, accruing only past the included credits
			const series = buildCumulativeSeries({
				daily: new DailySpendResponse({
					days: Arr.map(
						["2026-07-01", "2026-07-02", "2026-07-03"],
						(date) =>
							new DailyVolume({
								date,
								logsGB: 0,
								tracesGB: 0,
								metricsGB: 0,
								browserSessions: 0,
							}),
					),
					cycleStart: CYCLE_START,
					cycleEnd: CYCLE_END,
				}),
				aiDaily: new AiCreditUsageResponse({
					cycleStartMs: CYCLE_START,
					cycleEndMs: CYCLE_END,
					bySource: [],
					byModel: [],
					codeReview: null,
					days: [
						new AiCreditDay({ date: "2026-07-01", credits: 0.5 }),
						new AiCreditDay({ date: "2026-07-03", credits: 4.5 }),
					],
				}),
				model: withAi(5),
			})
			// 0.5 is included, 5 crosses the $1 allowance by $4.
			expect.soft(Arr.map(series, (point) => point.ai_credits)).toEqual([0, 0, 4])
			expect.soft(series[2]?.total).toBe(39 + 4)
		}
	})
})
