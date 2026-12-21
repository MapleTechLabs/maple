/**
 * The run's shared state and the one way the engine calls an agent. The engine is the skill's
 * parent and the only writer: state lives in a `Ref`, every change goes through `mutate` under a
 * single permit, and the store sees each new snapshot before the next decision.
 */
import {
	Number as Num,
	Effect,
	Ref,
	type Schema,
	Semaphore,
	Array as Arr,
	String as Str,
	Option,
} from "effect"
import type { ExecutionProfile } from "../ecosystems"
import type { AgentContext, ExecutionPolicy } from "../prompts"
import type { Candidate, UncoveredSurface } from "../results"
import { decodeAgentJson } from "../results"
import type { CoverageUnit, EstimatedSeverity, Finding, Profile, Severity } from "../schema"
import type { LedgerUnit } from "./ledger"
import { AuditAgents, type AuditRole, AuditStore, type AuditEvent } from "./ports"

export interface PriorRun {
	readonly runId: string
	readonly sourceRef: string
	readonly ledger: ReadonlyArray<CoverageUnit>
	readonly findings: ReadonlyArray<Finding>
	/** The overall level each of its needs_validation leads was estimated at, by fingerprint. */
	readonly estimates?: ReadonlyMap<string, Severity>
}

export interface AuditRunInput {
	readonly runId: string
	readonly repo: string
	/** How agents are told to find the checkout, such as "the repository checkout at /workspace/x". */
	readonly target: string
	readonly sourceRef: string
	readonly profile: Profile
	/** Repository-relative roots; empty audits the whole repository. */
	readonly scopePaths: ReadonlyArray<string>
	/** Maximum agent invocations across all phases, or null for none. */
	readonly budget: number | null
	readonly execution: ExecutionPolicy
	/** The run-level label: which ecosystems and dependencies kept it from executing target code. */
	readonly executionProfile?: ExecutionProfile
	readonly toolGuidance: string
	/** The repository's directories, for hunters and critics to start from instead of guessing paths. */
	readonly repoTree?: string
	readonly prior: PriorRun | null
	/** Whether any of these paths changed between the prior run's source and this one. */
	readonly changedSincePrior: (paths: ReadonlyArray<string>) => boolean
	readonly focusedRecon?: ReadonlyArray<{
		readonly subsystem: string
		readonly paths: ReadonlyArray<string>
	}>
	readonly concurrency?: number
	readonly unitsPerHunter?: number
	readonly maxWaves?: number
}

export interface CandidateEntry {
	readonly candidate: Candidate
	readonly agentId: string
}

/** A prior record carried into this run's validation because its source did not change. */
export interface CarriedRecord {
	readonly record: Finding
	readonly coverageId: string
}

export interface EngineState {
	readonly ledger: ReadonlyArray<LedgerUnit>
	readonly architectureMd: string
	readonly spent: number
	readonly candidates: ReadonlyMap<string, ReadonlyArray<CandidateEntry>>
	readonly uncovered: ReadonlyArray<UncoveredSurface>
	readonly carried: ReadonlyArray<CarriedRecord>
	/** Prior rejected claims whose source did not change: they suppress only that exact claim. */
	readonly suppressed: ReadonlyMap<string, Finding>
	readonly findings: ReadonlyMap<string, Finding>
	/** Each needs_validation record's estimated severity, beside `findings` and keyed the same. */
	readonly estimates: ReadonlyMap<string, EstimatedSeverity>
	/** Coverage the run discloses as not done (deferred, partial, unfunded), in the order it arose. */
	readonly gaps: ReadonlyArray<string>
	/** The skill's incomplete-run reasons; any one makes `run_status` incomplete. */
	readonly incomplete: ReadonlyArray<string>
	readonly criticClean: boolean
	/** Every agent id this run spent, so none is ever reused. */
	readonly usedIds: ReadonlySet<string>
	/** What the parent promoted for each agent (`AgentAnswer.promoted`): the artifacts a `local` check may cite. */
	readonly promoted: ReadonlyMap<string, ReadonlySet<string>>
	/** Why the host stopped launching agents (the org's budget is spent); null while it launches. */
	readonly halted: string | null
	readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly costUsd: number }
}

