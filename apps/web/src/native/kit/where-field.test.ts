// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { componentHtml, firstDifference, foldkitHtml, parityDifference } from "@maple/views/parity/render"
import { Effect, type Scope } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ReadWhereKeyValues } from "../queries/where-values"
import { describe, expect, it } from "vitest"
import { whereEditor } from "../../page/kit/query-builder/where-editor"
import { initWhereCaret, isOpenOf, type WhereCaret } from "../../page/kit/where-autocomplete"
import { suggestionListbox } from "../../page/kit/where-autocomplete-view"
import { initWhereFields, type WhereFields } from "../../page/kit/where-field"
import type { WhereFieldSpec } from "../../page/kit/where-field-update"
import { SuggestionListbox, WhereEditor, WhereEditorFrame } from "./WhereEditor"
import {
	autocompleteAt,
	FollowWhereCaret,
	PlaceWhereCaret,
	TrackWhereCaret,
	WhereFieldEvents,
	WhereFieldMessage,
	WhereFieldNoDeps,
	type WhereFieldProps,
	requestOf,
} from "./WhereField"

const ANCHOR = { left: 12, top: 100, bottom: 132, width: 400, viewportHeight: 900 }
const LOW_ANCHOR = { left: 12, top: 800, bottom: 832, width: 400, viewportHeight: 900 }
const TEXTAREA = "min-h-16 font-mono text-xs"

const BASE = {
	id: "where",
	ariaLabel: "Where clause",
	placeholder: 'service.name = "checkout"',
	textareaClassName: TEXTAREA,
}

describe("where editor parity", () => {
	it("empty and highlighted, invalid, with rows and every class option", async () => {
		const cases = [
			{ value: "" },
			{ value: 'service.name = "checkout" AND attr.http.route = "/cart"' },
			{
				value: "status =",
				isInvalid: true,
				rows: 3,
				className: "w-full",
				controlClassName: "resize-none",
			},
		]
		for (const options of cases) {
			expect(
				await parityDifference(
					(h) => whereEditor(h, { ...BASE, ...options, onInput: () => "input", onEnter: "enter" }),
					(h) => WhereEditor(h, { ...BASE, ...options, onInput: () => "input", onEnter: "enter" }),
				),
			).toBeNull()
		}
	})

	it("the suggestion list: unanchored, below, flipped above, portaled, each row active", async () => {
		const suggestions = [
			{ id: "a", kind: "key" as const, label: "service.name", insertText: "service.name" },
			{ id: "b", kind: "key" as const, label: "attr.http.route", insertText: "attr.http.route" },
		]
		for (const state of [
			{ anchor: null, activeIndex: 0 },
			{ anchor: ANCHOR, activeIndex: 1 },
			{ anchor: LOW_ANCHOR, activeIndex: 0, isPortaled: true },
		]) {
			expect(
				await parityDifference(
					(h) =>
						suggestionListbox(h, {
							...state,
							suggestions,
							onApply: () => "apply",
							keepFocus: h.Key("where-suggestions"),
						}),
					(h) => SuggestionListbox(h, { ...state, suggestions, onApply: () => "apply" }),
				),
			).toBeNull()
		}
	})
})

const SPEC: WhereFieldSpec = {
	expression: "service.name = ",
	textareaId: "where",
	dataSource: "traces",
	values: { services: ["checkout", "payments"] },
	requestOf: () => null,
}

const PROPS: WhereFieldProps = {
	...BASE,
	value: "service.name = ",
	dataSource: "traces",
	values: { services: ["checkout", "payments"] },
	lookups: { attr: null, resource: null },
}

const NO_VALUES = { attrValues: AsyncResult.initial(), resourceValues: AsyncResult.initial() }

