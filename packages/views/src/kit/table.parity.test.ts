import { baselineDifference } from "../parity/baseline"
import { describe, expect, it } from "vitest"
import {
	ariaSort,
	DivTableHead,
	LaneTableCell,
	NumericTableCell,
	RowLink,
	RowNameLink,
	SortButton,
	Table,
	TableBody,
	TableCell,
	TableGroupRow,
	TableHead,
	TableHeader,
	TableRow,
	TruncatedTableCell,
	WrappingTableCell,
} from "./Table"
import { TableSkeleton } from "./TableSkeleton"

describe("table parity", () => {
	it("the frame in each variant, size and scroll", async () => {
		for (const options of [
			{},
			{ variant: "card", size: "sm", scroll: false, className: "min-w-full", ariaLabel: "Services" },
			{ variant: "bare", size: "xs" },
		] as const) {
			expect(await baselineDifference((h) => Table(h, options).children(TableBody(h)))).toBeNull()
		}
	})

	it("header, rows, heads and every cell kind", async () => {
		expect(
			await baselineDifference((h) =>
				Table(h).children(
					TableHeader(h, { sticky: true, className: "z-10" }).children(
						TableRow(h).children(TableHead(h, ["Name"]), TableHead(h, ["Latency (p95)"], "w-24")),
					),
					TableBody(h, "divide-y").children(
						TableGroupRow(h, { colSpan: 2, key: "today", className: "pt-4" }, ["Today"]),
						TableRow(h, "group").children(
							TableCell(h, "w-8").attr("title", "A").children("a"),
							TruncatedTableCell(h).children("b"),
							WrappingTableCell(h, "text-xs").children("c"),
							NumericTableCell(h).children("12"),
							LaneTableCell(h, true).children("d"),
							LaneTableCell(h, false, "pl-2").children("e"),
						),
					),
				),
			),
		).toBeNull()
	})

	it("div heads and row links", async () => {
		expect(
			await baselineDifference((h) => DivTableHead(h, { className: "w-24" }).children("Host")),
		).toBeNull()
		for (const options of [{ href: "/a" }, { href: "/b", label: "Open b", className: "z-0" }]) {
			expect(await baselineDifference((h) => RowLink(h, options))).toBeNull()
		}
		expect(await baselineDifference((h) => RowLink(h, { href: "/c" }).children("checkout"))).toBeNull()
		for (const options of [
			{ href: "/s", name: "api" },
			{ href: "/s", name: "worker", isMuted: true },
		]) {
			expect(await baselineDifference((h) => RowNameLink(h, options))).toBeNull()
		}
	})

	it("sortable heads: idle, ascending and descending", async () => {
		for (const options of [
			{ isActive: false, direction: "asc" },
			{ isActive: true, direction: "asc", align: "right", className: "ml-auto" },
			{ isActive: true, direction: "desc" },
		] as const) {
			expect(
				await baselineDifference((h) =>
					Table(h).children(
						TableHeader(h).children(
							TableRow(h).children(
								TableHead(h, [SortButton(h, options, ["Latency"]).on("click", "Sort")]).attrs(
									ariaSort(options.isActive, options.direction),
								),
							),
						),
					),
				),
			).toBeNull()
		}
	})
})

describe("table skeleton parity", () => {
	it("counted columns, defaults and the card variant", async () => {
		for (const options of [
			{ columns: 3 },
			{ columns: 2, rows: 2, showHeader: false, variant: "card", size: "sm", className: "mt-2" },
		] as const) {
			expect(await baselineDifference((h) => TableSkeleton(h, options))).toBeNull()
		}
	})

	it("described columns with headers, widths and empty cells", async () => {
		const options = {
			columns: [
				{ header: "Name", width: 120, skeleton: "h-3 w-24" },
				{ header: "When", width: "30%", headClassName: "text-right", cellClassName: "text-right" },
				{ skeleton: null },
			],
			rows: 2,
			tableClassName: "table-fixed",
			rowClassName: "h-10",
		} as const
		expect(await baselineDifference((h) => TableSkeleton(h, options))).toBeNull()
	})
})
