import { abs } from "@maple/math"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { DEFAULT_RETENTION_DAYS } from "@maple/domain/retention"
import { DATA_RATES, DAYS_PER_MONTH, INCLUDED_STORAGE_GB_MONTHS } from "@maple/domain/storage-pricing"
/**
 * Vendor price models: the arithmetic behind the pricing calculator and the
 * server-rendered receipts on `/compare/*`.
 *
 * Pure TypeScript, no React, so an Astro template can price the reference
 * workload at build time and the calculator island can price the visitor's
 * own sliders in the browser from the same functions. The two can't drift:
 * the receipt on a compare page is `estimate(vendor, defaults(vendor))`.
 *
 * Every rate below is a published list price and carries its date in
 * `PRICES_VERIFIED`. Where a vendor meters in counts rather than bytes, the
 * Maple branch converts with a per-item estimate documented at that branch.
 */

export const VENDORS = [
	"datadog",
	"grafana",
	"new-relic",
	"dash0",
	"openobserve",
	"signoz",
	"axiom",
	"better-stack",
	"honeycomb",
] as const

export type Vendor = (typeof VENDORS)[number]

/** Month the list prices were last checked against the vendors' pages. */
export const PRICES_VERIFIED = "2026-11"

export interface SliderConfig {
	key: string
	label: string
	min: number
	max: number
	step: number
	/** On the slider's step grid from `min`: the browser snaps any other value, and the island then prices that. */
	default: number
	unit: string
}

export interface LineItem {
	label: string
	value: number
	detail: string
}

export interface Estimate {
	total: number
	breakdown: LineItem[]
}

