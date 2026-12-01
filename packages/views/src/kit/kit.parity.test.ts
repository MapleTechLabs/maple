import { describe, expect, it } from "vitest"
import { effectUiHtml, parityDifference } from "../parity/render"
import { button, linkButton } from "../ui/button"
import { icon } from "../ui/icon"
import { hstack, vstack } from "../ui/stack"
import { Button, LinkButton } from "./Button"
import { Icon } from "./Icon"
import { HStack, VStack } from "./Stack"

describe("kit parity", () => {
	it("stacks", async () => {
		expect(
			await parityDifference(
				(h) => hstack(h, { gap: "2", wrap: true, as: "section", className: "p-2" }, ["a"]),
				(h) => HStack(h, { gap: "2", wrap: true, as: "section", className: "p-2" }).children("a"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => vstack(h, { gap: "3", align: "start" }, ["b"]),
				(h) => VStack(h, { gap: "3", align: "start" }).children("b"),
			),
		).toBeNull()
	})

	it("icons", async () => {
		const html = await effectUiHtml((h) => Icon(h, "BoltIcon", { size: 14 }))
		expect(html).toContain('width="14"')
		expect(
			await parityDifference(
				(h) => icon(h, "BoltIcon", { size: 14, className: "text-primary", style: { color: "red" } }),
				(h) => Icon(h, "BoltIcon", { size: 14, className: "text-primary", style: { color: "red" } }),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => icon(h, "CircleCheckIcon"),
				(h) => Icon(h, "CircleCheckIcon"),
			),
		).toBeNull()
	})

	it("buttons in each state", async () => {
		for (const options of [
			{},
			{ variant: "outline", size: "sm", className: "w-full" },
			{ isDisabled: true },
			{ isLoading: true, type: "submit" },
		] as const) {
			expect(
				await parityDifference(
					(h) => button(h, options, [icon(h, "BoltIcon"), "Apply"]),
					(h) => Button(h, options, [Icon(h, "BoltIcon"), "Apply"]),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => linkButton(h, { variant: "outline", href: "/settings" }, ["Manage"]),
				(h) => LinkButton(h, { variant: "outline", href: "/settings" }, ["Manage"]),
			),
		).toBeNull()
	})
})
