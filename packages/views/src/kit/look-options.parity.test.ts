// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The look options a page sets instead of restyling a kit piece's className: each draws what the
// Foldkit piece draws with those classes appended.
import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import { heading } from "../ui/heading"
import { iconButton } from "../ui/icon-button"
import { panel } from "../ui/panel"
import { textLink } from "../ui/text-link"
import { Heading } from "./Heading"
import { IconButton } from "./IconButton"
import { Panel } from "./Panel"
import { TextLink } from "./TextLink"

describe("kit look options", () => {
	it.each([
		[{ raised: true }, "shadow-raised"],
		[{ joined: "top" as const }, "rounded-t-none border-t-0"],
		[
			{ className: "block", raised: true, joined: "bottom" as const },
			"block shadow-raised rounded-b-none shadow-none",
		],
		[{ bleed: true }, "rounded-none border-0 bg-media-backdrop"],
	])("Panel %o", async (options, className) => {
		expect(
			await parityDifference(
				(h) => panel(h, { className }, ["x"]),
				(h) => Panel(h, options).children("x"),
			),
		).toBeNull()
	})

	it("Heading leading tight", async () => {
		expect(
			await parityDifference(
				(h) =>
					heading(h, { level: 1, variant: "subsection", className: "truncate leading-tight" }, [
						"T",
					]),
				(h) =>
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
			await parityDifference(
				(h) =>
					iconButton(
						h,
						{
							label: "Legend",
							hasTooltip: false,
							className: "ml-auto data-[popup-open]:bg-muted",
						},
						["i"],
					),
				(h) =>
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
			await parityDifference(
				(h) =>
					textLink(h, { href: "/t", tone: "inherit", className: "shrink-0 text-severity-debug" }, [
						"open",
					]),
				(h) =>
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
