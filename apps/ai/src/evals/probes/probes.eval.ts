import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { Array as Arr, DateTime, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { evalModel, hasEvalCredentials } from "../model"
import { runSettings, selectTasks } from "../runner"
import { chdbAvailable } from "../product/chdb-warehouse"
import { incidents, withCheckout } from "./checkout"
import { solve } from "./solve"
import { score, summarize, type Score } from "./score"

describe.skipIf(!hasEvalCredentials() || !chdbAvailable())("paired checkout investigations", () => {
	it("compares the same trace with and without access to probes", async () => {
		const settings = runSettings()
		const tasks = selectTasks(
			Arr.map(incidents, (id) => ({ id, tier: "capability" as const, tags: ["probes"] })),
			settings,
		)
		expect(tasks.length, "No checkout incidents selected").toBeGreaterThan(0)
		const dir = fileURLToPath(
			new URL(
				`../../../.evals/runs/${DateTime.nowUnsafe().epochMilliseconds}-probes/`,
				import.meta.url,
			),
		)
		mkdirSync(dir, { recursive: true })
		const json = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
		process.stdout.write(`Probe trials in ${dir}\n`)
		const model = evalModel().model.name
		const scores: Score[] = []
		for (const { id } of tasks) {
			for (const pair of Arr.range(1, settings.k)) {
				await withCheckout(id, async (world) => {
					// The enabled run may add evidence, so it must always go second.
					for (const enabled of [false, true]) {
						const trial = await solve(world, enabled)
						const row = score(id, trial)
						scores.push(row)
						appendFileSync(
							join(dir, "trials.jsonl"),
							`${json({ model, pair, prompt: world.prompt, row, trial })}\n`,
						)
						process.stdout.write(`${json(row)}\n`)
						expect(row.error, "Model invocation failed").toBeNull()
					}
				})
			}
		}
		const summary = summarize(scores)
		writeFileSync(
			join(dir, "summary.json"),
			Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))({
				model,
				summary,
				scores,
			}),
		)
		console.table(summary)
	}, 1_800_000)
})
