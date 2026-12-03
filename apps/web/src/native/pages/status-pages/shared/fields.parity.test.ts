// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { expectHeld } from "./held"
import { describe, it } from "vitest"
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
		for (const options of cases) await expectHeld((h) => TextField(h, { ...options, onInput }))
		await expectHeld((h) =>
			TextField(h, { id: "t", label: "Domain", value: "", onInput, trailing: h.span("Save") }),
		)
	})

	it("a textarea, a select and a labelled control", async () => {
		const textarea = {
			id: "body",
			label: "Update",
			value: "Fixed",
			placeholder: "Say",
			controlClassName: "min-h-30",
		}
		await expectHeld((h) => TextareaField(h, { ...textarea, onInput }))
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
			await expectHeld((h) => SelectField(h, { ...select, isDisabled, onInput }))
		await expectHeld((h) => LabelledField(h, { id: "g", label: "Group", error: "Bad" }, h.div("x")))
	})

	it("a button field, empty and picked", async () => {
		for (const value of ["", "Payments"])
			await expectHeld((h) =>
				ButtonField(h, {
					id: "g",
					label: "Group",
					value,
					placeholder: "No group",
					onClick: "c",
				}),
			)
	})
})
