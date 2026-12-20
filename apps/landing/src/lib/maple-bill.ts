import { DEFAULT_RETENTION_DAYS } from "@maple/domain/retention"
import { DATA_RATES, DAYS_PER_MONTH, INCLUDED_STORAGE_GB_MONTHS } from "@maple/domain/storage-pricing"
import { Number as Num } from "effect"
import type { Offer } from "./pricing-offer"

export const signals = ["logs", "traces", "metrics"] as const
type Signal = (typeof signals)[number]
export type Workload = Record<Signal, number> & {
	sessions?: number
	events?: number
	days?: Partial<Record<Signal, number>>
}

/** Workloads linked from pricing guides, in decoded GB per month. */
export const guideExamples = {
	datadog: { logs: 1000, traces: 600, metrics: 86.4, sessions: 50000, events: 0 },
	"grafana-cloud": { logs: 400, traces: 300, metrics: 172.8, sessions: 0, events: 0 },
	honeycomb: { logs: 100, traces: 550, metrics: 100, sessions: 0, events: 0 },
	posthog: { logs: 200, traces: 1, metrics: 0, sessions: 80000, events: 20000000 },
} as const satisfies Record<string, Workload>

/** Steady monthly usage. Keep the included GB-months fixed when retention changes. */
export function mapleBill(usage: Workload, offer?: Offer) {
	const item = (id: string) => offer?.allotments.find((a) => a.featureId === id)
	const plan = offer?.price ?? 39
	let ingest = 0
	let storage = 0
	let overageGB = 0
	let storedGB = 0
	for (const key of signals) {
		const meter = item(key)
		const days = usage.days?.[key] ?? meter?.retention?.days ?? DEFAULT_RETENTION_DAYS[key]
		const excess = Num.ReducerMax.combine(0, Num.subtract(usage[key], meter?.included ?? 100))
		const stored = Num.divideUnsafe(Num.multiply(usage[key], days), DAYS_PER_MONTH)
		const extra = Num.ReducerMax.combine(0, Num.subtract(stored, INCLUDED_STORAGE_GB_MONTHS[key]))
		overageGB = Num.sum(overageGB, excess)
		storedGB = Num.sum(storedGB, extra)
		ingest = Num.sum(ingest, Num.multiply(excess, meter?.rate ?? DATA_RATES.ingestPerGb))
		storage = Num.sum(
			storage,
			Num.multiply(extra, meter?.retention?.rate ?? DATA_RATES.storagePerGbMonth),
		)
	}
	const replay = item("browser_sessions")
	const event = item("product_events")
	const sessions = replay?.unlimited
		? 0
		: Num.multiply(
				Num.ReducerMax.combine(0, Num.subtract(usage.sessions ?? 0, replay?.included ?? 5000)),
				replay?.rate ?? 0.002,
			)
	// Autumn bills in thousands. The public rate is quoted per million.
	const extraEvents = Num.ReducerMax.combine(
		0,
		Num.subtract(usage.events ?? 0, event?.included ?? 1_000_000),
	)
	const blocks = Math.ceil(Num.divideUnsafe(extraEvents, 1000))
	const events = event?.unlimited ? 0 : Num.multiply(blocks, Num.divideUnsafe(event?.rate ?? 5, 1000))
	const total = Num.sum(Num.sum(plan, ingest), Num.sum(storage, Num.sum(sessions, events)))
	return { plan, overageGB, storedGB, ingest, storage, sessions, events, total }
}
