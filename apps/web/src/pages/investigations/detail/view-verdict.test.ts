import type { V2Investigation } from "@maple/domain/http/v2"
import { Html } from "effect/ui/html"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { UiSchema } from "effect/ui"
import { Array as Arr, Option, Schema } from "effect"
import { assert, expect, it } from "vitest"
import { VERDICT_LAB_CASES } from "../../../lab/verdict-fixture"
import { elapsedBetween } from "./derive"
import { VerdictCard } from "./view-verdict"

const investigationOf = (key: string): V2Investigation =>
	Option.getOrThrow(Arr.findFirst(VERDICT_LAB_CASES, (entry) => entry.key === key)).investigation

/** Which of `texts` the verdict card shows. */
const shownIn = (investigation: V2Investigation, texts: ReadonlyArray<string>) => {
	const Card = Html.component({
		name: "VerdictCard",
		model: Schema.Struct({}),
		message: UiSchema.TaggedEnum({ Noop: {} }),
	}).make({
		init: () => ({}),
		update: { Noop: ($) => $.model },
		view: (h) => VerdictCard(h, investigation, 0),
	})
	const s = HtmlScene.start(Card, {})
	return Arr.filter(texts, (text) => s.all(Locator.text(text)).length > 0)
}

it("lists every cause an inconclusive run ruled out", () => {
	const investigation = investigationOf("inconclusive")
	const { report } = investigation
	const ruledOut = Arr.makeBy(8, (index) => `Cause ${index}: tested and eliminated.`)
	expect(
		shownIn({ ...investigation, report: report === null ? null : { ...report, ruledOut } }, ruledOut),
	).toEqual(ruledOut)
})

it("times a diagnosis from its own pass when a later run failed", () => {
	const investigation = investigationOf("diagnosed")
	const rerun = { ...investigation, started_at: "2026-09-18T11:30:00.000Z" }
	const elapsed = elapsedBetween(investigation.created_at, investigation.diagnosed_at)
	assert.isNotNull(elapsed)
	expect(shownIn(rerun, [elapsed.value])).toEqual([elapsed.value])
})

it("shows what a diagnosis ruled out next to the cause it names", () => {
	const investigation = investigationOf("diagnosed")
	const ruledOut = investigation.report?.ruledOut ?? []
	expect(ruledOut.length).toBe(2)
	expect(shownIn(investigation, ruledOut)).toEqual(ruledOut)
})
