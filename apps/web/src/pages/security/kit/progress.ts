/** What a code audit run is doing now and how far it got, read off the phases the API answers. */
import type { SecurityAuditRunDetail, SecurityAuditRunPhase } from "@maple/domain/http"
import { countLabel } from "@maple/ui/lib/format"
import { Array as Arr, Number as Num, Option, String as Str } from "effect"
import { formatElapsed } from "./format"

type PhaseKind =
	| Readonly<{ _tag: "Recon" }>
	| Readonly<{ _tag: "Hunt"; wave: number }>
	/** The claims one wave settled, checked before the next wave starts. */
	| Readonly<{ _tag: "WaveCheck"; wave: number }>
	| Readonly<{ _tag: "LastCheck" }>
	| Readonly<{ _tag: "Recheck" }>
	| Readonly<{ _tag: "Finished" }>
	| Readonly<{ _tag: "Unknown" }>

/** An engine phase id as what it means: `wave-2`, `validation-w2`, `record-verification`. */
export const phaseKindOf = (phase: string): PhaseKind => {
	const [, kind, wave] = /^(wave-|validation-w)(\d+)$/u.exec(phase) ?? []
	if (kind !== undefined) return { _tag: kind === "wave-" ? "Hunt" : "WaveCheck", wave: Number(wave) }
	switch (phase) {
		case "reconnaissance":
		case "ledger-seeded":
			return { _tag: "Recon" }
		case "candidate-validation":
			return { _tag: "LastCheck" }
		case "record-verification":
			return { _tag: "Recheck" }
		case "finished":
			return { _tag: "Finished" }
		default:
			return { _tag: "Unknown" }
	}
}

const stepOf = (kind: PhaseKind): number => {
	switch (kind._tag) {
		case "Recon":
		case "Unknown":
			return 0
		case "Hunt":
		case "WaveCheck":
			return 1
		case "LastCheck":
			return 2
		case "Recheck":
			return 3
		case "Finished":
			return 5
	}
}

type Reached = Readonly<{
	/** The step the run is in, 0 recon to 4 report; 5 once it finished. */
	step: number
	/** Hunting waves started. */
	wave: number
	/** The phase the run entered last. */
	current: SecurityAuditRunPhase | null
}>

export const reachedOf = (phases: ReadonlyArray<SecurityAuditRunPhase>): Reached =>
	Arr.reduce(phases, { step: 0, wave: 0, current: null }, (acc: Reached, phase): Reached => {
		const kind = phaseKindOf(phase.phase)
		return {
			step: Num.ReducerMax.combine(acc.step, stepOf(kind)),
			wave: kind._tag === "Hunt" ? Num.ReducerMax.combine(acc.wave, kind.wave) : acc.wave,
			current: phase,
		}
	})

type Checked = Readonly<{ checked: number; total: number }>

/** How far a checking phase got; null for a phase that checks nothing, or a run from before it was counted. */
export const checkedOf = (phase: SecurityAuditRunPhase | null): Checked | null =>
	phase === null || phase.checked === null || phase.total === null
		? null
		: { checked: phase.checked, total: phase.total }

/** Every claim check the run made so far, over its waves and its last pass. */
export const claimChecksOf = (phases: ReadonlyArray<SecurityAuditRunPhase>): number =>
	Arr.reduce(phases, 0, (sum, phase) => {
		const kind = phaseKindOf(phase.phase)._tag
		return kind === "WaveCheck" || kind === "LastCheck" ? Num.sum(sum, phase.checked ?? 0) : sum
	})

const CLOSED_UNIT_STATUSES: ReadonlyArray<string> = ["covered", "candidate", "not_applicable", "out_of_scope"]

/** Units the run settled, of all it mapped. */
export const unitsClosedOf = (run: Pick<SecurityAuditRunDetail, "unitCounts">): number =>
	Arr.reduce(CLOSED_UNIT_STATUSES, 0, (sum, status) => Num.sum(sum, run.unitCounts[status] ?? 0))

type Now = Readonly<{
	title: string
	/** The same as a lowercase fragment, for a list row. */
	short: string
	/** How far it is, or what it does. */
	detail: string
}>

