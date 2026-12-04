/**
 * This oracle owns when an alert opens, resolves and changes severity, check by check: the anomaly
 * detector's fold (`foldObservation` in `hysteresis.ts`) and the tiered machine user rules run
 * (`encodeTick`, `appendTick`, `resolveActiveSeverity`, `countersFromHistory`, `seedHistory` in
 * `tiers.ts`), checked on every value they return after every check.
 *
 * ```ts
 * foldObservation(row, "breached", { breachesToOpen: 2, healthyToResolve: 3, cooldownMs }, now)
 *   // → "open" on the 2nd breached check in a row, skipped checks ignored, unless now < resolvedAt + cooldownMs
 *   // → counters: each run capped at its requirement; a skipped check returns the row's own
 * resolveActiveSeverity(appendTick(history, encodeTick(levels), policy), severities, current, policy)
 *   // → the worst tier with N of the last M checks breaching it, the newest among them; else the
 *   //   worst tier at or below `current` whose last R checks are not all clear; else null
 * countersFromHistory(history, policy) // → trailing breach run (capped at N), trailing all-clear run (capped at R)
 * seedHistory(counters, severity, policy) // → a pre-history row that replays the same future
 * ```
 *
 * Both machines store less than they were told. The fold caps its counters ("they are only ever
 * compared with `>=`"), and the tier machine keeps the last max(M, N, R) checks. A row resolved at
 * minute 0 with a 60-minute cooldown has a breach run held at 2 for an hour of breaching checks;
 * the check at minute 60 must open, and the one at 59 must not, though the row has looked the same
 * all hour. And a warning rule with "2 out of the last 4" that breached at checks 1 and 3 must open
 * at check 3, while one that breached at checks 1 and 5 must not, from histories that keep four.
 *
 * Three parts decide every answer. The runs: a breached check extends the breach run and ends the
 * healthy run, a healthy check the reverse, a skipped check neither ("A skipped check counts neither
 * as a breach nor as healthy. It leaves the breach and healthy counters where they were",
 * rule-evaluation.md). The quiet period: after a resolve at t, the fold opens nothing in [t, t +
 * cooldownMs), and a cooldown of 0 or less "disables it" (`HysteresisConfig`). The tiers: a tier
 * activates when its newest check and N of the last M breach it, and "an active tier stays until its
 * last R ticks are clear (`hold` counts as neither)" (`resolveActiveSeverity`); an incident at
 * critical holds the warning tier too, so it "drops back to Warning when the value recovers"
 * (alert-rules.md, Warning and critical tiers).
 *
 * The laws. For every requirement, cooldown and check sequence, and every stored row the fold or its
 * uncapped predecessor wrote, `foldObservation` returns open, continue, resolve or noop as the runs
 * and the quiet period decide, while the caller may defer an open (the per-tick budget the header
 * names) and keeps counting; and its counters are the runs capped at their requirements, or the
 * stored row's after a skipped check. For every policy, tier set and check sequence, the tier
 * machine's severity follows the tiers, its counters are the two trailing runs capped at N and R,
 * and its stored history is the last max(M, N, R) checks in the format rows already hold (two bits
 * per tier, warning low; clear 0, hold 1, breach 2), so a steady rule stores the same array. For
 * every row a single-tier, in-a-row rule wrote before histories existed, `seedHistory` replays the
 * same future as the full history, and keeps only what the policy reads when the rule has since
 * lowered N or R. A caller sees an alert that pages during its cooldown, never resolves, sits at the
 * wrong severity, or a state row rewritten on every check.
 *
 * The model (`hysteresis.oracle-model.ts`) counts runs without a cap and keeps every check, and
 * reads the rules above, nothing of production. Each check starts production from the row or
 * history the previous one stored, as the scheduler does from Postgres, so every intermediate row is
 * a resume point; fold histories also start from rows above the cap (the uncapped predecessor's) and
 * tier histories hand the counters at a chosen check to `seedHistory`. Generated checks are a few
 * milliseconds apart against cooldowns of a few milliseconds, so the quiet period's end is hit
 * exactly; constructed histories reach each edge every run.
 *
 * Limits: one config per fold history. The anomaly detector raises `healthyToResolve` with the
 * reopen count only while the healthy run is 0, but a requirement raised under a capped run reads the
 * cap (eight breaches in a row, held back by a cooldown at N = 2, do not open at N = 5), and nothing
 * decides whether the cap or the true run counts then. A check earlier than the stored resolve comes
 * only with the cooldown off, since whether it sits inside a running quiet period is undecided. Fold
 * rows with both counters non-zero are not generated: nothing writes them. The tier policy stays small (N, R to 4, M to N + 5, of the
 * domain's 30) and takes the previous answer as `current`; a rule edit that moves an incident's tier
 * belongs to `planAlertLifecycle`. A row without history on a rule since edited to N of M or a
 * recovery band does not replay its window, and nothing decides whether it should.
 */
import fc from "fast-check"
import { Array as Arr, Effect, Option, Record as Rec } from "effect"
import {
	differs,
	oracleProperty,
	pass,
	type Observation,
	type OraclePropertyOptions,
} from "@tanstack/oracles"
import { foldObservation } from "./hysteresis"
import {
	appendTick,
	classifyTier,
	countersFromHistory,
	encodeTick,
	resolveActiveSeverity,
	seedHistory,
} from "./tiers"
import {
	expectedClassify,
	expectedFold,
	type ClassifyCase,
	type Comparator,
	expectedTiers,
	severityRank,
	statusOf,
	type FoldPlan,
	type FoldStatus,
	type FoldStep,
	type Severity,
	type TierPlan,
	type TierStatus,
	type TierStep,
	type TierTick,
	expectedSeededHistory,
} from "./hysteresis.oracle-model"

const START_MS = 1_000

// ---- fold histories ----

