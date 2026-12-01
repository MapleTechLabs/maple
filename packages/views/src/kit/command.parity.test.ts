// @effect-diagnostics experimentalApiUsage:off
import { describe, expect, it } from "vitest"
import { parityDifference, definedFields } from "../parity/render"
import * as Combobox from "../ui/combobox"
import {
	commandEmpty,
	commandFooter,
	commandGroup,
	commandHiddenInput,
	commandHints,
	commandInput,
	commandItem,
	commandList,
	commandListbox,
	commandOption,
} from "../ui/command"
import {
	CommandEmpty,
	CommandFooter,
	CommandGroup,
	type CommandGroupData,
	CommandHiddenInput,
	CommandHints,
	CommandInput,
	CommandItem,
	CommandLinkItem,
	CommandList,
	CommandListbox,
	CommandOption,
	commandValues,
} from "./Command"
import { standInParts } from "./testing/combobox-parts"

describe("command parity", () => {
	it("a row: plain, highlighted with a shortcut sequence, with leading, body and trailing", async () => {
		const model = { ...Combobox.init("palette", "single"), highlighted: 1 }
		const rows = [
			{ index: 0, foldkit: { title: "Go to traces" }, className: undefined },
			{ index: 1, foldkit: { title: "Logs", value: "logs", shortcut: "G L" }, className: "h-9" },
		] as const
		for (const row of rows) {
			expect(
				await parityDifference(
					(h) =>
						commandItem(
							h,
							model,
							row.foldkit,
							row.index,
							(message) => message,
							definedFields({
								itemClassName: row.className,
							}),
						),
					(h) =>
						CommandItem(h, {
							listboxId: "palette",
							index: row.index,
							isHighlighted: model.highlighted === row.index,
							item: row.foldkit,
							className: row.className,
						}),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) =>
					commandItem(
						h,
						model,
						{
							title: "Checkout",
							href: "/services/checkout",
							leading: h.span([h.Class("size-2")], []),
							body: [h.span([], ["Checkout"]), h.span([], ["service"])],
							trailing: h.b([], ["new"]),
						},
						2,
						(message) => message,
						{},
					),
				(h) =>
					CommandLinkItem(h, {
						listboxId: "palette",
						index: 2,
						isHighlighted: false,
						href: "/services/checkout",
						item: {
							title: "Checkout",
							leading: h.span.class("size-2"),
							body: [h.span.children("Checkout"), h.span.children("service")],
							trailing: h.b.children("new"),
						},
					}),
			),
		).toBeNull()
	})

	it("a group, the footer with its hints, and the bare list parts", async () => {
		expect(
			await parityDifference(
				(h) =>
					commandGroup(h, { labelId: "g1", label: "Pages" }, [
						commandOption(h, { className: "px-3" }, []),
					]),
				(h) =>
					CommandGroup(h, { labelId: "g1", label: "Pages" }, [
						CommandOption(h, { className: "px-3" }, []),
					]),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => commandFooter(h, commandHints(h), "justify-between"),
				(h) => CommandFooter(h, { className: "justify-between" }, CommandHints(h)),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => commandListbox(h, { className: "max-h-60" }, [commandEmpty(h, {}, ["No results"])]),
				(h) => CommandListbox(h, { className: "max-h-60" }, [CommandEmpty(h, {}, ["No results"])]),
			),
		).toBeNull()
	})
})

type Palette = Readonly<{ inputValue?: string; highlighted?: number | null; isUnfiltered?: boolean }>

/** The palette's Foldkit Model: an inline autocomplete, always open. */
const foldkitPalette = (state: Palette): Combobox.Model => ({
	...Combobox.init("palette", "autocomplete", { isOpen: true }),
	inputValue: state.inputValue ?? "",
	highlighted: state.highlighted ?? null,
})

/** The same palette as a combobox's parts, over the groups' values. */
const effectPalette = (state: Palette, groups: ReadonlyArray<CommandGroupData<unknown>>) => {
	const model = foldkitPalette(state)
	return standInParts({
		id: model.id,
		mode: "autocomplete",
		items: commandValues(groups),
		selected: [],
		isUnfiltered: state.isUnfiltered,
		phase: "open",
		generation: 0,
		side: model.side,
		align: model.align,
		inputValue: model.inputValue,
		highlighted: model.highlighted,
	})
}

describe("command palette parity", () => {
	it("the input: its name from the placeholder or given, with or without the dismiss button", async () => {
		const cases = [
			{ placeholder: "Search…", ariaLabel: undefined, hasDismissButton: undefined, inputValue: "" },
			{
				placeholder: "Search…",
				ariaLabel: "Search commands and pages",
				hasDismissButton: true,
				inputValue: "trac",
			},
		] as const
		for (const c of cases) {
			const options = {
				placeholder: c.placeholder,
				ariaLabel: c.ariaLabel,
				hasDismissButton: c.hasDismissButton,
			}
			expect(
				await parityDifference(
					(h) =>
						commandInput(
							h,
							foldkitPalette({ inputValue: c.inputValue }),
							{ ...options, groups: [] },
							(message) => message,
						),
					(h) => CommandInput(h, effectPalette({ inputValue: c.inputValue }, []), options),
				),
			).toBeNull()
		}
	})

	it("the hidden input", async () => {
		expect(
			await parityDifference(
				(h) => commandHiddenInput(h, foldkitPalette({ inputValue: "logs" })),
				(h) => CommandHiddenInput(h, effectPalette({ inputValue: "logs" }, [])),
			),
		).toBeNull()
	})

	it("the list: groups and loose items, filtered by the input, highlighted, links, empty", async () => {
		const groupsOf = <H>(
			leading: H,
		): ReadonlyArray<{
			label?: string
			labelLeading?: H
			labelClassName?: string
			items: ReadonlyArray<{ title: string; value?: string; shortcut?: string; href?: string }>
		}> => [
			{ items: [{ title: "Ask Maple", shortcut: "G A" }] },
			{
				label: "Pages",
				labelLeading: leading,
				labelClassName: "uppercase",
				items: [
					{ title: "Traces", href: "/traces" },
					{ title: "Logs", value: "logs", shortcut: "G L" },
				],
			},
			{ label: "Services", items: [{ title: "checkout-svc" }, { title: "payment-svc" }] },
		]
		const cases: ReadonlyArray<
			Readonly<{ state: Palette; listClassName?: string; itemClassName?: string; isMeasured?: boolean }>
		> = [
			{ state: {} },
			{ state: { highlighted: 2 }, listClassName: "max-h-80", itemClassName: "h-9" },
			{ state: { inputValue: "svc", highlighted: 0 }, isMeasured: true },
			{ state: { inputValue: "svc", isUnfiltered: true } },
			{ state: { inputValue: "zzz" } },
		]
		for (const c of cases) {
			const options = {
				listClassName: c.listClassName,
				itemClassName: c.itemClassName,
				hasMeasuredScrollbar: c.isMeasured,
				isUnfiltered: c.state.isUnfiltered,
			}
			expect(
				await parityDifference(
					(h) =>
						commandList(
							h,
							foldkitPalette(c.state),
							groupsOf(h.span([h.Class("size-3")], [])),
							(message) => message,
							definedFields({ ...options, empty: h.div([], ["No results"]) }),
						),
					(h) => {
						const groups = groupsOf(h.span.class("size-3"))
						return CommandList(h, effectPalette(c.state, groups), groups, {
							...options,
							empty: h.div.children("No results"),
						})
					},
				),
			).toBeNull()
		}
	})
})
