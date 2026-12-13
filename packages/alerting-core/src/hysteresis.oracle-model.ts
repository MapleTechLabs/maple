// The hysteresis oracle's model (`hysteresis.oracle.test.ts`): what the docs' rules decide after each
// check, from runs counted without a cap and the whole tick list kept. It imports no production code,
// so it shares neither the saturated counters nor the bounded history with `hysteresis.ts`/`tiers.ts`.

import { Number as Num, Array as Arr, Option, Order } from "effect"

// ---- the anomaly fold ----

export type FoldStatus = "breached" | "healthy" | "skipped"
export type FoldTransition = "open" | "continue" | "resolve" | "noop"

export interface FoldRow {
	readonly consecutiveBreaches: number
	readonly consecutiveHealthy: number
	readonly incidentOpen: boolean
	readonly lastResolvedAtMs: number | null
}

export interface FoldTick {
	readonly status: FoldStatus
	readonly atMs: number
	/** The caller holds back an "open" (the per-tick open budget) and keeps the counters. */
	readonly defer: boolean
}

export interface FoldPlan {
	readonly config: {
		readonly breachesToOpen: number
		readonly healthyToResolve: number
		readonly cooldownMs: number
	}
	readonly start: FoldRow
	readonly ticks: ReadonlyArray<FoldTick>
}

export interface FoldStep {
	readonly transition: FoldTransition
	readonly consecutiveBreaches: number
	readonly consecutiveHealthy: number
	/** Model only, for reach: an incident stood before the tick. */
	readonly wasOpen: boolean
	/** Model only, for reach: a breach run long enough to open, held back by the cooldown. */
	readonly heldByCooldown: boolean
	/** Model only, for reach: where the quiet period in force at this tick ends. */
	readonly cooldownEndsAtMs: number | null
}

/**
 * Per tick, by the docs' rules: an incident opens on a breached check that ends `breachesToOpen`
 * breached checks in a row, outside the quiet period [resolve, resolve + cooldown) (`cooldownMs`
 * JSDoc; 0 or less disables it); it resolves on a healthy check that ends `healthyToResolve` in a
 * row; a skipped check moves nothing (rule-evaluation.md, Windows and checks). The stored row's
 * counters are runs; the model keeps counting them past any cap.
 */
export const expectedFold = (plan: FoldPlan): ReadonlyArray<FoldStep> => {
	const { breachesToOpen, healthyToResolve, cooldownMs } = plan.config
	let breaches = plan.start.consecutiveBreaches
	let healthy = plan.start.consecutiveHealthy
	let stored = { breaches, healthy }
	let open = plan.start.incidentOpen
	let lastResolved = plan.start.lastResolvedAtMs
	return Arr.map(plan.ticks, (tick): FoldStep => {
		const wasOpen = open
		const quietEnds = lastResolved !== null && cooldownMs > 0 ? Num.sum(lastResolved, cooldownMs) : null
		const cooling =
			quietEnds !== null && lastResolved !== null && lastResolved <= tick.atMs && tick.atMs < quietEnds
		if (tick.status === "skipped") {
			return {
				transition: "noop",
				consecutiveBreaches: stored.breaches,
				consecutiveHealthy: stored.healthy,
				wasOpen,
				heldByCooldown: false,
				cooldownEndsAtMs: quietEnds,
			}
		}
		if (tick.status === "breached") {
			breaches = Num.increment(breaches)
			healthy = 0
		} else {
			healthy = Num.increment(healthy)
			breaches = 0
		}
		const runOpens = tick.status === "breached" && breaches >= breachesToOpen
		const transition: FoldTransition = open
			? tick.status === "breached"
				? "continue"
				: healthy >= healthyToResolve
					? "resolve"
					: "noop"
			: runOpens && !cooling
				? "open"
				: "noop"
		// "Counters saturate at their requirement" (hysteresis.ts).
		stored = {
			breaches: Num.ReducerMin.combine(breaches, breachesToOpen),
			healthy: Num.ReducerMin.combine(healthy, healthyToResolve),
		}
		if (transition === "open" && !tick.defer) open = true
		if (transition === "resolve") {
			open = false
			lastResolved = tick.atMs
		}
		return {
			transition,
			consecutiveBreaches: stored.breaches,
			consecutiveHealthy: stored.healthy,
			wasOpen,
			heldByCooldown: !wasOpen && runOpens && cooling,
			cooldownEndsAtMs: quietEnds,
		}
	})
}

