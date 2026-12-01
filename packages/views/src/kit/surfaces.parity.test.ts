import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import { accentCard } from "../ui/accent-card"
import { actionBar } from "../ui/action-bar"
import { borderedBox } from "../ui/bordered-box"
import {
	breadcrumb,
	breadcrumbEllipsis,
	breadcrumbItem,
	breadcrumbLink,
	breadcrumbList,
	breadcrumbPage,
	breadcrumbSeparator,
} from "../ui/breadcrumb"
import { card, cardAction, cardDescription, cardFooter, cardHeader, cardPanel, cardTitle } from "../ui/card"
import { cardButton, cardLink } from "../ui/card-button"
import { column } from "../ui/column"
import { grid } from "../ui/grid"
import { heading } from "../ui/heading"
import { iconButton } from "../ui/icon-button"
import { label } from "../ui/label"
import { pressable } from "../ui/pressable"
import { refreshButton } from "../ui/refresh-button"
import { fillRegion, scrollRegion } from "../ui/scroll-region"
import { spaced } from "../ui/spaced"
import { controlCardClass } from "../ui/control-card"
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
			await parityDifference(
				(h) =>
					card(
						h,
						[
							cardHeader(h, [
								cardTitle(h, ["T"], "x"),
								cardDescription(h, ["D"]),
								cardAction(h, ["A"]),
							]),
							cardPanel(h, ["P"], "p-0"),
							cardFooter(h, ["F"]),
						],
						"w-full",
						[h.Id("c")],
					),
				(h) =>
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
				await parityDifference(
					(h) => cardButton(h, { ...options, onClick: "Picked" }, ["c"]),
					(h) => CardButton(h, options).on("click", "Picked").children("c"),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => cardLink(h, { href: "/x", label: "Open", className: "p-4" }, ["c"]),
				(h) => CardLink(h, { href: "/x", label: "Open", className: "p-4" }).children("c"),
			),
		).toBeNull()
	})

	it("accent cards in each tone and size", async () => {
		for (const options of [
			{ tone: "crit" },
			{ tone: "live", size: "sm", className: "mt-2" },
			{ tone: "neutral" },
		] as const) {
			expect(
				await parityDifference(
					(h) => accentCard(h, options, ["q"]),
					(h) => AccentCard(h, options).children("q"),
				),
			).toBeNull()
		}
	})

	it("control cards: the frame the kit label draws, checked and not, in each tone", async () => {
		for (const [isChecked, tone] of [
			[true, "neutral"],
			[true, "primary"],
			[false, "primary"],
		] as const) {
			expect(
				await parityDifference(
					(h) =>
						label(
							h,
							{ className: controlCardClass(isChecked, tone), attributes: [h.Id("r1-label")] },
							[h.span([], ["radio"]), "Viewer"],
						),
					(h) =>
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
			expect(
				await parityDifference(
					(h) => grid(h, options, ["a"]),
					(h) => Grid(h, options).children("a"),
				),
			).toBeNull()
		}
	})

	it("columns", async () => {
		for (const options of [
			{ min: "0" },
			{ min: "48", width: "28", shrink: false, inset: "4", from: "md" },
			{ width: "36", inset: "6", className: "x" },
		] as const) {
			expect(
				await parityDifference(
					(h) => column(h, options, ["a"]),
					(h) => Column(h, options).children("a"),
				),
			).toBeNull()
		}
	})

	it("bordered boxes and spaced blocks", async () => {
		for (const options of [
			{ overflow: "hidden" },
			{ overflow: "x-auto", card: true, className: "mt-2", as: "section" },
		] as const) {
			expect(
				await parityDifference(
					(h) => borderedBox(h, options, ["a"]),
					(h) => BorderedBox(h, options).children("a"),
				),
			).toBeNull()
		}
		for (const options of [{ space: "1" }, { space: "0.5", fill: true, className: "x" }] as const) {
			expect(
				await parityDifference(
					(h) => spaced(h, options, ["a"]),
					(h) => Spaced(h, options).children("a"),
				),
			).toBeNull()
		}
	})

	it("scroll and fill regions", async () => {
		expect(
			await parityDifference(
				(h) => scrollRegion(h, { className: "p-2" }, ["a"]),
				(h) => ScrollRegion(h, { className: "p-2" }).children("a"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => fillRegion(h, {}, ["a"]),
				(h) => FillRegion(h).children("a"),
			),
		).toBeNull()
	})

	it("headings at each level and variant", async () => {
		for (const options of [
			{ level: 1, variant: "display" },
			{ level: 2, variant: "section", id: "h", className: "truncate" },
			{ level: 3, variant: "code" },
			{ level: 4, variant: "label" },
		] as const) {
			expect(
				await parityDifference(
					(h) => heading(h, options, ["Title"]),
					(h) => Heading(h, options).children("Title"),
				),
			).toBeNull()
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
				await parityDifference(
					(h) => pressable(h, { ...options, onClick: "Pressed" }, ["p"]),
					(h) => Pressable(h, options).on("click", "Pressed").children("p"),
				),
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
				await parityDifference(
					(h) => iconButton(h, { ...options, attributes: [h.OnClick("Clicked")] }, ["i"]),
					(h) => IconButton(h, options, ["i"]).on("click", "Clicked"),
				),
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
			expect(
				await parityDifference(
					(h) => refreshButton(h, options),
					(h) => RefreshButton(h, options),
				),
			).toBeNull()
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
				await parityDifference(
					(h) =>
						// oxlint-disable-next-line maple/one-save-bar -- the kit's own port is held to the bar it draws
						actionBar(h, {
							...extra,
							label: "Unsaved changes",
							leading: [h.span([], ["dirty"])],
							actions: [h.button([], ["Save"])],
						}),
					(h) =>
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
			await parityDifference(
				(h) =>
					actionBar(h, {
						label: "Rule actions",
						actions: [h.button([], ["Save"])],
						notice: [h.p([], ["Failed"])],
					}),
				(h) =>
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
			await parityDifference(
				(h) =>
					breadcrumb(h, "mb-2", [
						breadcrumbList(h, undefined, [
							breadcrumbItem(h, {}, [breadcrumbLink(h, { href: "/" }, ["Home"])]),
							breadcrumbSeparator(h, undefined),
							breadcrumbItem(h, { className: "x", title: "More" }, [breadcrumbEllipsis(h)]),
							breadcrumbSeparator(h, "y"),
							breadcrumbItem(h, {}, [breadcrumbPage(h, "z", ["Traces"])]),
						]),
					]),
				(h) =>
					Breadcrumb(h, "mb-2").children(
						BreadcrumbList(h).children(
							BreadcrumbItem(h).children(BreadcrumbLink(h, { href: "/" }).children("Home")),
							BreadcrumbSeparator(h),
							BreadcrumbItem(h, { className: "x", title: "More" }).children(
								BreadcrumbEllipsis(h),
							),
							BreadcrumbSeparator(h, "y"),
							BreadcrumbItem(h).children(BreadcrumbPage(h, "z").children("Traces")),
						),
					),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					breadcrumb(h, undefined, [
						breadcrumbEllipsis(h, "e"),
						breadcrumbLink(h, { href: "/a", className: "c" }, ["a"]),
					]),
				(h) =>
					Breadcrumb(h).children(
						BreadcrumbEllipsis(h, "e"),
						BreadcrumbLink(h, { href: "/a", className: "c" }).children("a"),
					),
			),
		).toBeNull()
	})
})