interface FoldTickHistory {
	/** 0 breached, 1 healthy, 2 skipped. */
	readonly status: number
	/** Milliseconds since the previous check. */
	readonly dt: number
	readonly defer: boolean
}
interface FoldHistory {
	readonly breachesToOpen: number
	readonly healthyToResolve: number
	readonly cooldownMs: number
	/** The stored row's run: a breach run when positive, a healthy run of -startRun when negative. */
	readonly startRun: number
	readonly startOpen: boolean
	/** How long before the first check the stored resolve happened; negative is after it. */
	readonly resolvedAgo: number | null
	readonly ticks: ReadonlyArray<FoldTickHistory>
}

const STATUSES: ReadonlyArray<FoldStatus> = ["breached", "healthy", "skipped"]

const foldArbitrary: fc.Arbitrary<FoldHistory> = fc.record({
	breachesToOpen: fc.integer({ min: 0, max: 4 }),
	healthyToResolve: fc.integer({ min: 0, max: 4 }),
	cooldownMs: fc.oneof(fc.constantFrom(0, -3), fc.integer({ min: 1, max: 6 })),
	startRun: fc.oneof(fc.integer({ min: -3, max: 3 }), fc.integer({ min: -9, max: 9 })),
	startOpen: fc.boolean(),
	resolvedAgo: fc.option(fc.integer({ min: -4, max: 8 }), { nil: null }),
	ticks: fc.array(
		fc.record({
			status: fc.integer({ min: 0, max: 2 }),
			dt: fc.integer({ min: 0, max: 3 }),
			defer: fc.boolean(),
		}),
		{ maxLength: 30 },
	),
})

/** A check before the stored resolve exists only while the cooldown is off (see the limits). */
const resolveFold = (h: FoldHistory): FoldPlan => {
	const ago = h.resolvedAgo === null ? null : h.cooldownMs > 0 ? Math.max(0, h.resolvedAgo) : h.resolvedAgo
	let atMs = START_MS
	return {
		config: {
			breachesToOpen: h.breachesToOpen,
			healthyToResolve: h.healthyToResolve,
			cooldownMs: h.cooldownMs,
		},
		start: {
			consecutiveBreaches: Math.max(0, h.startRun),
			consecutiveHealthy: Math.max(0, -h.startRun),
			incidentOpen: h.startOpen,
			lastResolvedAtMs: ago === null ? null : START_MS - ago,
		},
		ticks: Arr.map(h.ticks, (tick) => {
			atMs += tick.dt
			return { status: STATUSES[tick.status] ?? "skipped", atMs, defer: tick.defer }
		}),
	}
}

/** Folds each check from the row the previous one stored, and applies the verdict as the detector does. */
const foldDriver: OraclePropertyOptions<FoldHistory, ReadonlyArray<FoldStep>, FoldPlan>["driver"] = (
	plan,
	observe,
) => {
	let row = plan.start
	for (const tick of plan.ticks) {
		try {
			const outcome = Effect.runSync(foldObservation(row, tick.status, plan.config, tick.atMs))
			observe("check", {
				transition: outcome.transition,
				consecutiveBreaches: outcome.consecutiveBreaches,
				consecutiveHealthy: outcome.consecutiveHealthy,
			})
			// The counters are stored even when the open is deferred: "capped-out series keep their breach counters".
			row = {
				consecutiveBreaches: outcome.consecutiveBreaches,
				consecutiveHealthy: outcome.consecutiveHealthy,
				incidentOpen:
					outcome.transition === "open"
						? !tick.defer
						: outcome.transition === "resolve"
							? false
							: row.incidentOpen,
				lastResolvedAtMs: outcome.transition === "resolve" ? tick.atMs : row.lastResolvedAtMs,
			}
		} catch (error) {
			observe("check", { error: String(error) })
			return
		}
	}
}

const foldReached = (
	plan: FoldPlan,
	_trace: ReadonlyArray<Observation>,
	expected: ReadonlyArray<FoldStep>,
) => {
	const { breachesToOpen, healthyToResolve } = plan.config
	const states: Array<string> = []
	const at = (index: number) => plan.ticks[index]
	if (Arr.some(expected, (s, i) => s.transition === "open" && at(i)?.defer === false)) states.push("opens")
	if (Arr.some(expected, (s) => s.transition === "resolve")) states.push("resolves")
	if (Arr.some(expected, (s, i) => s.transition === "open" && at(i)?.defer === true))
		states.push("deferred open")
	if (Arr.some(expected, (s) => s.heldByCooldown)) states.push("cooldown holds back an open")
	if (Arr.some(expected, (s, i) => s.transition === "open" && s.cooldownEndsAtMs === at(i)?.atMs))
		states.push("opens exactly at the cooldown's end")
	if (plan.start.consecutiveBreaches > breachesToOpen || plan.start.consecutiveHealthy > healthyToResolve)
		states.push("stored row above its requirement")
	const first = at(0)
	if (
		first !== undefined &&
		plan.start.lastResolvedAtMs !== null &&
		first.atMs < plan.start.lastResolvedAtMs
	)
		states.push("check before the stored resolve")
	if (Arr.some(expected, (s, i) => s.wasOpen && at(i)?.status === "skipped"))
		states.push("skipped while open")
	if (Arr.some(expected, (s) => s.wasOpen && s.transition === "continue" && s.consecutiveBreaches === 1))
		states.push("breach run restarts while open")
	if (breachesToOpen === 0 || healthyToResolve === 0) states.push("requirement of zero")
	if (breachesToOpen === 1 || healthyToResolve === 1) states.push("requirement of one")
	return states
}

const foldTick = (status: FoldStatus, dt = 1, defer = false): FoldTickHistory => ({
	status: STATUSES.indexOf(status),
	dt,
	defer,
})
const foldBase = (h: FoldHistory): FoldHistory => ({
	...h,
	breachesToOpen: 1,
	healthyToResolve: 1,
	cooldownMs: 0,
	startRun: 0,
	startOpen: false,
	resolvedAgo: null,
})

