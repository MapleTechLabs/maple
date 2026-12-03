// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import {
	DebouncedSearchInput,
	DebouncedSearchInputEvents,
	DebouncedSearchInputMessage,
	type DebouncedSearchInputProps,
	WaitSearchDebounce,
} from "./DebouncedSearchInput"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PROPS: DebouncedSearchInputProps = { id: "search", value: "", ariaLabel: "Search" }
const box = HtmlLocator.role("textbox", { name: "Search" })
const done = (generation: number) => DebouncedSearchInputMessage.CompletedDebounce({ generation })
const reported = (value: string) => DebouncedSearchInputEvents.ChangedSearch({ value })

describe("debounced search input", () => {
	it("reports only the last draft once typing pauses, trimmed, and keeps what was typed", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DebouncedSearchInput, PROPS)
					s.type(box, "cp").keepPending(WaitSearchDebounce)
					s.type(box, "cpu ").keepPending(WaitSearchDebounce)
					s.resolve(WaitSearchDebounce, done(1)).keepPending(WaitSearchDebounce)
					s.resolve(WaitSearchDebounce, done(2)).emitted(reported("cpu"))
					s.expect(box).toHaveValue("cpu ")
				}),
			),
		).resolves.toBeUndefined())

	it("starts from the page's search", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DebouncedSearchInput, { ...PROPS, value: "http" })
					s.expect(box).toHaveValue("http")
				}),
			),
		).resolves.toBeUndefined())

	it("clearing reports an empty search after the pause", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(DebouncedSearchInput, { ...PROPS, value: "http" })
					s.click(HtmlLocator.role("button", { name: "Clear search" })).keepPending(
						WaitSearchDebounce,
					)
					s.expect(box).toHaveValue("")
					s.resolve(WaitSearchDebounce, done(1)).emitted(reported(""))
				}),
			),
		).resolves.toBeUndefined())
})
