// @effect-diagnostics experimentalApiUsage:off
import { UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import type { StackFrame } from "@maple/domain/errors/js-stack"
import { Array as Arr, Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { AnswerTrail } from "./AnswerTrail"
import { CodeEditor } from "./CodeEditor"
import { NavRailButton } from "./NavRailRow"
import { SidebarGroupToggle, SidebarMobile } from "./Sidebar"
import { StackFrameList } from "./StackFrames"
import { TraceCollapsible, TraceLine, TraceTitle } from "./Trace"
import { TraceIdBadge } from "./TraceBadges"
import { TruncatedId } from "./TruncatedId"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator
const status = Locator.testId("last")

const SUGGESTIONS = [
	{ label: "count", kind: "func", detail: "count(x)", doc: "Counts rows." },
	{ label: "countIf", kind: "func" },
	{ label: "cpu", kind: "column" },
]

describe("code editor", () => {
	const Message = UiSchema.TaggedEnum({
		Typed: { value: Schema.String },
		Moved: {},
		Closed: {},
		Picked: { index: Schema.Finite },
		Released: { caret: Schema.Finite },
		Clicked: {},
		Blurred: {},
	})
	const Editor = Html.component({
		name: "EditorHost",
		model: Schema.Struct({
			value: Schema.String,
			active: Schema.Finite,
			open: Schema.Boolean,
			last: Schema.String,
		}),
		message: Message,
	}).make({
		init: () => ({ value: "", active: 0, open: true, last: "" }),
		update: {
			Typed: ($, { value }) => $.evolve({ value, last: () => "typed" }),
			Moved: ($) =>
				$.evolve({ active: (active) => (active + 1) % SUGGESTIONS.length, last: () => "moved" }),
			Closed: ($) => $.evolve({ open: () => false, last: () => "closed" }),
			Picked: ($, { index }) => $.evolve({ last: () => `picked ${SUGGESTIONS[index]?.label ?? ""}` }),
			Released: ($, { caret }) => $.evolve({ last: () => `caret ${caret}` }),
			Clicked: ($) => $.evolve({ last: () => "clicked" }),
			Blurred: ($) => $.evolve({ last: () => "blurred" }),
		},
		view: (h, model) =>
			h.div.children(
				CodeEditor(h, {
					id: "q",
					label: "SQL query",
					value: model.value,
					tokens: [{ text: model.value, start: 0 }],
					completion: model.open
						? {
								caret: model.value.length,
								items: SUGGESTIONS,
								activeIndex: model.active,
								onPick: (index) => Message.Picked({ index }),
							}
						: null,
					onInput: (value) => Message.Typed({ value }),
					onKeyDown: ({ key }) =>
						key === "ArrowDown"
							? Message.Moved()
							: key === "Escape"
								? Message.Closed()
								: undefined,
					onKeyUp: ({ selectionStart }) => Message.Released({ caret: selectionStart ?? -1 }),
					onClick: Message.Clicked(),
					onBlur: Message.Blurred(),
				}),
				h.p.attr("data-testid", "last").children(model.last),
			),
	})
	const editor = role("combobox", { name: "SQL query" })

	it("typing shows in the textarea and in the highlight layer under it", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Editor, {})
					s.type(editor, "select 1")
						.expect(editor)
						.toHaveValue("select 1")
						.expect(Locator.tag("code"))
						.toHaveText("select 1")
				}),
			),
		).resolves.toBeUndefined())

	it("the list's keys are taken over and cancelled; other keys type", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Editor, {})
					s.expect(editor)
						.toHaveAttribute("aria-activedescendant", "q-suggestion-0")
						.keydown(editor, "ArrowDown")
						.expectDefaultPrevented()
						.expect(editor)
						.toHaveAttribute("aria-activedescendant", "q-suggestion-1")
						.expect(role("option", { name: "countIf" }))
						.toHaveAttribute("aria-selected", "true")
						.keydown(editor, "a")
						.expectIgnored()
						.keydown(editor, "Escape")
						.expectDefaultPrevented()
						.expect(editor)
						.toHaveAttribute("aria-expanded", "false")
						.expect(role("listbox"))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the highlighted item shows its signature and doc", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Editor, {})
					s.expect(Locator.text("Counts rows.")).toExist()
					s.keydown(editor, "ArrowDown").expectDefaultPrevented()
					s.expect(Locator.text("Counts rows.")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("a press on an item picks it; key releases, clicks and blur reach the host", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Editor, {})
					s.click(role("option", { name: "cpu" }))
						.expect(status)
						.toHaveText("picked cpu")
						.fire(editor, "keyup", { key: "ArrowLeft", selectionStart: 4 })
						.expect(status)
						.toHaveText("caret 4")
						.click(editor)
						.expect(status)
						.toHaveText("clicked")
						.blur(editor)
						.expect(status)
						.toHaveText("blurred")
				}),
			),
		).resolves.toBeUndefined())
})

const frame = (overrides: Partial<StackFrame>): StackFrame => ({
	raw: "",
	function: "handler",
	file: "src/app.ts",
	line: 2,
	column: 1,
	in_app: true,
	resolved: true,
	context: { pre: ["a()"], line: "b()", post: ["c()"] },
	...overrides,
})

