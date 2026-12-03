import { baselineDifference } from "../parity/baseline"
import { describe, expect, it } from "vitest"
import { AccentCard } from "./AccentCard"
import { ActionBar } from "./ActionBar"
import { BorderedBox } from "./BorderedBox"
import {
	Breadcrumb,
	BreadcrumbEllipsis,
	BreadcrumbItem,
	BreadcrumbLink,
	BreadcrumbList,
	BreadcrumbPage,
	BreadcrumbSeparator,
} from "./Breadcrumb"
import { Card, CardAction, CardDescription, CardFooter, CardHeader, CardPanel, CardTitle } from "./Card"
import { CardButton, CardLink } from "./CardButton"
import { Column } from "./Column"
import { ControlCard } from "./ControlCard"
import { Grid } from "./Grid"
import { Heading } from "./Heading"
import { IconButton } from "./IconButton"
import { Pressable } from "./Pressable"
import { RefreshButton } from "./RefreshButton"
import { FillRegion, ScrollRegion } from "./ScrollRegion"
import { Spaced } from "./Spaced"

describe("card parity", () => {
	it("every part", async () => {
		expect(
			await baselineDifference((h) =>
				Card(h, "w-full")
					.attr("id", "c")
					.children(
						CardHeader(h).children(
							CardTitle(h, "x").children("T"),
							CardDescription(h).children("D"),
							CardAction(h).children("A"),
						),
						CardPanel(h, "p-0").children("P"),
						CardFooter(h).children("F"),
					),
			),
		).toBeNull()
	})

	it("card buttons and links", async () => {
		for (const options of [
			{},
			{ isSelected: true, label: "Pick", className: "flex" },
			{ isSelected: false, isDisabled: true },
		]) {
			expect(
				await baselineDifference((h) => CardButton(h, options).on("click", "Picked").children("c")),
			).toBeNull()
		}
		expect(
			await baselineDifference((h) =>
				CardLink(h, { href: "/x", label: "Open", className: "p-4" }).children("c"),
			),
		).toBeNull()
	})

	it("accent cards in each tone and size", async () => {
		for (const options of [
			{ tone: "crit" },
			{ tone: "live", size: "sm", className: "mt-2" },
			{ tone: "neutral" },
		] as const) {
			expect(await baselineDifference((h) => AccentCard(h, options).children("q"))).toBeNull()
		}
	})

	it("control cards: the frame the kit label draws, checked and not, in each tone", async () => {
		for (const [isChecked, tone] of [
			[true, "neutral"],
			[true, "primary"],
			[false, "primary"],
		] as const) {
			expect(
				await baselineDifference((h) =>
					ControlCard(h, { inputId: "r1", isChecked, tone }).children(
						h.span.children("radio"),
						"Viewer",
					),
				),
			).toBeNull()
		}
	})
})

describe("layout boxes parity", () => {
	it("grids", async () => {
		for (const options of [
			{},
			{ cols: 1, lg: 2, gap: "4" },
			{ cols: 2, sm: 2, gapX: "6", gapY: "4", className: "mt-2" },
		] as const) {
			expect(await baselineDifference((h) => Grid(h, options).children("a"))).toBeNull()
		}
	})

	it("columns", async () => {
		for (const options of [
			{ min: "0" },
			{ min: "48", width: "28", shrink: false, inset: "4", from: "md" },
			{ width: "36", inset: "6", className: "x" },
		] as const) {
			expect(await baselineDifference((h) => Column(h, options).children("a"))).toBeNull()
		}
	})

	it("bordered boxes and spaced blocks", async () => {
		for (const options of [
			{ overflow: "hidden" },
			{ overflow: "x-auto", card: true, className: "mt-2", as: "section" },
		] as const) {
			expect(await baselineDifference((h) => BorderedBox(h, options).children("a"))).toBeNull()
		}
		for (const options of [{ space: "1" }, { space: "0.5", fill: true, className: "x" }] as const) {
			expect(await baselineDifference((h) => Spaced(h, options).children("a"))).toBeNull()
		}
	})

	it("scroll and fill regions", async () => {
		expect(
			await baselineDifference((h) => ScrollRegion(h, { className: "p-2" }).children("a")),
		).toBeNull()
		expect(await baselineDifference((h) => FillRegion(h).children("a"))).toBeNull()
	})

	it("headings at each level and variant", async () => {
		for (const options of [
			{ level: 1, variant: "display" },
			{ level: 2, variant: "section", id: "h", className: "truncate" },
			{ level: 3, variant: "code" },
			{ level: 4, variant: "label" },
		] as const) {
			expect(await baselineDifference((h) => Heading(h, options).children("Title"))).toBeNull()
		}
	})
})