const foldConstructed = [
	{
		// Resolved at the first check's instant with a 4 ms cooldown: held back at +0 and +3, open at +4.
		name: "cooldown edge",
		enters: [
			"cooldown holds back an open",
			"opens exactly at the cooldown's end",
			"opens",
			"requirement of one",
		],
		build: (h: FoldHistory): FoldHistory => ({
			...foldBase(h),
			cooldownMs: 4,
			startRun: -1,
			resolvedAgo: 0,
			ticks: [
				foldTick("breached", 0),
				foldTick("breached", 3),
				foldTick("breached", 1),
				foldTick("healthy"),
			],
		}),
	},
	{
		name: "deferred open",
		enters: ["deferred open", "opens", "resolves"],
		build: (h: FoldHistory): FoldHistory => ({
			...foldBase(h),
			breachesToOpen: 2,
			healthyToResolve: 2,
			ticks: [
				foldTick("breached"),
				foldTick("breached", 1, true),
				foldTick("breached"),
				foldTick("healthy"),
				foldTick("healthy"),
			],
		}),
	},
	{
		// The uncapped predecessor stored a breach run of 9 against a requirement of 2.
		name: "stored row above its requirement",
		enters: ["stored row above its requirement", "opens"],
		build: (h: FoldHistory): FoldHistory => ({
			...foldBase(h),
			breachesToOpen: 2,
			healthyToResolve: 3,
			startRun: 9,
			ticks: [foldTick("skipped"), foldTick("breached")],
		}),
	},
	{
		name: "check before the stored resolve",
		enters: ["check before the stored resolve", "opens"],
		build: (h: FoldHistory): FoldHistory => ({
			...foldBase(h),
			resolvedAgo: -4,
			ticks: [foldTick("breached", 0)],
		}),
	},
	{
		name: "breach run restarts while open",
		enters: ["breach run restarts while open", "skipped while open", "resolves"],
		build: (h: FoldHistory): FoldHistory => ({
			...foldBase(h),
			healthyToResolve: 3,
			ticks: [
				foldTick("breached"),
				foldTick("healthy"),
				foldTick("breached"),
				foldTick("skipped"),
				foldTick("healthy"),
				foldTick("healthy"),
				foldTick("healthy"),
			],
		}),
	},
	{
		name: "requirement of zero",
		enters: ["requirement of zero", "opens", "resolves"],
		build: (h: FoldHistory): FoldHistory => ({
			...foldBase(h),
			breachesToOpen: 0,
			healthyToResolve: 0,
			ticks: [foldTick("breached"), foldTick("healthy")],
		}),
	},
]

const foldHistories = {
	arbitrary: foldArbitrary,
	runs: 150,
	fixedSeeds: [1],
	states: Arr.dedupe(Arr.flatMap(foldConstructed, (c) => c.enters)),
	constructed: foldConstructed,
}

const checks = (trace: ReadonlyArray<Observation>) =>
	Arr.map(
		Arr.filter(trace, (o) => o.checkpoint === "check"),
		(o) => o.value,
	)

/** Each observed check with only the given fields, so one law reads only its own part. */
const pickEach = (values: ReadonlyArray<unknown>, fields: ReadonlyArray<string>) =>
	Arr.map(values, (value) =>
		isRecord(value) && !("error" in value)
			? Rec.fromEntries(Arr.map(fields, (field) => [field, value[field]] as const))
			: value,
	)

oracleProperty({
	id: "hysteresis-transition",
	law: {
		statement:
			"For every breachesToOpen and healthyToResolve, cooldown, stored row and sequence of breached, healthy and skipped checks, foldObservation returns open on a breached check, with no incident standing, that ends breachesToOpen breached checks in a row (skipped ones ignored) outside [lastResolvedAt, lastResolvedAt + cooldownMs); continue on a breached check while one stands; resolve on a healthy check that ends healthyToResolve healthy checks in a row while one stands; noop otherwise. A deferred open leaves the run counting.",
		authority:
			"hysteresis.ts header (open on N breaching ticks, resolve on M healthy ones, re-open only after a cooldown) and HysteresisConfig JSDoc (cooldown: quiet period after a resolve, 0 disables it); HysteresisRow JSDoc (a fold that says open can still be deferred); rule-evaluation.md, Windows and checks; incidents.md, Incident lifecycle; hysteresis.test.ts frozen predecessors (only a breached check opens, the quiet period ends at resolvedAt + cooldownMs).",
		limits: "Requirements 0 to 4, cooldowns -3, 0 and 1 to 6 ms, checks 0 to 3 ms apart, up to 30 checks; one config per history; a check before the stored resolve only with the cooldown off.",
	},
	owns: ["src/hysteresis.ts#foldObservation"],
	histories: foldHistories,
	resolve: resolveFold,
	model: (plan) => expectedFold(plan),
	reached: foldReached,
	driver: foldDriver,
	check: (_plan, trace, expected) =>
		differs(
			"check",
			"transition",
			pickEach(checks(trace), ["transition"]),
			Arr.map(expected, (s) => ({ transition: s.transition })),
		) ?? pass,
	calibrations: [
		{
			name: "an open during the cooldown",
			law: "transition",
			history: { constructed: "cooldown edge" },
			corrupt: (trace) =>
				Arr.map(trace, (o, i) =>
					i === 0 && isRecord(o.value) ? { ...o, value: { ...o.value, transition: "open" } } : o,
				),
		},
	],
})