export const vendorConfigs = {
	datadog: {
		name: "Datadog",
		sliders: [
			{
				key: "hosts",
				label: "Infrastructure hosts",
				min: 5,
				max: 500,
				step: 5,
				default: 15,
				unit: "hosts",
			},
			{ key: "apmHosts", label: "APM hosts", min: 0, max: 500, step: 5, default: 10, unit: "hosts" },
			{
				key: "logVolume",
				label: "Log volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{ key: "teamSize", label: "Team size", min: 1, max: 200, step: 1, default: 10, unit: "users" },
		],
	},
	grafana: {
		name: "Grafana Cloud",
		sliders: [
			{
				key: "metricSeries",
				label: "Active metric series",
				min: 10,
				max: 2000,
				step: 10,
				default: 50,
				unit: "k series",
			},
			{
				key: "logVolume",
				label: "Log volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{
				key: "traceVolume",
				label: "Trace volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{ key: "teamSize", label: "Team size", min: 1, max: 200, step: 1, default: 10, unit: "users" },
		],
	},
	"new-relic": {
		name: "New Relic",
		sliders: [
			{
				key: "fullUsers",
				label: "Full platform users",
				min: 1,
				max: 200,
				step: 1,
				default: 10,
				unit: "users",
			},
			{
				key: "dataVolume",
				label: "Total data volume",
				min: 100,
				max: 10000,
				step: 50,
				default: 300,
				unit: "GB/mo",
			},
		],
	},
	dash0: {
		name: "Dash0",
		sliders: [
			{ key: "spans", label: "Spans / mo", min: 10, max: 5000, step: 10, default: 100, unit: "M" },
			{ key: "logs", label: "Log records / mo", min: 10, max: 5000, step: 10, default: 100, unit: "M" },
			{
				key: "metricPoints",
				label: "Metric data points / mo",
				min: 10,
				max: 20000,
				step: 10,
				default: 500,
				unit: "M",
			},
		],
	},
	openobserve: {
		name: "OpenObserve",
		sliders: [
			{
				key: "logVolume",
				label: "Log volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{
				key: "traceVolume",
				label: "Trace volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{
				key: "metricVolume",
				label: "Metric volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
		],
	},
	signoz: {
		name: "SigNoz",
		sliders: [
			{
				key: "logVolume",
				label: "Log volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{
				key: "traceVolume",
				label: "Trace volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{
				key: "metricSamples",
				label: "Metric samples / mo",
				min: 10,
				max: 20000,
				step: 10,
				default: 500,
				unit: "M",
			},
		],
	},
	axiom: {
		name: "Axiom",
		sliders: [
			{
				key: "logVolume",
				label: "Log volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{
				key: "traceVolume",
				label: "Trace volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{
				key: "metricVolume",
				label: "Metric volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{
				key: "queryHours",
				label: "Query compute",
				min: 10,
				max: 5000,
				step: 10,
				default: 250,
				unit: "GB-hrs/mo",
			},
		],
	},
	"better-stack": {
		name: "Better Stack",
		sliders: [
			{
				key: "logVolume",
				label: "Log volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{
				key: "traceVolume",
				label: "Trace volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
			{
				key: "metricVolume",
				label: "Metric volume",
				min: 10,
				max: 10000,
				step: 10,
				default: 100,
				unit: "GB/mo",
			},
		],
	},
	honeycomb: {
		name: "Honeycomb",
		sliders: [
			{ key: "spans", label: "Spans / mo", min: 10, max: 5000, step: 10, default: 100, unit: "M" },
			{ key: "logs", label: "Log records / mo", min: 10, max: 5000, step: 10, default: 100, unit: "M" },
			{
				key: "metricPoints",
				label: "Metric data points / mo",
				min: 10,
				max: 20000,
				step: 10,
				default: 500,
				unit: "M",
			},
		],
	},
} satisfies Record<Vendor, { name: string; sliders: SliderConfig[] }>

/** The slider defaults: the reference workload the receipts are priced on. */
export const defaultValues = (vendor: Vendor): Record<string, number> => {
	const values: Record<string, number> = {}
	for (const slider of vendorConfigs[vendor].sliders) values[slider.key] = slider.default
	return values
}

/** "15 hosts", "1.5 TB/mo", the same rendering the slider shows. */
export const formatSliderValue = (config: SliderConfig, value: number): string =>
	Str.includes("GB")(config.unit) && value >= 1000
		? `${Num.divideUnsafe(value, 1000).toFixed(Num.remainder(value, 1000) === 0 ? 0 : 1)} TB/mo`
		: `${value.toLocaleString()} ${config.unit}`

/**
 * "Infrastructure hosts 15 · APM hosts 10 · …": the reference workload as a
 * sentence. Values alone read as "15 hosts · 10 hosts", which says nothing.
 */
export const describeWorkload = (vendor: Vendor, values: Record<string, number>): string =>
	Arr.join(
		Arr.map(
			vendorConfigs[vendor].sliders,
			(slider) => `${slider.label} ${formatSliderValue(slider, values[slider.key])}`,
		),
		" · ",
	)

/** A receipt line: "$49", or "−$49" for a credit. Callers render 0 as "Free". */
export const formatLineAmount = (amount: number): string =>
	`${amount < 0 ? "−" : ""}$${Num.round(abs(amount), 0).toLocaleString()}`

export const formatCurrency = (amount: number): string => {
	if (amount >= 100000) return `$${Num.divideUnsafe(amount, 1000).toFixed(0)}k`
	if (amount >= 1000) return `$${Num.divideUnsafe(amount, 1000).toFixed(1)}k`
	return `$${Num.round(amount, 0).toLocaleString()}`
}

const datadog = (values: Record<string, number>): Estimate => {
	// Published (annual billing): Infrastructure Pro $15/host, APM $31/host,
	// log ingestion $0.10/GB, log indexing $1.70/M events at 15-day retention.
	const infraCost = Num.multiply(values.hosts, 15)
	const apmCost = Num.multiply(values.apmHosts, 31)
	const logIngestion = Num.multiply(values.logVolume, 0.1)
	// Indexing assumes ~1 KB/event (≈1M events per GB) with ~15% of events
	// indexed, deliberately conservative; many Datadog setups index more.
	const logIndexing = Num.multiply(Num.multiply(values.logVolume, 0.15), 1.7)
	const totalLog = Num.sum(logIngestion, logIndexing)

	return {
		total: Num.sum(Num.sum(infraCost, apmCost), totalLog),
		breakdown: Arr.filter(
			[
				{ label: "Infrastructure", value: infraCost, detail: `${values.hosts} hosts × $15` },
				{ label: "APM", value: apmCost, detail: `${values.apmHosts} hosts × $31` },
				{
					label: "Log management",
					value: totalLog,
					detail: `${values.logVolume} GB ingested + indexing`,
				},
			],
			(item) => item.value > 0,
		),
	}
}

const grafana = (values: Record<string, number>): Estimate => {
	// Published pay-as-you-go: $19/mo platform fee, metrics $6.50 per 1k active
	// series beyond 10k free, logs & traces $0.05/GB processed on every GB plus
	// $0.40/GB written beyond 50 GB free each (Grafana's invoice docs: the
	// allowance offsets writes only, and retain bills only past the plan's 30
	// days), $8 per active user beyond 3 free.
	const platformFee = 19
	const metricSeriesK = values.metricSeries
	const metricsOverage = Num.multiply(Num.ReducerMax.combine(0, Num.subtract(metricSeriesK, 10)), 6.5)
	const perGb = (gb: number) =>
		Num.sum(Num.multiply(gb, 0.05), Num.multiply(Num.ReducerMax.combine(0, Num.subtract(gb, 50)), 0.4))
	const logsOverage = perGb(values.logVolume)
	const tracesOverage = perGb(values.traceVolume)
	const userCost = Num.multiply(Num.ReducerMax.combine(0, Num.subtract(values.teamSize, 3)), 8)

	return {
		total: Num.sum(
			Num.sum(Num.sum(Num.sum(platformFee, metricsOverage), logsOverage), tracesOverage),
			userCost,
		),
		breakdown: [
			{ label: "Platform fee", value: platformFee, detail: "Base plan" },
			{ label: "Metrics", value: metricsOverage, detail: `${metricSeriesK}k series (10k free)` },
			{ label: "Logs", value: logsOverage, detail: `${values.logVolume} GB (50 GB written free)` },
			{
				label: "Traces",
				value: tracesOverage,
				detail: `${values.traceVolume} GB (50 GB written free)`,
			},
			{ label: "Users", value: userCost, detail: `${values.teamSize} users × $8 (3 free)` },
		],
	}
}

const newRelic = (values: Record<string, number>): Estimate => {
	// Published pricing: Standard is $10 for the first full platform user +
	// $99 per additional user, capped at 5 users; teams above 5 need Pro at
	// $349/user/mo (annual commitment; $418.80 month-to-month). Data ingest
	// beyond the free 100 GB is $0.40/GB on the Original Data option.
	const users = values.fullUsers
	const onStandard = users <= 5
	const userCost = onStandard
		? Num.sum(10, Num.multiply(Num.decrement(users), 99))
		: Num.multiply(users, 349)
	const dataOverage = Num.multiply(Num.ReducerMax.combine(0, Num.subtract(values.dataVolume, 100)), 0.4)

	return {
		total: Num.sum(userCost, dataOverage),
		breakdown: [
			{
				label: "Full platform users",
				value: userCost,
				detail: onStandard
					? `Standard: $10 first user + ${Num.decrement(users)} × $99`
					: `Pro: ${users} users × $349/mo (annual)`,
			},
			{ label: "Data ingestion", value: dataOverage, detail: `${values.dataVolume} GB (100 GB free)` },
		],
	}
}

const dash0 = (values: Record<string, number>): Estimate => {
	// Dash0 published per-data-point pricing, ingestion plus storage at the
	// default retention: spans & logs $0.06 + $0.54 = $0.60 per million (30
	// days), metrics $0.02 + $0.18 = $0.20 per million (13 months).
	const spanCost = Num.multiply(values.spans, 0.6)
	const logCost = Num.multiply(values.logs, 0.6)
	const metricCost = Num.multiply(values.metricPoints, 0.2)

	return {
		total: Num.sum(Num.sum(spanCost, logCost), metricCost),
		breakdown: Arr.filter(
			[
				{ label: "Spans", value: spanCost, detail: `${values.spans}M × $0.60/M` },
				{ label: "Logs", value: logCost, detail: `${values.logs}M × $0.60/M` },
				{ label: "Metrics", value: metricCost, detail: `${values.metricPoints}M × $0.20/M` },
			],
			(item) => item.value > 0,
		),
	}
}

const openObserve = (values: Record<string, number>): Estimate => {
	// OpenObserve Cloud published pricing: $0.50/GB ingested (their headline
	// rate, which already includes the 30% annual-commitment discount, the
	// cheapest published rate). Query volume ($0.01/GB scanned) and extended
	// retention ($0.02/GB per extra 30 days) are not modeled, which biases the
	// estimate in OpenObserve's favor.
	const logCost = Num.multiply(values.logVolume, 0.5)
	const traceCost = Num.multiply(values.traceVolume, 0.5)
	const metricCost = Num.multiply(values.metricVolume, 0.5)

	return {
		total: Num.sum(Num.sum(logCost, traceCost), metricCost),
		breakdown: Arr.filter(
			[
				{ label: "Logs", value: logCost, detail: `${values.logVolume} GB × $0.50` },
				{ label: "Traces", value: traceCost, detail: `${values.traceVolume} GB × $0.50` },
				{ label: "Metrics", value: metricCost, detail: `${values.metricVolume} GB × $0.50` },
			],
			(item) => item.value > 0,
		),
	}
}

const signoz = (values: Record<string, number>): Estimate => {
	// SigNoz Cloud (Teams) published pricing: logs & traces $0.30/GB ingested at
	// the default 15-day retention, metrics $0.10 per million samples at the
	// default 1-month retention, and a $49/mo base fee that *includes* $49 of
	// usage, so the receipt is base fee + usage minus (up to) $49 of included
	// usage, i.e. max($49, usage), matching SigNoz's own calculator.
	// $49 is the standing base fee, not a promo: SigNoz cut it from $199 in
	// May 2025 and the struck-through $199 on their page is the old anchor.
	// Longer retention (30d to 1y for logs and traces, 3 to 13 months for
	// metrics) raises both rates and is not modeled, which biases the estimate
	// in SigNoz's favor.
	const BASE_FEE = 49
	const INCLUDED_USAGE = 49
	const logCost = Num.multiply(values.logVolume, 0.3)
	const traceCost = Num.multiply(values.traceVolume, 0.3)
	const metricCost = Num.multiply(values.metricSamples, 0.1)
	const usage = Num.sum(Num.sum(logCost, traceCost), metricCost)
	const includedUsage = Num.ReducerMin.combine(INCLUDED_USAGE, usage)

	return {
		total: Num.subtract(Num.sum(BASE_FEE, usage), includedUsage),
		breakdown: Arr.filter(
			[
				{ label: "Base fee", value: BASE_FEE, detail: "$49/mo Teams plan base fee" },
				{ label: "Logs", value: logCost, detail: `${values.logVolume} GB × $0.30` },
				{ label: "Traces", value: traceCost, detail: `${values.traceVolume} GB × $0.30` },
				{ label: "Metrics", value: metricCost, detail: `${values.metricSamples}M samples × $0.10/M` },
				{
					label: "Included usage",
					value: -includedUsage,
					detail: "$49 of usage included in the base fee",
				},
			],
			(item) => item.value !== 0,
		),
	}
}

/**
 * Marginal tiers, AWS-style: each band prices only the amount that falls in
 * it, which is what "sub-linear" means on Axiom's rate card. `[upTo, rate]`,
 * the last band open-ended.
 */
const tiered = (amount: number, tiers: readonly [number, number][]): number => {
	let priced = 0
	let cost = 0
	for (const [upTo, rate] of tiers) {
		const inBand = Num.subtract(Num.ReducerMin.combine(amount, upTo), priced)
		if (inBand <= 0) break
		cost = Num.sum(cost, Num.multiply(inBand, rate))
		priced = Num.sum(priced, inBand)
	}
	return cost
}

const axiom = (values: Record<string, number>): Estimate => {
	// Axiom Cloud's published rate card: $25/mo platform fee, then three
	// meters, each with an Always Free allowance and marginal volume tiers.
	// Data loading: 1,000 GB free, then $0.12/GB falling to $0.06 above 5 PB.
	// Query compute: 100 GB-hours free, then $0.20 falling to $0.08.
	// Storage: 100 GB of compressed data free, then $0.03/GB/mo.
	// Credits convert at $1 and pre-purchase discounts (to $0.53 per credit on
	// a 36-month term) are not modeled, which biases the estimate in Axiom's
	// favor.
	const PLATFORM_FEE = 25
	const LOADING_TIERS = [
		[1_000, 0],
		[100_000, 0.12],
		[500_000, 0.1],
		[1_000_000, 0.085],
		[5_000_000, 0.07],
		[Number.POSITIVE_INFINITY, 0.06],
	] as const satisfies readonly [number, number][]
	const QUERY_TIERS = [
		[100, 0],
		[500, 0.2],
		[5_000, 0.16],
		[50_000, 0.12],
		[2_500_000, 0.1],
		[Number.POSITIVE_INFINITY, 0.08],
	] as const satisfies readonly [number, number][]

	const ingestGB = Num.sum(Num.sum(values.logVolume, values.traceVolume), values.metricVolume)
	const loading = tiered(ingestGB, LOADING_TIERS)
	const query = tiered(values.queryHours, QUERY_TIERS)
	// Storage bills compressed bytes at Axiom's documented 95% default ratio,
	// over a month of ingest held for a month, the shortest retention this
	// month's data can have, so the cheapest this line gets.
	const storedGB = Num.multiply(ingestGB, 0.05)
	const storage = Num.multiply(Num.ReducerMax.combine(0, Num.subtract(storedGB, 100)), 0.03)

	return {
		total: Num.sum(Num.sum(Num.sum(PLATFORM_FEE, loading), query), storage),
		breakdown: [
			{ label: "Platform fee", value: PLATFORM_FEE, detail: "$25/mo Axiom Cloud" },
			{
				label: "Data loading",
				value: loading,
				detail: `${Num.round(ingestGB, 0).toLocaleString()} GB (1 TB free)`,
			},
			{
				label: "Query compute",
				value: query,
				detail: `${values.queryHours.toLocaleString()} GB-hrs (100 free)`,
			},
			{
				label: "Storage",
				value: storage,
				detail: `${Num.round(storedGB, 0).toLocaleString()} GB compressed (100 GB free)`,
			},
		],
	}
}

const betterStack = (values: Record<string, number>): Estimate => {
	// Better Stack's published pay-as-you-go rates in its Europe region, the
	// cheapest of its three: logs and traces $0.10/GB ingested plus $0.05/GB
	// a month retained, metrics $0.50/GB a month retained with no ingest fee.
	// A month of ingest held for 30 days is about that many GB retained. The
	// free tier's 3 GB of logs and 3 GB of traces come off ingest, 30 GB off
	// metrics. The US region ($0.15 + $0.08, metrics $0.75) is not modeled,
	// which biases the estimate in Better Stack's favor.
	const INGEST = 0.1
	const RETAIN = 0.05
	const METRICS_RETAIN = 0.5
	const logCost = Num.sum(
		Num.multiply(Num.ReducerMax.combine(0, Num.subtract(values.logVolume, 3)), INGEST),
		Num.multiply(values.logVolume, RETAIN),
	)
	const traceCost = Num.sum(
		Num.multiply(Num.ReducerMax.combine(0, Num.subtract(values.traceVolume, 3)), INGEST),
		Num.multiply(values.traceVolume, RETAIN),
	)
	const metricCost = Num.multiply(
		Num.ReducerMax.combine(0, Num.subtract(values.metricVolume, 30)),
		METRICS_RETAIN,
	)

	return {
		total: Num.sum(Num.sum(logCost, traceCost), metricCost),
		breakdown: [
			{ label: "Logs", value: logCost, detail: `${values.logVolume} GB × ($0.10 + $0.05 retained)` },
			{
				label: "Traces",
				value: traceCost,
				detail: `${values.traceVolume} GB × ($0.10 + $0.05 retained)`,
			},
			{
				label: "Metrics",
				value: metricCost,
				detail: `${values.metricVolume} GB retained × $0.50 (30 GB free)`,
			},
			{ label: "Team members", value: 0, detail: "Telemetry-only members are free" },
		],
	}
}

const honeycomb = (values: Record<string, number>): Estimate => {
	// Honeycomb's 2026 Pro rate: $3.00 per million events, from $150 for 50M
	// up to 750M, with metric data points included at five per event (250M
	// with the 50M tier). Every span and log record is one event. Free covers
	// 20M events and 100M data points. Pro is sold in four fixed tiers; this
	// prices the exact volume instead of rounding up to the next tier, and past
	// 750M (Enterprise, unpublished) it keeps the Pro rate. Both favor Honeycomb.
	const RATE = 3
	const events = Num.sum(values.spans, values.logs)
	if (events <= 20 && values.metricPoints <= 100) {
		return {
			total: 0,
			breakdown: [{ label: "Free plan", value: 0, detail: "Up to 20M events and 100M data points" }],
		}
	}
	const eventTier = Num.ReducerMax.combine(50, events)
	const eventCost = Num.multiply(eventTier, RATE)
	const metricCost = Num.multiply(
		Num.ReducerMax.combine(0, Num.subtract(Num.divideUnsafe(values.metricPoints, 5), eventTier)),
		RATE,
	)

	return {
		total: Num.sum(eventCost, metricCost),
		breakdown: [
			{
				label: "Events",
				value: eventCost,
				detail: `${events}M spans + logs × $3.00/M${events < 50 ? " ($150 minimum)" : ""}${events > 750 ? " (Enterprise above 750M)" : ""}`,
			},
			{
				label: "Metrics",
				value: metricCost,
				detail: `${values.metricPoints}M data points (5 per event included)`,
			},
			{ label: "Team members", value: 0, detail: "Unlimited seats" },
		],
	}
}

/** What the vendor charges for `values`, the slider state of `vendorConfigs[vendor]`. */
export const estimateVendor = (vendor: Vendor, values: Record<string, number>): Estimate => {
	if (vendor === "datadog") return datadog(values)
	if (vendor === "grafana") return grafana(values)
	if (vendor === "dash0") return dash0(values)
	if (vendor === "openobserve") return openObserve(values)
	if (vendor === "signoz") return signoz(values)
	if (vendor === "axiom") return axiom(values)
	if (vendor === "better-stack") return betterStack(values)
	if (vendor === "honeycomb") return honeycomb(values)
	return newRelic(values)
}

/** What Maple charges for the same workload, converted into decoded OTLP volume. */
export const estimateMaple = (vendor: Vendor, values: Record<string, number>): Estimate => {
	// Maple Startup (autumn.config.ts): $39/mo with 100 GB included per signal
	// (logs, traces, metrics) and $0.15/GB overage billed per signal; the
	// allowances are not a fungible 300 GB pool. Stored GB past what the included
	// GB needs at the default retention is $0.15 per GB-month, priced at the default retention. Maple meters decoded OTLP
	// payload bytes; where a competitor bills in counts instead of volume, the
	// branch converts using a per-item byte estimate documented at that branch.
	const baseCost = 39
	let logsGB = 0
	let tracesGB = 0
	let metricsGB = 0

	if (vendor === "datadog") {
		// Trace volume from APM hosts is a rough estimate: ~25 GB of spans per
		// host per month (≈10 spans/sec at ~1 KB/span). Real per-host volume
		// varies widely; Datadog's own included allotment is 150 GB/host.
		logsGB = values.logVolume
		tracesGB = Num.multiply(values.apmHosts, 25)
	} else if (vendor === "grafana") {
		// Grafana bills active series, which assumes 1 data point per minute
		// per series. 1k series × 43,200 min/mo × ~0.1 KB/point ≈ 4.32 GB.
		logsGB = values.logVolume
		tracesGB = values.traceVolume
		metricsGB = Num.multiply(values.metricSeries, 4.32)
	} else if (vendor === "openobserve" || vendor === "axiom" || vendor === "better-stack") {
		// All three bill per GB, so volumes map across directly. Axiom's
		// query-compute meter has no Maple counterpart: queries are included.
		logsGB = values.logVolume
		tracesGB = values.traceVolume
		metricsGB = values.metricVolume
	} else if (vendor === "signoz") {
		// SigNoz bills logs and traces per GB ingested, so those map across
		// directly. Metrics are billed per sample (one data point of one time
		// series); converting at ~0.1 KB per decoded metric data point gives
		// 0.1 GB per million samples, the same ratio the Dash0 and Grafana
		// branches use.
		logsGB = values.logVolume
		tracesGB = values.traceVolume
		metricsGB = Num.multiply(values.metricSamples, 0.1)
	} else if (vendor === "dash0" || vendor === "honeycomb") {
		// Both bill per item; convert counts to decoded OTLP volume at
		// ~1 KB per span and per log record, ~0.1 KB per metric data point.
		tracesGB = Num.multiply(values.spans, 1)
		logsGB = Num.multiply(values.logs, 1)
		metricsGB = Num.multiply(values.metricPoints, 0.1)
	} else {
		// New Relic's slider is one total volume; assume it splits evenly
		// across the three signals (under an even split the per-signal
		// overage sum equals max(0, total - 300)).
		logsGB = Num.divideUnsafe(values.dataVolume, 3)
		tracesGB = Num.divideUnsafe(values.dataVolume, 3)
		metricsGB = Num.divideUnsafe(values.dataVolume, 3)
	}

	const overageGB = Num.sum(
		Num.sum(
			Num.ReducerMax.combine(0, Num.subtract(logsGB, 100)),
			Num.ReducerMax.combine(0, Num.subtract(tracesGB, 100)),
		),
		Num.ReducerMax.combine(0, Num.subtract(metricsGB, 100)),
	)
	const overage = Num.multiply(overageGB, DATA_RATES.ingestPerGb)
	// A month's ingest, kept its default period, is that many months of it stored. Each signal
	// includes its own GB-months; only what is stored past them is billed.
	const storedPastIncluded = (gb: number, days: number, signal: "logs" | "traces" | "metrics") =>
		Num.ReducerMax.combine(
			0,
			Num.subtract(
				Num.divideUnsafe(Num.multiply(gb, days), DAYS_PER_MONTH),
				INCLUDED_STORAGE_GB_MONTHS[signal],
			),
		)
	const storedGB = Num.sum(
		Num.sum(
			storedPastIncluded(logsGB, DEFAULT_RETENTION_DAYS.logs, "logs"),
			storedPastIncluded(tracesGB, DEFAULT_RETENTION_DAYS.traces, "traces"),
		),
		storedPastIncluded(metricsGB, DEFAULT_RETENTION_DAYS.metrics, "metrics"),
	)
	const storage = Num.multiply(storedGB, DATA_RATES.storagePerGbMonth)

	return {
		total: Num.sum(Num.sum(baseCost, overage), storage),
		breakdown: [
			{
				label: "Startup plan",
				value: baseCost,
				detail: "100 GB per signal, kept for its default retention",
			},
			...(overage > 0
				? [{ label: "Overage", value: overage, detail: `${Num.round(overageGB, 0)} GB over × $0.15` }]
				: []),
			...(storage > 0
				? [
						{
							label: "Storage",
							value: storage,
							detail: `${Num.round(storedGB, 0)} GB-month past what's included × $0.15`,
						},
					]
				: []),
			{ label: "Team seats", value: 0, detail: "No per-seat fees" },
		],
	}
}

/**
 * The per-vendor caveat under every estimate. Literal English, matching the
 * calculator's own disclaimer: these are modeling assumptions, not copy.
 */
export const vendorCaveat = {
	grafana:
		"Grafana bills active series at one data point a minute, so the Maple estimate converts 1k series to about 4.32 GB a month at 0.1 KB per decoded data point. Grafana logs and traces are $0.05/GB processed on every GB plus $0.40/GB written past 50 GB free; retention past the plan's 30 days is not modeled.",
	datadog:
		"Trace volume is estimated at about 25 GB of spans per APM host a month. Datadog log indexing assumes 1 KB per event with 15% of events indexed.",
	"new-relic":
		"New Relic is modeled on Standard ($10 for the first user, $99 each after, five at most) and Pro ($349 per user a month on an annual term) above five, with Original Data at $0.40/GB beyond 100 GB free. Data is split evenly across logs, traces and metrics.",
	dash0: "Dash0 bills per data point, ingestion plus storage at the default retention. The Maple estimate converts at 1 KB per span or log record and 0.1 KB per metric data point; your ratio depends on attribute sizes.",
	openobserve:
		"OpenObserve is modeled at its headline $0.50/GB, which already includes the 30% annual-commitment discount. Query fees and retention beyond 30 days are not modeled, which favors OpenObserve.",
	axiom: "Axiom is modeled on Axiom Cloud's rate card: $25 a month, data loading at $0.12/GB beyond 1 TB free, query compute at $0.20/GB-hour beyond 100 GB-hours free, and storage at $0.03/GB a month beyond 100 GB at Axiom's documented 95% compression and one month of retention. Pre-purchase credit discounts and the SSO, Directory Sync, RBAC and audit log add-ons are not modeled. Maple has no query meter; its storage is priced at the default retention.",
	signoz: "SigNoz is modeled on the Teams plan at default retention: logs and traces $0.30/GB at 15 days, metrics $0.10 per million samples at one month, and the $49 base fee with $49 of usage included. Longer retention raises both rates and is not modeled, which favors SigNoz. The Maple estimate converts metric samples at 0.1 KB per data point.",
	"better-stack":
		"Better Stack is modeled on pay-as-you-go in its Europe region, its cheapest: logs and traces at $0.10/GB ingested plus $0.05/GB a month retained for 30 days, metrics at $0.50/GB a month retained, less the free tier. US rates are 50% higher and not modeled, which favors Better Stack. Bundles, query boost, Responder licenses for on-call and uptime, and the SSO and audit log add-ons are not modeled. Better Stack meters metrics by uncompressed stored size, mapped one to one onto Maple's decoded OTLP bytes.",
	honeycomb:
		"Honeycomb is modeled on the 2026 Pro rate, $3.00 per million events from $150 for 50M, with metric data points included at five per event. Pro is sold in four fixed tiers up to 750M and the estimate prices the exact volume instead of the next tier up; span events and links, which Honeycomb also counts as events, are not modeled. Both favor Honeycomb. Legacy Pro plans at $1.30 per million keep that rate until December 31, 2026; after it, Honeycomb moves each one to the closest 2026 tier at its next billing boundary, unless the team locked legacy pricing for one annual term at a 20% increase. The Maple estimate converts at 1 KB per span or log record and 0.1 KB per metric data point; wide events shift the ratio toward Honeycomb.",
} satisfies Record<Vendor, string>

export const MAPLE_PRICING_NOTE =
	"Maple pricing based on the Startup plan ($39/mo with 100 GB included per signal (logs, traces, metrics), then $0.15/GB, billed per signal), with storage at the default retention (30 days for logs and traces, 90 for metrics) included and $0.15 per GB-month stored past it, metered on uncompressed (decoded OTLP) bytes."
