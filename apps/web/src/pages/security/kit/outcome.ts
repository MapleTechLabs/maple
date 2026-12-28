import type { SecurityAuditEvent, SecurityAuditUnit } from "@maple/domain/http"
import {
	ORG_BUDGET_UNAVAILABLE,
	ORG_NO_AI_CREDITS,
	ORG_SPEND_LIMIT_REACHED,
} from "@maple/domain/security-audit"
import { incompleteReasonLabel } from "./format"
import { phaseKindOf } from "./progress"
import { Number as Num, Array as Arr, String as Str, Option } from "effect"

// What a run found and why it stopped, in the words a person reads: stop reasons, leads, unit
// names and event sentences.

/** `broken`: something failed under the run. `choice`: a limit or rule the run followed. */
export type StopKind = "broken" | "choice"

/** The one control a stop banner offers: run again, raise the limit, or change spend and models. */
export type StopAction = "start" | "limit" | "settings" | "credits" | null

export type StopReason = Readonly<{
	kind: StopKind
	title: string
	/** What happened, then what to do. */
	body: string
	/** A lowercase fragment for one-line summaries: lists, badges, table cells. */
	short: string
	action: StopAction
}>

type ReasonCopy = Omit<StopReason, "kind"> & Readonly<{ kind: StopKind }>

/** Codes the engine and host write, by the part before any `: detail`. `critic_unavailable` and `record_verification_incomplete` are from older runs. */
const REASON_COPY = new Map<string, (detail: string) => ReasonCopy>([
	[
		"critic_unavailable",
		(detail) => {
			const wave = /after wave (\d+)/u.exec(detail)?.[1]
			return wave === undefined
				? {
						kind: "broken",
						title: "The final coverage review failed",
						body: "The last check for missed units returned an answer that could not be used, so the run could not call its coverage complete. Start a new run to try the review again.",
						short: "final coverage review failed",
						action: "start",
					}
				: {
						kind: "broken",
						title: `Stopped adding units after wave ${wave}`,
						body: `The coverage review after wave ${wave} returned an answer that could not be used, so no more units were planned. What was covered still counts. Start a new run to continue.`,
						short: `coverage review failed after wave ${wave}`,
						action: "start",
					}
		},
	],
	[
		"run_interrupted",
		() => ({
			kind: "broken",
			title: "The run was interrupted",
			body: "Its worker stopped before the end. What it had audited and checked is kept. Start a new run to finish the audit.",
			short: "interrupted before the end",
			action: "start",
		}),
	],
	[
		"record_verification_incomplete",
		() => ({
			kind: "broken",
			title: "A lead was not re-checked",
			body: "The final re-check of a lead failed for a technical reason, so it was left out of the report. Start a new run to check it again.",
			short: "a lead was not re-checked",
			action: "start",
		}),
	],
	[
		"no_units_covered",
		() => ({
			kind: "broken",
			title: "No unit was audited",
			body: "Nothing in the repository was checked, so this run proves nothing. Start a new run to plan and hunt the units again.",
			short: "no unit was audited",
			action: "start",
		}),
	],
	[
		"candidate_validation_failed",
		() => ({
			kind: "broken",
			title: "A candidate could not be validated",
			body: "The second model's answer for a candidate could not be used, twice. It stays a candidate. Start a new run to validate it again.",
			short: "a candidate was not validated",
			action: "start",
		}),
	],
	[
		"reconnaissance_synthesis_failed",
		() => ({
			kind: "broken",
			title: "Couldn't plan the audit",
			body: "Mapping the repository into units failed, so nothing was audited. Start a new run to try again.",
			short: "planning the audit failed",
			action: "start",
		}),
	],
	[
		"findings_failed_validation",
		() => ({
			kind: "broken",
			title: "Some results failed a format check",
			body: "Records that did not match the expected format were left out of the report. Start a new run to find them again.",
			short: "some results failed a format check",
			action: "start",
		}),
	],
	[
		"ledger_failed_validation",
		() => ({
			kind: "broken",
			title: "The coverage ledger failed a format check",
			body: "Coverage may read lower than what was audited. Start a new run to rebuild it.",
			short: "coverage ledger failed a format check",
			action: "start",
		}),
	],
	[
		ORG_BUDGET_UNAVAILABLE,
		() => ({
			kind: "broken",
			title: "Billing could not be reached",
			body: "Spend could not be checked, so no more agents were started. Agents that did not run were not charged. Start a new run to continue.",
			short: "billing could not be reached",
			action: "start",
		}),
	],
	[
		ORG_SPEND_LIMIT_REACHED,
		() => ({
			kind: "choice",
			title: "Stopped at the organization's monthly spend limit",
			body: "No more agents were started once the limit was reached. The limit resets on the 1st of the month (UTC), or an admin can raise it.",
			short: "reached the monthly spend limit",
			action: "limit",
		}),
	],
	[
		ORG_NO_AI_CREDITS,
		() => ({
			kind: "choice",
			title: "Out of AI credits",
			body: "The organization ran out of AI credits, so no more agents were started. Add credits, then start a new run.",
			short: "ran out of AI credits",
			action: "credits",
		}),
	],
	[
		"validation_budget_exhausted",
		() => ({
			kind: "choice",
			title: "Budget ran out during validation",
			body: "Some candidates were not validated before the run's budget ran out. They stay candidates for the next run.",
			short: "budget ran out during validation",
			action: "settings",
		}),
	],
	[
		"budget_cannot_fund_a_hunter",
		() => ({
			kind: "choice",
			title: "Budget too small to audit",
			body: "The run's budget could not pay for a single audit agent, so no units were audited. Pick a cheaper model or raise the limit.",
			short: "budget too small to audit",
			action: "settings",
		}),
	],
	[
		"budget_cannot_fund_reconnaissance_and_reserves",
		() => ({
			kind: "choice",
			title: "Budget too small to start",
			body: "The run's budget could not pay for mapping the repository and the checks it reserves. Pick a cheaper model or raise the limit.",
			short: "budget too small to start",
			action: "settings",
		}),
	],
])