// ---- the tier machine ----

export type Severity = "warning" | "critical"
export type TierStatus = "clear" | "hold" | "breach"
export type TierTick = ReadonlyArray<{ readonly severity: Severity; readonly status: TierStatus }>

export interface TierPlan {
	/** The rule's tiers, in the order the rule lists them. */
	readonly severities: ReadonlyArray<Severity>
	readonly breachesToOpen: number
	readonly breachWindow: number
	readonly healthyToResolve: number
	readonly ticks: ReadonlyArray<TierTick>
}

export interface TierStep {
	readonly severity: Severity | null
	readonly consecutiveBreaches: number
	readonly consecutiveHealthy: number
	/** The stored code of each tick the policy can still read, oldest first. */
	readonly window: ReadonlyArray<number>
}

/** `ALERT_SEVERITY_RANK` in the domain: critical is worse than warning. */
const RANK = { warning: 1, critical: 2 } as const satisfies Record<Severity, number>
const worstFirst = Order.mapInput(Order.flip(Order.Number), (severity: Severity) => RANK[severity])

export const statusOf = (tick: TierTick, severity: Severity): TierStatus =>
	Option.match(
		Arr.findFirst(tick, (level) => level.severity === severity),
		{ onNone: (): TierStatus => "clear", onSome: (level) => level.status },
	)

/**
 * The format every stored history (`alert_rule_states.history_json`) has used since #1509: two bits
 * per tier, warning in bits 0-1 and critical in bits 2-3 (encodeTick JSDoc), each clear 0, hold 1, breach 2.
 */
const STATUS_VALUE = { clear: 0, hold: 1, breach: 2 } as const satisfies Record<TierStatus, number>
export const storedCode = (tick: TierTick): number =>
	Arr.reduce(tick, 0, (code, level) =>
		Num.sum(code, Num.multiply(STATUS_VALUE[level.status], 4 ** Num.decrement(RANK[level.severity]))),
	)

const trailing = <A>(items: ReadonlyArray<A>, count: number): ReadonlyArray<A> =>
	Arr.drop(items, Num.ReducerMax.combine(0, Num.subtract(items.length, count)))

const trailingRun = (ticks: ReadonlyArray<TierTick>, holds: (tick: TierTick) => boolean): number => {
	let run = 0
	for (let i = Num.decrement(ticks.length); i >= 0; i = Num.decrement(i)) {
		const tick = ticks[i]
		if (tick === undefined || !holds(tick)) break
		run = Num.increment(run)
	}
	return run
}

/**
 * The severity after each tick (resolveActiveSeverity JSDoc; alert-rules.md, Warning and critical
 * tiers): the worst tier whose newest tick and N of the last M ticks breach it; else the worst tier at
 * or below the incident's severity whose last R ticks are not all clear (`hold` is not clear); else none.
 * Counters: the trailing run of ticks where a tier breached, and of ticks where every tier is clear,
 * each capped at its requirement (countersFromHistory JSDoc).
 */
