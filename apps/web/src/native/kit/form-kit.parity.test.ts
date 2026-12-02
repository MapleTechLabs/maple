import { effectUiHtml } from "@maple/views/parity/render"
import { pipe, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { DESTINATION_ID, destinationRow } from "../../page/kit/alert-test-rows"
import { Icon } from "@maple/views/kit/Icon"
import { FormActionBar, FormCard, FormScrollArea, FormSection, ManagersOnlyPage } from "./FormSection"
import { DestinationPicker, PickList } from "./PickList"

const baselineSeen = new Map<string, number>()
/** The next baseline of this test: its Foldkit original's HTML, stored before that view was deleted. */
const baselinePath = () => {
	const name = pipe(
		expect.getState().currentTestName ?? "",
		Str.toLowerCase,
		Str.replace(/[^a-z0-9]+/g, "-"),
		Str.replace(/^-|-$/g, ""),
	)
	const index = baselineSeen.get(name) ?? 0
	baselineSeen.set(name, index + 1)
	return `__parity__/form-kit-${name}-${index}.html`
}
const expectHeld = async (view: Parameters<typeof effectUiHtml>[0]) =>
	expect(await effectUiHtml(view)).toMatchFileSnapshot(baselinePath())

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
			await expectHeld((h) => FormSection(h, options, [h.div.children("Body")]))
		}
	})

	it("draws the scroller and the card", async () => {
		await expectHeld((h) =>
			FormScrollArea(h, [FormCard(h, [h.div.children("A"), h.div.children("B")], "max-w-3xl")], "pt-2"),
		)
	})

	it("draws the action bar ready, blocked and with a notice", async () => {
		const cases = [
			{ issues: [] },
			{ issues: ["Name the SLO.", "Pick a service."], widthClass: "max-w-3xl" },
		]
		for (const options of cases) {
			await expectHeld((h) =>
				FormActionBar(h, {
					...options,
					notice: h.div.children("Failed"),
					actions: [h.span.children("Save")],
				}),
			)
		}
	})

	it("draws the page a viewer without the permission sees", async () => {
		const options = {
			header: { title: "New SLO", description: "Objectives." },
			permission: "slos:manage" as const,
			back: { href: "/alerts", label: "Back to SLOs" },
		}
		await expectHeld((h) => ManagersOnlyPage(h, options))
	})

	it("draws a destination pick: loading, empty, chosen and unavailable", async () => {
		const cases = [
			{ rows: null, selectedIds: [DESTINATION_ID] },
			{ rows: ROWS, selectedIds: [] },
			{ rows: ROWS, selectedIds: [DESTINATION_ID], context: "step 2" },
			{ rows: [], selectedIds: [DESTINATION_ID], isDisabled: true },
		]
		for (const options of cases) {
			await expectHeld((h) =>
				DestinationPicker(h, {
					...options,
					menuId: MENU,
					onPick: () => null,
					onRemove: () => null,
					emptyText: "Nobody yet.",
				}),
			)
		}
	})

	it("draws an ordered pick with its move buttons and details", async () => {
		await expectHeld((h) =>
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
		)
	})
})