oracleProperty({
	id: "hysteresis-counters",
	law: {
		statement:
			"For every config, stored row and check sequence, foldObservation's counters after a breached or healthy check are the breach run and the healthy run (skipped checks ignored) each capped at its requirement, and after a skipped check the stored row's counters unchanged.",
		authority:
			'hysteresis.ts fold comment ("Counters saturate at their requirement ... keeps open/resolve behaviour identical while letting a steady-state tick recognise its row as unchanged"); rule-evaluation.md, Windows and checks ("It leaves the breach and healthy counters where they were"); incidents.md ("The breach and healthy counters keep their values").',
		limits: "As hysteresis-transition.",
	},
	owns: ["src/hysteresis.ts#foldObservation"],
	histories: foldHistories,
	resolve: resolveFold,
	model: (plan) => expectedFold(plan),
	reached: foldReached,
	driver: foldDriver,
	check: (_plan, trace, expected) =>
		differs(
			"check",
			"counters",
			pickEach(checks(trace), ["consecutiveBreaches", "consecutiveHealthy"]),
			Arr.map(expected, (s) => ({
				consecutiveBreaches: s.consecutiveBreaches,
				consecutiveHealthy: s.consecutiveHealthy,
			})),
		) ?? pass,
	calibrations: [
		{
			name: "the uncapped run stored back",
			law: "counters",
			history: { constructed: "stored row above its requirement" },
			corrupt: (trace) =>
				Arr.map(trace, (o, i) =>
					i === 1 && isRecord(o.value)
						? { ...o, value: { ...o.value, consecutiveBreaches: 10 } }
						: o,
				),
		},
	],
})

// ---- tier histories ----

interface TierHistory {
	/** 0 warning, 1 critical, 2 warning then critical, 3 critical then warning. */
	readonly rule: number
	readonly breachesToOpen: number
	/** M - N. */
	readonly extraWindow: number
	readonly healthyToResolve: number
	/** A check's statuses, by index into the combinations the rule allows. */
	readonly ticks: ReadonlyArray<number>
	/** encodeTick receives the levels worst first. */
	readonly levelsWorstFirst: boolean
	/** The check after which a pre-history row is taken, modulo the checks. */
	readonly resumeAt: number
	/** How much the rule lowered N and R since the pre-history row was stored. */
	readonly loweredBy: number
}

const tierArbitrary: fc.Arbitrary<TierHistory> = fc.record({
	rule: fc.integer({ min: 0, max: 3 }),
	breachesToOpen: fc.integer({ min: 1, max: 4 }),
	extraWindow: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 5 })),
	healthyToResolve: fc.integer({ min: 1, max: 4 }),
	ticks: fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 2, maxLength: 30 }),
	levelsWorstFirst: fc.boolean(),
	resumeAt: fc.integer({ min: 0, max: 30 }),
	loweredBy: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 3 })),
})

const RULES: ReadonlyArray<ReadonlyArray<Severity>> = [
	["warning"],
	["critical"],
	["warning", "critical"],
	["critical", "warning"],
]
const SINGLE: ReadonlyArray<TierStatus> = ["clear", "hold", "breach"]
// A validated rule's critical threshold is worse than the warning one and its recovery value is not
// past it (`validateThresholds`), so a check off critical's clear side breaches warning.
const PAIRS: ReadonlyArray<readonly [TierStatus, TierStatus]> = [
	["clear", "clear"],
	["hold", "clear"],
	["breach", "clear"],
	["breach", "hold"],
	["breach", "breach"],
]

const tierTick = (severities: ReadonlyArray<Severity>, code: number): TierTick => {
	const pair = PAIRS[code] ?? ["clear", "clear"]
	return Arr.map(severities, (severity) => ({
		severity,
		status:
			severities.length === 1
				? (SINGLE[code % 3] ?? "clear")
				: severity === "warning"
					? pair[0]
					: pair[1],
	}))
}

interface TierRun extends TierPlan {
	readonly levelsWorstFirst: boolean
	/** The check after which the seed property swaps in a pre-history row. */
	readonly resumeAt: number
	readonly loweredBy: number
}

const resolveTiers = (h: TierHistory): TierRun => {
	const severities = RULES[h.rule] ?? ["warning"]
	return {
		severities,
		breachesToOpen: h.breachesToOpen,
		breachWindow: h.breachesToOpen + h.extraWindow,
		healthyToResolve: h.healthyToResolve,
		ticks: Arr.map(h.ticks, (code) => tierTick(severities, code)),
		levelsWorstFirst: h.levelsWorstFirst,
		resumeAt: h.resumeAt % (h.ticks.length - 1),
		loweredBy: h.loweredBy,
	}
}

/**
 * The rules histories existed for: one tier, breaches in a row, no recovery band (#1509 added N of M,
 * recovery values and histories together). A hold reads as clear there.
 */
const resolveLegacy = (h: TierHistory): TierRun => {
	const run = resolveTiers({ ...h, rule: h.rule % 2, extraWindow: 0 })
	return {
		...run,
		ticks: Arr.map(run.ticks, (tick) =>
			Arr.map(tick, (level) => ({ ...level, status: level.status === "breach" ? "breach" : "clear" })),
		),
	}
}

const policyOf = (plan: TierPlan) => ({
	breachesToOpen: plan.breachesToOpen,
	breachWindow: plan.breachWindow,
	healthyToResolve: plan.healthyToResolve,
})

const levelsOf = (plan: TierRun, tick: TierTick) => (plan.levelsWorstFirst ? Arr.reverse(tick) : tick)

/** Appends each check to the stored history and asks for the severity, as the scheduler does per tick. */
const tierDriver: OraclePropertyOptions<TierHistory, ReadonlyArray<TierStep>, TierRun>["driver"] = (
	plan,
	observe,
) => {
	const policy = policyOf(plan)
	let history: ReadonlyArray<number> = []
	let active: Severity | null = null
	for (const tick of plan.ticks) {
		try {
			history = appendTick(history, encodeTick(levelsOf(plan, tick)), policy)
			active = resolveActiveSeverity(history, plan.severities, active, policy)
			observe("check", { severity: active, ...countersFromHistory(history, policy), history })
		} catch (error) {
			observe("check", { error: String(error) })
			return
		}
	}
}

const windowFull = (plan: TierPlan, index: number) =>
	index + 1 > Math.max(plan.breachWindow, plan.breachesToOpen, plan.healthyToResolve)

