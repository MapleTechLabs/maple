// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Foldkit markup a parity test once rendered live, frozen per test file in
 * `__parity__/<file>.foldkit.json` beside it (keyed by test name and call order), so a port stays
 * held to the Foldkit view after that view is gone. Test-only.
 */
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Option, Record as Rec, Schema } from "effect"
import { expect } from "vitest"
import { effectUiHtml, firstDifference } from "./render"

const Store = Schema.Record(Schema.String, Schema.String)
const decodeStore = Schema.decodeUnknownSync(Schema.fromJsonString(Store))

const calls = new Map<string, number>()

/** The store file and key of the next baseline call in the running test. */
const nextKey = (): { readonly file: string; readonly key: string } => {
	const state = expect.getState()
	const testPath = state.testPath ?? "unknown.test.ts"
	const name = state.currentTestName ?? ""
	const index = calls.get(name) ?? 0
	calls.set(name, index + 1)
	const base = path.basename(testPath, ".test.ts")
	return {
		file: path.join(path.dirname(testPath), "__parity__", `${base}.foldkit.json`),
		key: `${name} #${index}`,
	}
}

const readStore = (file: string): Record<string, string> =>
	existsSync(file) ? decodeStore(readFileSync(file, "utf8")) : {}

/** The stored Foldkit markup of this call. */
export const baselineHtml = (): Promise<string> => {
	const { file, key } = nextKey()
	return Option.match(Rec.get(readStore(file), key), {
		onNone: () => Promise.reject(new Error(`no Foldkit baseline "${key}" in ${file}`)),
		onSome: (html) => Promise.resolve(html),
	})
}

/** The stored Foldkit markup against the Effect UI port: `null` when the markup is the same. */
export const baselineDifference = async (
	effectUi: (h: Html.H<unknown>) => View.Content<unknown>,
): Promise<string | null> => {
	const want = baselineHtml()
	const got = effectUiHtml(effectUi)
	return firstDifference(await want, await got)
}
