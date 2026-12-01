// @effect-diagnostics experimentalApiUsage:off
import { Layer, Option, Array as Arr, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import { FIXTURE_LOG_LINKS, LOGS_TABLE_BENCH_ROWS } from "../../fixtures/logs-table-bench-fixture"
import { componentHtml, firstDifference, foldkitHtml, parityDifference } from "../../parity/render"
import * as AttributesPanel from "../../ui/attributes/attributes-panel"
import { chipCard } from "../../ui/logs/chip-card"
import { highlightedText } from "../../ui/logs/highlight"
import { cappedCode, logMessageOf, logMessageView, truncationNote } from "../../ui/logs/log-message"
import { logRow, type RowEvents as FoldkitRowEvents } from "../../ui/logs/log-row"
import { logRowExpanded } from "../../ui/logs/log-row-expanded"
import { logTimeFormat, type LogRowView, toLogRowView } from "../../ui/logs/log-row-view"
import { init } from "../../ui/logs/logs-stream"
import type { Message } from "../../ui/logs/logs-stream-message"
import { view, type ViewInputs } from "../../ui/logs/logs-stream-view"
import { severityBadge } from "../../ui/logs/severity-badge"
import { ChipCardView } from "./ChipCard"
import { HighlightedText } from "./Highlight"
import { CappedCode, LogMessageView, TruncationNote } from "./LogMessage"
import { LogRow, type RowEvents, type RowState } from "./LogRow"
import { LogRowExpanded } from "./LogRowExpanded"
import { LogsStream } from "./LogsStream"
import { SeverityBadge } from "./SeverityBadge"

const rowOf = (index: number, pinned: ReadonlyArray<string> = []): LogRowView => {
	const log = LOGS_TABLE_BENCH_ROWS[index]
	if (log === undefined) throw new Error("fixture row")
	return toLogRowView(log, pinned, logTimeFormat("UTC"), FIXTURE_LOG_LINKS)
}

const FOLDKIT_EVENTS: FoldkitRowEvents<unknown> = {
	clickedRow: () => "row",
	clickedExpand: () => "expand",
	clickedCopyMessage: () => "copy",
	clickedCopyLink: () => "link",
	enteredChip: () => "enter",
	leftChip: () => "leave",
	focusedChip: () => "focus",
	blurredChip: () => "blur",
	clickedChip: () => "chip",
	pressedChipEscape: () => "escape",
	clickedDetails: () => "details",
	clickedCopyJson: () => "json",
	gotPanelMessage: () => "panel",
}

const EVENTS: RowEvents<unknown> = {
	clickedRow: () => "row",
	clickedExpand: () => "expand",
	clickedCopyMessage: () => "copy",
	clickedCopyLink: () => "link",
	enteredChip: () => "enter",
	leftChip: () => "leave",
	focusedChip: () => "focus",
	blurredChip: () => "blur",
	clickedChip: () => "chip",
	pressedChipEscape: () => "escape",
	clickedDetails: () => "details",
	clickedCopyJson: () => "json",
	choseAttributeFilter: () => "filter",
}

const STATE: RowState = {
	isFocused: false,
	isExpanded: false,
	isSelected: false,
	wrap: false,
	density: "compact",
	highlight: undefined,
	panelId: "stream-row-0-attributes",
	jsonStatus: "idle",
	canFilter: true,
}

const fatal = (row: LogRowView): LogRowView => ({ ...row, severity: "FATAL" })
const quiet = (row: LogRowView): LogRowView => ({ ...row, severity: "DEBUG", hiddenLinesLabel: "3 lines" })
const untraced = (row: LogRowView): LogRowView => ({
	...row,
	traceHref: "",
	logHref: "",
	chips: [],
	pinned: [],
})

describe("log row parity", () => {
	const cases: ReadonlyArray<readonly [LogRowView, Partial<RowState>]> = [
		[rowOf(1), {}],
		[rowOf(0), { isFocused: true, isSelected: true }],
		[rowOf(2), { wrap: true, density: "comfortable", highlight: "processing" }],
		[rowOf(3, ["cloud.region", "missing.key"]), { highlight: "row 3" }],
		[fatal(rowOf(4)), {}],
		[quiet(rowOf(5)), {}],
		[untraced(rowOf(6)), {}],
		[rowOf(7), { isExpanded: true, jsonStatus: "copied", highlight: "wide" }],
		[rowOf(8), { isExpanded: true, canFilter: false }],
	]

	it("each row state: focus, selection, wrap, density, highlight, pinned cells, severities and links", async () => {
		for (const [row, over] of cases) {
			const state = { ...STATE, ...over }
			expect(
				await parityDifference(
					(h) =>
						logRow(h, FOLDKIT_EVENTS, row, 3, 111, {
							...state,
							panel: state.isExpanded ? AttributesPanel.init(state.panelId) : undefined,
						}),
					(h) => LogRow(h, EVENTS, row, 3, 111, state),
				),
			).toBeNull()
		}
	})

	it("an expanded row alone, with a highlighted stack trace and a capped body", async () => {
		const log = {
			...rowOf(9).log,
			body: `Error: boom\n    at main (a.ts:1)\n${Str.repeat(250_000)("x")}`,
		}
		for (const highlight of [undefined, "boom"]) {
			expect(
				await parityDifference(
					(h) =>
						logRowExpanded(h, log, highlight, AttributesPanel.init("p"), "error", true, {
							clickedDetails: "details",
							clickedCopyJson: "json",
							toPanelMessage: () => "panel",
						}),
					(h) =>
						LogRowExpanded(
							h,
							log,
							{ panelId: "p", highlight, jsonStatus: "error", canFilter: true },
							{
								clickedDetails: "details",
								clickedCopyJson: "json",
								toPanelEvent: () => "filter",
							},
						),
				),
			).toBeNull()
		}
	})
})

describe("log pieces parity", () => {
	it("highlighted text, the severity badge and the truncation note", async () => {
		for (const query of [undefined, "", "ab", "  AB "]) {
			expect(
				await parityDifference(
					(h) => h.span([], highlightedText(h, "abcabXab", query)),
					(h) => h.span.children(...HighlightedText(h, "abcabXab", query)),
				),
			).toBeNull()
		}
		for (const options of [
			{ severity: "error" },
			{ severity: "", severityNumber: 21, className: "ml-1" },
			{ severity: "" },
		]) {
			expect(
				await parityDifference(
					(h) => severityBadge(h, options),
					(h) => SeverityBadge(h, options),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) => truncationNote(h, 1200, 98_000),
				(h) => TruncationNote(h, 1200, 98_000),
			),
		).toBeNull()
	})

	it("the log message collapsed and expanded, JSON and text, and capped code", async () => {
		const bodies = [
			'{"a":1}',
			"short text",
			Str.repeat(40)("long line "),
			"a\nb\nc\nd\ne\nf",
			`{"big":"${Str.repeat(300_000)("y")}"}`,
		]
		for (const body of bodies) {
			for (const isExpanded of [false, true]) {
				expect(
					await parityDifference(
						(h) => logMessageView(h, logMessageOf(body), isExpanded),
						(h) => LogMessageView(h, logMessageOf(body), isExpanded),
					),
				).toBeNull()
			}
			expect(
				await parityDifference(
					(h) => h.div([], cappedCode(h, body, "text-xs")),
					(h) => h.div.children(...CappedCode(h, body, "text-xs")),
				),
			).toBeNull()
		}
	})
})

describe("chip card parity", () => {
	it("an open card, with and without filters, and for a JSON value", async () => {
		const row = rowOf(10)
		const json = { ...rowOf(11), chips: Arr.map(rowOf(11).chips, (chip) => ({ ...chip, isJson: true })) }
		for (const [view, canFilter] of [
			[row, true],
			[row, false],
			[json, true],
		] as const) {
			const chip = view.chips[0]
			if (chip === undefined) throw new Error("fixture chip")
			const model = { ...init("s", [view]), visibleChip: Option.some({ index: 0, key: chip.key }) }
			expect(
				await parityDifference(
					(h) => chipCard(h as HtmlBuilder<Message>, model, canFilter),
					(h) =>
						ChipCardView(h, 0, chip, canFilter, {
							enteredCard: "in",
							leftCard: "out",
							clickedCopyKey: "key",
							clickedCopyValue: "value",
							clickedFilter: () => "filter",
						}),
				),
			).toBeNull()
		}
	})
})

describe("logs stream parity", () => {
	const ROWS = Arr.map(Arr.range(0, 99), (index) => rowOf(index))
	const INPUTS: ViewInputs = {
		wrap: false,
		density: "compact",
		pinnedColumns: ["deployment.environment.name"],
		searchText: undefined,
		timeZone: "UTC",
		isWaiting: false,
		footerText: "100 logs",
		canFilter: true,
	}

	it("the stream before the virtualizer reports: header, every row's find-in-page stand-in, footer", async () => {
		for (const inputs of [
			INPUTS,
			{ ...INPUTS, wrap: true, density: "comfortable" as const, isWaiting: true, pinnedColumns: [] },
			{ ...INPUTS, isBare: true },
		]) {
			const want = await foldkitHtml((h) =>
				view(init("stream", ROWS), inputs, h as HtmlBuilder<Message>),
			)
			const got = await componentHtml(
				LogsStream,
				{
					id: "stream",
					rows: ROWS,
					wrap: inputs.wrap,
					density: inputs.density,
					pinnedColumns: inputs.pinnedColumns,
					timeZone: inputs.timeZone,
					isWaiting: inputs.isWaiting,
					footerText: inputs.footerText,
					canFilter: inputs.canFilter,
					...(inputs.isBare === undefined ? {} : { isBare: inputs.isBare }),
				},
				Layer.empty,
			)
			expect(firstDifference(want, got)).toBeNull()
		}
	})
})
