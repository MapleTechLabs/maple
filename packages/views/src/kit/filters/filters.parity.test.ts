// @effect-diagnostics experimentalApiUsage:off
import { baselineDifference } from "../../parity/baseline"
import { String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { toLoadFailure } from "../../data/load-failure"
import type { Model } from "../../ui/filters/filter-sections"
import { type RangeFilterSectionConfig } from "../../ui/filters/range-filter-section"
import { toLogBuckets } from "../../ui/filters/range-distribution"
import { ActiveFilterChips } from "./ActiveFilterChips"
import { ExcludedEmptyHint } from "./ExcludedEmptyHint"
import {
	FilterSidebarBody,
	FilterSidebarDivider,
	FilterSidebarEmpty,
	FilterSidebarError,
	FilterSidebarFrame,
	FilterSidebarGroupLabel,
	FilterSidebarHeader,
	FilterSidebarLoading,
} from "./FilterSidebar"
import { PinnedNamespaceNotice } from "./PinnedNamespaceNotice"
import { RangeFilterSection } from "./RangeFilterSection"
import { RangeHistogram } from "./RangeHistogram"

describe("active filter chips parity", () => {
	it("none, one, several with clear all, negated, operators, marks and value labels", async () => {
		const chips = [
			{ id: "a", label: "Service", values: ["api"], onRemove: "RA" },
			{
				id: "b",
				label: "Status",
				values: ["500", "502", "503", "504", "505"],
				isNegated: true,
				onRemove: "RB",
			},
			{ id: "c", label: "Duration", values: ["1s"], operator: ">", onRemove: "RC" },
			{ id: "d", label: "Has error", values: [], operator: "", onRemove: "RD" },
			{
				id: "e",
				label: "Trace",
				values: ["abcdef1234"],
				valueLabel: (value: string) => Str.slice(0, 4)(value),
				mark: { icon: "LayersIcon" as const, className: "text-primary" },
				onRemove: "RE",
			},
		]
		for (const options of [
			{ chips: [] },
			{ chips: chips.slice(0, 1), onClearAll: "Clear" },
			{ chips, onClearAll: "Clear", className: "mb-0" },
			{ chips },
		]) {
			expect(await baselineDifference((h) => ActiveFilterChips(h, options) ?? h.div)).toBeNull()
		}
	})
})

describe("hints and notices parity", () => {
	it("the excluded-values hint and the pinned namespace notice", async () => {
		for (const excluded of [[], ["a"], ["a", "b", "c", "d", "e", "f"]]) {
			expect(
				await baselineDifference(
					(h) => ExcludedEmptyHint(h, { excluded, onClear: "C", className: "x" }) ?? h.div,
				),
			).toBeNull()
		}
		for (const onClear of [undefined, "Clear"]) {
			expect(await baselineDifference((h) => PinnedNamespaceNotice(h, "payments", onClear))).toBeNull()
		}
	})
})

describe("filter sidebar parity", () => {
	const failure = { ...toLoadFailure("facets read failed"), recovery: "retry" as const, retryable: false }
	it("frame, header, group label, divider and body", async () => {
		for (const options of [{}, { isWaiting: true, isIdle: true, className: "px-4" }]) {
			expect(
				await baselineDifference((h) => FilterSidebarFrame(h, options).children(h.p.children("x"))),
			).toBeNull()
		}
		for (const options of [{}, { title: "Refine", onClear: "Clear" }]) {
			expect(await baselineDifference((h) => FilterSidebarHeader(h, options))).toBeNull()
		}
		expect(
			await baselineDifference((h) =>
				h.div.children(
					FilterSidebarGroupLabel(h, "Time"),
					FilterSidebarGroupLabel(h, "Kind", [h.span.children("?")]),
					FilterSidebarDivider(h),
				),
			),
		).toBeNull()
		expect(
			await baselineDifference((h) =>
				h.div.children(...FilterSidebarBody(h, "rail", [h.p.children("a"), h.p.children("b")])),
			),
		).toBeNull()
	})

	it("loading, empty and both error forms", async () => {
		for (const count of [undefined, 1, 5]) {
			expect(await baselineDifference((h) => FilterSidebarLoading(h, count))).toBeNull()
		}
		expect(await baselineDifference((h) => FilterSidebarEmpty(h))).toBeNull()
		for (const main of [undefined, failure]) {
			expect(await baselineDifference((h) => FilterSidebarError(h, failure, "Retry", main))).toBeNull()
		}
	})
})

const BUCKETS = toLogBuckets(
	[
		{ floor: 1, count: 3 },
		{ floor: 2, count: 10 },
		{ floor: 8, count: 40 },
		{ floor: 64, count: 2 },
		{ floor: 4096, count: 1 },
	],
	1,
)

describe("range filter parity", () => {
	const idle: Model = { remembered: {}, sections: {} }
	const closed: Model = {
		remembered: {},
		sections: { Duration: { isOpen: false, isShowingAll: false, search: "" } },
	}
	const base = (over: Partial<RangeFilterSectionConfig<unknown>>): RangeFilterSectionConfig<unknown> => ({
		title: "Duration",
		unit: "ms",
		minValue: undefined,
		maxValue: undefined,
		draft: { min: "", max: "" },
		presets: [],
		ids: { panel: "p", min: "min", max: "max" },
		sections: idle,
		toSectionsMessage: () => "Sections",
		onDraftChange: () => "Draft",
		onCommitDraft: "Commit",
		onApply: () => "Apply",
		...over,
	})
	const presets = [
		{ key: "p50", label: "> p50", value: "120ms", min: 120 },
		{ key: "p95", label: "> p95", value: "", min: 900 },
	]

	it("open and closed, with presets, an active range, unit text, a description and a histogram", async () => {
		for (const config of [
			base({}),
			base({ presets }),
			base({ presets, minValue: 120, draft: { min: "120", max: "" } }),
			base({ minValue: 5, maxValue: 50, draft: { min: "5s", max: "" } }),
			base({ sections: closed, minValue: 5, maxValue: 50, description: "Wall time" }),
			base({ sections: closed }),
			base({ unit: "count", histogram: BUCKETS, onHistogram: (event) => event, histogramHover: 2 }),
			base({
				unit: "usd",
				histogram: BUCKETS,
				onHistogram: (event) => event,
				histogramDrag: 1,
				histogramHover: 3,
			}),
			base({ histogram: BUCKETS.slice(0, 1), onHistogram: (event) => event }),
		]) {
			expect(await baselineDifference((h) => RangeFilterSection(h, config))).toBeNull()
		}
	})

	it("the histogram alone: empty, selected by bounds and by a drag preview", async () => {
		const options = {
			buckets: BUCKETS,
			unit: "s" as const,
			unitLabel: "logs",
			title: "Duration",
			minValue: 8,
			maxValue: 64,
			hoveredIndex: undefined,
			toMessage: (event: unknown) => event,
		}
		for (const over of [
			{},
			{ buckets: [] },
			{ minValue: undefined, maxValue: undefined },
			{ hoveredIndex: 4, dragStart: 1 },
		]) {
			expect(
				await baselineDifference((h) => RangeHistogram(h, { ...options, ...over }) ?? h.div),
			).toBeNull()
		}
	})
})