describe("where field parity", () => {
	it("closed: the field as it mounts matches the editor with autocomplete", async () => {
		const want = await foldkitHtml((h) =>
			whereEditor(h, {
				...BASE,
				value: SPEC.expression,
				onInput: () => "input",
				autocomplete: {
					fields: initWhereFields(),
					fieldId: "f",
					spec: SPEC,
					toMessage: () => "field",
				},
			}),
		)
		const got = await componentHtml(
			WhereFieldNoDeps,
			PROPS,
			ReadWhereKeyValues.toLayer(Effect.succeed(() => Effect.succeed([]))),
		)
		expect(firstDifference(want, got)).toBeNull()
	})

	it("open at the value: the list of services under the textarea, the second row active", async () => {
		const caret: WhereCaret = {
			...initWhereCaret(SPEC.expression),
			isFocused: true,
			anchor: ANCHOR,
			activeIndex: 1,
		}
		const fields: WhereFields = { carets: { f: caret }, values: {} }
		const autocomplete = autocompleteAt(PROPS, caret, NO_VALUES)
		expect(isOpenOf(caret, autocomplete)).toBe(true)
		expect(
			await parityDifference(
				(h) =>
					whereEditor(h, {
						...BASE,
						value: SPEC.expression,
						onInput: () => "input",
						autocomplete: { fields, fieldId: "f", spec: SPEC, toMessage: () => "field" },
					}),
				(h) =>
					WhereEditorFrame(h, {
						...PROPS,
						isOpen: true,
						onInput: () => "input",
						onKey: () => undefined,
						listbox: SuggestionListbox(h, {
							suggestions: autocomplete.suggestions,
							activeIndex: 1,
							anchor: ANCHOR,
							onApply: () => "apply",
						}),
					}),
			),
		).toBeNull()
	})
})

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const textarea = HtmlLocator.role("textbox", { name: "Where clause" })
const listbox = HtmlLocator.role("listbox", { name: "Where clause suggestions" })
/** A row by its label; the kind eyebrow follows it in the accessible name. */
const option = (label: string) => HtmlLocator.role("option", { name: `${label}value` })

/** The field focused with the caret at the end of `text`, as the textarea reports it. */
const focusedAt = (text: string) =>
	WhereFieldMessage.FocusedEditor({ cursor: text.length, anchor: ANCHOR, text })

