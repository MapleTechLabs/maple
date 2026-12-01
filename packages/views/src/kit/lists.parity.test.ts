import { describe, expect, it } from "vitest"
import { parityDifference } from "../parity/render"
import {
	item,
	itemActions,
	itemContent,
	itemDescription,
	itemGroup,
	itemMedia,
	itemTitle,
	mediaCard,
} from "../ui/item"
import { keyValue, keyValueList } from "../ui/key-value"
import { laneLink } from "../ui/lane-link"
import { listFooter, loadingMoreRow } from "../ui/list-footer"
import { listRow } from "../ui/list-row"
import { rollingNumber } from "../ui/rolling-number"
import { selectableRow } from "../ui/selectable-row"
import { settingRow } from "../ui/setting-row"
import { textLink } from "../ui/text-link"
import { emptyValue, errorRateValue, latencyValue, measure, serviceDot } from "../ui/values"
import {
	Item,
	ItemActions,
	ItemContent,
	ItemDescription,
	ItemGroup,
	ItemMedia,
	ItemTitle,
	MediaCard,
} from "./Item"
import { KeyValue, KeyValueList } from "./KeyValue"
import { LaneLink } from "./LaneLink"
import { ListFooter, LoadingMoreRow } from "./ListFooter"
import { ListRow } from "./ListRow"
import { SelectableRow } from "./SelectableRow"
import { SettingRow } from "./SettingRow"
import { TextLink, TextLinkButton } from "./TextLink"
import { EmptyValue, ErrorRateValue, LatencyValue, Measure, RollingNumber, ServiceDot } from "./Values"

