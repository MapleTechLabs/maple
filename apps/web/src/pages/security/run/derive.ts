/** Pure readings of the run page (Effect UI), as `page/security/run/derive`: phases, ledger, gaps, results. */
import { countLabel } from "@maple/ui/lib/format"
import type {
	SecurityAuditEvent,
	SecurityAuditFinding,
	SecurityAuditRunDetail,
	SecurityAuditRunPhase,
	SecurityAuditSettings,
	SecurityAuditUnit,
} from "@maple/domain/http"
import type { Tone } from "@maple/ui/lib/tone"
import { Number as Num, Array as Arr, Option } from "effect"
import { isLive, runTotalUsd } from "../kit/format"
import { eventLineOf, matchesEventFilter } from "../kit/outcome"
import { checkedOf, claimChecksOf, phaseKindOf, reachedOf, unitsClosedOf } from "../kit/progress"
import type { EventFilter, RunModel, UnitFilter } from "./messages"

/** The log narrowed by the events panel's chip. */
export const filteredEvents = (
	events: ReadonlyArray<SecurityAuditEvent>,
	filter: EventFilter,
): ReadonlyArray<SecurityAuditEvent> =>
	filter === "all" ? events : Arr.filter(events, (event) => matchesEventFilter(eventLineOf(event), filter))

/** Newest first; the id breaks a tie in the same millisecond, as the API pages them. */
const byNewest = (a: SecurityAuditEvent, b: SecurityAuditEvent): number =>
	b.at !== a.at ? Num.subtract(b.at, a.at) : a.id < b.id ? 1 : a.id > b.id ? -1 : 0

/** `page` merged into `log`: each event once, newest first. */
export const mergeEvents = (
	log: ReadonlyArray<SecurityAuditEvent>,
	page: ReadonlyArray<SecurityAuditEvent>,
): ReadonlyArray<SecurityAuditEvent> => {
	const ids = new Set(Arr.map(log, (event) => event.id))
	return [...log, ...Arr.filter(page, (event) => !ids.has(event.id))].sort(byNewest)
}

export const UNIT_LABEL = {
	covered: "Covered",
	candidate: "Candidate",
	in_progress: "In progress",
	planned: "Planned",
	blocked: "Blocked",
	deferred: "Deferred",
	not_applicable: "Not applicable",
	out_of_scope: "Out of scope",
} satisfies Record<Exclude<UnitFilter, "all">, string>

export const UNIT_TONE = {
	covered: "ok",
	candidate: "warn",
	in_progress: "live",
	planned: "neutral",
	blocked: "crit",
	deferred: "neutral",
	not_applicable: "neutral",
	out_of_scope: "neutral",
} satisfies Record<Exclude<UnitFilter, "all">, Tone>

export const UNIT_FILTERS: ReadonlyArray<UnitFilter> = [
	"all",
	"covered",
	"candidate",
	"in_progress",
	"planned",
	"blocked",
	"deferred",
	"not_applicable",
	"out_of_scope",
]

/** Units the run did not get to: what the next run starts with. */
const GAP_STATUSES: ReadonlyArray<string> = ["deferred", "blocked", "planned", "in_progress"]

export const countOf = (run: SecurityAuditRunDetail, status: string): number => run.unitCounts[status] ?? 0

export const gapCount = (run: SecurityAuditRunDetail): number =>
	Arr.reduce(GAP_STATUSES, 0, (sum, status) => Num.sum(sum, countOf(run, status)))

export const filteredUnits = (
	units: ReadonlyArray<SecurityAuditUnit>,
	filter: UnitFilter,
): ReadonlyArray<SecurityAuditUnit> =>
	filter === "all" ? units : Arr.filter(units, (unit) => unit.status === filter)

export const gapUnits = (units: ReadonlyArray<SecurityAuditUnit>): ReadonlyArray<SecurityAuditUnit> =>
	Arr.filter(units, (unit) => GAP_STATUSES.includes(unit.status))

/** Distinct subsystems the ledger planned: the areas of the repository it reached. */
export const areasOf = (units: ReadonlyArray<SecurityAuditUnit>): number =>
	new Set(Arr.flatMap(units, (unit) => (unit.subsystem === null ? [] : [unit.subsystem]))).size

export type PhaseState = "done" | "active" | "warn" | "stopped" | "pending" | "skipped"

export type Phase = Readonly<{
	name: string
	state: PhaseState
	detail: string
	/** How much of the phase is done, 0 to 1. */
	fraction: number
}>

const shareOf = (part: number, whole: number): number =>
	whole <= 0 ? 0 : Num.clamp(Num.divideUnsafe(part, whole), { minimum: 0, maximum: 1 })

