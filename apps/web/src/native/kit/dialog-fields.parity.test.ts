// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { baselineDifference } from "@maple/views/parity/baseline"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { DialogHelp, DialogLabel, DialogTextField, MatcherFields } from "./DialogFields"

describe("alerts dialog fields parity", () => {
	it("a label with and without its control, and a help line", async () => {
		expect(
			await baselineDifference((h) =>
				h.div.children(DialogLabel(h, { id: "a" }, "Covers"), DialogHelp(h, "b", "Fill in one")),
			),
		).toBeNull()
		expect(
			await baselineDifference((h) => DialogLabel(h, { id: "a", htmlFor: "c" }, "Services")),
		).toBeNull()
	})

	it("a text field: plain, described, failing, typed and disabled", async () => {
		const base = { idPrefix: "silence", name: "reason", label: "Reason", placeholder: "Why", value: "" }
		const cases = [
			base,
			{ ...base, value: "Deploy", type: "datetime-local", description: "Your local time." },
			{ ...base, error: Option.some("Add a reason") },
			{ ...base, value: "x", isDisabled: true, description: "d", error: Option.some("e") },
		]
		for (const options of cases)
			expect(
				await baselineDifference((h) =>
					DialogTextField(h, { ...options, onInput: (value) => value }),
				),
			).toBeNull()
	})

	it("the matcher fields", async () => {
		const options = {
			idPrefix: "maintenance",
			typed: { services: "checkout", tags: "", environments: "production" },
			onInput: (field: string, value: string) => `${field}:${value}`,
		}
		for (const isDisabled of [false, true])
			expect(
				await baselineDifference((h) => h.div.children(MatcherFields(h, { ...options, isDisabled }))),
			).toBeNull()
	})
})
