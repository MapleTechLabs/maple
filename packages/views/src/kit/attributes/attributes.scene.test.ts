// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, Record as Rec, type Scope, String as Str } from "effect"
import { assert, describe, it } from "vitest"
import {
	AttributesPanel,
	AttributesPanelEvents,
	AttributesPanelMessage,
	WaitAttributeCopyStatus,
	WriteAttributeClipboard,
} from "./AttributesPanel"

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PROPS = {
	id: "panel",
	logAttributes: { "http.route": "/api/checkout", duration_ms: "785", maple_org_id: "org_1" },
	resourceAttributes: { "cloud.region": "us-east-1", "k8s.pod.name": "storefront-1" },
	canFilter: true,
}

const { role, placeholder } = HtmlLocator
/** The innermost elements whose text matches: `Locator.text` takes a substring only. */
const text = (value: string | RegExp) =>
	typeof value === "string"
		? Locator.text(value)
		: Locator.make(`text ${value}`, (root) =>
				Arr.filter(Locator.elements(root), (node) => {
					const isMatch = (candidate: typeof node) => value.test(Locator.textOf(candidate))
					return isMatch(node) && !Arr.some(Locator.elements(node).slice(1), isMatch)
				}),
			)

describe("attributes panel", () => {
	it("rows group by namespace and the search narrows them", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(AttributesPanel, PROPS)
				s.expect(text("route"))
					.toExist()
					.expect(text("pod.name"))
					.toExist()
					.type(placeholder("Search attributes…"), "region")
					.expect(text("region"))
					.toExist()
					.expect(text("pod.name"))
					.toBeAbsent()
					.expect(text(/No log attributes match "region"/))
					.toExist()
			}),
		))

	it("Maple's own keys wait in a closed section", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(AttributesPanel, PROPS)
				s.expect(text("maple_org_id"))
					.toBeAbsent()
					.click(role("button", { name: /^Maple internal/ }))
					.expect(text("maple_org_id"))
					.toExist()
			}),
		))

	it("a row's Filter action reports the attribute filter", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(AttributesPanel, PROPS)
				s.click(role("button", { name: "Exclude http.route = /api/checkout" })).emitted(
					AttributesPanelEvents.ChoseAttributeFilter({
						source: "log",
						key: "http.route",
						value: "/api/checkout",
						negated: true,
					}),
				)
			}),
		))

	it("copying a key tints that control only, until its hold ends", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(AttributesPanel, PROPS)
				s.click(text("route"))
				assert.deepStrictEqual(
					Arr.map(s.pending, (run) => run.command.name),
					[WriteAttributeClipboard.name],
				)
				s.resolve(
					WriteAttributeClipboard,
					AttributesPanelMessage.SucceededWriteAttributeClipboard({ generation: 1 }),
				)
				const isTinted = () =>
					Str.includes("bg-severity-info-a3")(s.get(text("route")).attrs?.["class"] ?? "")
				assert.isTrue(isTinted())
				assert.isFalse(
					Str.includes("bg-severity-info-a3")(s.get(text("region")).attrs?.["class"] ?? ""),
				)
				s.resolve(
					WaitAttributeCopyStatus,
					AttributesPanelMessage.CompletedWaitAttributeCopyStatus({ generation: 1 }),
				)
				assert.isFalse(isTinted())
			}),
		))

	it("a JSON attribute previews raw, has no Filter action, and expands on click", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(AttributesPanel, {
					...PROPS,
					logAttributes: { payload: '{"a":1,"b":[2]}' },
				})
				s.expect(text('{"a":1,"b":[2]}'))
					.toExist()
					.expect(role("button", { name: /^Filter by payload/ }))
					.toBeAbsent()
					.click(text('{"a":1,"b":[2]}'))
					.expect(text("JSON"))
					.toExist()
					.expect(text('{"a":1,"b":[2]}'))
					.toBeAbsent()
			}),
		))

	it("a huge JSON attribute expands to a capped part with a note", () =>
		expectSteps(
			Effect.gen(function* () {
				const huge = JSON.stringify(
					Rec.fromEntries(Arr.map(Arr.range(0, 19_999), (i) => [`key${i}`, i])),
				)
				const s = yield* HtmlScene.make(AttributesPanel, {
					...PROPS,
					logAttributes: { payload: huge },
				})
				s.click(text(/^\{"key0":0/))
					.expect(text(/Showing the first .* characters\. Copy it to get all of it\./))
					.toExist()
					.expect(text(/"key19999"/))
					.toBeAbsent()
			}),
		))
})
