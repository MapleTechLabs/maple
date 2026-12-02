// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parityDifference } from "@maple/views/parity/render"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	dialogHelp,
	dialogLabel,
	dialogTextField,
	matcherFields,
} from "../../page/alerts/shared/matcher-fields"
import { DialogHelp, DialogLabel, DialogTextField, MatcherFields } from "./DialogFields"

describe("alerts dialog fields parity", () => {
	it("a label with and without its control, and a help line", async () => {
		expect(
			await parityDifference(
				(h) => h.div([], [dialogLabel(h, { id: "a" }, "Covers"), dialogHelp(h, "b", "Fill in one")]),
				(h) =>
					h.div.children(DialogLabel(h, { id: "a" }, "Covers"), DialogHelp(h, "b", "Fill in one")),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => dialogLabel(h, { id: "a", htmlFor: "c" }, "Services"),
				(h) => DialogLabel(h, { id: "a", htmlFor: "c" }, "Services"),
			),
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
				await parityDifference(
					(h) => dialogTextField(h, { ...options, onInput: (value) => value }),
					(h) => DialogTextField(h, { ...options, onInput: (value) => value }),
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
				await parityDifference(
					(h) => h.div([], matcherFields(h, { ...options, isDisabled })),
					(h) => h.div.children(MatcherFields(h, { ...options, isDisabled })),
				),
			).toBeNull()
	})
})
