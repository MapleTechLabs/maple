// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parityDifference } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import {
	buttonField,
	labelledField,
	selectField,
	textareaField,
	textField,
} from "../../../../page/status-pages/shared/fields"
import { ButtonField, LabelledField, SelectField, TextareaField, TextField } from "./Fields"

const onInput = (value: string) => value

describe("status page fields parity", () => {
	it("a text field: plain, hinted, failing, mono with a trailing button, hidden label", async () => {
		const cases = [
			{ id: "name", label: "Name", value: "" },
			{ id: "name", label: "Name", value: "Acme", placeholder: "Acme Status", hint: "Shown on top." },
			{ id: "slug", label: "Address", value: "A!", error: "Use lower case.", isMono: true },
			{ id: "d", label: "Domain", value: "x", isDisabled: true, isLabelHidden: true, onBlur: "blur" },
		]
		for (const options of cases)
			expect(
				await parityDifference(
					(h) => textField(h, { ...options, onInput }),
					(h) => TextField(h, { ...options, onInput }),
				),
			).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					textField(h, {
						id: "t",
						label: "Domain",
						value: "",
						onInput,
						trailing: h.span([], ["Save"]),
					}),
				(h) =>
					TextField(h, { id: "t", label: "Domain", value: "", onInput, trailing: h.span("Save") }),
			),
		).toBeNull()
	})

	it("a textarea, a select and a labelled control", async () => {
		const textarea = {
			id: "body",
			label: "Update",
			value: "Fixed",
			placeholder: "Say",
			controlClassName: "min-h-30",
		}
		expect(
			await parityDifference(
				(h) => textareaField(h, { ...textarea, onInput }),
				(h) => TextareaField(h, { ...textarea, onInput }),
			),
		).toBeNull()
		const select = {
			id: "status",
			label: "Status",
			value: "b",
			hint: "Pick one.",
			entries: [
				{ value: "a", label: "A" },
				{ value: "b", label: "B" },
			],
		}
		for (const isDisabled of [false, true])
			expect(
				await parityDifference(
					(h) => selectField(h, { ...select, isDisabled, onInput }),
					(h) => SelectField(h, { ...select, isDisabled, onInput }),
				),
			).toBeNull()
		expect(
			await parityDifference(
				(h) => labelledField(h, { id: "g", label: "Group", error: "Bad" }, h.div([], ["x"])),
				(h) => LabelledField(h, { id: "g", label: "Group", error: "Bad" }, h.div("x")),
			),
		).toBeNull()
	})

	it("a button field, empty and picked", async () => {
		for (const value of ["", "Payments"])
			expect(
				await parityDifference(
					(h) =>
						buttonField(h, {
							id: "g",
							label: "Group",
							value,
							placeholder: "No group",
							onClick: "c",
						}),
					(h) =>
						ButtonField(h, {
							id: "g",
							label: "Group",
							value,
							placeholder: "No group",
							onClick: "c",
						}),
				),
			).toBeNull()
	})
})
