// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2Investigation } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { LIST_NOW, LIST_ROWS, listPage, PAUSED_BUDGET } from "./fixture-wire"
import { listFixtureProps } from "./fixtures"
import { InvestigationsListNoDeps, MountInvestigationRows } from "./ListPage"
import { ListMessage, ReadListClock } from "./messages"

// With a session (Clerk) the page follows the session's grants: an analyst reads the list, starting
// a run needs `investigations:run`, raising the triage limit `ai_triage:configure`.

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ANALYST = Policy.grantsOf(["org:analyst"])
const MEMBER = Policy.grantsOf(["org:member"])
const FIRST = { orgId: "org_parity", cursor: null }
const bar = HtmlLocator.role("textbox", { name: "What should Maple investigate?" })
const hero = Locator.text("Ask, and Maple goes and finds out.")

type Options = Readonly<{
	grants?: ReadonlyArray<Policy.Permission>
	gate?: "trial"
	rows?: ReadonlyArray<V2Investigation>
	budget?: boolean
	presence?: "absent" | "present"
}>

/** The list entered with a session holding `grants`, its clock read and page one answered. */
const shown = (options: Options) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			InvestigationsListNoDeps,
			listFixtureProps({}, { requiresSession: options.grants !== undefined, aiCardGate: options.gate }),
		)
		s.resolve(ReadListClock, ListMessage.ReadClock({ nowMs: LIST_NOW }))
		if (options.grants !== undefined) s.loaded("grants", options.grants)
		if (options.budget === true) s.loaded("budget", PAUSED_BUDGET)
		else s.keepPending("budget")
		if (options.presence === undefined) s.keepPending("presence")
		else s.loaded("presence", { traces: { status: options.presence, lastSeenMs: null } })
		const rows = options.rows ?? LIST_ROWS
		s.loaded("pages", FIRST, listPage(rows))
		// The rows' click stream runs while the list shows.
		if (rows.length > 0) s.expectMount(MountInvestigationRows({}))
		return s
	})

describe("investigations list views and grants", () => {
	it("a failed page renders the error state", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(InvestigationsListNoDeps, listFixtureProps())
					s.resolve(ReadListClock, ListMessage.ReadClock({ nowMs: LIST_NOW }))
					s.keepPending("budget").keepPending("presence")
					s.loadFailed("pages", FIRST, toLoadFailure(new Error("down")))
					s.expect(Locator.text("Couldn't load investigations")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an empty workspace is the first-run hero; absent traces add the setup prompt", () =>
		expect(
			run(
				Effect.gen(function* () {
					const present = yield* shown({ rows: [], presence: "present" })
					present.expect(hero).toExist()
					present
						.expect(Locator.text("Investigations read your telemetry. Send traces first."))
						.toBeAbsent()
					const absent = yield* shown({ rows: [], presence: "absent" })
					absent
						.expect(Locator.text("Investigations read your telemetry. Send traces first."))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an analyst reads the list without the investigate bar; a member has it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const analyst = yield* shown({ grants: ANALYST })
					analyst.expect(HtmlLocator.role("tab", { name: /Active/ })).toExist()
					analyst.expect(bar).toBeAbsent()
					const member = yield* shown({ grants: MEMBER })
					member.expect(bar).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("on the no-card trial, the card notice takes a member's bar and is not shown to an analyst", () =>
		expect(
			run(
				Effect.gen(function* () {
					const notice = Locator.text("Add a card to turn on Maple AI")
					const member = yield* shown({ grants: MEMBER, gate: "trial" })
					member.expect(notice).toExist()
					member.expect(bar).toBeAbsent()
					const analyst = yield* shown({ grants: ANALYST, gate: "trial" })
					analyst.expect(notice).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("an empty workspace shows an analyst the plain empty list, and a member the first-run hero", () =>
		expect(
			run(
				Effect.gen(function* () {
					const analyst = yield* shown({ grants: ANALYST, rows: [] })
					analyst.expect(Locator.text("Nothing under investigation")).toExist()
					analyst
						.expect(Locator.text("When an alert rule fires, Maple opens one on its own."))
						.toExist()
					analyst.expect(hero).toBeAbsent()
					analyst.expect(bar).toBeAbsent()
					analyst
						.expect(HtmlLocator.role("button", { name: /Why did checkout latency spike/ }))
						.toBeAbsent()
					const member = yield* shown({ grants: MEMBER, rows: [] })
					member.expect(hero).toExist()
					member.expect(bar).toExist()
					member
						.expect(HtmlLocator.role("button", { name: /Why did checkout latency spike/ }))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the budget notice offers Raise the limit with ai_triage:configure, and shows it locked to anyone else", () =>
		expect(
			run(
				Effect.gen(function* () {
					const raise = HtmlLocator.role("button", { name: "Raise the limit" })
					const member = yield* shown({ grants: MEMBER, budget: true })
					member.expect(raise).toBeDisabled()
					member
						.expect(
							HtmlLocator.role("group", {
								name: Policy.denialFor("ai_triage:configure").message,
							}),
						)
						.toExist()
					// The model provider key is a different permission: it does not raise the triage limit.
					const keysOnly = yield* shown({
						grants: ["telemetry:read", "llm_keys:manage"],
						budget: true,
					})
					keysOnly.expect(raise).toBeDisabled()
					const engineer = yield* shown({ grants: Policy.grantsOf(["org:engineer"]), budget: true })
					engineer.expect(HtmlLocator.role("link", { name: "Raise the limit" })).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
