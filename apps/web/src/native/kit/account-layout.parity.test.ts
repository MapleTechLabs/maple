// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { baselineDifference } from "@maple/views/parity/baseline"
import { effectUiHtml } from "@maple/views/parity/render"
import { describe, expect, it } from "vitest"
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
			await baselineDifference((h) =>
				AccountIntro(h, { title: "Sign in", lede: "Enter the root password." }),
			),
		).toBeNull()
	})

	it("the field label is small mono type over the field state", async () => {
		expect(
			await baselineDifference((h) =>
				Field(h, { state }).children(AccountFieldLabel(h, { ids, state }).children("Key")),
			),
		).toBeNull()
	})
})
