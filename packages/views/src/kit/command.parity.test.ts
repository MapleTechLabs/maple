// @effect-diagnostics experimentalApiUsage:off
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import * as Combobox from "../ui/combobox"
import {
	commandEmpty,
	commandFooter,
	commandGroup,
	commandHints,
	commandItem,
	commandListbox,
	commandOption,
} from "../ui/command"
import {
	CommandEmpty,
	CommandFooter,
	CommandGroup,
	CommandHints,
	CommandItem,
	CommandLinkItem,
	CommandListbox,
	CommandOption,
} from "./Command"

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
						commandItem(h, model, row.foldkit, row.index, (message) => message, {
							itemClassName: row.className,
						}),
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
