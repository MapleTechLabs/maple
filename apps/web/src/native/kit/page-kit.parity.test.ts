import { button } from "@maple/views/ui/button"
import { Button } from "@maple/views/kit/Button"
import { effectUiHtml, parityDifference } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import {
	filterRailDescription,
	filterRailTitle,
	RIGHT_RAIL_DESCRIPTION,
	RIGHT_RAIL_TITLE,
} from "@maple/views/ui/page-rails"
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { pageRailSheet } from "../../page/kit/page-rail-sheet"
import { FILTER_SHEET_ID, RIGHT_SHEET_ID } from "../../shell/model"
import { dashboardPage, type DashboardPageOptions as FoldkitOptions } from "../../page/kit/dashboard-page"
import { detailTitle, detailTitleSkeleton } from "../../page/kit/detail-header"
import { relativeTime, listRelativeTime } from "../../page/kit/relative-time"
import { resourceNotFound } from "../../page/kit/resource-not-found"
import { sectionHeading } from "../../page/kit/section-heading"
import { gatedControl } from "../../page/kit/session-grants"
import { DashboardPage, RailSheet } from "./DashboardPage"
import { DetailTitle, DetailTitleSkeleton } from "./DetailHeader"
import { GatedControl } from "./GatedControl"
import { ListRelativeTime, RelativeTime } from "./RelativeTime"
import { ResourceNotFound } from "./ResourceNotFound"
import { SectionHeading } from "./SectionHeading"

const EPOCH = Date.UTC(2026, 10, 6, 14, 2, 31)

type Flags = Pick<
	FoldkitOptions,
	| "filtersWidth"
	| "filtersLabel"
	| "title"
	| "scrollClassName"
	| "width"
	| "gap"
	| "rightPanelWidth"
	| "fill"
	| "isScrolled"
	| "unpinHeaderOnMobile"
>

describe("dashboard page parity", () => {
	const flagCases: ReadonlyArray<Flags> = [
		{},
		{ title: "Services" },
		{ title: "Services", width: "narrow", gap: "md", scrollClassName: "pt-2", isScrolled: true },
		{ width: "full", gap: "lg", unpinHeaderOnMobile: true },
		{ fill: true, unpinHeaderOnMobile: true, filtersWidth: "w-64", filtersLabel: "Settings" },
		{ width: "settings", rightPanelWidth: "w-80" },
	]

	it("plain options across widths, gaps and fill", async () => {
		for (const flags of flagCases) {
			expect(
				await parityDifference(
					(h) => dashboardPage(h, flags, [h.div([], ["Body"])]),
					(h) => DashboardPage(h, flags, [h.div("Body")]),
				),
			).toBeNull()
		}
	})

	it("every slot filled", async () => {
		for (const flags of flagCases) {
			expect(
				await parityDifference(
					(h) =>
						dashboardPage(
							h,
							{
								...flags,
								filters: h.div([], ["Filters"]),
								description: "All services",
								actions: h.span([], ["Act"]),
								tabs: h.nav([], ["Tabs"]),
								sticky: h.div([], ["Chart"]),
								rightPanel: h.div([], ["Panel"]),
							},
							[h.div([], ["Body"])],
						),
					(h) =>
						DashboardPage(
							h,
							{
								...flags,
								filters: h.div("Filters"),
								description: "All services",
								actions: h.span("Act"),
								tabs: h.nav("Tabs"),
								sticky: h.div("Chart"),
								rightPanel: h.div("Panel"),
							},
							[h.div("Body")],
						),
				),
			).toBeNull()
		}
	})

	it("custom title content and header", async () => {
		expect(
			await parityDifference(
				(h) => dashboardPage(h, { titleContent: h.span([], ["Custom"]) }, [h.div([], ["x"])]),
				(h) => DashboardPage(h, { titleContent: h.span("Custom") }, [h.div("x")]),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => dashboardPage(h, { actions: h.span([], ["Only actions"]) }, [h.div([], ["x"])]),
				(h) => DashboardPage(h, { actions: h.span("Only actions") }, [h.div("x")]),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					dashboardPage(h, { header: h.header([], ["Own"]), title: "Ignored" }, [h.div([], ["x"])]),
				(h) => DashboardPage(h, { header: h.header("Own"), title: "Ignored" }, [h.div("x")]),
			),
		).toBeNull()
	})
})