export const initialState: EngineState = {
	ledger: [],
	architectureMd: "",
	spent: 0,
	candidates: new Map(),
	uncovered: [],
	carried: [],
	suppressed: new Map(),
	findings: new Map(),
	estimates: new Map(),
	gaps: [],
	incomplete: [],
	criticClean: false,
	usedIds: new Set(),
	promoted: new Map(),
	halted: null,
	usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
}

/** `estimates` with `fingerprint` set to `estimate`, or without it when there is none. */
export const withEstimate = (
	estimates: ReadonlyMap<string, EstimatedSeverity>,
	fingerprint: string,
	estimate: EstimatedSeverity | null,
): ReadonlyMap<string, EstimatedSeverity> => {
	const next = new Map(estimates)
	if (estimate === null) next.delete(fingerprint)
	else next.set(fingerprint, estimate)
	return next
}

/** A value-free note for a discarded result: at most 8 failing paths, never the values at them. */
export const discardSummary = (paths: ReadonlyArray<string>): string =>
	paths.length === 0
		? "result is not exactly one JSON object for its contract"
		: `result broke its contract at: ${Arr.join(paths.slice(0, 8), ", ")}${paths.length > 8 ? ` (+${Num.subtract(paths.length, 8)} more)` : ""}`

type Attempt<A> =
	| { readonly _tag: "Decoded"; readonly value: A }
	| { readonly _tag: "Discarded"; readonly issuePaths: ReadonlyArray<string> }
	| { readonly _tag: "None" }

const NO_RESULT: Attempt<never> = { _tag: "None" }
const discarded = (issuePaths: ReadonlyArray<string>): Attempt<never> => ({ _tag: "Discarded", issuePaths })
const decodedResult = <A>(value: A): Attempt<A> => ({ _tag: "Decoded", value })

/** A free-text answer. `Unread`: the agent answered without one tool call. */
export type TextAnswer =
	| { readonly _tag: "Answered"; readonly text: string }
	| { readonly _tag: "Unread" }
	| { readonly _tag: "None" }

const NO_TEXT: TextAnswer = { _tag: "None" }
const UNREAD: TextAnswer = { _tag: "Unread" }
const answered = (text: string): TextAnswer => ({ _tag: "Answered", text })

/** The assignment again for a fresh agent, after one answered it without reading the repository. */
export const rereadPrompt = (prompt: string): string =>
	`${prompt}\n\n## Read before you answer\n\nA previous agent answered this assignment without reading the repository, and its answer was discarded. Use your tools to read the repository first, then answer from what you read.`

/** The assignment again for a fresh agent, after one's result broke its contract at `issuePaths`. */
export const repairPrompt = (prompt: string, issuePaths: ReadonlyArray<string>): string =>
	`${prompt}\n\n## Your result must match its contract\n\nA previous answer to this assignment was discarded: ${discardSummary(issuePaths)}. Return exactly one JSON object that matches the contract above, with no surrounding prose.`

/**
 * A second look at a decoded result. `objection` is the repair note, or undefined when the result
 * stands; `affordable` gates the extra invocation; the repair is kept only when it scores no lower.
 */
export interface RepairReview<A> {
	readonly objection: (value: A) => string | undefined
	readonly affordable: Effect.Effect<boolean>
	readonly score: (value: A) => number
}

const repairTurn = <A, E, R>(
	agentId: string,
	reason: "contract" | "review",
	turn: Effect.Effect<A | undefined, E, R>,
) =>
	Effect.gen(function* () {
		const answer = yield* turn
		yield* Effect.annotateCurrentSpan("maple.security_audit.repair_used", answer !== undefined)
		return answer
	}).pipe(
		Effect.withSpan("SecurityAudit.repairTurn", {
			attributes: {
				"maple.security_audit.agent_id": agentId,
				"maple.security_audit.repair_reason": reason,
			},
		}),
	)

