// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The look options a page sets instead of restyling a kit piece's className: each draws what the
// Foldkit piece draws with those classes appended.
import { baselineDifference } from "../parity/baseline"
import { describe, expect, it } from "vitest"
import { Heading } from "./Heading"
import { IconButton } from "./IconButton"
import { Panel } from "./Panel"
import { TextLink } from "./TextLink"

describe("kit look options", () => {
	it.each([
		{ raised: true },
		{ joined: "top" as const },
		{ className: "block", raised: true, joined: "bottom" as const },
		{ bleed: true },
	])("Panel %o", async (options) => {
		expect(await baselineDifference((h) => Panel(h, options).children("x"))).toBeNull()
	})

	it("Heading leading tight", async () => {
		expect(
			await baselineDifference((h) =>
				Heading(h, {
					level: 1,
					variant: "subsection",
					className: "truncate",
					leading: "tight",
				}).children("T"),
			),
		).toBeNull()
	})

	it("IconButton that opens a popover", async () => {
		expect(
			await baselineDifference((h) =>
				IconButton(
					h,
					{ label: "Legend", hasTooltip: false, className: "ml-auto", opensPopup: true },
					["i"],
				),
			),
		).toBeNull()
	})

	it("TextLink debug accent", async () => {
		expect(
			await baselineDifference((h) =>
				TextLink(h, {
					href: "/t",
					tone: "inherit",
					className: "shrink-0",
					accent: "debug",
				}).children("open"),
			),
		).toBeNull()
	})
})