const reasonOf = (code: string): StopReason => {
	const split = Str.indexOf(":")(code)
	const key = Option.match(split, { onNone: () => code, onSome: (index) => Str.slice(0, index)(code) })
	const copy = REASON_COPY.get(key)?.(
		Option.match(split, {
			onNone: () => "",
			onSome: (index) => Str.trim(Str.slice(Num.increment(index))(code)),
		}),
	)
	if (copy !== undefined) return copy
	const label = incompleteReasonLabel(code)
	return {
		kind: "choice",
		title: "Stopped before it covered everything",
		body: `The run ended early: ${label}.`,
		short: label,
		action: "start",
	}
}

/** Each code in a run's `incompleteReason`, in the order the run hit them. */
export const stopReasonsOf = (incompleteReason: string | null): ReadonlyArray<StopReason> =>
	incompleteReason === null || Str.trim(incompleteReason) === ""
		? [reasonOf("stopped_early")]
		: Arr.map(
				Arr.reduce<string, ReadonlyArray<string>>(
					Str.split("; ")(incompleteReason),
					[],
					(reasons, part) => {
						const last = reasons.at(-1)
						if (Str.trim(part) === "") return reasons
						// An engine detail is itself a `; ` list, so only a segment that starts with a code
						// starts a new reason.
						return last !== undefined && !/^[a-z_]+(?::|$)/u.test(Str.trim(part))
							? [...reasons.slice(0, -1), `${last}; ${part}`]
							: [...reasons, part]
					},
				),
				reasonOf,
			)

export type StopNote = Readonly<{
	/** `info`: the run did what it was asked, and left something for the next one. */
	tone: "info" | "warn" | "crit"
	title: string
	body: string
	action: StopAction
}>

