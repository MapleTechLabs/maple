import { parityDifference } from "@maple/views/parity/render"
import { skeleton } from "@maple/views/ui/skeleton"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	coveragePreview,
	type CoveragePreviewOptions,
	type PreviewShift,
} from "../../page/alerts/shared/coverage-preview"
import { memberId, ONCALL_NOW } from "../../page/alerts/shared/oncall-test-fixtures"
import { CoveragePreview } from "./CoveragePreview"

const HOUR = 3_600_000
const DAY = 24 * HOUR
const FROM = ONCALL_NOW - 2 * HOUR
const shift = (user: number, startH: number, endH: number, isOverride = false): PreviewShift => ({
	userId: memberId(user),
	startMs: FROM + startH * HOUR,
	endMs: FROM + endH * HOUR,
	isOverride,
})
const gap = (startH: number, endH: number) => ({ startMs: FROM + startH * HOUR, endMs: FROM + endH * HOUR })

const base: Omit<CoveragePreviewOptions<string>, "placeholder"> = {
	scope: "parity",
	title: "Coverage preview",
	timeZone: "Europe/Berlin",
	fromMs: FROM,
	toMs: FROM + 7 * DAY,
	nowMs: ONCALL_NOW,
	weekOffset: 0,
	rangeDays: "7",
	lanes: [
		{
			key: "l0",
			label: "Primary",
			detail: "Layer 1",
			shifts: Option.some([shift(0, 0, 24), shift(1, 24, 48)]),
			emptyText: "",
		},
		{
			key: "l1",
			label: "Backup",
			detail: "Layer 2",
			shifts: Option.none(),
			emptyText: "Add people to see shifts",
		},
	],
	final: [shift(0, 0, 20), shift(2, 20, 24, true), shift(1, 24, 48)],
	gaps: [gap(48, 60), gap(72, 80), gap(90, 95), gap(100, 110), gap(120, 130), gap(140, 150), gap(155, 160)],
	nameOf: (userId) => `Name ${userId}`,
	onPrevious: "previous",
	onNext: "next",
	onToday: "today",
	onRange: (days) => `range-${days}`,
	onFocusGap: (index) => `gap-${index}`,
	onFinalShift: (picked) => (picked.isOverride ? Option.none() : Option.some(`shift-${picked.startMs}`)),
	isPreviousDisabled: true,
	notes: [
		{ tone: "warn", text: "Backup has no people, so it covers nothing." },
		{
			tone: "info",
			text: "Overrides could not be loaded.",
			action: { label: "Try again", onClick: "retry" },
		},
	],
	note: "Read in Europe/Berlin",
}

const cases: ReadonlyArray<readonly [string, typeof base]> = [
	["many gaps", base],
	["covered", { ...base, gaps: [], notes: [], note: undefined, weekOffset: 1, isPreviousDisabled: false }],
	["uncovered", { ...base, final: [], gaps: [gap(0, 7 * 24)] }],
	["past", { ...base, nowMs: FROM + 8 * DAY }],
]

describe("coverage preview parity", () => {
	it.each(cases)("draws %s", async (_name, options) => {
		expect(
			await parityDifference(
				(h) => coveragePreview(h, options),
				(h) => CoveragePreview(h, options),
			),
		).toBeNull()
	})

	it("draws the placeholder in place of the summary and timeline", async () => {
		expect(
			await parityDifference(
				(h) => coveragePreview(h, { ...base, placeholder: skeleton(h, "h-40 w-full") }),
				(h) =>
					CoveragePreview(h, { ...base, placeholder: Skeleton(h, { className: "h-40 w-full" }) }),
			),
		).toBeNull()
	})
})