const tierReached = (
	plan: TierRun,
	_trace: ReadonlyArray<Observation>,
	expected: ReadonlyArray<TierStep>,
) => {
	const states: Array<string> = []
	const moves = Arr.map(
		expected,
		(step, i) => [i === 0 ? null : (expected[i - 1]?.severity ?? null), step.severity] as const,
	)
	const moved = (from: Severity | null, to: Severity | null) =>
		Arr.some(moves, ([a, b]) => a === from && b === to)
	if (moved(null, "critical")) states.push("opens at critical")
	if (moved("warning", "critical")) states.push("escalates")
	if (moved("critical", "warning")) states.push("de-escalates")
	if (moved("critical", null)) states.push("resolves from critical")
	if (
		Arr.some(moves, ([from, to], i) => {
			const tick = plan.ticks[i]
			return from !== null && from === to && tick !== undefined && statusOf(tick, from) === "hold"
		})
	)
		states.push("recovery band holds a tier")
	if (
		Arr.some(moves, ([from, to], i) => {
			if (to === null || severityRank(to) <= severityRank(from)) return false
			const lastN = Arr.drop(Arr.take(plan.ticks, i + 1), Math.max(0, i + 1 - plan.breachesToOpen))
			return !Arr.every(lastN, (tick) => statusOf(tick, to) === "breach")
		})
	)
		states.push("opens on breaches spread across the window")
	if (
		Arr.some(moves, ([from], i) => {
			const tick = plan.ticks[i]
			if (tick === undefined) return false
			const recent = Arr.drop(Arr.take(plan.ticks, i + 1), Math.max(0, i + 1 - plan.breachWindow))
			return Arr.some(
				plan.severities,
				(severity) =>
					severityRank(severity) > severityRank(from) &&
					statusOf(tick, severity) !== "breach" &&
					Arr.filter(recent, (t) => statusOf(t, severity) === "breach").length >=
						plan.breachesToOpen,
			)
		})
	)
		states.push("window met on a check that does not breach")
	if (
		Arr.some(
			expected,
			(step, i) => windowFull(plan, i - 1) && Arr.every(step.window, (key) => key === step.window[0]),
		)
	)
		states.push("steady full history")
	states.push(plan.severities.length === 1 ? "single-tier rule" : "two-tier rule")
	return states
}

const tierBase = (h: TierHistory): TierHistory => ({
	...h,
	rule: 2,
	breachesToOpen: 1,
	extraWindow: 0,
	healthyToResolve: 1,
})

// Two-tier codes: 0 clear, 1 warning hold, 2 warning breach, 3 critical hold, 4 critical breach.
const tierConstructed = [
	{
		name: "tier moves",
		enters: ["escalates", "de-escalates", "opens at critical", "resolves from critical", "two-tier rule"],
		build: (h: TierHistory): TierHistory => ({ ...tierBase(h), ticks: [2, 4, 2, 0, 4, 0] }),
	},
	{
		name: "recovery band",
		enters: ["recovery band holds a tier", "single-tier rule"],
		build: (h: TierHistory): TierHistory => ({ ...tierBase(h), rule: 0, ticks: [2, 1, 1, 0] }),
	},
	{
		// "2 out of the last 4": breaches at checks 0 and 2 open at check 2.
		name: "spread window",
		enters: ["opens on breaches spread across the window", "single-tier rule"],
		build: (h: TierHistory): TierHistory => ({
			...tierBase(h),
			rule: 0,
			breachesToOpen: 2,
			extraWindow: 2,
			ticks: [2, 0, 2],
		}),
	},
	{
		// After the resolve, 1 of the last 3 still breaches, but the newest check is clear.
		name: "window met on a clear check",
		enters: ["window met on a check that does not breach", "single-tier rule"],
		build: (h: TierHistory): TierHistory => ({
			...tierBase(h),
			rule: 0,
			extraWindow: 2,
			ticks: [2, 0, 0],
		}),
	},
	{
		name: "steady",
		enters: ["steady full history", "single-tier rule"],
		build: (h: TierHistory): TierHistory => ({
			...tierBase(h),
			rule: 0,
			extraWindow: 1,
			healthyToResolve: 2,
			ticks: [0, 0, 0, 0],
		}),
	},
]

const TIER_STATES = [
	"escalates",
	"de-escalates",
	"opens at critical",
	"resolves from critical",
	"recovery band holds a tier",
	"opens on breaches spread across the window",
	"window met on a check that does not breach",
	"steady full history",
	"single-tier rule",
	"two-tier rule",
]

const tierHistories = {
	arbitrary: tierArbitrary,
	runs: 150,
	fixedSeeds: [1],
	states: TIER_STATES,
	constructed: tierConstructed,
}

const fieldsOf = (trace: ReadonlyArray<Observation>, fields: ReadonlyArray<string>) =>
	pickEach(checks(trace), fields)

oracleProperty({
	id: "tiers-severity",
	law: {
		statement:
			"For every policy (N, M >= N, R), rule with a warning tier, a critical tier or both, and sequence of checks, the severity after each check is the worst tier whose newest check and at least N of the last M checks breach it; else the worst tier at or below the previous severity whose last R checks are not all clear (a hold is not clear, and fewer than R checks are not all clear); else none.",
		authority:
			'tiers.ts resolveActiveSeverity JSDoc ("A tier activates when that tick and N of the last M breach it; an active tier stays until its last R ticks are clear (`hold` counts as neither)"); TieredHysteresisPolicy JSDoc; alert-rules.md, Warning and critical tiers ("escalates to Critical when the value crosses the critical threshold, and drops back to Warning when the value recovers") and Fields and defaults; rule-evaluation.md, Windows and checks; tiers.test.ts severity tiers.',
		limits: "N and R 1 to 4, M up to N + 5, up to 30 checks; the previous severity is always the previous answer.",
	},
	owns: ["src/tiers.ts#resolveActiveSeverity", "src/tiers.ts#appendTick", "src/tiers.ts#encodeTick"],
	histories: tierHistories,
	resolve: resolveTiers,
	model: (plan) => expectedTiers(plan),
	reached: tierReached,
	driver: tierDriver,
	check: (_plan, trace, expected) =>
		differs(
			"check",
			"severity",
			fieldsOf(trace, ["severity"]),
			Arr.map(expected, (s) => ({ severity: s.severity })),
		) ?? pass,
	calibrations: [
		{
			name: "no de-escalation",
			law: "severity",
			history: { constructed: "tier moves" },
			corrupt: (trace) =>
				Arr.map(trace, (o, i) =>
					i === 2 && isRecord(o.value) ? { ...o, value: { ...o.value, severity: "critical" } } : o,
				),
		},
	],
})

