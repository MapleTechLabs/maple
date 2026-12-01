// @effect-diagnostics experimentalApiUsage:off
import { Option } from "effect"
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import {
	menuCheckableItem,
	menuGroup,
	menuItem,
	menuLabel,
	menuPopup,
	menuRadioGroup,
	menuSeparator,
	menuShortcut,
	menuSubTrigger,
	menuTriggerAttributes,
} from "../ui/dropdown-menu"
import {
	MenuCheckableItem,
	MenuGroup,
	MenuItem,
	MenuLabel,
	MenuLinkItem,
	MenuPopup,
	MenuRadioGroup,
	MenuSeparator,
	MenuShortcut,
	MenuSubTrigger,
	menuTriggerAttributes as menuTriggerAttrs,
} from "./DropdownMenu"

const position = {
	x: 12,
	y: 40,
	side: "bottom",
	align: "start",
	availableWidth: 800,
	availableHeight: 600,
	anchorWidth: 32,
	anchorHeight: 24,
	transformOrigin: "0px -4px",
	anchor: { x: 10, y: 10, width: 32, height: 24 },
} as const

describe("dropdown menu parity", () => {
	it("the trigger attributes, closed and open", async () => {
		for (const isOpen of [false, true]) {
			expect(
				await parityDifference(
					(h) =>
						h.button(menuTriggerAttributes(h, { id: "t", isOpen, onToggle: "Toggle" }), ["Open"]),
					(h) =>
						h.button
							.attrs(menuTriggerAttrs({ id: "t", isOpen }))
							.on("click", "Toggle")
							.children("Open"),
				),
			).toBeNull()
		}
	})

	it("the popup before and after it is measured", async () => {
		for (const maybePosition of [Option.none(), Option.some(position)]) {
			expect(
				await parityDifference(
					(h) =>
						menuPopup(
							h,
							{
								popupId: "p",
								triggerId: "t",
								side: "bottom",
								align: "end",
								className: "w-48",
								maybePosition,
								mount: h.Role("presentation"),
								onDismiss: "Dismiss",
								onKeyDown: () => Option.none(),
							},
							["Body"],
						),
					(h) =>
						MenuPopup(
							h,
							{
								popupId: "p",
								triggerId: "t",
								side: "bottom",
								align: "end",
								className: "w-48",
								maybePosition,
								onDismiss: "Dismiss",
								onKeyDown: () => undefined,
							},
							["Body"],
						),
				),
			).toBeNull()
		}
	})

	it("groups, labels, separators and shortcuts", async () => {
		for (const labelId of [undefined, "g-label"]) {
			expect(
				await parityDifference(
					(h) => menuGroup(h, labelId, [menuLabel(h, "g-label", ["Group"], "px-3")]),
					(h) =>
						MenuGroup(h, labelId, [
							MenuLabel(h, { id: "g-label", className: "px-3" }, ["Group"]),
						]),
				),
			).toBeNull()
			expect(
				await parityDifference(
					(h) => menuRadioGroup(h, labelId, [menuSeparator(h), menuShortcut(h, ["⌘K"])]),
					(h) => MenuRadioGroup(h, labelId, [MenuSeparator(h), MenuShortcut(h, ["⌘K"])]),
				),
			).toBeNull()
		}
	})

	it("an item in each state", async () => {
		for (const options of [
			{ id: "i0" },
			{ id: "i1", isHighlighted: true, variant: "destructive", className: "gap-3" },
			{ id: "i2", isHighlighted: false },
			{ id: "i3", isDisabled: true },
		] as const) {
			expect(
				await parityDifference(
					(h) => menuItem(h, { ...options, onHighlight: "Hover", onSelect: "Pick" }, ["Edit"]),
					(h) => MenuItem(h, { ...options, onHighlight: "Hover", onSelect: "Pick" }, ["Edit"]),
				),
			).toBeNull()
		}
	})

	it("an item as a link", async () => {
		expect(
			await parityDifference(
				(h) =>
					menuItem(h, { id: "l", href: "/docs", onHighlight: "Hover", isHighlighted: true }, [
						"Docs",
					]),
				(h) =>
					MenuLinkItem(h, { id: "l", href: "/docs", onHighlight: "Hover", isHighlighted: true }, [
						"Docs",
					]),
			),
		).toBeNull()
	})

	it("checkbox and radio items, checked and not, and a sub trigger", async () => {
		for (const kind of ["checkbox", "radio"] as const) {
			for (const isChecked of [false, true]) {
				expect(
					await parityDifference(
						(h) =>
							menuCheckableItem(
								h,
								{
									id: "c",
									isHighlighted: isChecked,
									onHighlight: "H",
									onSelect: "S",
									kind,
									isChecked,
								},
								["Wrap"],
							),
						(h) =>
							MenuCheckableItem(h, { id: "c", isHighlighted: isChecked, kind, isChecked }, [
								"Wrap",
							]),
					),
				).toBeNull()
			}
		}
		for (const isSubmenuOpen of [false, true]) {
			expect(
				await parityDifference(
					(h) =>
						menuSubTrigger(
							h,
							{
								id: "s",
								isHighlighted: isSubmenuOpen,
								onHighlight: "H",
								onSelect: "S",
								isSubmenuOpen,
							},
							["More"],
						),
					(h) =>
						MenuSubTrigger(h, { id: "s", isHighlighted: isSubmenuOpen, isSubmenuOpen }, ["More"]),
				),
			).toBeNull()
		}
	})
})
