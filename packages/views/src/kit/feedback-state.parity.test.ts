import { Array as Arr, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import type { PresenceState } from "../data/signal-presence"
import { effectUiHtml, parityDifference, definedFields } from "../parity/render"
import { errorSectionView } from "../ui/error-section"
import { emptyActions, filteredEmpty, presenceLoading, signalEmptyState } from "../ui/signal-empty-state"
import { add, init, type Model, update, Message as ToastMessage } from "../ui/toast"
import { regions } from "../ui/toast-view"
import { ErrorSection } from "./ErrorSection"
import { EmptyActions, FilteredEmpty, PresenceLoading, SignalEmptyState } from "./SignalEmptyState"
import { ToastRegions } from "./ToastView"

describe("signal empty state parity", () => {
	const presences: ReadonlyArray<PresenceState> = [
		{ status: "loading", lastSeenMs: null },
		{ status: "absent", lastSeenMs: null },
		{ status: "present", lastSeenMs: null },
		{ status: "present", lastSeenMs: 7 * 60_000 },
		{ status: "unknown", lastSeenMs: null },
	]

	it("each presence, with and without the page's extras", async () => {
		for (const presence of presences) {
			for (const extras of [false, true]) {
				expect(
					await parityDifference(
						(h) =>
							signalEmptyState(h, {
								signal: "traces",
								presence,
								nowMs: 10 * 60_000,
								timeZone: "UTC",
								onClearFilters: "Clear",
								onramp: definedFields({
									source: ["Point an SDK here."],
									content: [h.span([], ["the on-ramp"])],
									contentClassName: extras ? "max-w-md" : undefined,
								}),
								onWidenRange: extras ? "Widen" : undefined,
								guide: extras ? h.a([h.Href("/docs")], ["Read the docs"]) : undefined,
								detail: extras ? h.p([], ["detail"]) : undefined,
								noun: extras ? "spans" : undefined,
								purpose: extras ? "Own sentence." : undefined,
								className: extras ? "py-8" : undefined,
							}),
						(h) =>
							SignalEmptyState(h, {
								signal: "traces",
								presence,
								nowMs: 10 * 60_000,
								timeZone: "UTC",
								onClearFilters: "Clear",
								onramp: {
									source: ["Point an SDK here."],
									content: [h.span.children("the on-ramp")],
									contentClassName: extras ? "max-w-md" : undefined,
								},
								onWidenRange: extras ? "Widen" : undefined,
								guide: extras
									? h.a.attr("href", "/docs").children("Read the docs")
									: undefined,
								detail: extras ? h.p.children("detail") : undefined,
								noun: extras ? "spans" : undefined,
								purpose: extras ? "Own sentence." : undefined,
								className: extras ? "py-8" : undefined,
							}),
					),
				).toBeNull()
			}
		}
	})

	it("every signal's copy", async () => {
		for (const signal of ["traces", "logs", "metrics", "sessions", "product_events"] as const) {
			expect(
				await parityDifference(
					(h) =>
						signalEmptyState(h, {
							signal,
							presence: { status: "unknown", lastSeenMs: null },
							nowMs: 0,
							timeZone: "UTC",
							onramp: { source: [], content: [] },
						}),
					(h) =>
						SignalEmptyState(h, {
							signal,
							presence: { status: "unknown", lastSeenMs: null },
							nowMs: 0,
							timeZone: "UTC",
							onramp: { source: [], content: [] },
						}),
				),
			).toBeNull()
		}
	})

	it("the filtered state, through the page and on its own", async () => {
		for (const extras of [false, true]) {
			expect(
				await parityDifference(
					(h) =>
						signalEmptyState(h, {
							signal: "logs",
							presence: { status: "absent", lastSeenMs: null },
							nowMs: 0,
							timeZone: "UTC",
							isFiltered: true,
							onClearFilters: extras ? "Clear" : undefined,
							filteredDescription: extras ? "Nothing in 24h matched." : undefined,
							filteredActions: extras ? [h.span([], ["widen"])] : undefined,
							onramp: { source: [], content: [] },
						}),
					(h) =>
						SignalEmptyState(h, {
							signal: "logs",
							presence: { status: "absent", lastSeenMs: null },
							nowMs: 0,
							timeZone: "UTC",
							isFiltered: true,
							onClearFilters: extras ? "Clear" : undefined,
							filteredDescription: extras ? "Nothing in 24h matched." : undefined,
							filteredActions: extras ? [h.span.children("widen")] : undefined,
							onramp: { source: [], content: [] },
						}),
				),
			).toBeNull()
		}
		expect(
			await parityDifference(
				(h) =>
					filteredEmpty(h, {
						noun: "rows",
						title: "Nothing here",
						description: "",
						clearLabel: "Reset",
						onClear: "Clear",
						icon: h.span([], ["*"]),
						detail: null,
					}),
				(h) =>
					FilteredEmpty(h, {
						noun: "rows",
						title: "Nothing here",
						description: "",
						clearLabel: "Reset",
						onClear: "Clear",
						icon: h.span.children("*"),
						detail: null,
					}),
			),
		).toBeNull()
	})

	it("the loading frame and the action row", async () => {
		expect(
			await parityDifference(
				(h) => presenceLoading(h, "py-4"),
				(h) => PresenceLoading(h, "py-4"),
			),
		).toBeNull()
		expect(
			await parityDifference(
				(h) => emptyActions(h, [h.span([], ["a"])]),
				(h) => EmptyActions(h).children(h.span.children("a")),
			),
		).toBeNull()
	})
})

const LONG = "line one\nline two\nline three\nline four\n    at frame (file.ts:1:2)"
const JSON_BODY = '{"error":{"code":500,"message":"boom","retry":false,"detail":null}}'

describe("error section parity", () => {
	it("short, long, expanded and JSON bodies", async () => {
		for (const message of ["Short failure", LONG, JSON_BODY, Str.repeat(400)("x")]) {
			for (const isExpanded of [false, true]) {
				expect(
					await parityDifference(
						(h) =>
							errorSectionView(h, {
								message,
								isExpanded,
								onToggle: "Toggle",
								bodyStatus: "idle",
								onCopyBody: "Copy",
							}),
						(h) =>
							ErrorSection(h, {
								message,
								isExpanded,
								onToggle: "Toggle",
								bodyStatus: "idle",
								onCopyBody: "Copy",
							}),
					),
				).toBeNull()
			}
		}
	})

	it("the title, badge, copy status and prompt control", async () => {
		for (const prompt of [
			{ status: "idle", onCopy: "Prompt" },
			{ status: "copied", onCopy: "Prompt", tooltipId: "tip-1" },
		] as const) {
			expect(
				await parityDifference(
					(h) =>
						errorSectionView(h, {
							message: "Fatal thing",
							title: "Fatal",
							badge: "TypeError",
							isExpanded: false,
							onToggle: "Toggle",
							bodyStatus: "copied",
							onCopyBody: "Copy",
							prompt,
						}),
					(h) =>
						ErrorSection(h, {
							message: "Fatal thing",
							title: "Fatal",
							badge: "TypeError",
							isExpanded: false,
							onToggle: "Toggle",
							bodyStatus: "copied",
							onCopyBody: "Copy",
							prompt,
						}),
				),
			).toBeNull()
		}
	})

	it("an expanded body past the display cap says what it left out", async () => {
		const huge = Arr.join(
			Arr.makeBy(30_000, (i) => `row ${i}`),
			"\n",
		)
		expect(
			await parityDifference(
				(h) =>
					errorSectionView(h, {
						message: huge,
						isExpanded: true,
						onToggle: "T",
						bodyStatus: "idle",
						onCopyBody: "C",
					}),
				(h) =>
					ErrorSection(h, {
						message: huge,
						isExpanded: true,
						onToggle: "T",
						bodyStatus: "idle",
						onCopyBody: "C",
					}),
			),
		).toBeNull()
	})
})

/** A stack with an open success toast, a loading toast with an action, an ending one and a limited one. */
const stack = (): Model => {
	const step = (model: Model, options: Parameters<typeof add>[1]) => add(model, options).model
	const five = [
		{ type: "success", title: "Saved", description: "14 tables." },
		{ type: "loading", title: "Deploying", description: "", actionLabel: "Undo" },
		{ type: "default", title: "Plain", description: "No icon." },
		{ type: "error", title: "Failed", description: "Boom." },
		{ type: "info", title: "Heads up", description: "Over the limit." },
	] as const
	const added = Arr.reduce(five, init("toasts"), step)
	const entered = update(added, ToastMessage.CompletedToastEnter({ toastId: "toasts-3" })).model
	const measured = update(entered, ToastMessage.MeasuredToast({ toastId: "toasts-3", height: 72 })).model
	return update(measured, ToastMessage.ClickedToastClose({ toastId: "toasts-1" })).model
}

describe("toast region parity", () => {
	it("the stack under test has a limited toast and an ending one", async () => {
		const html = await effectUiHtml((h) =>
			h.main.children(ToastRegions(h, stack(), (message) => message)),
		)
		expect(html).toContain('data-limited="" data-position="bottom-right"')
		expect(html).toContain('inert=""')
		expect(html).toContain('data-ending-style=""')
	})

	it("no toasts, then a stack in every phase, held and not", async () => {
		const held = update(stack(), ToastMessage.EnteredViewport()).model
		for (const model of [init("toasts"), stack(), held]) {
			expect(
				await parityDifference(
					(h) =>
						h.main(
							[],
							regions(h, model, (message) => message),
						),
					(h) => h.main.children(ToastRegions(h, model, (message) => message)),
				),
			).toBeNull()
		}
	})
})
