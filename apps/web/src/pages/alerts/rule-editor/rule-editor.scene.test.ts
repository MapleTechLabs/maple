// The rule editor's behaviour, as the Foldkit editor's scene and update tests held it.
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"

import * as Policy from "@maple/domain/policy"

import { Effect } from "effect"
import { expect, it } from "vitest"

import { ruleRow } from "../../../kit/alert-test-rows"

import { sentenceCardHeadingId } from "../../../kit/SentenceCard"
import { timedPreview } from "./fixture-wire"

import { RefreshEditorChains, ReloadPage } from "./messages"

import { button, EDITING, edited, focused, given, run, TEMPLATED, text } from "./scene"

const interval = HtmlLocator.role("combobox", { name: "Check every" })

it("alert rule editor", async () => {
	// a raw SQL query too slow for its interval says so, blocks save, and switches in one click
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* given(TEMPLATED)
				edited(s, () => s.click(button("SQL")))
				s.loaded("preview", timedPreview(7_800))
				s.expect(text("Too slow for 1-minute checks, fits 5-minute checks.")).toExist()
				s.expect(text("Line 4: ")).toExist()
				s.expect(
					text(
						"Over or too close to the 5 s this interval allows. Checking less often allows a slower query.",
					),
				).toExist()
				edited(s, () => s.click(button("Check every 5 min")))
				s.expect(interval).toHaveText(/5 min/)
				s.expect(text("Fits checks every 5 min.")).toExist()
			}),
		),
	).resolves.toBeUndefined()

	// editing a slowed-down rule says saving resets it, and keeps it in one click
	await expect(
		run(
			Effect.gen(function* () {
				const notice = text(
					"Checked every 5 min because its query kept hitting its limit. Saving resets this unless you keep it.",
				)
				const s = yield* given({
					...EDITING,
					rules: [ruleRow(2, { slowed_interval_minutes: 5 })],
				})
				s.click(button(/^Alert when: /))
				focused(s, sentenceCardHeadingId("condition"))
				s.expect(notice).toExist()
				edited(s, () => s.click(button("Keep 5 min")))
				s.expect(notice).toBeAbsent()
				s.expect(interval).toHaveText(/5 min/)
			}),
		),
	).resolves.toBeUndefined()

	// an edit whose rules sync gave up says so, with a reload, instead of a skeleton
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* given({ search: { ruleId: ruleRow(2).id }, isRulesLoadFailed: true })
				s.expect(text("Couldn't load alert rules")).toExist()
				s.click(button("Try again"))
				s.expectExact(ReloadPage)
				s.resolve(ReloadPage, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// escalation chains that failed to load are read again in place
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* given({ ...TEMPLATED, chains: null })
				s.expect(text("Couldn't load escalation chains.")).toExist()
				s.click(button("Try again"))
				s.expectExact(RefreshEditorChains)
				s.resolve(RefreshEditorChains, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// locks the SQL mode for a role that may manage alerts but not write SQL
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* given({ ...TEMPLATED, grants: Policy.withImplied(["alerts:manage"]) })
				s.expect(button("SQL")).toHaveAttribute("disabled")
				s.expect(button("Query builder")).toHaveAttribute("disabled", false)
			}),
		),
	).resolves.toBeUndefined()
})