oracleProperty({
	id: "tiers-counters",
	law: {
		statement:
			"For every policy, rule and sequence of checks, countersFromHistory after each check gives the trailing run of checks where some tier breached, capped at N, and the trailing run of checks where every tier is clear (a hold is not), capped at R.",
		authority:
			'tiers.ts countersFromHistory JSDoc ("The breach / healthy run lengths the audit trail and old readers expect") and allClear JSDoc ("a tick in the recovery band is not healthy yet"); tiers.test.ts ("does not count a recovery-band check as healthy in the audit counters"; single-tier rules count exactly as the consecutive-count machine, whose counters saturate).',
		limits: "As tiers-severity.",
	},
	owns: ["src/tiers.ts#countersFromHistory"],
	histories: tierHistories,
	resolve: resolveTiers,
	model: (plan) => expectedTiers(plan),
	reached: tierReached,
	driver: tierDriver,
	check: (_plan, trace, expected) =>
		differs(
			"check",
			"counters",
			fieldsOf(trace, ["consecutiveBreaches", "consecutiveHealthy"]),
			Arr.map(expected, (s) => ({
				consecutiveBreaches: s.consecutiveBreaches,
				consecutiveHealthy: s.consecutiveHealthy,
			})),
		) ?? pass,
	calibrations: [
		{
			name: "a hold counted as healthy",
			law: "counters",
			history: { constructed: "recovery band" },
			corrupt: (trace) =>
				Arr.map(trace, (o, i) =>
					i === 1 && isRecord(o.value) ? { ...o, value: { ...o.value, consecutiveHealthy: 1 } } : o,
				),
		},
	],
})

oracleProperty({
	id: "tiers-history",
	law: {
		statement:
			"For every policy, rule and sequence of checks, the stored history after each check is the codes of the last max(M, N, R) checks, oldest first, each code the format stored histories use (two bits per tier, warning in bits 0-1 and critical in 2-3; clear 0, hold 1, breach 2), so a steady rule stores the same array check after check.",
		authority:
			'tiers.ts appendTick JSDoc ("Append a tick, keeping only what the policy can still read. A steady rule produces the same array tick after tick, which is what lets the scheduler skip the state upsert"); encodeTick JSDoc ("One tick as a small int: two bits per tier, warning low, critical high"); tiers.test.ts ("leaves a steady group\'s history byte-identical"); the histories already stored in alert_rule_states.history_json (packages/db/src/tables/alerts.ts) since #1509, whose meaning a changed format would rewrite.',
		limits: "As tiers-severity.",
	},
	owns: ["src/tiers.ts#appendTick", "src/tiers.ts#encodeTick"],
	histories: tierHistories,
	resolve: resolveTiers,
	model: (plan) => expectedTiers(plan),
	reached: tierReached,
	driver: tierDriver,
	check: (_plan, trace, expected) =>
		differs(
			"check",
			"history",
			fieldsOf(trace, ["history"]),
			Arr.map(expected, (s) => ({ history: s.window })),
		) ?? pass,
	calibrations: [
		{
			name: "one check too many kept",
			law: "history",
			history: { constructed: "steady" },
			corrupt: (trace) =>
				Arr.map(trace, (o, i) =>
					i === 3 && isRecord(o.value) && Arr.isArray(o.value.history)
						? { ...o, value: { ...o.value, history: [0, ...o.value.history] } }
						: o,
				),
		},
	],
})

// ---- seeded replay ----

/** The policy a pre-history row was stored under: N and R `loweredBy` higher, in a row. */
const storedUnder = (plan: TierRun) => ({
	breachesToOpen: plan.breachesToOpen + plan.loweredBy,
	breachWindow: plan.breachesToOpen + plan.loweredBy,
	healthyToResolve: plan.healthyToResolve + plan.loweredBy,
})

/** What the row's counters at `resumeAt` stood for, as `seedHistory` owes it, before any trimming. */
const storedRuns = (plan: TierRun, kept: number) => {
	const before = storedUnder(plan)
	return expectedSeededHistory(
		Arr.take(plan.ticks, plan.resumeAt + 1),
		plan.severities[0] ?? "warning",
		{ breaches: before.breachesToOpen, healthy: before.healthyToResolve },
		kept,
	)
}

/**
 * Folds every check from the full history, and from the check after `resumeAt` also from the history
 * `seedHistory` rebuilds out of the counters stored there, the way `planAlertLifecycle` reads a
 * pre-history row. The resumed fold's answers are observed, and so is the history seeded from the
 * counters the row holds when it was stored before the rule lowered N and R, which a skipped check
 * stores as it is (`planAlertLifecycle`).
 */
const seedDriver: OraclePropertyOptions<TierHistory, SeedExpected, TierRun>["driver"] = (plan, observe) => {
	const policy = policyOf(plan)
	const severity = plan.severities[0] ?? "warning"
	const before = storedUnder(plan)
	let stored: ReadonlyArray<number> = []
	let history: ReadonlyArray<number> = []
	let active: Severity | null = null
	let seeded: { history: ReadonlyArray<number>; active: Severity | null } | null = null
	for (const [index, tick] of plan.ticks.entries()) {
		try {
			const code = encodeTick(levelsOf(plan, tick))
			if (seeded !== null) {
				const next = appendTick(seeded.history, code, policy)
				const nextActive = resolveActiveSeverity(next, plan.severities, seeded.active, policy)
				seeded = { history: next, active: nextActive }
				observe("resumed", { severity: nextActive, ...countersFromHistory(next, policy) })
			}
			history = appendTick(history, code, policy)
			stored = appendTick(stored, code, before)
			active = resolveActiveSeverity(history, plan.severities, active, policy)
			if (index === plan.resumeAt) {
				seeded = {
					history: seedHistory(countersFromHistory(history, policy), severity, policy),
					active,
				}
				observe("seeded", seedHistory(countersFromHistory(stored, before), severity, policy))
			}
		} catch (error) {
			observe("resumed", { error: String(error) })
			return
		}
	}
}

