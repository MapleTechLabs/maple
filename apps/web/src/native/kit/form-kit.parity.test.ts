import { parityDifference } from "@maple/views/parity/render"
import { icon } from "@maple/views/ui/icon"
import * as FoldkitMenu from "@maple/views/ui/menu"
import { describe, expect, it } from "vitest"
import { destinationPicker } from "../../page/kit/destination-picker"
import {
	formActionBar,
	formCard,
	formScrollArea,
	formSection,
	managersOnlyPage,
} from "../../page/kit/form-section"
import { pickList } from "../../page/kit/pick-list"
import { DESTINATION_ID, destinationRow } from "../../page/kit/alert-test-rows"
import { Icon } from "@maple/views/kit/Icon"
import { FormActionBar, FormCard, FormScrollArea, FormSection, ManagersOnlyPage } from "./FormSection"
import { DestinationPicker, PickList } from "./PickList"

const MENU = "parity-picker"
const OTHER_ID = "0199a001-0000-7000-8000-000000000002"
const ROWS = [destinationRow(), destinationRow({ id: OTHER_ID, name: "Pager" })]

describe("form kit parity", () => {
	it("draws a section, compact or not, with and without a hint", async () => {
		const cases = [
			{ title: "Name" },
			{ title: "Target", hint: "Rolling", isCompact: true },
			{ title: "Window", className: "py-2" },
		]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) => formSection(h, options, [h.div([], ["Body"])]),
					(h) => FormSection(h, options, [h.div.children("Body")]),
				),
			).toBeNull()
		}
	})

	it("draws the scroller and the card", async () => {
		expect(
			await parityDifference(
				(h) =>
					formScrollArea(
						h,
						[formCard(h, [h.div([], ["A"]), h.div([], ["B"])], "max-w-3xl")],
						"pt-2",
					),
				(h) =>
					FormScrollArea(
						h,
						[FormCard(h, [h.div.children("A"), h.div.children("B")], "max-w-3xl")],
						"pt-2",
					),
			),
		).toBeNull()
	})

	it("draws the action bar ready, blocked and with a notice", async () => {
		const cases = [
			{ issues: [] },
			{ issues: ["Name the SLO.", "Pick a service."], widthClass: "max-w-3xl" },
		]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) =>
						formActionBar(h, {
							...options,
							notice: h.div([], ["Failed"]),
							actions: [h.span([], ["Save"])],
						}),
					(h) =>
						FormActionBar(h, {
							...options,
							notice: h.div.children("Failed"),
							actions: [h.span.children("Save")],
						}),
				),
			).toBeNull()
		}
	})

	it("draws the page a viewer without the permission sees", async () => {
		const options = {
			header: { title: "New SLO", description: "Objectives." },
			permission: "slos:manage" as const,
			back: { href: "/alerts", label: "Back to SLOs" },
		}
		expect(
			await parityDifference(
				(h) => managersOnlyPage(h, options),
				(h) => ManagersOnlyPage(h, options),
			),
		).toBeNull()
	})

	it("draws a destination pick: loading, empty, chosen and unavailable", async () => {
		const cases = [
			{ rows: null, selectedIds: [DESTINATION_ID] },
			{ rows: ROWS, selectedIds: [] },
			{ rows: ROWS, selectedIds: [DESTINATION_ID], context: "step 2" },
			{ rows: [], selectedIds: [DESTINATION_ID], isDisabled: true },
		]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) =>
						destinationPicker(h, {
							...options,
							menu: FoldkitMenu.init(MENU),
							toMenuMessage: () => null,
							onRemove: () => null,
							emptyText: "Nobody yet.",
						}),
					(h) =>
						DestinationPicker(h, {
							...options,
							menuId: MENU,
							onPick: () => null,
							onRemove: () => null,
							emptyText: "Nobody yet.",
						}),
				),
			).toBeNull()
		}
	})

	it("draws an ordered pick with its move buttons and details", async () => {
		expect(
			await parityDifference(
				(h) =>
					pickList(h, {
						entries: [
							{
								key: "a",
								label: "Ann",
								media: icon(h, "UserIcon"),
								detail: "on call",
								removeLabel: "Remove Ann",
								onRemove: null,
								move: { up: null, down: "down", context: "layer 1" },
							},
						],
						emptyText: "Nobody",
						menu: FoldkitMenu.init(MENU),
						toMenuMessage: () => null,
						addEntries: [],
						addLabel: "Add person",
					}),
				(h) =>
					PickList(h, {
						menuId: MENU,
						entries: [
							{
								key: "a",
								label: "Ann",
								media: Icon(h, "UserIcon"),
								detail: "on call",
								removeLabel: "Remove Ann",
								onRemove: null,
								move: { up: null, down: "down", context: "layer 1" },
							},
						],
						emptyText: "Nobody",
						addEntries: [],
						addLabel: "Add person",
						onPick: () => null,
					}),
			),
		).toBeNull()
	})
})
