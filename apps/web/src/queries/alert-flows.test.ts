import { toLoadFailure } from "@maple/views/data/load-failure"
import { AsyncResult } from "effect/reactivity"
import { Option } from "effect"
import { expect, test } from "vitest"
import { RUN } from "../pages/alerts/model/flows/test-fixtures"
import { flowRunRefetchInterval } from "./alert-flows"

const failure = toLoadFailure(new Error("down"))

test("an active run keeps refreshing through a failed read, and stops once it ends", () => {
	const active = AsyncResult.success({ ...RUN, status: "running" as const })
	expect(flowRunRefetchInterval(active)).toBe("15 seconds")
	expect(flowRunRefetchInterval(AsyncResult.fail(failure, { previousSuccess: Option.some(active) }))).toBe(
		"15 seconds",
	)
	expect(
		flowRunRefetchInterval(AsyncResult.success({ ...RUN, status: "completed" as const })),
	).toBeUndefined()
	expect(flowRunRefetchInterval(AsyncResult.fail(failure))).toBeUndefined()
})
