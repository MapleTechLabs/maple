// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Silencing a rule needs `alerts:manage`: without it the header's Silence is drawn locked with who
// can use it, and before the session answers it is locked too. Self-hosted mode holds every permission.
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { NOW, ORG, ruleRow, stateRow } from "../../../../page/kit/alert-test-rows"
import { bareRulePage, rulePreview } from "./fixture-wire"
import { fixtureWindow, ruleFixtureProps, ruleSeed } from "./fixtures"
import { RulePageNoDeps } from "./RulePage"
import { ANALYST, ENGINEER } from "./states"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const rows = <A>(value: ReadonlyArray<A>) => ({ _tag: "Rows" as const, rows: value })

type Fixture = Readonly<{
	grants?: ReadonlyArray<Policy.Permission> | undefined
	requiresSession?: boolean
	isUnavailable?: boolean
}>

/** Rule 2 with its reads answered; the session's grants as `fixture` says. */
const loaded = (fixture: Fixture) =>
	Effect.gen(function* () {
		const props = ruleFixtureProps(ORG, {})
		const s = yield* HtmlScene.make(RulePageNoDeps, {
			...props,
			context: { ...props.context, requiresSession: fixture.requiresSession ?? true },
		})
		const common = {
			window: { window: fixtureWindow({}), nowMs: NOW },
			incidents: rows([]),
			states: [stateRow(2)],
			destinations: [],
			chartRuntime: {},
			themeColors: {},
			silences: [],
			deliveries: [],
			// Nothing to plot, so no chart mounts: these checks are about the header.
			checks: bareRulePage([]),
		}
		const isUnavailable = fixture.isUnavailable === true
		const rules = isUnavailable ? { _tag: "Unavailable" as const } : rows([ruleRow(2)])
		// A stalled sync has no rule, so nothing to replay.
		const reads = isUnavailable
			? { ...common, rules }
			: { ...common, rules, preview: { ...rulePreview(), series: [] } }
		s.given(ruleSeed({}), fixture.grants === undefined ? reads : { ...reads, grants: fixture.grants })
		if (fixture.grants === undefined && fixture.requiresSession !== false) s.keepPending("grants")
		return s
	})

const denied = (permission: Policy.Permission) =>
	HtmlLocator.role("group", { name: Policy.denialFor(permission).message })
const silence = HtmlLocator.role("button", { name: "Silence" })

describe("alert rule grants", () => {
	it("an analyst sees Silence locked with who can use it", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded({ grants: ANALYST })
					s.expect(silence).toBeDisabled()
					s.expect(denied("alerts:manage")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an engineer may silence the rule", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded({ grants: ENGINEER })
					s.expect(silence).toBeDisabled(false)
					s.expect(denied("alerts:manage")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Silence stays locked until the session answers", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded({ grants: undefined })
					s.expect(silence).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("self-hosted mode reads no session and may silence", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded({ grants: undefined, requiresSession: false })
					s.expect(silence).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("alert rule sync", () => {
	it("a stalled rules sync says the rule could not load and offers Try again", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded({ grants: ENGINEER, isUnavailable: true })
					s.expect(Locator.text("Couldn't load the rule")).toExist()
					s.expect(HtmlLocator.role("button", { name: "Try again" })).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
