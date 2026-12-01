import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import { avatarFallback, badge, kbd, kbdGroup, separator, subtleSeparator } from "../ui/display"
import { empty, emptyContent, emptyDescription, emptyHeader, emptyMedia, emptyTitle } from "../ui/empty"
import { eyebrow } from "../ui/eyebrow"
import { icon } from "../ui/icon"
import { inlineCode } from "../ui/inline-code"
import { panel, panelBody, panelChartBody, panelHeader, panelTitle } from "../ui/panel"
import {
	skeleton,
	skeletonBlock,
	skeletonLine,
	skeletonList,
	skeletonMeter,
	skeletonSlowNote,
	skeletonSwitch,
} from "../ui/skeleton"
import { typography } from "../ui/typography"
import {
	AvatarFallback,
	Badge,
	BadgeButton,
	BadgeLink,
	Kbd,
	KbdGroup,
	Separator,
	SubtleSeparator,
} from "./Display"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "./Empty"
import { Eyebrow } from "./Eyebrow"
import { Icon } from "./Icon"
import { InlineCode } from "./InlineCode"
import { Panel, PanelBody, PanelChartBody, PanelHeader, PanelTitle } from "./Panel"
import {
	Skeleton,
	SkeletonBlock,
	SkeletonLine,
	SkeletonList,
	SkeletonMeter,
	SkeletonSlowNote,
	SkeletonSwitch,
} from "./Skeleton"
import { Typography } from "./Typography"

describe("typography parity", () => {
	it("each option and element", async () => {
		for (const options of [
			{},
			{ size: "xs", tone: "muted", weight: "medium" },
			{ size: "ui", tone: "destructive", numeric: true, truncate: true, align: "right" },
			{ size: "2xs", mono: true },
			{ hoverTone: "foreground", hoverUnderline: true, className: "min-w-0", as: "p" },
			{ size: "lg", weight: "semibold", as: "div" },
		] as const) {
			expect(
				await parityDifference(
					(h) => typography(h, options, ["Text"]),
					(h) => Typography(h, options).children("Text"),
				),
			).toBeNull()
		}
	})
})

describe("inline code parity", () => {
	it("variants, sizes and tones", async () => {
		for (const options of [
			{},
			{ variant: "plain", size: "2xs", tone: "muted" },
			{ tone: "foreground", className: "break-all" },
		] as const) {
			expect(
				await parityDifference(
					(h) => inlineCode(h, options, ["svc-a"]),
					(h) => InlineCode(h, options).children("svc-a"),
				),
			).toBeNull()
		}
	})
})