interface SeedExpected {
	readonly resumed: ReadonlyArray<TierStep>
	readonly seeded: ReadonlyArray<number>
}

oracleProperty({
	id: "tiers-seed",
	law: {
		statement:
			"For every single-tier rule counting breaches in a row with no recovery value, sequence of checks and check k, folding the later checks from seedHistory(the counters stored after k, the rule's severity) gives the same severities and counters as folding them from the full history; and for counters stored under a higher N and R that the rule has since lowered, seedHistory gives the stored runs as checks (healthy ones, or breaching ones), only the last max(M, N, R) of them.",
		authority:
			'tiers.ts seedHistory JSDoc ("A history for a state row written before histories existed. The counters are trailing runs, at most one of them non-zero, so they replay exactly"); tiers.test.ts ("replays a pre-history state row from its counters"); #1509 added N of M, recovery values and histories in one change; appendTick JSDoc ("keeping only what the policy can still read"), which every stored history follows, and planAlertLifecycle stores a seeded history as it is on a skipped check.',
		limits: "As tiers-severity, restricted to the rules that existed before histories, lowered by up to 3. A row without history on a rule since edited to N of M or a recovery band is not covered: it does not replay the window, and nothing decides whether it must.",
	},
	owns: ["src/tiers.ts#seedHistory"],
	histories: {
		arbitrary: tierArbitrary,
		runs: 150,
		fixedSeeds: [1],
		states: [
			"resumed inside a breach run",
			"resumed inside a healthy run",
			"resumed with an incident open",
			"stored runs longer than the history keeps",
		],
		constructed: [
			{
				name: "resume mid breach run",
				enters: ["resumed inside a breach run"],
				build: (h: TierHistory): TierHistory => ({
					...h,
					rule: 0,
					breachesToOpen: 3,
					healthyToResolve: 2,
					ticks: [2, 0, 2, 2, 2, 0],
					resumeAt: 2,
					loweredBy: 0,
				}),
			},
			{
				name: "resume while open",
				enters: ["resumed with an incident open", "resumed inside a healthy run"],
				build: (h: TierHistory): TierHistory => ({
					...h,
					rule: 1,
					breachesToOpen: 1,
					healthyToResolve: 3,
					ticks: [2, 0, 0, 0, 2],
					resumeAt: 1,
					loweredBy: 0,
				}),
			},
			{
				// Stored under N = 3 with three breaches; the rule now needs 1, so one is kept.
				name: "row stored before the rule lowered N",
				enters: ["stored runs longer than the history keeps", "resumed inside a breach run"],
				build: (h: TierHistory): TierHistory => ({
					...h,
					rule: 0,
					breachesToOpen: 1,
					healthyToResolve: 1,
					ticks: [2, 2, 2, 0],
					resumeAt: 2,
					loweredBy: 2,
				}),
			},
		],
	},
	resolve: resolveLegacy,
	model: (plan): SeedExpected => ({
		resumed: Arr.drop(expectedTiers(plan), plan.resumeAt + 1),
		seeded: storedRuns(plan, Math.max(plan.breachWindow, plan.breachesToOpen, plan.healthyToResolve)),
	}),
	reached: (plan, _trace, expected) => {
		const atResume = Option.getOrUndefined(Arr.get(expectedTiers(plan), plan.resumeAt))
		const states: Array<string> = []
		if (storedRuns(plan, Number.POSITIVE_INFINITY).length > expected.seeded.length)
			states.push("stored runs longer than the history keeps")
		if (atResume === undefined || expected.resumed.length === 0) return states
		if (atResume.consecutiveBreaches > 0) states.push("resumed inside a breach run")
		if (atResume.consecutiveHealthy > 0) states.push("resumed inside a healthy run")
		if (atResume.severity !== null) states.push("resumed with an incident open")
		return states
	},
	driver: seedDriver,
	check: (_plan, trace, expected) =>
		differs(
			"seeded",
			"seed",
			Option.getOrUndefined(Arr.findFirst(trace, (o) => o.checkpoint === "seeded"))?.value,
			expected.seeded,
		) ??
		differs(
			"resumed",
			"seed",
			Arr.map(
				Arr.filter(trace, (o) => o.checkpoint === "resumed"),
				(o) => o.value,
			),
			Arr.map(expected.resumed, (s) => ({
				severity: s.severity,
				consecutiveBreaches: s.consecutiveBreaches,
				consecutiveHealthy: s.consecutiveHealthy,
			})),
		) ??
		pass,
	calibrations: [
		{
			name: "the open incident forgotten on resume",
			law: "seed",
			history: { constructed: "resume while open" },
			corrupt: (trace) =>
				Arr.map(trace, (o) =>
					o.checkpoint === "resumed" && isRecord(o.value)
						? { ...o, value: { ...o.value, severity: null } }
						: o,
				),
		},
		{
			name: "the stored runs kept whole",
			law: "seed",
			history: { constructed: "row stored before the rule lowered N" },
			corrupt: (trace) =>
				Arr.map(trace, (o) =>
					o.checkpoint === "seeded" && Arr.isArray(o.value)
						? { ...o, value: [...o.value, ...o.value] }
						: o,
				),
		},
	],
})

// ---- one tier's verdict ----

interface ClassifyHistory {
	readonly cases: ReadonlyArray<{
		readonly value: number
		readonly comparator: Comparator
		readonly threshold: number
		readonly upper: number | null
		readonly recoveryValue: number | null
	}>
}