export const makeEngine = (input: AuditRunInput) =>
	Effect.gen(function* () {
		const agents = yield* AuditAgents
		const store = yield* AuditStore
		const state = yield* Ref.make(initialState)
		const permit = yield* Semaphore.make(1)

		const event = (e: AuditEvent) => store.recordEvent(input.runId, e)

		/** Applies `f` under the single parent permit. Persisting is `persist`, at phase boundaries. */
		const mutate = <A>(f: (s: EngineState) => readonly [A, EngineState]) =>
			permit.withPermits(1)(Ref.modify(state, f))

		/** Writes the current ledger: after seeding, after each wave and critic, and at the end. */
		const persist = permit.withPermits(1)(
			Effect.flatMap(Ref.get(state), (s) => store.saveLedger(input.runId, s.ledger)),
		)

		const remaining = Effect.map(Ref.get(state), (s) =>
			s.halted !== null
				? 0
				: input.budget === null
					? Number.POSITIVE_INFINITY
					: Num.subtract(input.budget, s.spent),
		)

		const context = (agentId: string): AgentContext => ({
			agentId,
			toolGuidance: input.toolGuidance,
			execution: input.execution,
		})

		/**
		 * Spends one invocation atomically, or refuses: past a strict budget, or for an id this run
		 * already used (an id is a durable step's name, so a repeat would replay another agent's answer).
		 */
		const reserve = (agentId: string) =>
			Ref.modify(state, (s): readonly ["ok" | "budget" | "duplicate" | "halted", EngineState] =>
				s.usedIds.has(agentId)
					? ["duplicate", s]
					: s.halted !== null
						? ["halted", s]
						: input.budget !== null && s.spent >= input.budget
							? ["budget", s]
							: [
									"ok",
									{
										...s,
										spent: Num.increment(s.spent),
										usedIds: new Set(s.usedIds).add(agentId),
									},
								],
			)

		const fail = (reason: string) =>
			Effect.andThen(
				Ref.update(state, (s) =>
					s.incomplete.includes(reason) ? s : { ...s, incomplete: [...s.incomplete, reason] },
				),
				event({ _tag: "Note", message: `incomplete: ${reason}` }),
			)

		/**
		 * The host refused the agent: it never ran, so its invocation is given back (its id stays
		 * used), and nothing launches after it.
		 */
		const halt = (reason: string) =>
			Effect.andThen(
				Ref.update(state, (s) => ({
					...s,
					spent: Num.decrement(s.spent),
					halted: s.halted ?? reason,
				})),
				fail(reason),
			)

		const refusal = {
			budget: "budget exhausted",
			duplicate: "duplicate agent id",
			halted: "the organization's invocation budget is spent",
		} as const

		/** One fresh agent's final text, or undefined when it was refused or failed (recorded either way). */
		const call = (role: AuditRole, agentId: string, prompt: string) =>
			Effect.gen(function* () {
				const reserved = yield* reserve(agentId)
				if (reserved !== "ok") {
					yield* event({ _tag: "Note", message: `${agentId} not run: ${refusal[reserved]}` })
					return undefined
				}
				const answer = yield* Effect.result(agents.run({ role, agentId, prompt }))
				if (
					answer._tag === "Failure" &&
					answer.failure._tag === "@maple/security-audit/BudgetExhaustedError"
				) {
					yield* event({ _tag: "Note", message: `${agentId} not run: ${answer.failure.message}` })
					yield* halt(answer.failure.reason)
					return undefined
				}
				if (answer._tag === "Failure") {
					yield* event({
						_tag: "Agent",
						role,
						agentId,
						outcome: "failed",
						message: answer.failure.message,
					})
					return undefined
				}
				const promoted = answer.success.promoted ?? []
				if (promoted.length > 0) {
					yield* Ref.update(state, (s) => ({
						...s,
						promoted: new Map(s.promoted).set(agentId, new Set(promoted)),
					}))
					yield* Effect.forEach(
						promoted,
						(path) => event({ _tag: "Note", message: `${agentId} promoted ${path}` }),
						{ discard: true },
					)
				}
				const usage = answer.success.usage
				if (usage !== undefined) {
					yield* Ref.update(state, (s) => ({
						...s,
						usage: {
							inputTokens: Num.sum(s.usage.inputTokens, usage.inputTokens),
							outputTokens: Num.sum(s.usage.outputTokens, usage.outputTokens),
							costUsd: Num.sum(s.usage.costUsd, usage.costUsd ?? 0),
						},
					}))
				}
				return answer.success
			})

		/** One fresh agent's result decoded against `schema`, or why there is none. Store errors propagate. */
		const attempt = <S extends Schema.Top>(role: AuditRole, agentId: string, prompt: string, schema: S) =>
			Effect.gen(function* () {
				const answer = yield* call(role, agentId, prompt)
				if (answer === undefined) return NO_RESULT
				const usage = Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(answer.usage), (usage) => ({ usage })),
				)
				const decoded = yield* Effect.result(decodeAgentJson(role, schema, answer.text))
				if (decoded._tag === "Failure") {
					yield* event({
						_tag: "Agent",
						role,
						agentId,
						outcome: "discarded",
						// Only where it broke the contract: the decoder's message can quote agent output.
						message: discardSummary(decoded.failure.issuePaths),
						...usage,
					})
					return discarded(decoded.failure.issuePaths)
				}
				yield* event({ _tag: "Agent", role, agentId, outcome: "ok", ...usage })
				return decodedResult<S["Type"]>(decoded.success)
			})

		/**
		 * One fresh agent whose result is decoded against `schema`. A failed call or a result that breaks
		 * its contract is recorded and answered with `undefined`, never repaired. Store errors propagate.
		 */
		const invoke = <S extends Schema.Top>(role: AuditRole, agentId: string, prompt: string, schema: S) =>
			Effect.map(attempt(role, agentId, prompt, schema), (result) =>
				result._tag === "Decoded" ? result.value : undefined,
			)

		/**
		 * `invoke` with one repair turn, given to a fresh `-r1` agent. A result that breaks its contract
		 * is told where it broke (the decoder's paths only, never its message, which can quote output).
		 */
		const invokeRepairing = <S extends Schema.Top>(
			role: AuditRole,
			agentId: string,
			prompt: string,
			schema: S,
			review?: RepairReview<S["Type"]>,
		) =>
			Effect.gen(function* () {
				const first = yield* attempt(role, agentId, prompt, schema)
				if (first._tag === "None") return undefined
				if (first._tag === "Discarded")
					return yield* repairTurn(
						agentId,
						"contract",
						invoke(role, `${agentId}-r1`, repairPrompt(prompt, first.issuePaths), schema),
					)
				const objection = review?.objection(first.value)
				if (review === undefined || objection === undefined || !(yield* review.affordable))
					return first.value
				const repaired = yield* repairTurn(
					agentId,
					"review",
					invoke(role, `${agentId}-r1`, `${prompt}\n\n${objection}`, schema),
				)
				// A repair that keeps less than the first answer did is worse, not a fix.
				return repaired !== undefined && review.score(repaired) >= review.score(first.value)
					? repaired
					: first.value
			})

		/**
		 * Free text, for reconnaissance facts. An answer from an agent that made no tool call is
		 * `Unread`: it describes what the agent meant to do, not the repository.
		 */
		const invokeText = (role: AuditRole, agentId: string, prompt: string) =>
			Effect.gen(function* () {
				const answer = yield* call(role, agentId, prompt)
				if (answer === undefined) return NO_TEXT
				const unread = answer.toolCalls === 0
				const usage = Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(answer.usage), (usage) => ({ usage })),
				)
				if (Str.trim(answer.text) === "" || unread) {
					yield* event({
						_tag: "Agent",
						role,
						agentId,
						outcome: "discarded",
						message: unread ? "answered without a single tool call" : "empty answer",
						...usage,
					})
					return unread ? UNREAD : NO_TEXT
				}
				yield* event({ _tag: "Agent", role, agentId, outcome: "ok", ...usage })
				return answered(answer.text)
			})

		const gap = (reason: string) =>
			Effect.andThen(
				Ref.update(state, (s) => (s.gaps.includes(reason) ? s : { ...s, gaps: [...s.gaps, reason] })),
				event({ _tag: "Note", message: reason }),
			)

		return {
			input,
			state,
			store,
			event,
			mutate,
			persist,
			remaining,
			context,
			invoke,
			invokeRepairing,
			invokeText,
			gap,
			fail,
		} as const
	})

export type Engine = Effect.Success<ReturnType<typeof makeEngine>>