/** The stop banner: the first reason leads, the rest follow, then the gaps the next run starts with. */
export const stopNoteOf = (incompleteReason: string | null, gaps: number): StopNote => {
	const reasons = stopReasonsOf(incompleteReason)
	const [first, ...rest] = reasons
	const lead = first ?? reasonOf("stopped_early")
	return {
		// An infrastructure failure is not a coverage decision, so it reads louder.
		tone: Arr.some(reasons, (reason) => reason.kind === "broken") ? "crit" : "warn",
		title: lead.title,
		body: Arr.join(
			[
				lead.body,
				...(rest.length === 0
					? []
					: [
							`Also: ${Arr.join(
								Arr.map(rest, (reason) => reason.short),
								"; ",
							)}.`,
						]),
				...(gaps > 0
					? [
							gaps === 1
								? "1 unit was not audited and is listed as a gap."
								: `${gaps} units were not audited and are listed as gaps.`,
						]
					: []),
			],
			" ",
		),
		action: lead.action,
	}
}

const LEFT_OUT_FOR_BUDGET = "budget_cannot_reserve_critics_and_validation"

/** Why the engine left a unit out, by the code it writes on it. */
const LEFT_OUT_COPY = new Map([
	[LEFT_OUT_FOR_BUDGET, "left out to stay within the limit"],
	["critic_converged", "a narrower copy of a covered unit"],
	["max_waves_reached", "left after the last wave"],
	["quick_profile_final_critic", "a quick audit hunts one wave"],
	["hunter_result_unusable", "its hunters gave no usable answer, twice"],
	["carried_record_not_validated", "its earlier finding was not checked again"],
])

/** Why a unit's claim has no verdict, written on it as `<fingerprint>: <code>`. */
const UNCHECKED_COPY = new Map([
	["verifier_result_unusable", "a claim's check gave no usable answer, twice"],
	["validation_budget_exhausted", "a claim was not checked before the money ran out"],
	["verifier_named_a_different_root_cause", "a claim's check described a different problem"],
])

/** A unit's reason in words; a hunter's own sentence stays as written. */
export const unresolvedText = (reason: string): string =>
	LEFT_OUT_COPY.get(reason) ?? UNCHECKED_COPY.get(/^\S+: ([a-z_]+)$/u.exec(reason)?.[1] ?? "") ?? reason

/**
 * What a complete run left out and why: a limit it kept to, not a failure. Null when it left nothing,
 * or while the units it left out (`null`) are still being read, so the note does not change under a reader.
 */
export const leftOutNoteOf = (
	gaps: number,
	leftOut: ReadonlyArray<SecurityAuditUnit> | null,
): StopNote | null => {
	if (gaps === 0 || leftOut === null) return null
	const forBudget = Arr.filter(leftOut, (unit) => unit.unresolved.includes(LEFT_OUT_FOR_BUDGET)).length
	const counted = gaps === 1 ? "1 unit" : `${gaps} units`
	return forBudget > 0
		? {
				tone: "info",
				title: `Finished within its limit, with ${counted} left out`,
				body: `The audit stopped hunting while it could still pay to check what it had found.${
					leftOut.length === gaps && forBudget < gaps
						? ` That left out ${forBudget}; the other ${Num.subtract(gaps, forBudget)} could not be audited.`
						: ""
				} They are listed as gaps, and the next run starts with them. A higher monthly limit or more AI credits cover more in one run.`,
				action: "settings",
			}
		: {
				tone: "info",
				title: `Finished, with ${counted} left out`,
				body: "They are listed as gaps with the reason for each. The next run starts with them.",
				action: null,
			}
}

/** One line for a list row: `coverage review failed after wave 2 · +2 more`. */
export const stopSummaryOf = (incompleteReason: string | null): string => {
	const reasons = stopReasonsOf(incompleteReason)
	const first = reasons[0]?.short ?? "stopped early"
	return reasons.length > 1 ? `${first} · +${Num.decrement(reasons.length)} more` : first
}

/** `2 confirmed · 6 to validate`, `6 to validate`, or `none open`. */
export const leadsLine = (confirmed: number, toValidate: number): string =>
	confirmed === 0 && toValidate === 0
		? "none open"
		: confirmed === 0
			? `${toValidate} to validate`
			: toValidate === 0
				? `${confirmed} confirmed`
				: `${confirmed} confirmed · ${toValidate} to validate`

