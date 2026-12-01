import type { StackFrame } from "@maple/domain/errors/js-stack"
import { Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { awaitHighlighter } from "../lib/highlight"
import { parityDifference, definedFields } from "../parity/render"
import { answerTrail } from "../ui/answer-trail"
import { codeEditor } from "../ui/code-editor"
import {
	messageScroller,
	messageScrollerButton,
	messageScrollerContent,
	messageScrollerItem,
	messageScrollerViewport,
} from "../ui/message-scroller"
import { sqlEditor } from "../ui/sql-editor"
import { stackFrameList } from "../ui/stack-frames"
import { trace, traceCollapsible, traceDescription, traceIcon, traceLine, traceTitle } from "../ui/trace"
import { AnswerTrail } from "./AnswerTrail"
import { CodeEditor } from "./CodeEditor"
import {
	MessageScroller,
	MessageScrollerButton,
	MessageScrollerContent,
	MessageScrollerItem,
	MessageScrollerViewport,
} from "./MessageScroller"
import { SqlEditor } from "./SqlEditor"
import { StackFrameList } from "./StackFrames"
import { Trace, TraceCollapsible, TraceDescription, TraceIcon, TraceLine, TraceTitle } from "./Trace"

describe("trace parity", () => {
	it("trace, line statuses, icon, title and description", async () => {
		for (const [className, slot] of [
			[undefined, undefined],
			["gap-2", "tool-group"],
		] as const) {
			for (const status of [undefined, "running", "error", "pending"] as const) {
				expect(
					await parityDifference(
						(h) =>
							trace(
								h,
								[
									traceLine(h, definedFields({ status, className }), [
										traceIcon(h, ["•"], className),
										traceTitle(h, ["Ran query"], className),
										traceDescription(h, ["12 rows"], className),
									]),
								],
								className,
								slot,
							),
						(h) =>
							Trace(h, className, slot).children(
								TraceLine(h, { status, className }).children(
									TraceIcon(h, className).children("•"),
									TraceTitle(h, className).children("Ran query"),
									TraceDescription(h, className).children("12 rows"),
								),
							),
					),
				).toBeNull()
			}
		}
	})

	it("collapsible open and closed", async () => {
		for (const isOpen of [true, false]) {
			for (const extra of [{}, { className: "mt-1", contentClassName: "pl-6" }]) {
				expect(
					await parityDifference(
						(h) =>
							traceCollapsible(h, {
								isOpen,
								panelId: "call-1",
								onToggle: "Toggled",
								line: traceLine(h, {}, [traceTitle(h, ["Query"])]),
								content: () => [h.pre([], ["select 1"])],
								...extra,
							}),
						(h) =>
							TraceCollapsible(h, {
								isOpen,
								panelId: "call-1",
								onToggle: "Toggled",
								line: TraceLine(h).children(TraceTitle(h).children("Query")),
								content: () => [h.pre.children("select 1")],
								...extra,
							}),
					),
				).toBeNull()
			}
		}
	})
})

describe("answer trail parity", () => {
	it("done (static and reopenable, with and without an answer), current, next, blocked", async () => {
		const steps = [
			{ label: "Region", state: "done", answer: "us-east-1", onClick: "Reopen" },
			{ label: "Account", state: "done" },
			{ label: "Role", state: "done", onClick: "Reopen" },
			{ label: "Install", state: "blocked" },
			{ label: "Verify", state: "current" },
			{ label: "Done", state: "next" },
		] as const
		for (const options of [{ steps }, { steps: steps.slice(3), label: "Setup", className: "mt-2" }]) {
			expect(
				await parityDifference(
					(h) => answerTrail(h, options),
					(h) => AnswerTrail(h, options),
				),
			).toBeNull()
		}
	})
})

describe("message scroller parity", () => {
	it("parts keyed and unkeyed, items and the scroll button", async () => {
		for (const options of [{}, { key: "thread", className: "h-full" }]) {
			expect(
				await parityDifference(
					(h) =>
						messageScroller(h, options, [
							messageScrollerViewport(h, options, [
								messageScrollerContent(h, options, [
									messageScrollerItem(h, "m1", {}, [h.p([], ["Hello"])]),
									messageScrollerItem(h, "m2", { className: "pt-2" }, [h.p([], ["World"])]),
								]),
							]),
							messageScrollerButton(h),
						]),
					(h) =>
						MessageScroller(h, options).children(
							MessageScrollerViewport(h, options).children(
								MessageScrollerContent(h, options).children(
									MessageScrollerItem(h, "m1").children(h.p.children("Hello")),
									MessageScrollerItem(h, "m2", { className: "pt-2" }).children(
										h.p.children("World"),
									),
								),
							),
							MessageScrollerButton(h),
						),
				),
			).toBeNull()
		}
	})
})

const TOKENS = [
	{ text: "select", start: 0, className: "text-sh-keyword" },
	{ text: " ", start: 6 },
	{ text: "count", start: 7, className: "text-sh-entity" },
	{ text: "(", start: 12 },
]

const suggestions = [
	{ label: "count", kind: "func", detail: "count(x) -> UInt64", doc: "Counts rows." },
	{ label: "countIf", kind: "func" },
	{ label: "cpu", kind: "column", doc: "CPU seconds." },
]

describe("code editor parity", () => {
	it("sizes, placeholder, description, and errors inside, across and past the text", async () => {
		for (const extra of [
			{},
			{ size: "auto", placeholder: "Write a query", describedBy: "hint" },
			{ error: { from: 7, to: 12 } },
			{ error: { from: 3, to: 9 } },
			{ error: { from: 13, to: 14 } },
			{ error: null },
		] as const) {
			const options = {
				id: "q",
				label: "SQL query",
				value: "select count(",
				tokens: TOKENS,
				...extra,
			}
			expect(
				await parityDifference(
					(h) => codeEditor(h, { ...options, onInput: (value) => value }),
					(h) => CodeEditor(h, { ...options, onInput: (value) => value }),
				),
			).toBeNull()
		}
	})

	it("as a combobox: closed, open on each item, and empty", async () => {
		for (const completion of [
			null,
			{ caret: 7, items: suggestions, activeIndex: 0 },
			{ caret: 13, items: suggestions, activeIndex: 1 },
			{ caret: 13, items: suggestions, activeIndex: 2 },
			{ caret: 0, items: [], activeIndex: 0 },
		]) {
			const options = { id: "q", label: "SQL query", value: "select count(", tokens: TOKENS }
			const withPick = completion === null ? null : { ...completion, onPick: (index: number) => index }
			for (const size of ["tall", "auto"] as const) {
				expect(
					await parityDifference(
						(h) =>
							codeEditor(h, {
								...options,
								size,
								completion: withPick,
								onInput: (value) => value,
								onKeyDown: () => Option.none(),
								onKeyUp: (key) => key,
								onClick: "Clicked",
								onBlur: "Blurred",
							}),
						(h) =>
							CodeEditor(h, {
								...options,
								size,
								completion: withPick,
								onInput: (value) => value,
								onKeyDown: () => undefined,
								onKeyUp: ({ key }) => key,
								onClick: "Clicked",
								onBlur: "Blurred",
							}),
					),
				).toBeNull()
			}
		}
	})

	it("sql editor tokenizes its value", async () => {
		for (const value of ["", "SELECT count() FROM traces WHERE ServiceName = 'api' -- hi"]) {
			expect(
				await parityDifference(
					(h) => sqlEditor(h, { id: "sql", label: "SQL query", value, onInput: (v) => v }),
					(h) => SqlEditor(h, { id: "sql", label: "SQL query", value, onInput: (v) => v }),
				),
			).toBeNull()
		}
	})
})

const frame = (overrides: Partial<StackFrame>): StackFrame => ({
	raw: "",
	function: "handler",
	file: "src/app.ts",
	line: 12,
	column: 4,
	in_app: true,
	resolved: true,
	context: null,
	...overrides,
})

const FRAMES: ReadonlyArray<StackFrame> = [
	frame({
		function: "loadUser",
		context: {
			pre: ['import { db } from "./db"', ""],
			line: 'const user = await db.users.find(id) // <b> & "q"',
			post: ["\treturn user"],
		},
	}),
	frame({ function: null, file: null, line: null, column: null, in_app: true }),
	frame({ function: "dispatch", file: "node_modules/express/router.js", in_app: false }),
	frame({ function: "next", file: "node_modules/express/layer.js", in_app: false, column: null }),
	frame({
		function: "main",
		file: "src/main.py",
		line: 3,
		context: { pre: [], line: "  run(1)", post: [] },
	}),
	frame({ function: "bootstrap", file: "node_modules/boot.js", in_app: false }),
]

const stackCases = [
	{ toggled: [] },
	{ toggled: ["frame-0", "lib-2", "frame-4"], className: "mt-2" },
	{ toggled: ["frame-5"] },
]

describe("stack frame list parity", () => {
	it("an open frame whose error line is empty keeps a space", async () => {
		const plain = frame({ context: { pre: [], line: "", post: [] } })
		expect(
			await parityDifference(
				(h) =>
					stackFrameList(h, { frames: [plain], toggled: [], onToggle: (k) => k, idPrefix: "err" }),
				(h) =>
					StackFrameList(h, { frames: [plain], toggled: [], onToggle: (k) => k, idPrefix: "err" }),
			),
		).toBeNull()
	})

	it("each fold and toggle, code coloured by Pierre", async () => {
		await Effect.runPromise(awaitHighlighter)
		for (const options of stackCases) {
			expect(
				await parityDifference(
					(h) =>
						stackFrameList(h, {
							frames: FRAMES,
							onToggle: (k) => k,
							idPrefix: "err",
							...options,
						}),
					(h) =>
						StackFrameList(h, {
							frames: FRAMES,
							onToggle: (k) => k,
							idPrefix: "err",
							...options,
						}),
				),
			).toBeNull()
		}
	})
})
