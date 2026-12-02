import { baselineDifference } from "../parity/baseline"
import { describe, expect, it } from "vitest"
import { effectUiHtml } from "../parity/render"
import { Button, LinkButton } from "./Button"
import { Icon } from "./Icon"
import { HStack, VStack } from "./Stack"

describe("kit parity", () => {
	it("stacks", async () => {
		expect(
			await baselineDifference((h) =>
				HStack(h, { gap: "2", wrap: true, as: "section", className: "p-2" }).children("a"),
			),
		).toBeNull()
		expect(
			await baselineDifference((h) => VStack(h, { gap: "3", align: "start" }).children("b")),
		).toBeNull()
	})

	it("icons", async () => {
		const html = await effectUiHtml((h) => Icon(h, "BoltIcon", { size: 14 }))
		expect(html).toContain('width="14"')
		expect(
			await baselineDifference((h) =>
				Icon(h, "BoltIcon", { size: 14, className: "text-primary", style: { color: "red" } }),
			),
		).toBeNull()
		expect(await baselineDifference((h) => Icon(h, "CircleCheckIcon"))).toBeNull()
	})

	it("buttons in each state", async () => {
		for (const options of [
			{},
			{ variant: "outline", size: "sm", className: "w-full" },
			{ isDisabled: true },
			{ isLoading: true, type: "submit" },
		] as const) {
			expect(
				await baselineDifference((h) => Button(h, options, [Icon(h, "BoltIcon"), "Apply"])),
			).toBeNull()
		}
		expect(
			await baselineDifference((h) =>
				LinkButton(h, { variant: "outline", href: "/settings" }, ["Manage"]),
			),
		).toBeNull()
	})
})