describe("toggles the parent owns", () => {
	const Message = UiSchema.TaggedEnum({
		Toggled: { key: Schema.String },
		Copied: { what: Schema.String },
		Picked: { tab: Schema.String },
	})
	const Host = Html.component({
		name: "TogglesHost",
		model: Schema.Struct({ toggled: Schema.Array(Schema.String), last: Schema.String }),
		message: Message,
	}).make({
		init: () => ({ toggled: [], last: "" }),
		update: {
			Toggled: ($, { key }) =>
				$.evolve({
					toggled: (keys) =>
						Arr.contains(keys, key) ? Arr.filter(keys, (k) => k !== key) : [...keys, key],
					last: () => `toggled ${key}`,
				}),
			Copied: ($, { what }) => $.evolve({ last: () => `copied ${what}` }),
			Picked: ($, { tab }) => $.evolve({ last: () => `picked ${tab}` }),
		},
		view: (h, model) => {
			const isOpen = (key: string) => Arr.contains(model.toggled, key)
			return h.div.children(
				TraceCollapsible(h, {
					isOpen: isOpen("call"),
					panelId: "call-panel",
					onToggle: Message.Toggled({ key: "call" }),
					line: TraceLine(h).children(TraceTitle(h).children("Ran query")),
					content: () => [h.pre.children("select 1")],
				}),
				StackFrameList(h, {
					frames: [
						frame({ function: "loadUser" }),
						frame({ function: "dispatch", in_app: false }),
						frame({ function: "next", in_app: false }),
					],
					toggled: model.toggled,
					onToggle: (key) => Message.Toggled({ key }),
					idPrefix: "err",
				}),
				SidebarGroupToggle(h, {
					label: "Pinned",
					isExpanded: !isOpen("pinned"),
					controlsId: "pinned",
				}).on("click", Message.Toggled({ key: "pinned" })),
				NavRailButton(h, { isActive: false })
					.on("click", Message.Picked({ tab: "members" }))
					.children("Members"),
				AnswerTrail(h, {
					steps: [
						{
							label: "Region",
							state: "done",
							answer: "us-east-1",
							onClick: Message.Picked({ tab: "region" }),
						},
						// Done with no answer of its own: a checked label, reopened by its name.
						{
							label: "Role",
							state: "done",
							answer: "Role",
							onClick: Message.Picked({ tab: "role" }),
						},
						{ label: "Plan", state: "done" },
						{ label: "Verify", state: "current" },
					],
				}),
				TraceIdBadge(h, "4bf92f3577b34da6", { onCopy: Message.Copied({ what: "trace" }) }),
				TruncatedId(h, {
					value: "00f067aa0ba902b7",
					kind: "span",
					copy: { status: "idle", onClick: Message.Copied({ what: "span" }) },
				}),
				h.p.attr("data-testid", "last").children(model.last),
			)
		},
	})

	it("a trace call opens on its panel and closes again", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Host, {})
					const trigger = role("button", { name: "Ran query" })
					s.expect(trigger)
						.toHaveAttribute("aria-expanded", "false")
						.expect(Locator.text("select 1"))
						.toBeAbsent()
						.click(trigger)
						.expect(trigger)
						.toHaveAttribute("aria-expanded", "true")
						.expect(trigger)
						.toHaveAttribute("aria-controls", "call-panel")
						.expect(Locator.text("select 1"))
						.toExist()
						.click(trigger)
						.expect(Locator.text("select 1"))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the top app frame opens on its code; folded library frames open as a list", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Host, {})
					const app = role("button", { name: /loadUser/ })
					const library = role("button", { name: "2 library frames" })
					s.expect(app)
						.toHaveAttribute("aria-expanded", "true")
						.expect(Locator.attr("data-error-line"))
						.toHaveText("2b()")
						.click(app)
						.expect(app)
						.toHaveAttribute("aria-expanded", "false")
						.expect(Locator.attr("data-error-line"))
						.toBeAbsent()
						.expect(Locator.text("dispatch"))
						.toBeAbsent()
						.click(library)
						.expect(library)
						.toHaveAttribute("aria-expanded", "true")
						.expect(Locator.text("dispatch"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the sidebar group folds; a rail tab, trail steps with and without an answer and the copy badges send their messages", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(Host, {})
					const group = role("button", { name: "Pinned" })
					s.expect(group)
						.toHaveAttribute("aria-expanded", "true")
						.click(group)
						.expect(group)
						.toHaveAttribute("aria-expanded", "false")
						.click(role("button", { name: "Members" }))
						.expect(status)
						.toHaveText("picked members")
						.click(role("button", { name: "us-east-1, go to Region" }))
						.expect(status)
						.toHaveText("picked region")
						.click(role("button", { name: "Go to Role" }))
						.expect(status)
						.toHaveText("picked role")
						.expect(Locator.text("Plan (done)"))
						.toExist()
						.click(role("button", { name: "Copy trace ID" }))
						.expect(status)
						.toHaveText("copied trace")
						.click(role("button", { name: "Copy span id" }))
						.expect(status)
						.toHaveText("copied span")
						.expect(Locator.attr("aria-current", "step"))
						.toHaveText("Verify")
				}),
			),
		).resolves.toBeUndefined())
})

describe("mobile sidebar", () => {
	const Message = UiSchema.TaggedEnum({ Dismissed: {} })
	const Host = Html.component({
		name: "MobileSidebarHost",
		model: Schema.Struct({ open: Schema.Boolean }),
		message: Message,
	}).make({
		init: () => ({ open: true }),
		update: { Dismissed: ($) => $.evolve({ open: () => false }) },
		view: (h, model) =>
			h.div.children(
				model.open &&
					SidebarMobile(h, { id: "nav", onDismiss: Message.Dismissed() }, [h.nav.children("Logs")]),
			),
	})

	it("the close button and the backdrop both dismiss the sheet", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const sheet = role("dialog", { name: "Sidebar" })
					const first = yield* HtmlScene.make(Host, {})
					first.expect(sheet).toHaveAttribute("data-mobile", "true")
					first
						.click(role("button", { name: "Close" }))
						.expect(sheet)
						.toBeAbsent()
					const second = yield* HtmlScene.make(Host, {})
					second.click(Locator.attr("data-slot", "sheet-backdrop")).expect(sheet).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
