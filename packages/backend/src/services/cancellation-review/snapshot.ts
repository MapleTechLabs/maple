/**
 * Folding raw reads into the snapshot's sections. Pure, so the windowing — the
 * part most likely to be off by a day — is tested without a warehouse.
 *
 * Both windows are whole UTC days counted back from the cancellation: `recent`
 * is the 30 days up to it, `prior` the 30 before.
 */
import { floor } from "@maple/math"
import type { CancellationSnapshot, DailyVolume } from "@maple/domain/http"
import { timestampMs } from "@maple/backend/platform/time"
import { Number as Num, Array as Arr, Order, Record as Rec } from "effect"

export const DAY_MS = 86_400_000
export const WINDOW_DAYS = 30
/** How far back "when did telemetry last arrive" looks; the usage rollup keeps a year. */
const LOOKBACK_DAYS = 365

const startOfUtcDay = (epochMs: number): number =>
	Num.multiply(floor(Num.divideUnsafe(epochMs, DAY_MS)), DAY_MS)

/** Whole days between a UTC day and the day of the cancellation; 0 is the same day. */
const daysBefore = (atMs: number, dayMs: number): number =>
	Num.round(Num.divideUnsafe(Num.subtract(startOfUtcDay(atMs), startOfUtcDay(dayMs)), DAY_MS), 0)

type Ingest = NonNullable<CancellationSnapshot["ingest"]>
type Visits = NonNullable<CancellationSnapshot["visits"]>
type Billing = NonNullable<CancellationSnapshot["billing"]>

/**
 * The warehouse window `summarizeIngest` expects: a year ending at the
 * cancellation. Only the last 60 days are summed; the rest is there so an org
 * that switched off three months ago is not read as one that never sent anything.
 */
export const ingestWindow = (atMs: number): { readonly startMs: number; readonly endMs: number } => ({
	startMs: Num.subtract(startOfUtcDay(atMs), Num.multiply(Num.decrement(LOOKBACK_DAYS), DAY_MS)),
	endMs: atMs,
})

export const summarizeIngest = (days: ReadonlyArray<DailyVolume>, atMs: number): Ingest => {
	const empty = () => ({ logsGB: 0, tracesGB: 0, metricsGB: 0, browserSessions: 0, activeDays: 0 })
	const recent = empty()
	const prior = empty()
	let daysSinceLastData: number | null = null
	for (const day of days) {
		const age = daysBefore(atMs, timestampMs(`${day.date}T00:00:00Z`))
		// Written as the accepted range so an unparseable date (NaN) is skipped too.
		if (!(age >= 0 && age < LOOKBACK_DAYS)) continue
		const active =
			Num.sum(
				Num.sum(Num.sum(Num.sum(day.logsGB, day.tracesGB), day.metricsGB), day.browserSessions),
				day.productEvents ?? 0,
			) > 0
		if (!active) continue
		if (daysSinceLastData === null || age < daysSinceLastData) daysSinceLastData = age
		if (age >= Num.multiply(WINDOW_DAYS, 2)) continue
		const window = age < WINDOW_DAYS ? recent : prior
		window.logsGB = Num.sum(window.logsGB, day.logsGB)
		window.tracesGB = Num.sum(window.tracesGB, day.tracesGB)
		window.metricsGB = Num.sum(window.metricsGB, day.metricsGB)
		window.browserSessions = Num.sum(window.browserSessions, day.browserSessions)
		window.activeDays = Num.increment(window.activeDays)
	}
	return { recent, prior, daysSinceLastData }
}

/**
 * The warehouse window `summarizeVisits` expects. It ends where the day of the
 * cancellation starts: cancelling takes opening the app, so counting that day
 * would have every org "in the app today".
 */
export const visitsWindow = (atMs: number): { readonly startMs: number; readonly endMs: number } => ({
	startMs: Num.subtract(startOfUtcDay(atMs), Num.multiply(Num.multiply(WINDOW_DAYS, 2), DAY_MS)),
	endMs: Num.decrement(startOfUtcDay(atMs)),
})

export const summarizeVisits = (
	days: ReadonlyArray<{ readonly dayMs: number; readonly users: number }>,
	atMs: number,
): Visits => {
	const recent = { activeDays: 0, peakDailyUsers: 0 }
	const prior = { activeDays: 0, peakDailyUsers: 0 }
	let daysSinceLastVisit: number | null = null
	for (const day of days) {
		const age = daysBefore(atMs, day.dayMs)
		// Accepted range, so a bucket that did not parse (NaN) is skipped too.
		if (!(day.users > 0 && age >= 1 && age <= Num.multiply(WINDOW_DAYS, 2))) continue
		const window = age <= WINDOW_DAYS ? recent : prior
		window.activeDays = Num.increment(window.activeDays)
		window.peakDailyUsers = Num.ReducerMax.combine(window.peakDailyUsers, day.users)
		if (daysSinceLastVisit === null || age < daysSinceLastVisit) daysSinceLastVisit = age
	}
	return { recent, prior, daysSinceLastVisit }
}

/** Drafts and voided invoices were never a bill the org saw. */
const BILLED_STATUSES = new Set(["paid", "open", "uncollectible"])

/** The parts of Autumn's customer the billing section is read from. */
interface BillingInputs {
	readonly balances: Readonly<
		Record<
			string,
			{
				readonly granted?: number | null | undefined
				readonly usage?: number | null | undefined
				readonly unlimited?: boolean | null | undefined
			}
		>
	>
	readonly invoices: ReadonlyArray<{
		readonly status: string
		readonly total: number
		readonly createdAt: number
	}>
}

export const summarizeBilling = ({ balances, invoices }: BillingInputs): Billing => {
	const billed = Arr.sortWith(
		Arr.filter(invoices, (invoice) => BILLED_STATUSES.has(invoice.status)),
		(invoice: { readonly createdAt: number }) => invoice.createdAt,
		Order.flip(Order.Number),
	)
	const overAllowance = Arr.sort(
		Arr.map(
			Arr.filter(Rec.toEntries(balances), ([, balance]) => {
				const granted = balance.granted ?? 0
				return balance.unlimited !== true && granted > 0 && (balance.usage ?? 0) > granted
			}),
			([featureId]) => featureId,
		),
		Order.String,
	)
	return {
		lastInvoiceTotal: billed[0]?.total ?? null,
		previousInvoiceTotal: billed[1]?.total ?? null,
		overAllowance,
	}
}
