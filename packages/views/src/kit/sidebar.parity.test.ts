import { baselineDifference } from "../parity/baseline"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import {
	SidebarContent,
	SidebarDesktop,
	SidebarFooter,
	SidebarGroup,
	SidebarGroupAction,
	SidebarGroupContent,
	SidebarGroupLabel,
	SidebarGroupToggle,
	SidebarHeader,
	SidebarInset,
	SidebarMenu,
	SidebarMenuBadge,
	SidebarMenuButton,
	SidebarMenuItem,
	SidebarMenuSub,
	SidebarMenuSubButton,
	SidebarMobile,
	SidebarRail,
	SidebarSeparator,
	SidebarTrigger,
	SidebarWrapper,
} from "./Sidebar"

describe("sidebar frame parity", () => {
	it("wrapper, desktop states, inset, rail and trigger", async () => {
		for (const className of [undefined, "min-h-0"]) {
			expect(await baselineDifference((h) => SidebarWrapper(h, className).children("x"))).toBeNull()
			expect(await baselineDifference((h) => SidebarInset(h, className).children("page"))).toBeNull()
		}
		for (const state of ["expanded", "collapsed"] as const) {
			for (const [className, isInstant] of [
				[undefined, false],
				["border-r", true],
			] as const) {
				expect(
					await baselineDifference((h) =>
						SidebarDesktop(h, { state, className, isInstant }, ["nav"]),
					),
				).toBeNull()
			}
			expect(
				await baselineDifference((h) => SidebarTrigger(h, { state, className: "-ml-1" })),
			).toBeNull()
		}
		expect(await baselineDifference((h) => SidebarRail(h).on("click", "Toggled"))).toBeNull()
	})

	it("mobile sheet and the scrolling content", async () => {
		expect(
			await baselineDifference((h) =>
				SidebarMobile(h, { id: "nav", onDismiss: "Dismissed" }, [h.nav.children("Logs")]),
			),
		).toBeNull()
		expect(
			await baselineDifference((h) =>
				SidebarContent(h, [h.nav.children("Logs")]).attr("data-measure", ""),
			),
		).toBeNull()
	})

	it("header, footer, groups, labels, actions, separator, menu and badge", async () => {
		for (const className of [undefined, "px-1"]) {
			expect(
				await baselineDifference((h) =>
					SidebarGroup(h, className).children(
						SidebarHeader(h, className).children("head"),
						SidebarGroupLabel(h, className).children("Explore"),
						SidebarGroupAction(h, { ariaLabel: "Add", className }).children("+"),
						SidebarGroupContent(h).children(
							SidebarMenu(h, className).children(
								SidebarMenuItem(h, className).children(
									SidebarMenuBadge(h, className).children("3"),
								),
							),
						),
						SidebarSeparator(h),
						SidebarFooter(h).children("foot"),
					),
				),
			).toBeNull()
		}
	})

	it("group toggle expanded and folded", async () => {
		for (const isExpanded of [true, false]) {
			expect(
				await baselineDifference((h) =>
					SidebarGroupToggle(h, { label: "Pinned", isExpanded, controlsId: "pinned" }).on(
						"click",
						"Toggled",
					),
				),
			).toBeNull()
		}
	})
})

describe("sidebar menu parity", () => {
	it("menu button: button, plain anchor, router link active and not, sizes, rails, tooltip, slot", async () => {
		for (const options of [
			{},
			{ size: "lg", isActive: true, rail: "active", className: "gap-3" },
			{ size: "sm", rail: "lane", hasTooltip: true, slot: "dropdown-menu-trigger" },
			{ href: "#/logs" },
			{ link: { href: "/logs", currentPath: "/logs" }, isActive: true },
			{ link: { href: "/logs", currentPath: "/logs/abc" }, hasActiveChild: true },
			{ link: { href: "/logs", currentPath: "/traces" } },
		] as const) {
			expect(await baselineDifference((h) => SidebarMenuButton(h, options).children("Logs"))).toBeNull()
		}
	})

	it("sub menu: marker offsets with group gaps, no active row, sub buttons", async () => {
		for (const activeAt of [-1, 0, 3]) {
			const rows = Arr.map([0, 1, 2, 3], (index) => ({
				isActive: index === activeAt,
				startsGroup: index === 2,
			}))
			expect(
				await baselineDifference((h) =>
					SidebarMenuSub(
						h,
						"ml-2",
						Arr.map(rows, (row, index) => ({
							...row,
							children: [
								SidebarMenuSubButton(
									h,
									index === 0
										? { isActive: row.isActive, href: "#/a" }
										: {
												isActive: row.isActive,
												className: "pr-1",
												link: { href: `/s/${index}`, currentPath: "/s/3" },
											},
								).children(`Row ${index}`),
							],
						})),
					),
				),
			).toBeNull()
		}
	})
})