describe("skeleton parity", () => {
	it("the block, its element and style", async () => {
		expect(
			await parityDifference(
				(h) => skeleton(h),
				(h) => Skeleton(h),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => skeleton(h, "h-3 w-20", { width: "40%", maxWidth: "8rem" }, "span"),
				(h) =>
					Skeleton(h, {
						className: "h-3 w-20",
						style: { width: "40%", maxWidth: "8rem" },
						as: "span",
					}),
			),
		).toBeNull()
	})

	it("the shaped placeholders", async () => {
		expect(
			await parityDifference(
				(h) => skeletonSlowNote(h, "mt-2"),
				(h) => SkeletonSlowNote(h, "mt-2"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => skeletonBlock(h, { height: "32", className: "mt-2" }),
				(h) => SkeletonBlock(h, { height: "32", className: "mt-2" }),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => skeletonMeter(h, "half"),
				(h) => SkeletonMeter(h, "half"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => skeletonSwitch(h),
				(h) => SkeletonSwitch(h),
			),
		).toBeNull()
		for (const options of [
			{ width: "20" },
			{ width: "48", visibleFrom: "md", className: "ml-2" },
			{ width: "32", visibleFrom: "lg" },
		] as const) {
			expect(
				await parityDifference(
					(h) => skeletonLine(h, options),
					(h) => SkeletonLine(h, options),
				),
			).toBeNull()
		}
	})

	it("lists with default and custom rows", async () => {
		expect(
			await parityDifference(
				(h) => skeletonList(h),
				(h) => SkeletonList(h),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					skeletonList(h, {
						rows: 2,
						rowClassName: "h-6",
						gap: "3",
						label: "Loading",
						className: "p-2",
					}),
				(h) =>
					SkeletonList(h, {
						rows: 2,
						rowClassName: "h-6",
						gap: "3",
						label: "Loading",
						className: "p-2",
					}),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => skeletonList(h, { rows: 3, renderRow: (index) => skeleton(h, `w-${index}`) }),
				(h) =>
					SkeletonList(h, {
						rows: 3,
						renderRow: (index) => Skeleton(h, { className: `w-${index}` }),
					}),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => skeletonList(h, { rows: 0 }),
				(h) => SkeletonList(h, { rows: 0 }),
			),
		).toBeNull()
	})
})

describe("display parity", () => {
	it("keys", async () => {
		expect(
			await parityDifference(
				(h) => kbd(h, "ml-1", ["K"]),
				(h) => Kbd(h, "ml-1").children("K"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => kbdGroup(h, undefined, ["Ctrl"]),
				(h) => KbdGroup(h).children("Ctrl"),
			),
		).toBeNull()
	})

	it("badges as a span, a button and a link", async () => {
		const options = { variant: "outline", size: "sm", mono: true, className: "ml-1" } as const
		expect(
			await parityDifference(
				(h) => badge(h, {}, ["New"]),
				(h) => Badge(h).children("New"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => badge(h, options, ["New"]),
				(h) => Badge(h, options).children("New"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => badge(h, { ...options, onClick: "Removed", caps: true }, ["x"]),
				(h) =>
					BadgeButton(h, { ...options, caps: true })
						.on("click", "Removed")
						.children("x"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => badge(h, { pill: true, href: "/services/a" }, ["svc"]),
				(h) => BadgeLink(h, { pill: true, href: "/services/a" }).children("svc"),
			),
		).toBeNull()
	})

	it("separators", async () => {
		expect(
			await parityDifference(
				(h) => separator(h, "vertical", "h-4"),
				(h) => Separator(h, "vertical", "h-4"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => subtleSeparator(h, "horizontal"),
				(h) => SubtleSeparator(h, "horizontal"),
			),
		).toBeNull()
	})

	it("avatars with and without an image", async () => {
		expect(
			await parityDifference(
				(h) => avatarFallback(h, {}, "DM"),
				(h) => AvatarFallback(h, {}, "DM"),
			),
		).toBeNull()
		const options = {
			corners: "square",
			fill: "muted",
			size: "sm",
			className: "size-6",
			fallbackClassName: "text-2xs",
			imageUrl: "https://example.com/a.png",
			imageLabel: "Acme",
			imageClassName: "object-cover",
		} as const
		expect(
			await parityDifference(
				(h) => avatarFallback(h, options, "AC"),
				(h) => AvatarFallback(h, options, "AC"),
			),
		).toBeNull()
	})
})

describe("eyebrow parity", () => {
	it("variants, hints, icons and elements", async () => {
		for (const options of [
			{},
			{ variant: "overline", tone: "error", size: "micro", as: "h3", className: "mb-2" },
			{ icon: "BoltIcon", as: "div" },
			{ icon: "BoltIcon" },
			{ as: "ul" },
		] as const) {
			expect(
				await parityDifference(
					(h) => eyebrow(h, options, ["Window (5m)", icon(h, "BoltIcon")]),
					(h) => Eyebrow(h, options, ["Window (5m)", Icon(h, "BoltIcon")]),
				),
			).toBeNull()
		}
	})
})

describe("empty parity", () => {
	it("the parts and both media variants", async () => {
		for (const variant of ["default", "icon"] as const) {
			expect(
				await parityDifference(
					(h) =>
						empty(
							h,
							[
								emptyMedia(h, { variant, className: "mb-2" }, [icon(h, "BoltIcon")]),
								emptyHeader(h, [
									emptyTitle(h, ["None"]),
									emptyDescription(h, ["Nothing yet"], "text-xs"),
								]),
								emptyContent(h, ["Go"]),
							],
							"p-2",
						),
					(h) =>
						Empty(h, "p-2").children(
							EmptyMedia(h, { variant, className: "mb-2" }).children(Icon(h, "BoltIcon")),
							EmptyHeader(h).children(
								EmptyTitle(h).children("None"),
								EmptyDescription(h, "text-xs").children("Nothing yet"),
							),
							EmptyContent(h).children("Go"),
						),
				),
			).toBeNull()
		}
	})
})

describe("panel parity", () => {
	it("frames, tones and elements", async () => {
		for (const options of [
			{},
			{ padded: true, tone: "muted", divided: true, className: "mt-2" },
			{ padded: "sm", edge: "subtle", as: "figure" },
			{ as: "pre" },
		] as const) {
			expect(
				await parityDifference(
					(h) => panel(h, options, ["Body"]),
					(h) => Panel(h, options).children("Body"),
				),
			).toBeNull()
		}
	})

	it("headers, titles and bodies", async () => {
		expect(
			await parityDifference(
				(h) => panelHeader(h, { title: "Latency" }),
				(h) => PanelHeader(h, { title: "Latency" }),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					panelHeader(h, {
						title: "Latency",
						description: "p95 by service",
						scope: h.span([], ["api"]),
						action: h.button([], ["Edit"]),
						divided: false,
						className: "px-2",
					}),
				(h) =>
					PanelHeader(h, {
						title: "Latency",
						description: "p95 by service",
						scope: h.span("api"),
						action: h.button("Edit"),
						divided: false,
						className: "px-2",
					}),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => panelHeader(h, { children: [h.span([], ["Custom"])], action: null }),
				(h) => PanelHeader(h, { content: h.span("Custom"), action: null }),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					h.div(
						[],
						[panelTitle(h, ["T"], "mb-1"), panelBody(h, ["B"], "p-1"), panelChartBody(h, ["C"])],
					),
				(h) =>
					h.div(
						PanelTitle(h, "mb-1").children("T"),
						PanelBody(h, "p-1").children("B"),
						PanelChartBody(h).children("C"),
					),
			),
		).toBeNull()
	})
})
