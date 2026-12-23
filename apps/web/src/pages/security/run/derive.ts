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
	const stateAt = (index: number): PhaseState => {
		const skipped = index === 3 && isQuick
		if (reached === 5) return index === 1 ? huntState(!live) : skipped ? "skipped" : "done"
		if (index < reached) return index === 1 ? huntState(!live) : skipped ? "skipped" : "done"
		if (index === reached) return live ? "active" : "stopped"
		return skipped ? "skipped" : "pending"
	}
	const phase = (index: number, name: string, detail: string, done: number): Phase => {
		const state = stateAt(index)
		return { name, state, detail, fraction: state === "active" ? done : 1 }
	}
	const progressOf = (entered: SecurityAuditRunPhase | null, noun: string, waiting: string): string => {
		const checked = checkedOf(entered)
		return entered === null
			? waiting
			: checked === null
				? (entered.detail ?? waiting)
				: `${checked.checked} of ${checked.total} ${noun} checked`
	}
	const fractionOf = (entered: SecurityAuditRunPhase | null): number => {
		const checked = checkedOf(entered)
		return checked === null ? 0 : shareOf(checked.checked, checked.total)
	}
	const wavesDone = reached > 1
	const isCheckingWave = current !== null && phaseKindOf(current.phase)._tag === "WaveCheck"
	return [
		phase(0, "Recon", run.unitTotal > 0 ? `${run.unitTotal} units mapped` : "Mapping the code", 0),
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
			reached === 1 && isCheckingWave
				? progressOf(current, "claims", "")
				: reached > 2 && checks > 0
					? `${countLabel(checks, "claim")} checked`
					: reached === 1 && checks > 0
						? `${checks} checked, ${countOf(run, "candidate")} units with claims`
						: progressOf(
								lastCheck,
								"claims",
								`${countLabel(countOf(run, "candidate"), "unit")} with claims`,
							),
			fractionOf(lastCheck),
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

export type SpendSplit = Readonly<{
	runUsd: number
	/** This month's other audits. */
	othersUsd: number
	/** Kept by this run for the checks it still owes. */
	keptUsd: number
	leftUsd: number
	limitUsd: number
}>

/** The month's limit split into this run, the other audits, what this run keeps, and the rest. */
export const spendSplitOf = (run: SecurityAuditRunDetail, settings: SecurityAuditSettings): SpendSplit => {
	const limitUsd = settings.monthlySpendLimitUsd
	// The two reads are seconds apart, and a run may have started last month.
	const runUsd = Num.ReducerMin.combine(runTotalUsd(run) ?? 0, settings.spentUsd)
	const free = Num.ReducerMax.combine(0, Num.subtract(limitUsd, settings.spentUsd))
	const keptUsd = Num.ReducerMin.combine(run.activity?.reservedUsd ?? 0, free)
	return {
		runUsd,
		othersUsd: Num.subtract(settings.spentUsd, runUsd),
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