const COMPARATORS: ReadonlyArray<Comparator> = [
	"gt",
	"gte",
	"lt",
	"lte",
	"eq",
	"neq",
	"between",
	"not_between",
]
/** A small grid, so values land exactly on thresholds and recovery values often. */
const grid = fc.integer({ min: -4, max: 4 })

const classifyArbitrary: fc.Arbitrary<ClassifyHistory> = fc.record({
	cases: fc.array(
		fc.record({
			value: grid,
			comparator: fc.constantFrom(...COMPARATORS),
			threshold: grid,
			upper: fc.option(grid, { nil: null }),
			recoveryValue: fc.option(grid, { nil: null }),
		}),
		{ minLength: 1, maxLength: 20 },
	),
})

const BANDED: ReadonlyArray<Comparator> = ["gt", "gte", "lt", "lte"]

/** A recovery value exists on above and below conditions only; a range reads its upper end. */
const resolveClassify = (h: ClassifyHistory): ReadonlyArray<ClassifyCase> =>
	Arr.map(h.cases, (c) => ({
		...c,
		upper: c.comparator === "between" || c.comparator === "not_between" ? c.upper : null,
		recoveryValue: BANDED.includes(c.comparator) ? c.recoveryValue : null,
	}))

const classifyDriver: OraclePropertyOptions<
	ClassifyHistory,
	ReadonlyArray<TierStatus>,
	ReadonlyArray<ClassifyCase>
>["driver"] = (plan, observe) => {
	for (const c of plan) {
		try {
			observe(
				"check",
				classifyTier(c.value, c.comparator, {
					severity: "warning",
					value: c.threshold,
					upper: c.upper,
					recoveryValue: c.recoveryValue,
				}),
			)
		} catch (error) {
			observe("check", { error: String(error) })
			return
		}
	}
}

const classifyReached = (
	plan: ReadonlyArray<ClassifyCase>,
	_trace: ReadonlyArray<Observation>,
	expected: ReadonlyArray<TierStatus>,
) => {
	const states: Array<string> = []
	const any = (f: (c: ClassifyCase, status: TierStatus | undefined) => boolean) =>
		Arr.some(plan, (c, i) => f(c, expected[i]))
	if (any((_c, s) => s === "breach")) states.push("breach")
	if (any((c, s) => s === "hold" && c.value === c.recoveryValue)) states.push("hold at the recovery value")
	if (any((c, s) => s === "hold" && c.value !== c.recoveryValue)) states.push("hold inside the band")
	if (any((c, s) => s === "clear" && c.recoveryValue !== null)) states.push("clear past the recovery value")
	if (any((c, s) => s === "clear" && c.recoveryValue === null)) states.push("clear with no recovery value")
	if (any((c) => c.value === c.threshold)) states.push("value at the threshold")
	if (any((c, s) => (c.comparator === "lt" || c.comparator === "lte") && s === "hold"))
		states.push("below condition holds")
	if (any((c) => c.comparator === "between" || c.comparator === "not_between"))
		states.push("range condition")
	return states
}

const edge = (
	comparator: Comparator,
	value: number,
	threshold: number,
	recoveryValue: number | null,
	upper: number | null = null,
) => ({ value, comparator, threshold, upper, recoveryValue })

const classifyConstructed = [
	{
		// "Above 2, recovers below 0": 0 itself holds under gt and gte alike, and so for below conditions.
		name: "recovery edges",
		enters: [
			"breach",
			"hold at the recovery value",
			"hold inside the band",
			"clear past the recovery value",
			"clear with no recovery value",
			"value at the threshold",
			"below condition holds",
			"range condition",
		],
		build: (_h: ClassifyHistory): ClassifyHistory => ({
			cases: [
				edge("gt", 0, 2, 0),
				edge("gte", 0, 2, 0),
				edge("lt", 0, -2, 0),
				edge("lte", 0, -2, 0),
				edge("gt", -1, 2, 0),
				edge("gt", 1, 2, 0),
				edge("gt", 2, 2, 0),
				edge("gte", 2, 2, 0),
				edge("between", 1, -1, null, 1),
				edge("not_between", 1, -1, null, 1),
				edge("eq", 1, 2, null),
			],
		}),
	},
]

oracleProperty({
	id: "tiers-classify",
	law: {
		statement:
			"For every value, comparator and tier, classifyTier is breach when the value meets the tier's condition (a range needs its upper end); otherwise, on an above or below condition with a recovery value, hold until the value is strictly past the recovery value (a value exactly at it holds), and clear once past it; clear when there is no recovery value.",
		authority:
			'alert-rules.md ("The above and below conditions also take an optional recovery value (Recovers below or Recovers above). With a recovery value set, the incident clears only once the signal crosses back over that value. A value exactly at the recovery value has not recovered yet."); maintainer decision on #3266 (a value at the recovery value is not recovered, under every comparator); tiers.test.ts recovery band tests.',
		limits: "Integer values, thresholds and recovery values from -4 to 4; recovery values only on above and below conditions, as the editor offers them.",
	},
	owns: ["src/tiers.ts#classifyTier", "src/tiers.ts#compareAlertThreshold"],
	histories: {
		arbitrary: classifyArbitrary,
		runs: 150,
		fixedSeeds: [1],
		states: [
			"breach",
			"hold at the recovery value",
			"hold inside the band",
			"clear past the recovery value",
			"clear with no recovery value",
			"value at the threshold",
			"below condition holds",
			"range condition",
		],
		constructed: classifyConstructed,
	},
	resolve: resolveClassify,
	model: (plan) => Arr.map(plan, expectedClassify),
	reached: classifyReached,
	driver: classifyDriver,
	check: (_plan, trace, expected) => differs("check", "status", checks(trace), expected) ?? pass,
	calibrations: [
		{
			name: "the recovery edge counted as recovered under gt",
			law: "status",
			history: { constructed: "recovery edges" },
			corrupt: (trace) => Arr.map(trace, (o, i) => (i === 0 ? { ...o, value: "clear" } : o)),
		},
	],
})

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null
