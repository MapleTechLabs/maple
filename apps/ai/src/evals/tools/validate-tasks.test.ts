import { expect, it } from "vitest"
import { CONFIG_TASKS } from "../config/tasks"
import { call, calls, never, type Check } from "../targets"
import { TOOL_TASKS, type ToolTask } from "./tasks"
import { validateTasks } from "./validate-tasks"

it("keeps tool and configuration evals aligned with the chat catalog without model credentials", () => {
	expect(() => validateTasks([...TOOL_TASKS, ...CONFIG_TASKS])).not.toThrow()
})

it("rejects duplicate IDs, stale tool names, unknown parameters and invalid enum targets", () => {
	const task = (check: Check): ToolTask => ({
		id: "rank",
		tier: "regression",
		tags: [],
		input: "Rank operations by count",
		expect: [check],
	})
	const tool = "get_service_top_operations"
	const valid = task(calls(call(tool, { metric: "count" })))
	expect(() => validateTasks([valid, valid])).toThrow("Duplicate eval task rank")
	expect(() => validateTasks([task(never("missing_tool"))])).toThrow("unknown tool missing_tool")
	expect(() => validateTasks([task(calls(call(tool, { stale: true })))])).toThrow("has no parameter stale")
	expect(() =>
		validateTasks([task(calls(call(tool, { metric: { oneOf: ["count", "invalid"] } })))]),
	).toThrow("metric has no value invalid")
})
