import { made } from "./cycle-caller.ts"
import { Effect } from "effect"

// Hoisted, so cycle-caller.ts can call it while this module is still loading.
export function make() {
	return Effect.fn("Cycle.make")((plan: string) => Effect.succeed(plan))
}

if ((await Effect.runPromise(made("pro"))) !== "pro") throw new Error("Wrong result")
