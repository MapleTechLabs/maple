import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, Record as Rec, type Scope } from "effect"
import { assert, it } from "vitest"
import {
	AttributesPanel,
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

it("attributes panel", async () => {
	// rows group by namespace and the search narrows them
	await expectSteps(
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
	)

	// Maple's own keys wait in a closed section
	await expectSteps(
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(AttributesPanel, PROPS)
			s.expect(text("maple_org_id"))
				.toBeAbsent()
				.click(role("button", { name: /^Maple internal/ }))
				.expect(text("maple_org_id"))
				.toExist()
		}),
	)

	// copying a key writes it, then holds the copied state until the hold ends
	await expectSteps(
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(AttributesPanel, PROPS)
			const pending = () => Arr.map(s.pending, (run) => run.command.name)
			s.click(text("route"))
			assert.deepStrictEqual(pending(), [WriteAttributeClipboard.name])
			s.resolve(
				WriteAttributeClipboard,
				AttributesPanelMessage.SucceededWriteAttributeClipboard({ generation: 1 }),
			)
			assert.deepStrictEqual(pending(), [WaitAttributeCopyStatus.name])
			s.resolve(
				WaitAttributeCopyStatus,
				AttributesPanelMessage.CompletedWaitAttributeCopyStatus({ generation: 1 }),
			)
			assert.deepStrictEqual(pending(), [])
		}),
	)

	// a huge JSON attribute expands to a capped part with a note
	await expectSteps(
		Effect.gen(function* () {
			const huge = JSON.stringify(Rec.fromEntries(Arr.map(Arr.range(0, 19_999), (i) => [`key${i}`, i])))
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
	)

	// a hidden value shows as redacted with no filter, and a removed key as a row
	await expectSteps(
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(AttributesPanel, {
				...PROPS,
				logAttributes: {
					"user.email": "[REDACTED:email]",
					"http.route": "/api/checkout",
					"maple.redacted.keys": "user.phone,maple_org_id",
				},
			})
			s.expect(text(/Redacted/))
				.toExist()
				.expect(text("Removed before sending"))
				.toExist()
				.expect(text("phone"))
				.toExist()
				.expect(text("maple.redacted.keys"))
				.toBeAbsent()
				.expect(role("button", { name: /^Filter by user\.email/ }))
				.toBeAbsent()
				.expect(role("button", { name: "Filter by http.route = /api/checkout" }))
				.toExist()
				.click(role("button", { name: /^Maple internal/ }))
				.expect(text("Removed before sending"))
				.toHaveCount(2)
		}),
	)

	// gen_ai.* attributes render in a grouped AI attributes section and respond to search
	await expectSteps(
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(AttributesPanel, {
				...PROPS,
				logAttributes: {
					"gen_ai.request.model": "claude-sonnet-4-6",
					"gen_ai.usage.input_tokens": "1250",
					"http.route": "/api/chat",
				},
			})
			s.expect(text("AI attributes"))
				.toExist()
				.expect(text("claude-sonnet-4-6"))
				.toExist()
				.expect(text("1,250"))
				.toExist()
				.type(placeholder("Search attributes…"), "sonnet")
				.expect(text("claude-sonnet-4-6"))
				.toExist()
				.expect(text("1,250"))
				.toBeAbsent()
		}),
	)

	// a log with only gen_ai.* attributes shows no-matches copy when search filters them all out
	await expectSteps(
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(AttributesPanel, {
				...PROPS,
				logAttributes: { "gen_ai.request.model": "claude-sonnet-4-6" },
				resourceAttributes: {},
			})
			s.expect(text("claude-sonnet-4-6"))
				.toExist()
				.type(placeholder("Search attributes…"), "nomatch")
				.expect(text(/No log attributes match "nomatch"/))
				.toExist()
		}),
	)
})