export const phasesOf = (run: SecurityAuditRunDetail): ReadonlyArray<Phase> => {
	const { phases } = run.progress
	const { step: reached, wave, current } = reachedOf(phases)
	// How far it got before it wrote its report: a run stopped at the plan never hunted.
	const got = reachedOf(Arr.filter(phases, (phase) => phaseKindOf(phase.phase)._tag !== "Finished")).step
	const live = isLive(run)
	const gaps = gapCount(run)
	const closed = unitsClosedOf(run)
	const isQuick = run.profile === "quick"
	const lastOf = (tag: "LastCheck" | "Recheck") =>
		Option.getOrNull(Arr.findLast(phases, (phase) => phaseKindOf(phase.phase)._tag === tag))
	const lastCheck = lastOf("LastCheck")
	const recheck = lastOf("Recheck")
	const checks = claimChecksOf(phases)
	// A finished run with units left over did not hunt everything, whether it ran out or was cancelled.
	const huntState = (finished: boolean): PhaseState => (finished && gaps > 0 ? "warn" : "done")
	const wavesDone = reached > 1
	const isCheckingWave = !wavesDone && current !== null && phaseKindOf(current.phase)._tag === "WaveCheck"
	const stateAt = (index: number): PhaseState => {
		const skipped = index === 3 && isQuick
		if (reached === 5 && got === 0 && index === 0) return "stopped"
		if (reached === 5 && index > got && index < 4) return "skipped"
		if (reached === 5) return index === 1 ? huntState(!live) : skipped ? "skipped" : "done"
		// Claims are checked between waves, so both phases are under way.
		if (index === 2 && live && !wavesDone && (isCheckingWave || checks > 0)) return "active"
		if (index < reached) return index === 1 ? huntState(!live) : skipped ? "skipped" : "done"
		if (index === reached) return live ? "active" : "stopped"
		return skipped ? "skipped" : "pending"
	}
	const phase = (index: number, name: string, detail: string, done: number): Phase => {
		const state = stateAt(index)
		const neverStarted = state === "skipped" && !(index === 3 && isQuick)
		return {
			name,
			state,
			detail: neverStarted ? "Not started" : detail,
			fraction: state === "active" ? done : 1,
		}
	}
	const progressOf = (entered: SecurityAuditRunPhase | null, noun: string, waiting: string): string => {
		const checked = checkedOf(entered)
		return entered === null
			? waiting
			: checked === null
				? (entered.detail ?? waiting)
				: checked.total === 0
					? `No ${noun} to check`
					: `${checked.checked} of ${checked.total} ${noun} checked`
	}
	const fractionOf = (entered: SecurityAuditRunPhase | null): number => {
		const checked = checkedOf(entered)
		return checked === null ? 0 : checked.total === 0 ? 1 : shareOf(checked.checked, checked.total)
	}
	return [
		phase(
			0,
			"Recon",
			run.unitTotal > 0 ? `${countLabel(run.unitTotal, "unit")} mapped` : "Mapping the code",
			0,
		),
		phase(
			1,
			wave === 0
				? "Hunting"
				: `Hunting · ${wavesDone ? `${wave} ${wave === 1 ? "wave" : "waves"}` : `wave ${wave}`}`,
			run.unitTotal > 0 ? `${closed} of ${run.unitTotal} units closed` : "Waits for the ledger",
			shareOf(closed, run.unitTotal),
		),
		phase(
			2,
			"Validation",
			isCheckingWave
				? progressOf(current, "claims", "")
				: checks > 0 && (reached !== 2 || checkedOf(lastCheck)?.total === 0)
					? `${countLabel(checks, "claim")} checked`
					: progressOf(
							lastCheck,
							"claims",
							`${countLabel(countOf(run, "candidate"), "unit")} with claims`,
						),
			// Between waves every claim raised so far is checked.
			isCheckingWave ? fractionOf(current) : wavesDone ? fractionOf(lastCheck) : 1,
		),
		phase(
			3,
			"Second look",
			isQuick
				? "Skipped by quick: one check per claim"
				: progressOf(recheck, "records", "A fresh verifier per record"),
			fractionOf(recheck),
		),
		phase(4, "Report", run.reports === null ? "Built from checked records only" : "3 documents", 0),
	]
}

type SpendSplit = Readonly<{
	/** Null for a run from before this month: its cost is not all in what the month spent. */
	runUsd: number | null
	/** This month's other audits, or all of them when `runUsd` is null. */
	othersUsd: number
	/** Kept by this run for the checks it still owes. */
	keptUsd: number
	leftUsd: number
	limitUsd: number
}>

/** The month's limit split into this run, the other audits, what this run keeps, and the rest. */
export const spendSplitOf = (run: SecurityAuditRunDetail, settings: SecurityAuditSettings): SpendSplit => {
	const limitUsd = settings.monthlySpendLimitUsd
	// The two reads are seconds apart, so the run may already have spent more than the month shows.
	const runUsd =
		run.startedAt < settings.since
			? null
			: Num.ReducerMin.combine(runTotalUsd(run) ?? 0, settings.spentUsd)
	const free = Num.ReducerMax.combine(0, Num.subtract(limitUsd, settings.spentUsd))
	const keptUsd = Num.ReducerMin.combine(run.activity?.reservedUsd ?? 0, free)
	return {
		runUsd,
		othersUsd: Num.subtract(settings.spentUsd, runUsd ?? 0),
		keptUsd,
		leftUsd: Num.subtract(free, keptUsd),
		limitUsd,
	}
}

/** How the run ran stays open while it is live; a finished run leads with what it found. */
export const isDetailsOpen = (model: RunModel, run: SecurityAuditRunDetail | null): boolean =>
	model.isDetailsOpen ?? (run === null || isLive(run))

export type Verdicts = Readonly<{ confirmed: number; needsValidation: number; rejected: number }>

export const verdictsOf = (findings: ReadonlyArray<SecurityAuditFinding>): Verdicts => ({
	confirmed: Arr.filter(findings, (finding) => finding.verdict === "confirmed").length,
	needsValidation: Arr.filter(findings, (finding) => finding.verdict === "needs_validation").length,
	rejected: Arr.filter(findings, (finding) => finding.verdict === "rejected").length,
})