describe("buttons parity", () => {
	it("pressables", async () => {
		for (const options of [
			{},
			{ type: "submit", isSelected: true, selectedLane: true, label: "Bar", className: "h-2" },
			{ isSelected: false, isDisabled: true, selectedLane: false, stretched: true },
		] as const) {
			expect(
				await baselineDifference((h) => Pressable(h, options).on("click", "Pressed").children("p")),
			).toBeNull()
		}
	})

	it("icon buttons with and without the tooltip", async () => {
		for (const options of [
			{ label: "Close" },
			{
				label: "Copy",
				size: "icon-xs",
				variant: "outline",
				shape: "pill",
				isDisabled: true,
				className: "x",
				triggerId: "base-ui-_r_3_",
			},
			{ label: "Menu", hasTooltip: false },
		] as const) {
			expect(
				await baselineDifference((h) => IconButton(h, options, ["i"]).on("click", "Clicked")),
			).toBeNull()
		}
	})

	it("refresh buttons: labelled, icon-only, pending and hidden", async () => {
		for (const options of [
			{ onRefresh: "Refresh" },
			{ onRefresh: "Refresh", isPending: true, label: "Reload", size: "xs", variant: "ghost" },
			{ onRefresh: "Refresh", isIconOnly: true, triggerId: "t1" },
			{ onRefresh: "Refresh", isIconOnly: true, size: "default", isPending: true },
			{ onRefresh: "Refresh", isIconOnly: true, size: "xs", isHidden: true, className: "ml-1" },
			{ onRefresh: "Refresh", isDisabled: true },
		] as const) {
			expect(await baselineDifference((h) => RefreshButton(h, options))).toBeNull()
		}
	})
})

describe("action bar parity", () => {
	it("card, card with a notice, and pill", async () => {
		for (const extra of [
			{},
			{ shape: "card", as: "footer", className: "mx-4" },
			{ shape: "pill" },
		] as const) {
			expect(
				await baselineDifference((h) =>
					ActionBar(h, {
						...extra,
						label: "Unsaved changes",
						leading: [h.span.children("dirty")],
						actions: [h.button.children("Save")],
					}),
				),
			).toBeNull()
		}
		expect(
			await baselineDifference((h) =>
				ActionBar(h, {
					label: "Rule actions",
					actions: [h.button.children("Save")],
					notice: [h.p.children("Failed")],
				}),
			),
		).toBeNull()
	})
})

describe("breadcrumb parity", () => {
	it("a full trail", async () => {
		expect(
			await baselineDifference((h) =>
				Breadcrumb(h, "mb-2").children(
					BreadcrumbList(h).children(
						BreadcrumbItem(h).children(BreadcrumbLink(h, { href: "/" }).children("Home")),
						BreadcrumbSeparator(h),
						BreadcrumbItem(h, { className: "x", title: "More" }).children(BreadcrumbEllipsis(h)),
						BreadcrumbSeparator(h, "y"),
						BreadcrumbItem(h).children(BreadcrumbPage(h, "z").children("Traces")),
					),
				),
			),
		).toBeNull()
		expect(
			await baselineDifference((h) =>
				Breadcrumb(h).children(
					BreadcrumbEllipsis(h, "e"),
					BreadcrumbLink(h, { href: "/a", className: "c" }).children("a"),
				),
			),
		).toBeNull()
	})
})
