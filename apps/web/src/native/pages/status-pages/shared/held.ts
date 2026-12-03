// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The shared pieces' HTML held to what their Foldkit originals drew before those were removed
 * (`../__parity__/shared/<test>-<n>.html`, the n-th view a test draws).
 */
import type { Html } from "@effect/ui/html"
import type { View } from "@effect/ui"
import { effectUiHtml } from "@maple/views/parity/render"
import { String as Str } from "effect"
import { expect } from "vitest"

const drawn = new Map<string, number>()

const slugOf = (name: string): string =>
	Str.replace(/^-+|-+$/gu, "")(Str.replace(/[^a-z0-9]+/gu, "-")(Str.toLowerCase(name)))

export const expectHeld = async (view: (h: Html.H<unknown>) => View.Content<unknown>): Promise<void> => {
	const test = slugOf(expect.getState().currentTestName ?? "test")
	const n = (drawn.get(test) ?? 0) + 1
	drawn.set(test, n)
	await expect(await effectUiHtml(view)).toMatchFileSnapshot(`../__parity__/shared/${test}-${n}.html`)
}
