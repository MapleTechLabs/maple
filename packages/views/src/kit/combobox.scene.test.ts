import { Html, HtmlCommand } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { AutocompleteView } from "./Autocomplete"
import {
	Combobox,
	ComboboxEvents,
	ComboboxMessage,
	type ComboboxProps,
	itemId,
	MountCombobox,
} from "./Combobox"
import { ComboboxPickerView } from "./ComboboxPicker"
import { type ChipsViewInputs, ComboboxChipsView, ComboboxView } from "./ComboboxView"

// Combobox: typing opens and filters the list, arrows set the active descendant, Enter picks.
// A multiple one toggles chips and stays open; a single one or an autocomplete fills the input and
// closes; the caller owns the selection, so a scene hands the new one back as props.

const SERVICES = ["checkout-svc", "payment-svc", "cart-svc", "search-svc", "api-gateway"]

const input = (name: string) => HtmlLocator.role("combobox", { name })
const option = (name: string) => HtmlLocator.role("option", { name })
const options = HtmlLocator.role("option")
const listbox = HtmlLocator.role("listbox")

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const chipsMount = (id: string) =>
	MountCombobox({
		slot: "combobox",
		anchorSelector: `[data-slot=combobox-chips]:has(> #${id}-input)`,
		positionSelector: undefined,
		returnFocusId: undefined,
		sideOffset: undefined,
	})

const chips = (props: ComboboxProps, inputs: Partial<ChipsViewInputs<never>> = {}) =>
	HtmlScene.make(Combobox, props, {
		elements: Html,
		view: (combobox, h) =>
			h.main.children(
				ComboboxChipsView(h, combobox, {
					items: props.items,
					ariaLabel: "Services",
					placeholder: "Add a service",
					emptyText: "No services found.",
					...inputs,
				}),
			),
	})

const services = (selected: ReadonlyArray<string>, initialOpen = false): ComboboxProps => ({
	id: "services",
	mode: "multiple",
	items: SERVICES,
	selected,
	initialOpen,
})

it("combobox scene (chips)", async () => {
	// typing opens and filters the list; arrows set the active descendant; Enter toggles it
	await run(
		Effect.gen(function* () {
			const s = yield* chips(services(["checkout-svc"]))
			s.type(input("Services"), "svc")
				.emitted(ComboboxEvents.ChangedInput({ value: "svc" }))
				.expectMount(chipsMount("services"))
				.resolve(HtmlCommand.WaitForPaint, undefined)
				.expect(options)
				.toHaveCount(4)
				.keydown(input("Services"), "ArrowDown")
				.expect(input("Services"))
				.toHaveAttribute("aria-activedescendant", itemId("services", 0))
				.expect(option("checkout-svc"))
				.toHaveAttribute("data-highlighted", "")
				.keydown(input("Services"), "ArrowDown")
				.keydown(input("Services"), "Enter")
				.emitted(
					ComboboxEvents.ChangedSelection({
						selected: ["checkout-svc", "payment-svc"],
						cause: "Entered",
					}),
				)
				// The caller keeps the new selection and hands it back; the list stays open.
				.props(services(["checkout-svc", "payment-svc"]))
				.expect(option("payment-svc"))
				.toHaveAttribute("aria-selected", "true")
			expect(s.get(input("Services")).props?.value).toBe("")
		}),
	)

	// no match shows the empty status; Escape closes
	await run(
		Effect.gen(function* () {
			const s = yield* chips(services([]))
			s.type(input("Services"), "zzz")
				.emitted(ComboboxEvents.ChangedInput({ value: "zzz" }))
				.expectMount(chipsMount("services"))
				.resolve(HtmlCommand.WaitForPaint, undefined)
				.expect(HtmlLocator.role("status"))
				.toHaveText("No services found.")
				.keydown(input("Services"), "Escape")
				.expectDefaultPrevented()
				.expect(Locator.attr("data-slot", "combobox-positioner"))
				.toHaveAttribute("data-ending-style", "")
				.resolve(HtmlCommand.WaitForAnimations, { found: true })
			expect(s.query(listbox)).toBeUndefined()
			// With no list open the key is the dialog's around it.
			s.keydown(input("Services"), "Escape").expectDefaultPrevented(false).expectIgnored()
		}),
	)
})

it("combobox scene (typed text as chips)", async () => {
	await run(
		Effect.gen(function* () {
			const typed = (selected: ReadonlyArray<string>) => ({ ...services(selected), acceptsTyped: true })
			const added = (selected: ReadonlyArray<string>) =>
				ComboboxEvents.ChangedSelection({ selected, cause: "Entered" })
			const s = yield* chips(typed([]))
			// Enter adds the text itself, not a suggestion that contains it. So does a comma.
			s.type(input("Services"), "svc")
				.emitted(ComboboxEvents.ChangedInput({ value: "svc" }))
				.expectMount(chipsMount("services"))
				.resolve(HtmlCommand.WaitForPaint, undefined)
				.keydown(input("Services"), "Enter")
				.emitted(added(["svc"]))
				.props(typed(["svc"]))
				.type(input("Services"), "edge")
				.emitted(ComboboxEvents.ChangedInput({ value: "edge" }))
				.keydown(input("Services"), ",")
				.emitted(added(["svc", "edge"]))
				.props(typed(["svc", "edge"]))
			expect(s.get(input("Services")).props?.value).toBe("")
			// Backspace in the empty input removes the last chip.
			s.keydown(input("Services"), "Backspace").emitted(
				ComboboxEvents.ChangedSelection({ selected: ["svc"], cause: "RemovedChip" }),
			)
		}),
	)
})

