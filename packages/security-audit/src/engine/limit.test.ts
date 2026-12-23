import { Array as Arr, Number as Num, Record as Rec, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { ledgerErrors } from "../validators"
import {
	baseInput,
	confirmed,
	EXPORT,
	emptyCritic,
	FINGERPRINT,
	hunterAnswer,
	idOf,
	json,
	KEYS,
	keysCandidate,
	rejectedRecord,
	runScripted,
	SEARCH,
	seed,
} from "./__fixtures__/harness"
import { type AgentInvocation, AuditFundsHeldError, type AuditRole } from "./ports"

/** What each role costs here, in the proportions measured on real runs. */
const COST: Rec.ReadonlyRecord<AuditRole, number> = {
	recon: 0.25,
	synthesis: 0.3,
	hunter: 0.13,
	critic: 0.2,
	"candidate-verifier": 0.45,
	"record-verifier": 0.3,
	formatter: 0.03,
}

/** A host with `limit` dollars that refuses an agent whose price would eat into the run's `keep`. */
const purse = <A>(limit: number, answer: (i: AgentInvocation) => A) => {
	const spent = { usd: 0 }
	const run = (i: AgentInvocation) => {
		const kept = Num.sumAll(
			Arr.map(Rec.toEntries(COST), ([role, usd]) => Num.multiply(usd, i.keep?.[role] ?? 0)),
		)
		if (spent.usd + COST[i.role] + kept > limit)
			return new AuditFundsHeldError({ message: "held", agentId: i.agentId })
		spent.usd += COST[i.role]
		return answer(i)
	}
	return { run, spent }
}

const UNITS = Arr.makeBy(120, (index) =>
	seed(`route-${100 + index}`, "Injection", { priority: 1 + (index % 5) }),
)
const claimOf = (id: string) => `claim/${Str.replace(/^.*route-(\d+).*$/u, "$1")(id)}`
/** Every third unit raises its own claim, as often as hunters did on the measured runs. */
const raises = (id: string) => Number(Str.slice(6)(claimOf(id))) % 3 === 0

const busy = (i: AgentInvocation): string => {
	switch (i.role) {
		case "recon":
			return `facts from ${i.agentId}`
		case "synthesis":
			return json({ architecture_md: "An API.", units: UNITS })
		case "hunter": {
			const answer = hunterAnswer(i, Arr.map(UNITS, idOf))
			const claims = Arr.filter(
				Arr.map(answer.units, (u) => u.coverage_id),
				raises,
			)
			return json({
				...answer,
				units: Arr.map(answer.units, (u) =>
					raises(u.coverage_id)
						? { ...u, disposition: "candidate", candidate_fingerprints: [claimOf(u.coverage_id)] }
						: u,
				),
				candidates: Arr.map(claims, (id) => ({ ...keysCandidate, fingerprint: claimOf(id) })),
			})
		}
		case "critic":
			return json(emptyCritic)
		case "candidate-verifier": {
			const fingerprint = /claim\/\d+/u.exec(i.prompt)?.[0] ?? "missing"
			return json({ decision: "confirmed", record: confirmed({ fingerprint }) })
		}
		case "record-verifier":
			return json({ decision: "verified", fingerprint: /claim\/\d+/u.exec(i.prompt)?.[0] })
		case "formatter":
			return ""
	}
}

describe("runAudit under a spend limit", () => {
	// 120 units would take about $50; every limit below ends the hunt early.
	it.each([5, 8, 15, 30])("finishes inside $%d with every claim it raised checked", async (limit) => {
		const { run, spent } = purse(limit, busy)
		const { result, recorded } = await runScripted(baseInput({ concurrency: 4 }), run)
		expect([result.status, result.incompleteReasons]).toEqual(["complete", []])
		expect(spent.usd).toBeLessThanOrEqual(limit)
		// The money went to the work: most of it, not left over out of caution.
		expect(spent.usd).toBeGreaterThan(limit * 0.6)
		const raised = new Set(Arr.flatMap(result.ledger, (u) => u.result_fingerprints))
		expect(raised.size).toBeGreaterThan(0)
		expect(new Set(Arr.map(result.findings, (f) => f.fingerprint))).toEqual(raised)
		// What the limit cut is disclosed, and the hunt did stop early.
		expect(result.gaps).toContain("budget_cannot_reserve_critics_and_validation")
		expect(Arr.some(result.ledger, (u) => u.status === "deferred")).toBe(true)
		expect(Arr.some(result.ledger, (u) => u.status === "planned" || u.status === "in_progress")).toBe(
			false,
		)
		expect(ledgerErrors(recorded.ledger)).toEqual([])
		expect(recorded.reports?.report).toContain("Not covered by this run")
	})

	it("ends before hunting, with its reason, when the limit cannot fund reconnaissance", async () => {
		const { run } = purse(0.1, busy)
		const { result, recorded } = await runScripted(baseInput(), run)
		expect(recorded.invocations).toEqual([])
		expect(result.incompleteReasons).toEqual(["budget_cannot_fund_reconnaissance_and_reserves"])
	})

	it("saves the ledger while a wave runs, so its progress shows and is not lost", async () => {
		const { recorded } = await runScripted(baseInput({ concurrency: 4 }), purse(15, busy).run)
		const during = Arr.filter(recorded.ledgerSaves, (saved) => (saved["in_progress"] ?? 0) > 0)
		const settled = Arr.map(during, (saved) => Num.sum(saved["covered"] ?? 0, saved["candidate"] ?? 0))
		// It climbs from nothing settled, in no more than a dozen saves for the whole wave.
		expect(settled[0]).toBe(0)
		expect(settled).toEqual(Arr.sort(settled, Num.Order))
		expect(Arr.dedupe(settled).length).toBeGreaterThan(3)
		expect(during.length).toBeLessThanOrEqual(12)
	})

	it("saves what it checked before the next wave, so a run that dies later keeps it", async () => {
		const { recorded } = await runScripted(baseInput(), (i) =>
			i.agentId === "critic-w1-post"
				? json({ ...emptyCritic, missing_units: [{ ...EXPORT, reason: "unmapped" }] })
				: small(i),
		)
		expect(recorded.saves.slice(0, 2)).toEqual([
			{ findings: [FINGERPRINT], after: "verify-w1-1" },
			{ findings: [FINGERPRINT], after: "critic-w2-final" },
		])
	})
})

/** Two units, one of which raises the keys claim. */
const small = (i: AgentInvocation): string => {
	switch (i.role) {
		case "synthesis":
			return json({ architecture_md: "An API.", units: [KEYS, SEARCH] })
		case "hunter":
			return json(hunterAnswer(i, Arr.map([KEYS, SEARCH, EXPORT], idOf)))
		case "candidate-verifier":
			return json({ decision: "confirmed", record: confirmed() })
		case "record-verifier":
			return json({ decision: "verified", fingerprint: FINGERPRINT })
		default:
			return busy(i)
	}
}

const ids = (invocations: ReadonlyArray<AgentInvocation>) => Arr.map(invocations, (i) => i.agentId)

/** `answer`, with the agents `isHeld` picks refused their money. */
const holding =
	(isHeld: (i: AgentInvocation) => boolean, answer: (i: AgentInvocation) => string = small) =>
	(i: AgentInvocation) =>
		isHeld(i) ? new AuditFundsHeldError({ message: "held", agentId: i.agentId }) : answer(i)

describe("runAudit, what a run may call clean", () => {
	it("discloses a coverage review it could not pay for, with nothing left to hunt", async () => {
		const { result } = await runScripted(
			baseInput(),
			holding((i) => i.role === "critic"),
		)
		expect([result.status, result.gaps]).toEqual([
			"complete",
			["critic_not_funded: post-wave critic after wave 1"],
		])
		expect(Arr.map(result.findings, (f) => f.fingerprint)).toEqual([FINGERPRINT])
	})

	it("does not read an error object as a review that found nothing", async () => {
		const { result } = await runScripted(baseInput(), (i) =>
			i.role === "critic" ? json({ error: "I could not review the ledger" }) : small(i),
		)
		expect(Arr.map(result.gaps, (gap) => Str.split(":")(gap)[0])).toEqual([
			"critic_unavailable",
			"critic_unavailable",
		])
	})

	it("discloses a unit no hunter could answer for", async () => {
		const { result } = await runScripted(baseInput(), (i) =>
			i.role === "hunter" &&
			Str.includes(idOf(SEARCH))(i.prompt) &&
			!Str.includes(FINGERPRINT)(i.prompt)
				? "I could not finish."
				: i.role === "formatter"
					? "Neither could I."
					: small(i),
		)
		expect(Arr.some(result.ledger, (u) => u.unresolved.includes("hunter_result_unusable"))).toBe(true)
		expect(result.gaps).toContain("hunter_result_unusable")
	})

	it("checks a claim its hunter forgot to name on a unit", async () => {
		const { result } = await runScripted(baseInput(), (i) => {
			if (i.role !== "hunter") return small(i)
			const answer = hunterAnswer(i, Arr.map([KEYS, SEARCH], idOf))
			return json({
				...answer,
				units: Arr.map(answer.units, ({ candidate_fingerprints: _named, ...unit }) => ({
					...unit,
					disposition: "covered",
				})),
			})
		})
		expect(Arr.map(result.findings, (f) => [f.fingerprint, f.verdict])).toEqual([
			[FINGERPRINT, "confirmed"],
		])
	})

	it("discloses what blocked a unit that takes such a claim", async () => {
		const { result } = await runScripted(baseInput(), (i) => {
			if (i.role !== "hunter") return small(i)
			const answer = hunterAnswer(i, Arr.map([KEYS, SEARCH], idOf))
			return json({
				...answer,
				units: Arr.map(answer.units, ({ candidate_fingerprints: _named, ...unit }) => ({
					...unit,
					disposition: "blocked",
					unresolved: ["the key service source is missing"],
				})),
			})
		})
		expect(Arr.map(result.findings, (f) => f.verdict)).toEqual(["confirmed"])
		expect(
			Arr.some(result.gaps, Str.includes("reviewed only in part: the key service source is missing")),
		).toBe(true)
	})
})

describe("runAudit, a record its verifiers contradict", () => {
	const rejecting = (i: AgentInvocation) =>
		i.agentId === "record-1-0"
			? json({ decision: "replace", reason: "scoped upstream", record: rejectedRecord })
			: small(i)

	it("keeps it as an open lead, never as confirmed, when no third verifier can settle it", async () => {
		const { result } = await runScripted(
			baseInput(),
			holding((i) => i.agentId === "record-1-1", rejecting),
		)
		const [finding] = result.findings
		expect([result.status, finding?.verdict]).toEqual(["complete", "needs_validation"])
		expect(finding?.verdict === "needs_validation" ? finding.blockers[0] : "").toContain(
			"the route's middleware scopes the key",
		)
		expect(result.estimates.get(FINGERPRINT)?.overall_severity).toBe("high")
		expect(Arr.some(result.gaps, Str.includes("its verifiers disagreed"))).toBe(true)
		expect(ledgerErrors(result.ledger)).toEqual([])
	})

	it("keeps it as an open lead when its verifiers never stop disagreeing", async () => {
		const { result } = await runScripted(baseInput(), (i) =>
			i.role !== "record-verifier"
				? small(i)
				: json({
						decision: "replace",
						reason: "the other verdict",
						record: /-[13]$/u.test(i.agentId) ? confirmed() : rejectedRecord,
					}),
		)
		expect(Arr.map(result.findings, (f) => f.verdict)).toEqual(["needs_validation"])
	})

	it("rejects it once a third verifier agrees", async () => {
		const { result } = await runScripted(baseInput(), rejecting)
		expect(Arr.map(result.findings, (f) => f.verdict)).toEqual(["rejected"])
	})
})

describe("runAudit, rescued answers", () => {
	it("re-encodes a broken answer with one cheap agent instead of reading the repository again", async () => {
		const whole = { text: "" }
		const { result, recorded } = await runScripted(baseInput(), (i) => {
			if (i.agentId === "hunter-w1-1") {
				whole.text = small(i)
				return Str.slice(0, -40)(whole.text)
			}
			return i.role === "formatter" ? whole.text : small(i)
		})
		const fix = Arr.filter(recorded.invocations, (i) => i.role === "formatter")
		expect(ids(fix)).toEqual(["hunter-w1-1-fix"])
		// It sees the answer and the contract, not the assignment.
		expect(fix[0]?.prompt).toContain(Str.slice(0, 200)(whole.text))
		expect(fix[0]?.prompt).not.toContain("An API.")
		expect(Arr.filter(ids(recorded.invocations), Str.startsWith("hunter-w2"))).toEqual([])
		expect([result.status, Arr.map(result.findings, (f) => f.fingerprint)]).toEqual([
			"complete",
			[FINGERPRINT],
		])
	})
})

describe("runAudit, critic convergence", () => {
	it("stops after two critics that only narrow covered units", async () => {
		// Each critic splits the search route again: the same class and boundary under a new surface.
		const narrower = (wave: string) => ({
			...SEARCH,
			canonical_refs: { ...SEARCH.canonical_refs, surface: `src/routes/search.ts#variant ${wave}` },
			surface: `POST /search variant ${wave}`,
			reason: "one more variant",
		})
		const { result, recorded } = await runScripted(baseInput(), (i) => {
			if (i.role === "critic") return json({ ...emptyCritic, missing_units: [narrower(i.agentId)] })
			if (i.role !== "hunter") return small(i)
			const found = Arr.dedupe(
				Arr.map([...Str.matchAll(/"coverage_id":"([^"]+)"/gu)(i.prompt)], (m) => m[1] ?? ""),
			)
			return json(hunterAnswer(i, found))
		})
		expect(Arr.filter(ids(recorded.invocations), Str.startsWith("critic-"))).toEqual([
			"critic-w1-post",
			"critic-w2-post",
		])
		expect(result.status).toBe("complete")
		expect(Arr.some(result.ledger, (u) => u.unresolved.includes("critic_converged"))).toBe(true)
		expect(result.gaps).toEqual([])
	})
})