describe("detail header parity", () => {
	it("titles with each option", async () => {
		expect(
			await parityDifference(
				(h) => detailTitle(h, { title: ["checkout"] }),
				(h) => DetailTitle(h, { title: ["checkout"] }),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					detailTitle(h, {
						kind: ["Pod", null, "", h.span([], ["k8s"])],
						title: ["web-", "1"],
						titleText: "web-1",
						leading: h.span([], ["o"]),
						adornment: [h.span([], ["Live"]), h.span([], ["Pinned"])],
						trailing: h.span([], ["3"]),
						description: ["A pod."],
						meta: [h.span([], ["ns"])],
						mono: true,
					}),
				(h) =>
					DetailTitle(h, {
						kind: ["Pod", null, "", h.span("k8s")],
						title: ["web-", "1"],
						titleText: "web-1",
						leading: h.span("o"),
						adornment: [h.span("Live"), h.span("Pinned")],
						trailing: h.span("3"),
						description: ["A pod."],
						meta: [h.span("ns")],
						mono: true,
					}),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					detailTitle(h, {
						kind: [null],
						title: ["Untitled dashboard"],
						placeholder: true,
						renamable: true,
						adornment: h.span([], ["Draft"]),
						description: [],
						meta: [],
						titleAttributes: [h.Role("button"), h.Tabindex(0), h.OnClick("Clicked")],
					}),
				(h) =>
					DetailTitle(h, {
						kind: [null],
						title: ["Untitled dashboard"],
						placeholder: true,
						renamable: true,
						adornment: h.span("Draft"),
						description: [],
						meta: [],
						titleAttributes: { role: "button", tabindex: "0" },
						onTitleClick: "Clicked",
						onTitleKey: (key) => (key === "Enter" ? "Clicked" : undefined),
					}),
			),
		).toBeNull()
	})

	it("skeletons with and without meta", async () => {
		for (const hasMeta of [true, false]) {
			expect(
				await parityDifference(
					(h) => detailTitleSkeleton(h, hasMeta),
					(h) => DetailTitleSkeleton(h, hasMeta),
				),
			).toBeNull()
		}
	})
})

describe("relative time parity", () => {
	it("each variant, prefix and trigger", async () => {
		for (const options of [
			{ value: EPOCH, nowMs: EPOCH + 3_600_000, timeZone: "UTC" },
			{
				value: EPOCH,
				nowMs: EPOCH + 90_000,
				timeZone: "UTC",
				variant: "short",
				mono: true,
				className: "ml-1",
			},
			{
				value: EPOCH,
				nowMs: EPOCH + 9 * 86_400_000,
				timeZone: "Europe/Berlin",
				variant: "orDate",
				prefix: "seen",
			},
		] as const) {
			expect(
				await parityDifference(
					(h) => relativeTime(h, options),
					(h) => RelativeTime(h, options),
				),
			).toBeNull()
		}
		// Foldkit's `trigger` is a Submodel's ChildAttribute, which a test cannot build: check the port alone.
		const custom = await effectUiHtml((h) =>
			RelativeTime(h, {
				value: EPOCH,
				nowMs: EPOCH,
				timeZone: "UTC",
				trigger: { "data-tooltip": "x" },
			}),
		)
		expect(custom).toContain('data-tooltip="x"')
		expect(custom).not.toContain("data-tooltip-instant")
		expect(
			await parityDifference(
				(h) =>
					listRelativeTime(h, {
						value: EPOCH,
						nowMs: EPOCH + 5000,
						timeZone: "UTC",
						variant: "short",
					}),
				(h) =>
					ListRelativeTime(h, {
						value: EPOCH,
						nowMs: EPOCH + 5000,
						timeZone: "UTC",
						variant: "short",
					}),
			),
		).toBeNull()
	})
})

describe("resource not found parity", () => {
	it("minimal and full", async () => {
		expect(
			await parityDifference(
				(h) => resourceNotFound(h, { title: "Not found" }),
				(h) => ResourceNotFound(h, { title: "Not found" }),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					resourceNotFound(h, {
						title: "Trace not found",
						description: ["No trace ", h.code([], ["abc"]), "."],
						icon: h.span([], ["?"]),
						back: { href: "/traces", label: "Back to traces" },
						className: "mt-4",
					}),
				(h) =>
					ResourceNotFound(h, {
						title: "Trace not found",
						description: ["No trace ", h.code("abc"), "."],
						icon: h.span("?"),
						back: { href: "/traces", label: "Back to traces" },
						className: "mt-4",
					}),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => resourceNotFound(h, { title: "Gone", description: "It was deleted." }),
				(h) => ResourceNotFound(h, { title: "Gone", description: "It was deleted." }),
			),
		).toBeNull()
	})
})

