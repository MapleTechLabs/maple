import { Cause } from "effect"
import { AsyncResult } from "effect/reactivity"
import { expect, it } from "vitest"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { failureOf } from "./result"

it("a failed read that died keeps the message of what it died with", () => {
	const staleChunk = new TypeError("Failed to fetch dynamically imported module: /assets/page.js")
	const failure = failureOf(AsyncResult.failure(Cause.die(staleChunk)))
	expect(failure).toEqual(toLoadFailure(staleChunk))
	expect(failure?.title).not.toBe(toLoadFailure(new Error("anything else")).title)
})
