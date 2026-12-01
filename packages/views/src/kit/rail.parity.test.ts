import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { describe, expect, it } from "vitest"
import { effectUiHtml, parityDifference } from "../parity/render"
import { detailRailGroup, detailRailRow } from "../ui/detail-rail"
import { lockedControl } from "../ui/locked-control"
import { pageDescription, pageHeader, pageHeaderActions, pageTitle } from "../ui/page-layout"
import { personTrigger as foldkitPersonTrigger } from "../ui/person-avatar"
import { timestamp, timestampTrigger as foldkitTimestampTrigger } from "../ui/timestamp"
import { tooltipTrigger as foldkitTooltipTrigger, type TriggerOptions } from "../ui/tooltip-host"
import { DetailRailGroup, DetailRailRow } from "./DetailRail"
import { LockedControl } from "./LockedControl"
import { PageDescription, PageHeader, PageHeaderActions, PageTitle } from "./PageLayout"
import { Timestamp } from "./Timestamp"
import { personTrigger, timestampTrigger, tooltipTrigger } from "./TooltipTrigger"

const EPOCH = Date.UTC(2026, 10, 6, 14, 2, 31)

describe("tooltip trigger parity", () => {
	it("every trigger option", async () => {
		const cases: ReadonlyArray<TriggerOptions> = [
			{},
			{ layout: "icon-button", side: "bottom", isOverflowOnly: true },
			{
				title: "Error rate",
				icon: "BoltIcon",
				tone: "crit",
				rows: [
					{ label: "5xx", value: "12", tone: "crit" },
					{ label: "4xx", value: "3" },
				],
				footer: "Click to open",
				isGrouped: true,
			},
			{ title: "Empty rows", rows: [] },
		]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) => h.span(foldkitTooltipTrigger(h, "Copy", options), ["x"]),
					(h) => h.span.attrs(tooltipTrigger("Copy", options)).children("x"),
				),
			).toBeNull()
		}
	})

	it("timestamp and person triggers", async () => {
		for (const options of [
			{ epochMs: EPOCH, timeZone: "UTC" },
			{ epochMs: EPOCH, timeZone: "Europe/Berlin", nowMs: EPOCH + 60_000 },
		]) {
			expect(
				await parityDifference(
					(h) => h.span(foldkitTimestampTrigger(h, options), []),
					(h) => h.span.attrs(timestampTrigger(options)),
				),
			).toBeNull()
		}
		for (const person of [
			{ name: "Ada" },
			{ name: "Ada", imageUrl: "https://example.com/a.png", detail: "Admin" },
		]) {
			expect(
				await parityDifference(
					(h) => h.span(foldkitPersonTrigger(h, person), []),
					(h) => h.span.attrs(personTrigger(person)),
				),
			).toBeNull()
		}
	})
})

describe("locked control parity", () => {
	it("with and without its own tooltip", async () => {
		expect(
			await parityDifference(
				(h) => lockedControl(h, "Needs admin", h.button([], ["Delete"])),
				(h) => LockedControl(h, "Needs admin", h.button("Delete")),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					lockedControl(h, "Needs admin", h.button([], ["Delete"]), {
						className: "w-full",
						tooltip: "Title\nNeeds admin",
					}),
				(h) =>
					LockedControl(h, "Needs admin", h.button("Delete"), {
						className: "w-full",
						tooltip: "Title\nNeeds admin",
					}),
			),
		).toBeNull()
	})
})

