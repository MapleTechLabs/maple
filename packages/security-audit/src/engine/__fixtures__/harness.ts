/**
 * Scripted agents and an in-memory store for engine tests. Each scenario answers by role and by the
 * coverage ids a hunter prompt carries, the way a real agent sees only its own prompt.
 */
import { Effect, Layer, Schema, Array as Arr, Number as Num, String as Str } from "effect"
import type { Candidate, HunterResult, SeedUnit } from "../../results"
import type { CoverageUnit, EstimatedSeverity, Finding, Severity } from "../../schema"
import { coverageId } from "../../validators"
import {
	type AgentAnswer,
	type AgentInvocation,
	AuditAgentError,
	AuditAgents,
	AuditFundsHeldError,
	type AuditEvent,
	type AuditReports,
	AuditStore,
} from "../ports"
import { runAudit } from "../run"
import type { AuditRunInput } from "../state"

export const seed = (name: string, attackClass: string, overrides: Partial<SeedUnit> = {}): SeedUnit => ({
	canonical_refs: {
		surface: `src/routes/${name}.ts#POST /${name}`,
		boundary: `src/services/${name}.ts#authorize`,
		subsystem: "src/services",
		attack_class: `ATTACK-CLASSES.md#${attackClass}`,
	},
	surface: `POST /${name}`,
	boundary: `${name} authorization`,
	subsystem: "services",
	attack_class: attackClass,
	starting_paths: [`src/routes/${name}.ts`],
	ordinary_attack_class_block: `ATTACK-CLASSES.md#${attackClass}`,
	selected_companion_blocks: [],
	excluded_blocks: [],
	...overrides,
})

export const idOf = (unit: SeedUnit) => coverageId(unit.canonical_refs)

export const KEYS = seed("keys", "Access control", { priority: 1 })
export const SEARCH = seed("search", "Injection", { priority: 2 })
export const EXPORT = seed("export", "Feature abuse and data leakage")
export const FINGERPRINT = "keys/roll-missing-org-scope"

const trace = [
	{
		kind: "entrypoint",
		file: "src/routes/keys.ts",
		line: 12,
		scope: "POST /keys",
		description: "takes a key id",
	},
	{
		kind: "sink",
		file: "src/services/keys.ts",
		line: 40,
		scope: "rollKey",
		description: "rolls without org check",
	},
] as const

export const confirmed = (overrides: Partial<Extract<Finding, { verdict: "confirmed" }>> = {}): Finding => ({
	verdict: "confirmed",
	fingerprint: FINGERPRINT,
	title: "Any org member can roll another org's API key",
	description: "rollKey looks the key up by id alone.",
	root_cause: "rollKey omits the org_id predicate.",
	intended_behavior: "A key is only rolled within the caller's org.",
	trace: [...trace],
	evidence: [{ file: "src/services/keys.ts", line: 40, description: "lookup by id only" }],
	conditions: [{ kind: "authentication_level", description: "any org member" }],
	execution: {
		attacker_perspective: "member of org A",
		payloads: ["POST /keys/<org B key>/roll"],
		instructions: ["call the route as org A with an org B key id"],
		observed_result: "the source trace reaches rollKey with no org predicate",
	},
	remediation: { strategy: "filter by the caller's org_id in rollKey" },
	severity: {
		likelihood: { score: "medium", reason: "needs a key id" },
		impact: { score: "high", reason: "cross-tenant write" },
		overall_severity: "high",
	},
	confidence: { score: "medium", reason: "source trace complete" },
	...overrides,
})

/** The same claim with a lower demonstrated impact: a material change. */
export const lowered = (): Finding =>
	confirmed({
		severity: {
			likelihood: { score: "medium", reason: "needs a key id" },
			impact: { score: "medium", reason: "limited to key rotation" },
			overall_severity: "medium",
		},
	})

export const rejectedRecord: Finding = {
	verdict: "rejected",
	fingerprint: FINGERPRINT,
	title: "Any org member can roll another org's API key",
	description: "rollKey looks the key up by id alone.",
	claimed_root_cause: "rollKey omits the org_id predicate.",
	trace: [...trace],
	evidence: [{ file: "src/services/keys.ts", line: 40, description: "lookup by id only" }],
	reason: "the route's middleware scopes the key to the caller's org",
}

const { verdict: _verdict, ...candidateFields } = confirmed() as Extract<Finding, { verdict: "confirmed" }>
export const keysCandidate = { proposed_verdict: "confirmed" as const, ...candidateFields }

/** An estimated severity whose impact and overall score are `overall`. */
export const estimate = (overall: Severity): EstimatedSeverity => ({
	likelihood: { score: "medium", reason: "any org member reaches the route" },
	impact: { score: overall, reason: "another org's key would roll" },
	overall_severity: overall,
})

/** The keys claim as a lead: whether the gateway scopes keys is deployment configuration. */
export const leadRecord: Extract<Finding, { verdict: "needs_validation" }> = {
	verdict: "needs_validation",
	fingerprint: FINGERPRINT,
	title: "Key roll may cross orgs",
	description: "rollKey looks the key up by id alone.",
	claimed_root_cause: "rollKey omits the org_id predicate.",
	trace: [...trace],
	evidence: [{ file: "src/services/keys.ts", line: 40, description: "lookup by id only" }],
	blockers: ["whether the gateway injects an org filter is deployment configuration"],
	validation_plan: { deployment: "owner confirms the gateway's key routes carry no org filter" },
}

