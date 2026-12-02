// @effect-diagnostics experimentalApiUsage:off
import {
	componentHtml,
	effectUiHtml,
	firstDifference,
	foldkitHtml,
	parityDifference,
} from "@maple/views/parity/render"
import * as FoldkitCopyButton from "@maple/views/ui/copy-button"
import { Array as Arr, Layer } from "effect"
import * as Dates from "foldkit/calendar"
import { describe, expect, it } from "vitest"
import { init as customRangeInit } from "../../page/kit/custom-range"
import { view as customRangeView } from "../../page/kit/custom-range-view"
import { agentPromptButton } from "../../page/kit/guided-setup"
import { workflowRingIcon } from "../../page/kit/issue-workflow"
import { listToolbar, toolbarStat } from "../../page/kit/list-toolbar"
import { statRail, statRailItem, statRailItemSkeleton } from "../../page/kit/stat-rail"
import { timeControls } from "../../page/kit/time-controls"
import * as FoldkitPicker from "../../page/kit/time-range-picker"
import {
	th,
	toolTable,
	toolTableBody,
	toolTableFooter,
	toolTableHead,
	toolTableRow,
} from "../../page/kit/tools/table"
import { linkTabStrip } from "../../page/kit/underline-tabs"
import { AgentPromptButton } from "./AgentPromptButton"
import { CustomRange } from "./CustomRange"
import { ListToolbar, ToolbarStat } from "./ListToolbar"
import { LinkTabStrip } from "./LinkTabStrip"
import { McpClientIcon, McpKindTag } from "./McpClient"
import { StatRail, StatRailItem, StatRailItemSkeleton } from "./StatRail"
import { TimeControls } from "./TimeControls"
import { TimeRangePicker } from "./TimeRangePicker"
import { Th, ToolTable, ToolTableBody, ToolTableFooter, ToolTableHead, ToolTableRow } from "./ToolTable"
import { WorkflowRingIcon } from "./WorkflowRing"

const MCP_CLIENT_BASELINES: Readonly<Record<string, string>> = import.meta.glob(
	"./__parity__/mcp-client-*.html",
	{
		query: "?raw",
		import: "default",
		eager: true,
	},
)

describe("stat rail parity", () => {
	it("flush, busy and boxed rails with every tile option", async () => {
		const tiles = [
			{
				eyebrow: "Requests",
				value: "2.1K",
				subline: "1.4% failed",
				tone: "warn",
				spark: [1, 4, 2, 8],
				compact: true,
			},
			{
				eyebrow: "Errors",
				value: "4",
				delta: "+2",
				tone: "crit",
				eyebrowTooltip: "Errors named the user",
			},
			{ eyebrow: "Small", value: "12", size: "sm", hint: "ms" },
			{ eyebrow: "Plain", value: "0" },
		] as const
		for (const rail of [
			{ columns: 4, isFlush: true, isOnPageGutter: true },
			{ columns: 5, isBusy: true },
			{ className: "mt-2" },
		] as const) {
			expect(
				await parityDifference(
					(h) =>
						statRail(h, rail, [
							...Arr.map(tiles, (tile) => statRailItem(h, tile)),
							statRailItemSkeleton(h),
							statRailItem(h, {
								eyebrow: "Pick",
								value: "3",
								onSelect: "go",
								isSelected: true,
							}),
							statRailItem(h, {
								eyebrow: "Off",
								value: "1",
								onSelect: "go",
								isDisabled: true,
								ariaLabel: "Off",
							}),
						]),
					(h) =>
						StatRail(h, rail).children(
							...Arr.map(tiles, (tile) => StatRailItem(h, tile)),
							StatRailItemSkeleton(h),
							StatRailItem(h, {
								eyebrow: "Pick",
								value: "3",
								onSelect: "go",
								isSelected: true,
							}),
							StatRailItem(h, {
								eyebrow: "Off",
								value: "1",
								onSelect: "go",
								isDisabled: true,
								ariaLabel: "Off",
							}),
						),
				),
			).toBeNull()
		}
	})
})