describe("timestamp parity", () => {
	it("each format, label, prefix and trigger", async () => {
		for (const options of [
			{ value: EPOCH, timeZone: "UTC" },
			{
				value: EPOCH,
				timeZone: "Europe/Berlin",
				withYear: true,
				withMilliseconds: true,
				mono: true,
				className: "ml-1",
			},
			{
				value: EPOCH,
				timeZone: "UTC",
				format: "relative",
				nowMs: EPOCH + 3_600_000,
				prefix: "last seen",
			},
			{ value: EPOCH, timeZone: "UTC", format: "relativeShort", nowMs: EPOCH + 90_000 },
			{ value: EPOCH, timeZone: "UTC", format: "relativeOrDate", nowMs: EPOCH + 9 * 86_400_000 },
			{ value: EPOCH, timeZone: "UTC", label: "Nov 6" },
			{ value: "not a time", timeZone: "UTC", className: "ml-1" },
		] as const) {
			expect(
				await parityDifference(
					(h) => timestamp(h, options),
					(h) => Timestamp(h, options),
				),
			).toBeNull()
		}
		// Foldkit's `trigger` is a Submodel's ChildAttribute, which a test cannot build: check the port alone.
		const custom = await effectUiHtml((h) =>
			Timestamp(h, { value: EPOCH, timeZone: "UTC", trigger: { "data-tooltip": "Custom" } }),
		)
		expect(custom).toContain('data-tooltip="Custom"')
		expect(custom).not.toContain("data-tooltip-instant")
	})

	it("draws a finite epoch outside the Date range as the empty value, and keeps the range's last instant", async () => {
		const outOfRange = await effectUiHtml((h) =>
			Timestamp(h, { value: 8_640_000_000_000_001, timeZone: "UTC", label: "Invalid", trigger: {} }),
		)
		expect(outOfRange).toBe(`<span class="text-muted-foreground">${EMPTY_VALUE}</span>`)
		const lastInstant = await effectUiHtml((h) =>
			Timestamp(h, { value: 8_640_000_000_000_000, timeZone: "UTC", label: "Last", trigger: {} }),
		)
		expect(lastInstant).toContain('datetime="+275760-09-13T00:00:00.000Z"')
	})
})

describe("page layout parity", () => {
	it("titles in each option", async () => {
		for (const options of [
			{},
			{ title: "Checkout", level: 2, wrap: true, leading: "row", className: "mb-1" },
			{ mono: true, placeholder: true, renamable: true },
		] as const) {
			expect(
				await parityDifference(
					(h) => pageTitle(h, options, ["Checkout"]),
					(h) => PageTitle(h, options).children("Checkout"),
				),
			).toBeNull()
		}
	})

	it("headers, descriptions and actions", async () => {
		expect(
			await parityDifference(
				(h) => h.div([], [pageHeader(h, {})]),
				(h) => h.div.children(PageHeader(h, {})),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					h.div(
						[],
						[pageHeader(h, { title: "Services", description: "All of them", className: "pb-2" })],
					),
				(h) =>
					h.div.children(
						PageHeader(h, { title: "Services", description: "All of them", className: "pb-2" }),
					),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					h.div(
						[],
						[
							pageHeader(h, { titleContent: h.span([], ["Custom"]) }, [
								pageHeaderActions(h, ["Act"], "gap-1"),
							]),
						],
					),
				(h) =>
					h.div.children(
						PageHeader(h, { titleContent: h.span("Custom") }, [
							PageHeaderActions(h, "gap-1").children("Act"),
						]),
					),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => pageDescription(h, ["Line"], "text-sm"),
				(h) => PageDescription(h, "text-sm").children("Line"),
			),
		).toBeNull()
	})
})

describe("detail rail parity", () => {
	it("groups", async () => {
		expect(
			await parityDifference(
				(h) => detailRailGroup(h, "Resource (k8s)", ["a", "b"], "pt-2"),
				(h) => DetailRailGroup(h, "Resource (k8s)", "pt-2").children("a", "b"),
			),
		).toBeNull()
	})

	it("rows with each option", async () => {
		for (const options of [
			{ label: "Host" },
			{
				label: "Host",
				hint: "node",
				title: "The node",
				labelWidth: "120px",
				className: "py-1",
				icon: "BoltIcon",
			},
			{ label: "Host", hint: "" },
		] as const) {
			expect(
				await parityDifference(
					(h) => detailRailRow(h, options, ["web-1"]),
					(h) => DetailRailRow(h, options).children("web-1"),
				),
			).toBeNull()
		}
	})
})