const searchMount = MountCombobox({
	slot: "autocomplete",
	anchorSelector: "[data-slot=autocomplete-input-group]:has(#search-input)",
	positionSelector: undefined,
	returnFocusId: undefined,
	sideOffset: undefined,
})

const autocomplete = (initialOpen: boolean) =>
	HtmlScene.make(
		Combobox,
		{ id: "search", mode: "autocomplete", items: SERVICES, selected: [], initialOpen },
		{
			elements: Html,
			view: (combobox, h) => {
				const parts = AutocompleteView(h, combobox, {
					items: SERVICES,
					ariaLabel: "Search services",
					placeholder: "Search",
					emptyText: "Nothing",
					hasClear: true,
				})
				return h.main.children(parts.field, parts.rest)
			},
		},
	)

describe("autocomplete scene", () => {
	it("a press outside closes the list; the clear button empties the input", () =>
		run(
			Effect.gen(function* () {
				const s = yield* autocomplete(true)
				s.expectMount(searchMount)
					.mounted(searchMount, ComboboxMessage.PressedOutside())
					.expect(input("Search services"))
					.toHaveAttribute("aria-expanded", "false")
					.resolve(HtmlCommand.WaitForAnimations, { found: true })
					.type(input("Search services"), "cart")
					.emitted(ComboboxEvents.ChangedInput({ value: "cart" }))
					.expectMount(searchMount)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.click(HtmlLocator.role("button", { name: "Clear" }))
					.emitted(ComboboxEvents.ChangedInput({ value: "" }))
				expect(s.query(HtmlLocator.role("button", { name: "Clear" }))).toBeUndefined()
			}),
		))
})

describe("combobox scene (single)", () => {
	it("the chevron opens on every item; Escape puts the value back; a click on an item picks it", () =>
		run(
			Effect.gen(function* () {
				const mount = MountCombobox({
					slot: "combobox",
					anchorSelector: "[data-slot=combobox-input-group]:has(#service-input)",
					positionSelector: undefined,
					returnFocusId: undefined,
					sideOffset: undefined,
				})
				const s = yield* HtmlScene.make(
					Combobox,
					{
						id: "service",
						mode: "single",
						items: SERVICES,
						selected: ["cart-svc"],
						highlightsSelected: true,
					},
					{
						elements: Html,
						view: (combobox, h) => {
							const parts = ComboboxView(h, combobox, {
								items: SERVICES,
								ariaLabel: "Service",
								placeholder: "Pick",
								emptyText: "None",
							})
							return h.main.children(parts.field, parts.rest)
						},
					},
				)
				s.expect(input("Service"))
					.toHaveAttribute("aria-expanded", "false")
					// A single combobox reading its value lists every item, its value highlighted.
					.click(input("Service"))
					.expectMount(mount)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.expect(options)
					.toHaveCount(5)
					.expect(option("cart-svc"))
					.toHaveAttribute("data-highlighted", "")
					.type(input("Service"), "pay")
					.emitted(ComboboxEvents.ChangedInput({ value: "pay" }))
					.expect(options)
					.toHaveCount(1)
					.keydown(input("Service"), "Escape")
					.resolve(HtmlCommand.WaitForAnimations, { found: true })
					.expect(input("Service"))
					.toHaveValue("cart-svc")
					.click(HtmlLocator.role("button", { name: "Show options" }))
					.expectMount(mount)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.click(option("search-svc"))
					.emitted(ComboboxEvents.ChangedValue({ value: "search-svc" }))
					.resolve(HtmlCommand.WaitForAnimations, { found: true })
				expect(s.get(input("Service")).props?.value).toBe("search-svc")
			}),
		))
})

describe("combobox picker scene", () => {
	it("the trigger opens an empty search on the pick; the caller filters; Enter picks", () =>
		run(
			Effect.gen(function* () {
				const mount = MountCombobox({
					slot: "combobox",
					anchorSelector: "#env-trigger",
					positionSelector: undefined,
					returnFocusId: "env-trigger",
					sideOffset: undefined,
				})
				const props = (items: ReadonlyArray<string>): ComboboxProps => ({
					id: "env",
					mode: "single",
					items,
					selected: ["cart-svc"],
					isUnfiltered: true,
				})
				const s = yield* HtmlScene.make(Combobox, props(SERVICES), {
					elements: Html,
					view: (combobox, h) =>
						h.main.children(
							ComboboxPickerView(h, combobox, {
								items: combobox.items,
								ariaLabel: "service",
								searchPlaceholder: "Search services",
								emptyText: "No services",
								trigger: ["cart-svc"],
							}),
						),
				})
				s.click(HtmlLocator.role("combobox", { name: "service" }))
					.expectMount(mount)
					.resolve(HtmlCommand.WaitForPaint, undefined)
					.expect(input("Search service"))
					.toHaveValue("")
					.expect(option("cart-svc"))
					.toHaveAttribute("data-highlighted", "")
					.expect(listbox)
					.toHaveAttribute("aria-activedescendant", itemId("env", 2))
					.type(input("Search service"), "pay")
					.emitted(ComboboxEvents.ChangedInput({ value: "pay" }))
					.props(props(["payment-svc"]))
					.keydown(input("Search service"), "ArrowDown")
					.keydown(input("Search service"), "Enter")
					.emitted(ComboboxEvents.ChangedValue({ value: "payment-svc" }))
					.resolve(HtmlCommand.WaitForAnimations, { found: true })
				expect(s.query(listbox)).toBeUndefined()
			}),
		))
})