describe("tool table parity", () => {
	it("heads, link, button and plain rows, and the footer", async () => {
		for (const hasShrinkingLanes of [true, false]) {
			expect(
				await parityDifference(
					(h) =>
						h.div(
							[],
							[
								toolTable(
									h,
									[
										toolTableHead(h, [
											th(h, { label: "User", width: "w-40" }),
											th(h, {
												label: "Errors",
												width: "w-14",
												align: "right",
												hidden: "hidden md:flex",
											}),
										]),
										toolTableBody(h, [
											toolTableRow(h, { href: "/users/1", className: "h-12" }, [
												h.span([], ["Ada"]),
											]),
											toolTableRow(
												h,
												{ onClick: "pick", isSelected: true, isToggle: true },
												[h.span([], ["Bo"])],
											),
											toolTableRow(h, {}, [h.span([], ["Cy"])]),
										]),
									],
									undefined,
									{ hasShrinkingLanes },
								),
								toolTableFooter(h, "3 users", "· sorted by last seen"),
							],
						),
					(h) =>
						h.div.children(
							ToolTable(h, { hasShrinkingLanes }).children(
								ToolTableHead(h).children(
									Th(h, { label: "User", width: "w-40" }),
									Th(h, {
										label: "Errors",
										width: "w-14",
										align: "right",
										hidden: "hidden md:flex",
									}),
								),
								ToolTableBody(h).children(
									ToolTableRow(h, { href: "/users/1", className: "h-12" }).children(
										h.span.children("Ada"),
									),
									ToolTableRow(h, {
										onClick: "pick",
										isSelected: true,
										isToggle: true,
									}).children(h.span.children("Bo")),
									ToolTableRow(h, {}).children(h.span.children("Cy")),
								),
							),
							ToolTableFooter(h, "3 users", "· sorted by last seen"),
						),
				),
			).toBeNull()
		}
	})
})

describe("list toolbar, tabs, rings and client marks parity", () => {
	it("a toolbar with and without a leading control, framed", async () => {
		expect(
			await parityDifference(
				(h) =>
					h.div(
						[],
						[
							listToolbar(h, {
								leading: h.span([], ["Tabs"]),
								trailing: [h.span([], ["Search"])],
								className: "px-4",
							}),
							listToolbar(h, { framed: true }),
						],
					),
				(h) =>
					h.div.children(
						ListToolbar(h, {
							leading: h.span.children("Tabs"),
							trailing: [h.span.children("Search")],
							className: "px-4",
						}),
						ListToolbar(h, { framed: true }),
					),
			),
		).toBeNull()
	})

	it("toolbar stats with and without a status dot", async () => {
		expect(
			await parityDifference(
				(h) =>
					h.div(
						[],
						[
							toolbarStat(h, { value: "1,204", label: "sessions" }),
							toolbarStat(h, { value: "3", label: "live", dot: "ok" }),
						],
					),
				(h) =>
					h.div.children(
						ToolbarStat(h, { value: "1,204", label: "sessions" }),
						ToolbarStat(h, { value: "3", label: "live", dot: "ok" }),
					),
			),
		).toBeNull()
	})

	it("link tabs: icons, counts, the current tab and click handlers, dense and not", async () => {
		const tabs = [
			{
				key: "a",
				href: "?tab=a",
				label: "Activity",
				icon: "UnorderedListIcon",
				isCurrent: true,
				isRouteActive: true,
				onClick: "a",
			},
			{
				key: "e",
				href: "?tab=e",
				label: "Errors",
				count: "3",
				countTone: "error",
				isCurrent: false,
				isRouteActive: false,
			},
			{
				key: "l",
				href: "?tab=l",
				label: "Logs",
				count: 12,
				isCurrent: false,
				isRouteActive: false,
				onClick: "l",
			},
		] as const
		for (const isDense of [true, false]) {
			expect(
				await parityDifference(
					(h) => linkTabStrip(h, "User sections", tabs, { isDense, className: "px-2" }),
					(h) => LinkTabStrip(h, "User sections", tabs, { isDense, className: "px-2" }),
				),
			).toBeNull()
		}
	})

	it("every workflow ring", async () => {
		const states = [
			"triage",
			"regressed",
			"todo",
			"in_progress",
			"in_review",
			"verifying",
			"done",
			"cancelled",
			"wontfix",
		] as const
		for (const state of states) {
			expect(
				await parityDifference(
					(h) => workflowRingIcon(h, state, 12, "shrink-0"),
					(h) => WorkflowRingIcon(h, state, 12, "shrink-0"),
				),
			).toBeNull()
		}
	})

	it("MCP client marks and kind tags", async () => {
		for (const [client, kind] of [
			["Claude Code", "agent"],
			["maple-ai", "unknown"],
			["Python (httpx)", "script"],
		] as const) {
			// Held to the Foldkit marks' HTML, written before `page/mcp` moved to Effect UI.
			const want = MCP_CLIENT_BASELINES[`./__parity__/mcp-client-${kind}.html`] ?? ""
			const got = await effectUiHtml((h) =>
				h.span.children(McpClientIcon(h, client, 12), McpKindTag(h, kind)),
			)
			expect(firstDifference(want, got)).toBeNull()
		}
	})
})

