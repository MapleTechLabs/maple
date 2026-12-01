// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { parityDifference } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { heading } from "@maple/views/ui/heading"
import { field, fieldLabel } from "@maple/views/ui/field"
import { Field } from "@maple/views/kit/Field"
import { accountLayout } from "../../layout/account-layout"
import { AccountFieldLabel, AccountIntro, AccountLayout } from "./AccountLayout"

const ids = { control: "c", label: "l", error: "e" }
const state = { isInvalid: true, isDirty: true, isFilled: true, isFocused: false, isTouched: true }

describe("account layout parity", () => {
	it("draws the artwork, header, footer and the form's children", async () => {
		expect(
			await parityDifference(
				(h) => accountLayout(h, [h.div([], ["Form"]), h.p([], ["More"])]),
				(h) => AccountLayout(h, [h.div("Form"), h.p("More")]),
			),
		).toBeNull()
	})

	it("draws an empty form", async () => {
		expect(
			await parityDifference(
				(h) => accountLayout(h, []),
				(h) => AccountLayout(h, []),
			),
		).toBeNull()
	})

	it("the intro draws the title and the line under it, as the sign-in screens do", async () => {
		expect(
			await parityDifference(
				(h) =>
					h.div(
						[h.Class("space-y-2")],
						[
							heading(h, { level: 1, variant: "display" }, ["Sign in"]),
							h.p(
								[h.Class("font-display text-muted-foreground text-sm leading-relaxed")],
								["Enter the root password."],
							),
						],
					),
				(h) => AccountIntro(h, { title: "Sign in", lede: "Enter the root password." }),
			),
		).toBeNull()
	})

	it("the field label is small mono type over the field state", async () => {
		expect(
			await parityDifference(
				(h) =>
					field(h, { state }, [
						fieldLabel(h, { ids, className: "font-mono text-xs sm:text-xs", state }, "Key"),
					]),
				(h) => Field(h, { state }).children(AccountFieldLabel(h, { ids, state }).children("Key")),
			),
		).toBeNull()
	})
})