export const expectedTiers = (plan: TierPlan): ReadonlyArray<TierStep> => {
	const { breachesToOpen, breachWindow, healthyToResolve, severities } = plan
	const kept = Num.ReducerMax.combineAll([breachWindow, breachesToOpen, healthyToResolve])
	const worst = Arr.sort(severities, worstFirst)
	let current: Severity | null = null
	return Arr.map(plan.ticks, (_, index): TierStep => {
		const seen = Arr.take(plan.ticks, Num.increment(index))
		const newest = seen[index] ?? []
		const recent = trailing(seen, breachWindow)
		const lastR = trailing(seen, healthyToResolve)
		const next = Arr.findFirst(worst, (severity) => {
			const breaches = Arr.filter(recent, (tick) => statusOf(tick, severity) === "breach").length
			if (statusOf(newest, severity) === "breach" && breaches >= breachesToOpen) return true
			if (current === null || RANK[severity] > RANK[current]) return false
			const cleared =
				lastR.length === healthyToResolve &&
				Arr.every(lastR, (tick) => statusOf(tick, severity) === "clear")
			return !cleared
		})
		current = Option.getOrNull(next)
		return {
			severity: current,
			consecutiveBreaches: Num.ReducerMin.combine(
				trailingRun(seen, (tick) => Arr.some(tick, (level) => level.status === "breach")),
				breachesToOpen,
			),
			consecutiveHealthy: Num.ReducerMin.combine(
				trailingRun(seen, (tick) => Arr.every(tick, (level) => level.status === "clear")),
				healthyToResolve,
			),
			window: Arr.map(trailing(seen, kept), storedCode),
		}
	})
}

export const severityRank = (severity: Severity | null): number => (severity === null ? 0 : RANK[severity])

/**
 * The history `seedHistory` owes for a pre-history row: the row's runs as ticks, healthy ones first,
 * then breaching ones (the two cannot both be non-zero), and only the last `kept` of them. The row's
 * counters were capped at the requirements it was written under, `caps`.
 */
export const expectedSeededHistory = (
	ticks: ReadonlyArray<TierTick>,
	severity: Severity,
	caps: { readonly breaches: number; readonly healthy: number },
	kept: number,
): ReadonlyArray<number> => {
	const breaches = Num.ReducerMin.combine(
		trailingRun(ticks, (tick) => Arr.some(tick, (level) => level.status === "breach")),
		caps.breaches,
	)
	const healthy = Num.ReducerMin.combine(
		trailingRun(ticks, (tick) => Arr.every(tick, (level) => level.status === "clear")),
		caps.healthy,
	)
	const code = (status: TierStatus) => storedCode([{ severity, status }])
	return trailing(
		[
			...Array.from({ length: healthy }, () => code("clear")),
			...Array.from({ length: breaches }, () => code("breach")),
		],
		kept,
	)
}

// ---- one tier's verdict on one value ----

export type Comparator = "gt" | "gte" | "lt" | "lte" | "eq" | "neq" | "between" | "not_between"

export interface ClassifyCase {
	readonly value: number
	readonly comparator: Comparator
	readonly threshold: number
	/** The range's other end, for between and not_between. */
	readonly upper: number | null
	/** Above and below conditions only. */
	readonly recoveryValue: number | null
}

const triggers = (c: ClassifyCase): boolean => {
	switch (c.comparator) {
		case "gt":
			return c.value > c.threshold
		case "gte":
			return c.value >= c.threshold
		case "lt":
			return c.value < c.threshold
		case "lte":
			return c.value <= c.threshold
		case "eq":
			return c.value === c.threshold
		case "neq":
			return c.value !== c.threshold
		case "between":
			return c.upper !== null && c.threshold <= c.value && c.value <= c.upper
		case "not_between":
			return c.upper !== null && (c.value < c.threshold || c.upper < c.value)
	}
}

/**
 * Breach when the condition holds. Otherwise "Recovers below R" (above conditions) and "Recovers
 * above R" (below conditions): only a value strictly past R has recovered, R itself still holds.
 */
export const expectedClassify = (c: ClassifyCase): TierStatus => {
	if (triggers(c)) return "breach"
	if (c.recoveryValue === null) return "clear"
	const above = c.comparator === "gt" || c.comparator === "gte"
	return (above ? c.value >= c.recoveryValue : c.value <= c.recoveryValue) ? "hold" : "clear"
}
