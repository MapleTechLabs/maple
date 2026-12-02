// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The native silence dialog against the Foldkit one, open in each state its form draws.
import { AlertRuleId } from "@maple/domain/http"
import { componentHtml, firstDifference, foldkitHtml } from "@maple/views/parity/render"
import { Effect, Layer, Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as Foldkit from "../../../../page/alerts/silence-dialog/dialog"
import { view } from "../../../../page/alerts/silence-dialog/view"
import { NOW, ruleRow } from "../../../../page/kit/alert-test-rows"
import { NO_CHIPS, type Scope, type ScopeSuggestions } from "./form"
import { SaveSilence } from "./messages"
import { SILENCE_ENTRY, SilenceDialogDef, type SilenceDialogModel, silenceDialogImpl } from "./SilenceDialog"

const ID = "alert-incident-silence"
const FIXED: Extract<Scope, { readonly _tag: "Fixed" }> = {
	_tag: "Fixed",
	label: "Rule 2 · checkout",
	matchers: { rule_ids: [Schema.decodeSync(AlertRuleId)(ruleRow(2).id)], services: ["checkout"] },
}
const SUGGESTIONS: ScopeSuggestions = {
	services: ["checkout", "payments"],
	tags: ["db"],
	environments: ["production"],
}

type Case = Readonly<{
	scope: Scope
	suggestions?: ScopeSuggestions
	form?: Partial<Pick<Foldkit.Model, "reason" | "duration" | "until" | "isSaving" | "isShowingErrors">>
	chips?: Readonly<{
		services?: ReadonlyArray<string>
		tags?: ReadonlyArray<string>
		environments?: ReadonlyArray<string>
	}>
}>

const CASES: ReadonlyArray<readonly [string, Case]> = [
	["fixed", { scope: FIXED }],
	[
		"fixed, whole rule",
		{ scope: { ...FIXED, label: "Rule 2", matchers: { rule_ids: FIXED.matchers.rule_ids ?? [] } } },
	],
	["typed", { scope: NO_CHIPS, suggestions: SUGGESTIONS }],
	["typed with chips", { scope: NO_CHIPS, chips: { services: ["checkout"], tags: ["db", "cache"] } }],
	["typed, errors", { scope: NO_CHIPS, form: { isShowingErrors: true } }],
	["four hours", { scope: FIXED, form: { duration: "4h", reason: "Deploy" } }],
	["until morning", { scope: FIXED, form: { duration: "morning" } }],
	["custom, empty", { scope: FIXED, form: { duration: "custom" } }],
	["custom, empty, errors", { scope: FIXED, form: { duration: "custom", isShowingErrors: true } }],
	["custom, past", { scope: FIXED, form: { duration: "custom", until: "2026-09-30T10:00" } }],
	["custom, too far", { scope: FIXED, form: { duration: "custom", until: "2026-12-30T10:00" } }],
	["custom, ok", { scope: FIXED, form: { duration: "custom", until: "2026-10-02T18:30" } }],
	["saving", { scope: FIXED, form: { reason: "Deploy", isSaving: true } }],
]

const foldkitModel = (state: Case): Foldkit.Model => {
	const opened = Foldkit.openFor(Foldkit.init(ID), { label: "", matchers: {} }, "UTC", NOW).model
	const scope = state.scope._tag === "Fixed" ? state.scope : { ...state.scope, ...state.chips }
	// Settled open: the entering transition has run, as a native dialog draws it.
	const dialog = {
		...opened.dialog,
		animation: { ...opened.dialog.animation, transitionState: "Idle" as const },
	}
	return { ...opened, dialog, scope, ...state.form }
}

const nativeModel = (state: Case): SilenceDialogModel => ({
	...SILENCE_ENTRY,
	...state.form,
	chips: { ...SILENCE_ENTRY.chips, ...state.chips },
})

describe("silence dialog parity", () => {
	it.each(CASES)("%s", async (_name, state) => {
		const want = await foldkitHtml<Foldkit.Message>((h) =>
			view(
				foldkitModel(state),
				state.suggestions === undefined ? { id: ID } : { id: ID, suggestions: state.suggestions },
				h,
			),
		)
		const props = { id: ID, open: true, scope: state.scope, timeZone: "UTC", nowMs: NOW }
		const got = await componentHtml(
			SilenceDialogDef.make({ ...silenceDialogImpl, init: () => nativeModel(state) }),
			state.suggestions === undefined ? props : { ...props, suggestions: state.suggestions },
			Layer.mergeAll(SaveSilence.toLayer(() => Effect.never)),
		)
		expect(firstDifference(want, got)).toBeNull()
	})
})
