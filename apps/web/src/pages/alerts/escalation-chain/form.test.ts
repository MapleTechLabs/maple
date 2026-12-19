import { Array as Arr } from "effect"

import { describe, expect, it } from "vitest"

import { chainOf } from "../model/shared/escalation-test-fixtures"

import { duplicateStep, type Form, formFromChain, moveStep, removeStep } from "./form"

const keys = (form: Form) => Arr.map(form.steps, (step) => step.key)

const loaded = (): Form =>
	formFromChain(
		chainOf({
			n: 1,
			name: "Checkout on-call",
			steps: [
				{ destinations: [1], wait: 10 },
				{ destinations: [2], wait: 15 },
			],
			repeat: 1,
		}),
	)

describe("escalation chain form", () => {
	it("moves, duplicates and removes steps, keeping at least one", () => {
		const form = loaded()
		expect(keys(moveStep(form, "s1", "up"))).toEqual(["s1", "s0"])
		expect(keys(moveStep(form, "s0", "up"))).toEqual(["s0", "s1"])
		const copied = duplicateStep(form, "s0")
		expect(keys(copied)).toEqual(["s0", "s2", "s1"])
		expect(copied.steps[1]?.targets).toEqual(form.steps[0]?.targets)
		expect(keys(removeStep(form, "s0"))).toEqual(["s1"])
		expect(keys(removeStep(removeStep(form, "s0"), "s1"))).toEqual(["s1"])
	})
})