describe("section heading parity", () => {
	it("title and eyebrow variants with each option", async () => {
		for (const variant of ["title", "eyebrow"] as const) {
			expect(
				await parityDifference(
					(h) => sectionHeading(h, { title: "Members", variant }),
					(h) => SectionHeading(h, { title: "Members", variant }),
				),
			).toBeNull()
			expect(
				await parityDifference(
					(h) =>
						sectionHeading(h, {
							title: "Members",
							variant,
							hint: "people in the org",
							count: "12",
							badge: h.span([], ["New"]),
							as: "h3",
							id: "members",
							className: "mt-4",
						}),
					(h) =>
						SectionHeading(h, {
							title: "Members",
							variant,
							hint: "people in the org",
							count: "12",
							badge: h.span("New"),
							as: "h3",
							id: "members",
							className: "mt-4",
						}),
				),
			).toBeNull()
			expect(
				await parityDifference(
					(h) =>
						sectionHeading(h, {
							title: "Rules",
							variant,
							actions: h.span([], ["Add"]),
							className: "mb-2",
							count: h.span([], ["3"]),
						}),
					(h) =>
						SectionHeading(h, {
							title: "Rules",
							variant,
							actions: h.span("Add"),
							className: "mb-2",
							count: h.span("3"),
						}),
				),
			).toBeNull()
		}
	})
})

describe("gated control parity", () => {
	it("enabled with the permission, locked without it", async () => {
		for (const grants of [["alerts:manage"], []] as const) {
			expect(
				await parityDifference(
					(h) =>
						gatedControl(h, { grants }, "alerts:manage", (isDisabled) =>
							button(h, { isDisabled }, ["New rule"]),
						),
					(h) =>
						GatedControl(h, { grants }, "alerts:manage", (isDisabled) =>
							Button(h, { isDisabled }, ["New rule"]),
						),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) =>
					gatedControl(h, { grants: [] }, "slos:manage", () => h.span([], ["x"]), {
						className: "w-full",
					}),
				(h) =>
					GatedControl(h, { grants: [] }, "slos:manage", () => h.span("x"), {
						className: "w-full",
					}),
			),
		).toBeNull()
	})
})

describe("rail sheet parity", () => {
	it("each rail below lg, open, as the shell draws a Foldkit page's", async () => {
		const cases = [
			{ side: "left", label: Option.none<string>() },
			{ side: "left", label: Option.some("Settings") },
			{ side: "right", label: Option.none<string>() },
		] as const
		for (const { side, label } of cases) {
			const id = side === "left" ? FILTER_SHEET_ID : RIGHT_SHEET_ID
			expect(
				await parityDifference(
					(h) =>
						pageRailSheet(
							h,
							{
								sheet: FoldkitDialog.init(id, "sheet", { isOpen: true }),
								side,
								title: side === "left" ? filterRailTitle(label) : RIGHT_RAIL_TITLE,
								description:
									side === "left" ? filterRailDescription(label) : RIGHT_RAIL_DESCRIPTION,
								toParentMessage: (message) => message,
							},
							[h.div([], ["Rail"])],
						),
					(h) => RailSheet(h, { side, label, open: true, onClose: "Closed" }, h.div("Rail")),
				),
			).toBeNull()
		}
	})

	it("below lg the rails leave the body for their sheets, drawn only while open", async () => {
		const html = await effectUiHtml((h) =>
			DashboardPage(
				h,
				{
					filters: h.div("Filters"),
					rightPanel: h.div("Panel"),
					rails: { isSheet: true, open: "filters", onClose: "Closed" },
				},
				[h.div("Body")],
			),
		)
		expect(html).not.toContain('data-slot="page-filter-sidebar"')
		expect(html).not.toContain('data-slot="page-right-sidebar"')
		expect(html).toContain(`id="${FILTER_SHEET_ID}-popup"`)
		expect(html).toContain("Filters")
		expect(html).not.toContain("Panel")
	})
})