const { verdict: _leadVerdict, ...leadFields } = leadRecord
export const keysLead: Extract<Candidate, { proposed_verdict: "needs_validation" }> = {
	proposed_verdict: "needs_validation" as const,
	...leadFields,
	estimated_severity: estimate("high"),
}

/** A hunter's answer covering every unit it owns, with `candidate` (by default confirmed) on the keys unit. */
export const hunterAnswer = (
	invocation: AgentInvocation,
	ids: ReadonlyArray<string>,
	candidate: Candidate = keysCandidate,
): HunterResult => {
	const owned = Arr.filter(ids, (id) => Str.includes(`"coverage_id":"${id}"`)(invocation.prompt))
	const keys = idOf(KEYS)
	return {
		units: Arr.map(owned, (id) => ({
			coverage_id: id,
			disposition: id === keys ? "candidate" : "covered",
			reviewed_paths: ["src/services/keys.ts"],
			checks: [
				{
					agent_id: invocation.agentId,
					reviewed_paths: ["src/services/keys.ts"],
					invariant: "org scope on the route",
					method: "source",
					result: id === keys ? "no org predicate" : "scoped",
					artifact: null,
				},
			],
			candidate_fingerprints: id === keys ? [FINGERPRINT] : [],
			unresolved: [],
		})),
		candidates: owned.includes(keys) ? [candidate] : [],
		hardening: [],
		uncovered: [],
	}
}

export const emptyCritic = { missing_units: [], reassign_ids: [], resolved_prior_leads: [], stop: true }

export const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

export interface Recorded {
	readonly invocations: Array<AgentInvocation>
	readonly events: Array<AuditEvent>
	ledger: ReadonlyArray<CoverageUnit>
	findings: ReadonlyArray<Finding>
	/** Each time the findings were saved: their fingerprints, and the last agent that ran before. */
	/** Units per status at each ledger save. */
	readonly ledgerSaves: Array<Readonly<Record<string, number>>>
	readonly saves: Array<{ readonly findings: ReadonlyArray<string>; readonly after: string | undefined }>
	estimates: ReadonlyMap<string, EstimatedSeverity>
	reports: AuditReports | undefined
}

export const baseInput = (overrides: Partial<AuditRunInput> = {}): AuditRunInput => ({
	runId: "run-1",
	repo: "acme/api",
	target: "the repository checkout at /work/acme",
	sourceRef: "abc123",
	profile: "deep",
	scopePaths: [],
	budget: null,
	execution: { _tag: "Unavailable", blocker: "no OS-enforced sandbox in tests" },
	toolGuidance: "Read files with read_file.",
	prior: null,
	changedSincePrior: () => false,
	concurrency: 1,
	...overrides,
})

/** An agent that failed outright (a transport error, a dead step), not one that answered badly. */
export const agentFailure = (invocation: AgentInvocation) =>
	new AuditAgentError({
		message: "upstream closed the stream",
		role: invocation.role,
		agentId: invocation.agentId,
	})

/**
 * Runs the engine against a scripted answer function and records what it did. A string is the
 * answer's text; an `AgentAnswer` adds its tool-call count; an `AuditAgentError` fails the agent.
 */
export const runScripted = (
	input: AuditRunInput,
	answer: (invocation: AgentInvocation) => string | AgentAnswer | AuditAgentError | AuditFundsHeldError,
) => {
	const recorded: Recorded = {
		invocations: [],
		events: [],
		ledger: [],
		findings: [],
		saves: [],
		ledgerSaves: [],
		estimates: new Map(),
		reports: undefined,
	}
	const agents = Layer.succeed(AuditAgents, {
		run: (invocation) =>
			Effect.suspend((): Effect.Effect<AgentAnswer, AuditAgentError | AuditFundsHeldError> => {
				const scripted = answer(invocation)
				// A held agent never ran.
				if (Schema.is(AuditFundsHeldError)(scripted)) return Effect.fail(scripted)
				recorded.invocations.push(invocation)
				return typeof scripted === "string"
					? Effect.succeed({ text: scripted })
					: Schema.is(AuditAgentError)(scripted)
						? Effect.fail(scripted)
						: Effect.succeed(scripted)
			}),
	})
	const store = Layer.succeed(AuditStore, {
		saveMetadata: () => Effect.void,
		saveArchitecture: () => Effect.void,
		saveLedger: (_, ledger) =>
			Effect.sync(() => {
				recorded.ledger = ledger
				recorded.ledgerSaves.push(
					Arr.reduce(ledger, {}, (counts: Readonly<Record<string, number>>, unit) => ({
						...counts,
						[unit.status]: Num.increment(counts[unit.status] ?? 0),
					})),
				)
			}),
		saveFindings: (_, findings, estimates) =>
			Effect.sync(() => {
				recorded.findings = findings
				recorded.saves.push({
					findings: Arr.map(findings, (f) => f.fingerprint),
					after: recorded.invocations.at(-1)?.agentId,
				})
				recorded.estimates = estimates
			}),
		saveReports: (_, reports) => Effect.sync(() => void (recorded.reports = reports)),
		recordEvent: (_, event) => Effect.sync(() => void recorded.events.push(event)),
	})
	return Effect.runPromise(runAudit(input).pipe(Effect.provide([agents, store]))).then((result) => ({
		result,
		recorded,
	}))
}
