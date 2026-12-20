import { describe, expect, it } from "vitest"
import { hasEvalCredentials } from "../../evals/model"
import { Number as Num, Array as Arr } from "effect"

/**
 * The eval harness: a case table, a task that runs the model, and scorers averaged against a
 * threshold. Plain vitest, so evals carry no LLM SDK of their own and run the model through the
 * same Effect AI stack the agents use.
 */

interface EvalCase {
	readonly input: string
	readonly name?: string
}

interface TaskResult {
	readonly output: string
}

interface Score {
	readonly score: number
	readonly rationale: string
}

export interface Scorer<Case extends EvalCase = EvalCase> {
	readonly name: string
	readonly score: (run: Case & TaskResult) => Score
}

interface EvalOptions<Case extends EvalCase> {
	readonly data: ReadonlyArray<Case>
	readonly task: (input: string) => Promise<TaskResult>
	readonly scorers: ReadonlyArray<Scorer<Case>>
	/** The mean score a case must reach. */
	readonly threshold: number
}

const EVAL_TIMEOUT_MS = 60_000

/** One test per case; skips rather than fails without an OpenRouter key, so `bun run eval` stays green. */
export const describeEval = <Case extends EvalCase>(name: string, options: EvalOptions<Case>): void => {
	if (!hasEvalCredentials()) {
		describe.skip(`[eval] ${name}`, () => {
			it("skipped: set OPENROUTER_API_KEY to run evals", () => {})
		})
		return
	}
	describe(name, () => {
		Arr.forEach(options.data, (evalCase) => {
			it(evalCase.name ?? evalCase.input, { timeout: EVAL_TIMEOUT_MS }, async () => {
				const result = await options.task(evalCase.input)
				const scores = Arr.map(options.scorers, (scorer) => ({
					name: scorer.name,
					...scorer.score({ ...evalCase, ...result }),
				}))
				const mean = Num.divideUnsafe(
					Arr.reduce(scores, 0, (sum, entry) => Num.sum(sum, entry.score)),
					scores.length,
				)
				const report = Arr.join(
					Arr.map(scores, (entry) => `${entry.name} ${entry.score.toFixed(2)}: ${entry.rationale}`),
					"\n",
				)
				console.info(`[eval] ${mean.toFixed(2)} ${evalCase.name ?? evalCase.input}\n${report}`)
				expect(mean, `${report}\n\nOutput: ${result.output}`).toBeGreaterThanOrEqual(
					options.threshold,
				)
			})
		})
	})
}