const checkedLine = (checked: Checked | null, what: string): string =>
	checked === null || checked.total === 0
		? `Checking ${what}`
		: `${checked.checked} of ${checked.total} ${what} checked`

/** What a live run is doing, in words. */
export const nowOf = (run: SecurityAuditRunDetail): Now => {
	const { current } = reachedOf(run.progress.phases)
	if (current === null)
		return {
			title: "Preparing the repository",
			short: "preparing the repository",
			detail: "Fetching the commit and working out what can run",
		}
	const kind = phaseKindOf(current.phase)
	const units = `${unitsClosedOf(run)} of ${run.unitTotal} units closed`
	// A coverage review enters no phase of its own: it runs after a wave and after its checks.
	if (
		(kind._tag === "Hunt" || kind._tag === "WaveCheck") &&
		Arr.some(run.activity?.activeAgents ?? [], (agent) => agent.role === "critic")
	)
		return {
			title: "Looking for missed coverage",
			short: "looking for missed coverage",
			detail: units,
		}
	switch (kind._tag) {
		case "Recon":
		case "Unknown":
			return run.unitTotal === 0
				? {
						title: "Mapping the code",
						short: "mapping the code",
						detail: "Reading the repository to plan what to audit",
					}
				: {
						title: "Planning the first wave",
						short: "planning the first wave",
						detail: `${countLabel(run.unitTotal, "unit")} mapped`,
					}
		case "Hunt":
			return {
				title: `Hunting, wave ${kind.wave}`,
				short: `hunting, wave ${kind.wave}`,
				detail: units,
			}
		case "WaveCheck":
			return {
				title: `Checking what wave ${kind.wave} found`,
				short: `checking wave ${kind.wave}`,
				detail: `${checkedLine(checkedOf(current), "claims")} · ${units}`,
			}
		case "LastCheck":
			return {
				title: "Checking the last claims",
				short: "checking the last claims",
				detail: checkedLine(checkedOf(current), "claims"),
			}
		case "Recheck":
			return {
				title: "Taking a second look at each finding",
				short: "second look at findings",
				detail: checkedLine(checkedOf(current), "records"),
			}
		case "Finished":
			return { title: "Writing the report", short: "writing the report", detail: "Every check is done" }
	}
}

/** A live run in a list row: what it does and for how long it has run. */
export const liveLineOf = (
	run: Readonly<{ startedAt: number }>,
	detail: SecurityAuditRunDetail | null,
	nowMs: number,
): string => {
	const elapsed = formatElapsed(Num.subtract(nowMs, run.startedAt))
	return detail === null ? `running for ${elapsed}` : `${nowOf(detail).short} · ${elapsed}`
}

/** Longer than an agent may take over both its tries (75 minutes each), so a run this quiet may be stuck. */
const SILENT_MS = 9_600_000

/** When the run last did anything: wrote an event, or launched an agent. */
export const lastActivityOf = (run: SecurityAuditRunDetail): number =>
	Arr.reduce(run.activity?.activeAgents ?? [], run.progress.lastEventAt ?? run.startedAt, (latest, agent) =>
		Num.ReducerMax.combine(latest, agent.startedAt),
	)

/** How long a live run has been silent, once that is longer than any agent takes; null otherwise. */
export const silentForOf = (run: SecurityAuditRunDetail, nowMs: number): number | null => {
	const silent = Num.subtract(nowMs, lastActivityOf(run))
	return run.finishedAt === null && silent > SILENT_MS ? silent : null
}

/** An agent's own item from its id, past the marks a retry or a mended answer adds. */
export const baseAgentId = (agentId: string): string => Str.replace(/(?:-r\d+|-fix)+$/u, "")(agentId)

/** `claim 7` or `record 3`: what a checking agent works on; none for any other. */
export const checkedItemOf = (agentId: string): Option.Option<string> => {
	const [, kind, item] = /^(verify|record)-(?:w\d+-)?(\d+)/u.exec(agentId) ?? []
	return kind === undefined || item === undefined
		? Option.none()
		: Option.some(`${kind === "verify" ? "claim" : "record"} ${item}`)
}