describe("where field scene", () => {
	it("focus opens the services; ArrowDown and Enter apply the second, caret placed after it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(WhereFieldNoDeps, PROPS)
				s.expectMount(TrackWhereCaret({}))
					.mounted(TrackWhereCaret, focusedAt(PROPS.value))
					.expect(listbox)
					.toExist()
					.expect(option("checkout"))
					.toHaveAttribute("aria-selected", "true")
					.expect(textarea)
					.toHaveAttribute("aria-expanded", "true")
					.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
					.keydown(textarea, "ArrowDown")
					.expectDefaultPrevented()
					.expect(option("payments"))
					.toHaveAttribute("aria-selected", "true")
					.keydown(textarea, "Enter")
					.emitted(
						WhereFieldEvents.RequestedExpression({ expression: 'service.name = "payments" ' }),
					)
					.resolve(
						PlaceWhereCaret.make({
							id: "where",
							value: 'service.name = "payments" ',
							cursor: 26,
						}),
						undefined,
					)
			}),
		))

	it("a click on a row applies it; typing asks the owner for the text", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(WhereFieldNoDeps, PROPS)
				s.expectMount(TrackWhereCaret({}))
					.mounted(TrackWhereCaret, focusedAt(PROPS.value))
					.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
					.click(option("checkout"))
					.emitted(
						WhereFieldEvents.RequestedExpression({ expression: 'service.name = "checkout" ' }),
					)
					.resolve(PlaceWhereCaret, undefined)
					.type(textarea, "service.name != ")
					.emitted(WhereFieldEvents.RequestedExpression({ expression: "service.name != " }))
			}),
		))

	it("Escape dismisses the list and its keyup does not reopen it; Enter then asks the owner to apply", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(WhereFieldNoDeps, PROPS)
				s.expectMount(TrackWhereCaret({}))
					.mounted(TrackWhereCaret, focusedAt(PROPS.value))
					.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
					.keydown(textarea, "Escape")
					.expect(listbox)
					.toBeAbsent()
					.mounted(
						TrackWhereCaret,
						WhereFieldMessage.MovedCaret({
							cursor: PROPS.value.length,
							anchor: ANCHOR,
							text: PROPS.value,
							keyUp: "Escape",
						}),
					)
					.expect(listbox)
					.toBeAbsent()
					.keydown(textarea, "Enter")
					.expectDefaultPrevented()
					.expectNone()
					.emitted(WhereFieldEvents.PressedEnterWithoutList())
			}),
		))

	it("Enter after blur leaves the text alone and asks the owner to apply", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(WhereFieldNoDeps, PROPS)
				s.expectMount(TrackWhereCaret({}))
					.mounted(TrackWhereCaret, focusedAt(PROPS.value))
					.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
					.mounted(TrackWhereCaret, WhereFieldMessage.BlurredEditor())
					.expect(listbox)
					.toBeAbsent()
					.keydown(textarea, "Enter")
					.expectNone()
					.emitted(WhereFieldEvents.PressedEnterWithoutList())
			}),
		))

	it("Tab moves the caret past the active row without changing the text", () =>
		expectSteps(
			Effect.gen(function* () {
				const props = { ...PROPS, value: "serv" }
				const s = yield* HtmlScene.make(WhereFieldNoDeps, props)
				s.expectMount(TrackWhereCaret({}))
					.mounted(TrackWhereCaret, focusedAt("serv"))
					.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
					.keydown(textarea, "Tab")
					.expectDefaultPrevented()
					.expectNone()
					.check((current) => expect(current.emitted).toEqual([]))
			}),
		))

	it("a product event step filter completes only `=`, and Enter writes it", () =>
		expectSteps(
			Effect.gen(function* () {
				const props: WhereFieldProps = {
					...PROPS,
					value: "plan ",
					scope: "product_event_attributes",
					values: {},
				}
				const s = yield* HtmlScene.make(WhereFieldNoDeps, props)
				s.expectMount(TrackWhereCaret({}))
					.mounted(TrackWhereCaret, focusedAt("plan "))
					.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
					.keydown(textarea, "Enter")
					.emitted(WhereFieldEvents.RequestedExpression({ expression: "plan = " }))
					.resolve(PlaceWhereCaret, undefined)
			}),
		))

	it("a caret in an attribute's value reads its values through the field's lookup, only with one", () =>
		expectSteps(
			Effect.gen(function* () {
				const value = "attr.http.route = "
				const window = { startTime: "2026-10-01 11:00:00", endTime: "2026-10-01 12:00:00" }
				const s = yield* HtmlScene.make(WhereFieldNoDeps, {
					...PROPS,
					value,
					lookups: { attr: { _tag: "Span", ...window }, resource: null },
				})
				s.expectMount(TrackWhereCaret({}))
					.mounted(TrackWhereCaret, focusedAt(value))
					.loaded("attrValues", ["/cart", "/checkout"])
					.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: false, anchor: ANCHOR }))
					.expect(option("/cart"))
					.toExist()
					.check((current) =>
						expect(current.queryInfo()).toContainEqual(
							expect.objectContaining({
								name: "attrValues",
								args: { request: { _tag: "Span", ...window, attributeKey: "http.route" } },
							}),
						),
					)
				// The resource lookup is absent, so its query never runs.
				expect(() => s.loaded("resourceValues", ["x"])).toThrow()
			}),
		))

	it("inside a dialog the list is marked as a nested popup and lifted", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(WhereFieldNoDeps, { ...PROPS, isPortaled: true })
				s.expectMount(TrackWhereCaret({}))
					.mounted(TrackWhereCaret, focusedAt(PROPS.value))
					.expectMount(FollowWhereCaret({ textareaId: "where", isPortaled: true, anchor: ANCHOR }))
					.expect(listbox)
					.toHaveAttribute("data-base-ui-portal", "")
					.expect(Locator.attr("data-base-ui-portal"))
					.toHaveCount(1)
			}),
		))
})

describe("where key reads", () => {
	it("a lookup and the caret's key make the read; either missing makes none", () => {
		const window = { startTime: "a", endTime: "b" }
		expect(requestOf({ _tag: "Resource", ...window }, "k8s.pod.name")).toEqual({
			_tag: "Resource",
			...window,
			attributeKey: "k8s.pod.name",
		})
		expect(requestOf({ _tag: "Metric", metricName: "rss", metricType: "gauge" }, "pid")).toEqual({
			_tag: "Metric",
			metricName: "rss",
			metricType: "gauge",
			attributeKey: "pid",
		})
		expect(requestOf(null, "pid")).toBeUndefined()
		expect(requestOf({ _tag: "Span", ...window }, null)).toBeUndefined()
	})
})
