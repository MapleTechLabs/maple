// @effect-diagnostics experimentalApiUsage:off
import { baselineDifference } from "../parity/baseline"
import { describe, expect, it } from "vitest"
import { DetailRailStats } from "./DetailRail"
import { EmptyMessage } from "./Empty"
import { DividedList, Strip } from "./Rule"

describe("empty message parity", () => {
	it("each frame, fill, size and face", async () => {
		const cases = [
			{},
			{ dashed: true },
			{
				bordered: true,
				edge: "subtle",
				fill: "faint",
				size: "sm",
				mono: true,
				prose: true,
				className: "mt-2",
			},
		] as const
		for (const options of cases) {
			expect(
				await baselineDifference((h) => EmptyMessage(h, options).children("No rows in this window")),
			).toBeNull()
		}
	})
})

describe("divided list parity", () => {
	it("every element, bordered and not", async () => {
		for (const as of ["ul", "ol", "dl", "div"] as const) {
			for (const bordered of [undefined, false]) {
				expect(
					await baselineDifference((h) =>
						DividedList(h, { as, bordered, className: "text-xs" }).children(
							h.div.children("a"),
							h.div.children("b"),
						),
					),
				).toBeNull()
			}
		}
	})
})

describe("strip parity", () => {
	it("every kind, with and without a class", async () => {
		const kinds = [
			"head",
			"header",
			"bar",
			"foot",
			"block",
			"row",
			"hoverRow",
			"skeletonRow",
			"dashed",
			"box",
		] as const
		for (const kind of kinds) {
			for (const className of [undefined, "mt-2"]) {
				expect(
					await baselineDifference((h) => Strip(h, { kind, className }).children("a")),
				).toBeNull()
			}
		}
	})
})

describe("detail rail stats parity", () => {
	it("values with and without a detail and the error tone", async () => {
		const stats = [
			{ label: "Users", value: "4" },
			{ label: "Active 24h", value: "1", detail: "25% of group" },
			{ label: "Hit an error", value: "2", detail: "50% of group", tone: "error" },
		] as const
		expect(await baselineDifference((h) => DetailRailStats(h, stats))).toBeNull()
	})
})