describe("agent prompt button parity", () => {
	it("idle, as the empty directory first draws it", async () => {
		const want = await foldkitHtml((h) =>
			agentPromptButton(h, {
				prompt: "Identify my users",
				copy: FoldkitCopyButton.init(),
				toCopyMessage: (m) => m,
			}),
		)
		const got = await componentHtml(AgentPromptButton, { prompt: "Identify my users" }, Layer.empty)
		expect(firstDifference(want, got)).toBeNull()
	})
})

const PICKER_ID = "users-time-range"
const PRESETS = ["15m", "1h", "24h", "1w", "1mo", "3mo"]

const foldkitPicker = (
	search: { startTime?: string; endTime?: string; timePreset?: string },
	isOpen: boolean,
	hasHotkey?: boolean,
) =>
	foldkitHtml<FoldkitPicker.Message>((h) =>
		timeControls(h, {
			search,
			defaultPreset: "1w",
			window: { startTime: "2026-11-01 00:00:00", endTime: "2026-11-08 00:00:00" },
			onReset: FoldkitPicker.Message.ChangedShorthand({ value: "" }),
			onReload: FoldkitPicker.Message.ChangedShorthand({ value: "" }),
			isReloading: isOpen,
			trigger: (label) =>
				h.submodel({
					slotId: "time-range-picker",
					model: {
						...FoldkitPicker.init(PICKER_ID),
						popover: { ...FoldkitPicker.init(PICKER_ID).popover, isOpen },
					},
					view: FoldkitPicker.view,
					toParentMessage: (message) => message,
					viewInputs: {
						label,
						selectedPreset:
							search.timePreset ?? (search.startTime === undefined ? "1w" : undefined),
						presets: PRESETS,
						hasHotkey,
					},
				}),
		}),
	)

const effectUiPicker = (
	search: { startTime?: string; endTime?: string; timePreset?: string },
	isOpen: boolean,
	hasHotkey?: boolean,
) =>
	effectUiHtml((h) =>
		TimeControls(h, {
			search,
			defaultPreset: "1w",
			window: { startTime: "2026-11-01 00:00:00", endTime: "2026-11-08 00:00:00" },
			onReset: "reset",
			onReload: "reload",
			isReloading: isOpen,
			trigger: (label) =>
				TimeRangePicker(h, {
					props: {
						id: PICKER_ID,
						label,
						selectedPreset:
							search.timePreset ?? (search.startTime === undefined ? "1w" : undefined),
						presets: PRESETS,
						hasHotkey,
						initialOpen: isOpen,
					},
					onEmit: (event) => event,
				}),
		}),
	)

describe("time controls and range picker parity", () => {
	it("closed and open, on a preset and on a custom range, with and without the hotkey", async () => {
		for (const search of [
			{},
			{ timePreset: "24h" },
			{ startTime: "2026-11-01 00:00:00", endTime: "2026-11-02 00:00:00" },
		]) {
			for (const isOpen of [false, true]) {
				for (const hasHotkey of [undefined, false]) {
					const [want, got] = await Promise.all([
						foldkitPicker(search, isOpen, hasHotkey),
						effectUiPicker(search, isOpen, hasHotkey),
					])
					expect(firstDifference(want, got)).toBeNull()
				}
			}
		}
	})

	it("the custom tab: a seeded range across two months, today and the zone's last day", async () => {
		const seeds = [
			{
				startTime: "2026-10-30 08:00:00",
				endTime: "2026-11-02 17:30:00",
				timeZone: "Europe/Stockholm",
			},
			{ startTime: null, endTime: null, timeZone: "UTC" },
		]
		for (const seed of seeds) {
			const full = { ...seed, today: Dates.make(2026, 11, 4), lastDay: Dates.make(2026, 11, 4) }
			const want = await foldkitHtml((h) =>
				h.submodel({
					slotId: "custom-range",
					model: customRangeInit(full),
					view: customRangeView,
					toParentMessage: (message) => message,
					viewInputs: {},
				}),
			)
			const got = await componentHtml(CustomRange, { initialSeed: full }, Layer.empty)
			expect(firstDifference(want, got)).toBeNull()
		}
	})
})
