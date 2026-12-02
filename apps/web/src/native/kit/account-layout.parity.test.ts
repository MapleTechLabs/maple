// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { effectUiHtml, parityDifference } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
import { heading } from "@maple/views/ui/heading"
import { field, fieldLabel } from "@maple/views/ui/field"
import { Field } from "@maple/views/kit/Field"
import { AccountFieldLabel, AccountIntro, AccountLayout } from "./AccountLayout"

const ids = { control: "c", label: "l", error: "e" }
const state = { isInvalid: true, isDirty: true, isFilled: true, isFocused: false, isTouched: true }

// The layout's baselines were frozen from the Foldkit `accountLayout`, which it matched, when that was deleted.
describe("account layout parity", () => {
	it("draws the artwork, header, footer and the form's children", async () => {
		await expect(
			await effectUiHtml((h) => AccountLayout(h, [h.div("Form"), h.p("More")])),
		).toMatchFileSnapshot("__parity__/account-layout-form.html")
	})

	it("draws an empty form", async () => {
		await expect(await effectUiHtml((h) => AccountLayout(h, []))).toMatchFileSnapshot(
			"__parity__/account-layout-empty.html",
		)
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