/** `ATTACK-CLASSES.md#Broken-Access-Control` reads as `Broken Access Control`; `src/a.ts#POST x` as `POST x`. */
export const plainName = (text: string): string => {
	const match = /^([^\s#]+)#(.+)$/u.exec(Str.trim(text))
	if (match === null) return Str.trim(text)
	const anchor = match[2] ?? ""
	return /\.md$/iu.test(match[1] ?? "") && !Str.includes(" ")(anchor)
		? Str.replaceAll(/[-_]+/gu, " ")(anchor)
		: anchor
}

/** The surface a unit audits, as its title; one that did not decode shows its coverage id. */
export const unitName = (unit: SecurityAuditUnit): string =>
	unit.surface !== null
		? plainName(unit.surface)
		: unit.subsystem !== null
			? unit.subsystem
			: unit.attackClass !== null
				? plainName(unit.attackClass)
				: unit.coverageId

/** `subsystem · attack class` under the title. */
export const unitContext = (unit: SecurityAuditUnit): string =>
	Arr.join(
		Arr.filter(
			[
				unit.surface === null ? null : unit.subsystem,
				unit.attackClass === null ? null : plainName(unit.attackClass),
			],
			(part): part is string => part !== null && part !== "",
		),
		" · ",
	)

const ROLE_NAME = new Map([
	["recon", "Recon agent"],
	["synthesis", "Planner"],
	["hunter", "Hunter"],
	["critic", "Coverage review"],
	["candidate-verifier", "Validator"],
	["record-verifier", "Second look"],
	["formatter", "Format fix"],
])

export const roleName = (role: string | null): string =>
	role === null ? "Agent" : (ROLE_NAME.get(role) ?? Str.replaceAll("-", " ")(role))

/** The engine's discard note, as a reason: `result broke its contract at: a, b`. */
const discardReason = (message: string | null): string => {
	if (message === null || message === "") return "its answer could not be used"
	if (message === "empty answer") return "its answer was empty"
	const at = /broke its contract at: (.+)$/u.exec(message)?.[1]
	return at === undefined ? message : `its answer did not match the format at ${at}`
}

/** The engine's coverage notes, by the code before any `: detail`. */
const NOTE_COPY = new Map([
	[LEFT_OUT_FOR_BUDGET, "Stopped hunting to keep enough money for checking what was found."],
	["critic_converged", "Stopped hunting: the last coverage reviews found nothing new to audit."],
	["critic_not_funded", "Skipped the last coverage review to keep money for checks."],
	["critic_unavailable", "A coverage review gave no usable answer, so the run went on without it."],
	["max_waves_reached", "Stopped hunting after the last wave."],
	["quick_profile_final_critic", "Left the rest for a deeper audit: a quick one hunts one wave."],
	["hunter_result_unusable", "Left out a unit whose hunters gave no usable answer, twice."],
])

/** Engine notes that carry a detail, each as a sentence built from what its pattern caught. */
const NOTE_PATTERNS: ReadonlyArray<readonly [RegExp, (caught: ReadonlyArray<string | undefined>) => string]> =
	[
		[/^\S+ not run: (.+)$/u, ([, why]) => `An agent was not started: ${why ?? ""}`],
		[/^(?:critic|seed) unit refused: (.+)$/u, ([, why]) => `A proposed unit was not added: ${why ?? ""}`],
		[/^(?:critic|seed) unit kept: (.+)$/u, ([, what]) => `A proposed unit was corrected: ${what ?? ""}`],
		[
			/^\S+ proposed (\d+) of (\d+) units the ledger refused$/u,
			([, refused, all]) => `${refused ?? ""} of ${all ?? ""} proposed units could not be added.`,
		],
		[
			/^unit \S+ reviewed only in part: (.+)$/u,
			([, why]) => `A unit was reviewed only in part: ${why ?? ""}`,
		],
		[/^\S+ promoted (.+)$/u, ([, path]) => `Kept a file as evidence: ${path ?? ""}`],
		[
			/^record (\S+) kept as needs_validation, its verifiers disagreed/u,
			([, record]) => `Two checks of ${record ?? ""} disagreed, so it stays a lead to validate.`,
		],
		[
			/^record (\S+) kept as \S+ without its final re-check/u,
			([, record]) => `${record ?? ""} was checked once, without a second look.`,
		],
		[
			/^(\d+) records withheld from findings\.json/u,
			([, count]) => `Records left out of the report for not matching its format: ${count ?? ""}.`,
		],
	]

/** `wave-2` with `12 hunters over 12 units` reads as `Wave 2: 12 hunters over 12 units`. */
const phaseSentence = (phase: string, detail: string | null): string => {
	const kind = phaseKindOf(phase)
	const name = (() => {
		switch (kind._tag) {
			case "Recon":
				return phase === "ledger-seeded" ? "Units mapped" : "Mapping the code"
			case "Hunt":
				return `Wave ${kind.wave}`
			case "WaveCheck":
				return `Checking wave ${kind.wave}`
			case "LastCheck":
				return "Checking claims"
			case "Recheck":
				return "Second look at each finding"
			case "Finished":
				return "Finished"
			case "Unknown":
				return `Phase ${phase}`
		}
	})()
	// The engine's summary of the prior run is written for its agents.
	if (phase === "reconnaissance")
		return detail !== null && Str.startsWith("Prior run")(detail)
			? `${name}, starting from an earlier audit`
			: name
	return detail === null || detail === "" ? name : `${name}: ${detail}`
}

const noteSentence = (message: string): string => {
	const incomplete = /^incomplete: (.+)$/u.exec(message)?.[1]
	if (incomplete !== undefined) return `Stopping early: ${stopSummaryOf(incomplete)}.`
	const known = NOTE_COPY.get(Str.split(":")(message)[0])
	if (known !== undefined) return known
	return Option.getOrElse(
		Arr.findFirst(NOTE_PATTERNS, ([pattern, sentence]) =>
			Option.map(Option.fromNullOr(pattern.exec(message)), sentence),
		),
		() => message,
	)
}

export type EventFilter = "all" | "problems" | "leads"

export type EventLine = Readonly<{
	sentence: string
	/** The agent or phase id, for the muted line under the sentence. */
	meta: string | null
	isProblem: boolean
	isLead: boolean
}>

const LEAD_ROLES: ReadonlyArray<string> = ["candidate-verifier", "record-verifier"]
const LEAD_PHASES: ReadonlyArray<string> = ["WaveCheck", "LastCheck", "Recheck"]

/** One event as a sentence a person can scan, and which filters it belongs to. */
export const eventLineOf = (event: SecurityAuditEvent): EventLine => {
	if (event.kind === "Agent") {
		const who = roleName(event.role)
		const sentence =
			event.outcome === "failed"
				? `${who} failed: ${event.message ?? "no answer"}`
				: event.outcome === "discarded"
					? `${who} answer discarded: ${discardReason(event.message)}`
					: event.message === null || event.message === ""
						? `${who} finished`
						: `${who} finished: ${event.message}`
		return {
			sentence,
			meta: event.agentId,
			isProblem: event.outcome === "failed" || event.outcome === "discarded",
			isLead: event.role !== null && LEAD_ROLES.includes(event.role),
		}
	}
	if (event.kind === "Note") {
		const message = event.message ?? event.detail ?? ""
		return {
			sentence: noteSentence(message),
			meta: null,
			isProblem: /^incomplete: | not run: | unit refused: /u.test(message),
			isLead: /candidate|lead/iu.test(message),
		}
	}
	return {
		sentence:
			event.message ??
			(event.phase === null ? (event.detail ?? "") : phaseSentence(event.phase, event.detail)),
		meta: event.message === null ? null : event.detail,
		isProblem: false,
		isLead: event.phase !== null && LEAD_PHASES.includes(phaseKindOf(event.phase)._tag),
	}
}

export const matchesEventFilter = (line: EventLine, filter: EventFilter): boolean =>
	filter === "all" || (filter === "problems" ? line.isProblem : line.isLead)