describe("list row parity", () => {
	it("each element, density and slot", async () => {
		const base = { title: "checkout", meta: "12 spans", leading: "L", trailing: ["a", "b"] } as const
		for (const options of [
			{ title: "plain" },
			{
				...base,
				density: "compact",
				divided: true,
				selected: true,
				isFocused: true,
				className: "px-2",
			},
			{ ...base, selected: false, isFocused: false, wrapMeta: true, href: "/svc", trailing: "t" },
			{ ...base, as: "li" },
		] as const) {
			expect(
				await parityDifference(
					(h) => listRow(h, options),
					(h) => ListRow(h, options),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => listRow(h, { ...base, onClick: "Clicked", selected: true }),
				(h) => ListRow(h, { ...base, as: "button", selected: true }).on("click", "Clicked"),
			),
		).toBeNull()
	})
})

describe("list footer parity", () => {
	it("counts, load more, failure and extra children", async () => {
		for (const options of [
			{ shown: 1, noun: "traces" },
			{ shown: 20, total: 120, noun: "entries", align: "start", className: "mt-2" },
			{ shown: 20, total: Number.POSITIVE_INFINITY, noun: "logs" },
			{ shown: 50, noun: "spans", isCapped: true },
			{ shown: 50, noun: "spans", hasMore: true, onLoadMore: "More", isLoading: true },
			{ shown: 50, noun: "boxes", singular: "box", isFailed: true, onLoadMore: "More" },
		] as const) {
			expect(
				await parityDifference(
					(h) => listFooter(h, options) ?? h.div([], []),
					(h) => ListFooter(h, options) ?? h.div,
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => listFooter(h, { children: [h.span([], ["x"])] }) ?? h.div([], []),
				(h) => ListFooter(h, { children: [h.span.children("x")] }) ?? h.div,
			),
		).toBeNull()
		// Nothing to say: both draw nothing, so the stand-in div is all that renders.
		expect(
			await parityDifference(
				(h) => listFooter(h, { shown: 3 }) ?? h.div([], []),
				(h) => ListFooter(h, { shown: 3 }) ?? h.div,
			),
		).toBeNull()
	})

	it("the loading-more row", async () => {
		expect(
			await parityDifference(
				(h) => loadingMoreRow(h),
				(h) => LoadingMoreRow(h),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => loadingMoreRow(h, "Fetching"),
				(h) => LoadingMoreRow(h, "Fetching"),
			),
		).toBeNull()
	})
})

describe("item parity", () => {
	it("group, item variants and parts", async () => {
		expect(
			await parityDifference(
				(h) =>
					itemGroup(
						h,
						[
							item(h, {}, [
								itemMedia(h, {}, ["m"]),
								itemContent(h, [itemTitle(h, ["T"]), itemDescription(h, ["D"], "x", "Full")]),
								itemActions(h, ["A"], "gap-1"),
							]),
							item(h, { variant: "outline", size: "sm", className: "p-2", tag: "li" }, [
								itemMedia(h, { variant: "icon", className: "size-6" }, ["i"]),
								itemDescription(h, ["D"]),
							]),
						],
						"gap-2",
					),
				(h) =>
					ItemGroup(h, "gap-2").children(
						Item(h).children(
							ItemMedia(h).children("m"),
							ItemContent(h).children(
								ItemTitle(h).children("T"),
								ItemDescription(h, "x", "Full").children("D"),
							),
							ItemActions(h, "gap-1").children("A"),
						),
						Item(h, { variant: "outline", size: "sm", className: "p-2", tag: "li" }).children(
							ItemMedia(h, { variant: "icon", className: "size-6" }).children("i"),
							ItemDescription(h).children("D"),
						),
					),
			),
		).toBeNull()
	})

	it("the media card", async () => {
		expect(
			await parityDifference(
				(h) => mediaCard(h, h.span([], ["logo"]), ["body"]),
				(h) => MediaCard(h, h.span.children("logo")).children("body"),
			),
		).toBeNull()
	})
})

describe("key value parity", () => {
	it("lists in each layout", async () => {
		for (const options of [
			{},
			{ layout: "grid", divided: true, className: "gap-2" },
			{ layout: "inline" },
			{ layout: "inline", valueFirst: true },
			{ layout: "stacked", valueFirst: true },
		] as const) {
			expect(
				await parityDifference(
					(h) => keyValueList(h, options, []),
					(h) => KeyValueList(h, options),
				),
			).toBeNull()
		}
	})

	it("pairs with mono, wrap, title and copy", async () => {
		for (const options of [
			{ label: "Service" },
			{ label: "Trace", mono: true, wrap: true, title: "full", className: "x", valueClassName: "y" },
			{ label: "Key", copy: { status: "copied", onCopy: "Copy" } },
		] as const) {
			expect(
				await parityDifference(
					(h) => keyValue(h, options, ["value"]),
					(h) => KeyValue(h, options, ["value"]),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) =>
					keyValue(
						h,
						{
							label: "Key",
							labelContent: h.b([], ["Rich"]),
							copy: { status: "idle", onCopy: "Copy" },
						},
						["v"],
					),
				(h) =>
					KeyValue(
						h,
						{
							label: "Key",
							labelContent: h.b.children("Rich"),
							copy: { status: "idle", onCopy: "Copy" },
						},
						["v"],
					),
			),
		).toBeNull()
	})
})

describe("values parity", () => {
	it("empty value and measure", async () => {
		expect(
			await parityDifference(
				(h) => emptyValue(h, "ml-1"),
				(h) => EmptyValue(h, "ml-1"),
			),
		).toBeNull()
		for (const [text, unit] of [
			["29ms", undefined],
			["1h 5m", "text-foreground-subtle"],
			["9.2 KB", null],
			["397μs", undefined],
		] as const) {
			expect(
				await parityDifference(
					(h) => h.span([], measure(h, text, unit)),
					(h) => h.span.children(Measure(h, text, unit)),
				),
			).toBeNull()
		}
	})

	it("latency in each level and scale", async () => {
		for (const options of [
			{ ms: 3 },
			{ ms: 180, scale: "p50", className: "text-xs" },
			{ ms: 900 },
			{ ms: 12000, scale: "p99" },
		] as const) {
			expect(
				await parityDifference(
					(h) => latencyValue(h, options),
					(h) => LatencyValue(h, options),
				),
			).toBeNull()
		}
	})

	it("error rates, still and rolling", async () => {
		for (const options of [
			{ rate: 0 },
			{ rate: 0.031, className: "x" },
			{ rate: 0.5, isRolling: true },
		]) {
			expect(
				await parityDifference(
					(h) => errorRateValue(h, options),
					(h) => ErrorRateValue(h, options),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => rollingNumber(h, { text: "$12.50", className: "x" }),
				(h) => RollingNumber(h, { text: "$12.50", className: "x" }),
			),
		).toBeNull()
	})

	it("service dots in each size", async () => {
		for (const options of [
			{ serviceName: "api" },
			{ serviceName: "worker", size: "sm", className: "mt-1" },
			{ serviceName: "db", size: "lg" },
		] as const) {
			expect(
				await parityDifference(
					(h) => serviceDot(h, options),
					(h) => ServiceDot(h, options),
				),
			).toBeNull()
		}
	})
})

describe("setting row parity", () => {
	const ids = { control: "c1", label: "l1", description: "d1" }
	it("plain, framed, with status, icon, description and field state", async () => {
		expect(
			await parityDifference(
				(h) => settingRow(h, { ids, label: "Alerts", control: [h.button([], ["x"])] }),
				(h) => SettingRow(h, { ids, label: "Alerts", control: [h.button.children("x")] }),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) =>
					settingRow(
						h,
						{
							ids,
							label: "Alerts",
							description: ["Send ", h.b([], ["all"])],
							status: h.span([], ["New"]),
							icon: h.i([], []),
							control: [h.button([], ["x"]), h.input([])],
							framed: true,
							active: true,
							disabled: true,
							filled: true,
							size: "sm",
							className: "mt-2",
						},
						[h.div([], ["nested"])],
					),
				(h) =>
					SettingRow(h, {
						ids,
						label: "Alerts",
						description: ["Send ", h.b.children("all")],
						status: h.span.children("New"),
						icon: h.i,
						control: [h.button.children("x"), h.input],
						framed: true,
						active: true,
						disabled: true,
						filled: true,
						size: "sm",
						className: "mt-2",
					}).children(h.div.children("nested")),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => settingRow(h, { ids, label: "A", description: "One line", framed: true, control: [] }),
				(h) => SettingRow(h, { ids, label: "A", description: "One line", framed: true, control: [] }),
			),
		).toBeNull()
	})
})

describe("selectable rows and links parity", () => {
	it("selectable rows", async () => {
		for (const options of [
			{ isSelected: true },
			{ isSelected: false, isFocused: true, className: "flex" },
			{ isSelected: false, isFocused: false, href: "/x" },
		] as const) {
			expect(
				await parityDifference(
					(h) => selectableRow(h, options, ["row"]),
					(h) => SelectableRow(h, options).children("row"),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => selectableRow(h, { isSelected: false, onClick: "Clicked" }, ["row"]),
				(h) => SelectableRow(h, { isSelected: false }).on("click", "Clicked").children("row"),
			),
		).toBeNull()
	})

	it("lane links", async () => {
		for (const options of [
			{ href: "/a", isSelected: true },
			{ href: "/b", isSelected: false, className: "flex" },
		]) {
			expect(
				await parityDifference(
					(h) => laneLink(h, options, ["a"]),
					(h) => LaneLink(h, options).children("a"),
				),
			).toBeNull()
		}
	})

	it("text links and text link buttons", async () => {
		for (const look of [
			{},
			{ tone: "muted", size: "xs", isMono: true, className: "truncate" },
			{ tone: "inherit", weight: "medium", size: "ui" },
			{ tone: "subtle", weight: "normal" },
		] as const) {
			expect(
				await parityDifference(
					(h) => textLink(h, { ...look, href: "/x" }, ["Open"]),
					(h) => TextLink(h, { ...look, href: "/x" }).children("Open"),
				),
			).toBeNull()
			expect(
				await parityDifference(
					(h) => textLink(h, { ...look, onClick: "Clicked" }, ["Open"]),
					(h) => TextLinkButton(h, look).on("click", "Clicked").children("Open"),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => textLink(h, { onClick: "Clicked", isDisabled: true }, ["Open"]),
				(h) => TextLinkButton(h, { isDisabled: true }).on("click", "Clicked").children("Open"),
			),
		).toBeNull()
	})
})
