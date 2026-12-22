// The analyst's Overview: its reads, Try again, Reload and a return to the parked page; what it
// shows for paused checks and an empty error list; and the page choosing it by audience.
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { componentHtml } from "@maple/views/testing/render"
import { Array as Arr, Effect, Layer, Option, type Scope, String as Str, Predicate } from "effect"
import { AsyncResult } from "effect/reactivity"
import { assert, describe, expect, it } from "vitest"

import { TOP_ERRORS } from "./analyst-fixture-data"
import { analystFixtureLayer, analystFixtureProps, analystIslandFixturePage } from "./analyst-fixtures"
import {
	AnalystMessage,
	AnalystOverviewNoDeps,
	CompleteAnalystReloadSpin,
	RefreshAnalystHome,
} from "./AnalystOverview"
import { LOADED, overviewFixtureLayer, overviewIslandFixturePage } from "./fixtures"
import { makeOverviewPage } from "./OverviewPage"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** A query's or a Command's args, as a record. */
type Args = Readonly<Record<string, unknown>>
const asArgs = (value: unknown): Args | undefined => (Predicate.isObject(value) ? { ...value } : undefined)

type S = Story.Steps<typeof AnalystOverviewNoDeps>

const argsOf = (s: S, name: string): Args | undefined =>
	asArgs(Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args)

const pendingArgs = (s: S, name: string): Args | undefined =>
	asArgs(Option.getOrUndefined(Arr.findFirst(s.pending, (run) => run.command.name === name))?.command.args)

const resultOf = (s: S, name: string): AsyncResult.AsyncResult<unknown, unknown> => {
	const queries: Readonly<Record<string, AsyncResult.AsyncResult<unknown, unknown>>> = s.queries
	return queries[name] ?? AsyncResult.initial()
}

const leftOut = new WeakMap<object, Set<string>>()

/** Every enabled read without an answer is left out: a step names only what it is about. */
const waiting = (s: S): S => {
	const seen = leftOut.get(s) ?? new Set<string>()
	leftOut.set(s, seen)
	return Arr.reduce(
		Arr.filter(s.queryInfo, (info) => {
			const key = `${info.name}:${JSON.stringify(info.args)}`
			const result = resultOf(s, info.name)
			const isNew =
				info.args !== undefined && (AsyncResult.isInitial(result) || result.waiting) && !seen.has(key)
			if (isNew) seen.add(key)
			return isNew
		}),
		s,
		(steps, info) => steps.keepPending(info.name as never),
	)
}

const entered = Effect.gen(function* () {
	const s = yield* Story.make(AnalystOverviewNoDeps, analystFixtureProps())
	return waiting(s)
})

describe("analyst overview reads", () => {
	it("Reload re-reads the clock unsnapped and asks every read again", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered
					s.send(AnalystMessage.ClickedReload()).pipe(waiting)
					assert.isTrue(s.model.isReloading)
					assert.deepInclude(argsOf(s, "clock"), { refreshVersion: 1 })
					s.resolve(RefreshAnalystHome, Component.noop)
					assert.deepStrictEqual(pendingArgs(s, "analyst-home/CompleteReloadSpin"), { version: 1 })
					s.resolve(CompleteAnalystReloadSpin, AnalystMessage.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
				}),
			),
		).resolves.toBeUndefined())
})

const textOf = (html: string) =>
	Str.replaceAll("&#39;", "'")(Str.replace(/\s+/g, " ")(Str.replace(/<[^>]*>/g, " ")(html)))

describe("analyst overview verdict", () => {
	it("an empty error list is only called a clean day when the app is known to send data", async () => {
		const known = textOf(
			await componentHtml(
				AnalystOverviewNoDeps,
				analystFixtureProps(),
				analystFixtureLayer("clear", { errors: [] }),
			),
		)
		expect(known).toContain("No open errors in the last 24 hours")
		// The presence read has not answered: nothing says the app was watched.
		const unknown = textOf(
			await componentHtml(
				AnalystOverviewNoDeps,
				analystFixtureProps(),
				analystFixtureLayer("clear", { errors: [], traces: null }),
			),
		)
		expect(unknown).not.toContain("No open errors in the last 24 hours")
		expect(unknown).toContain("No open errors")
	})
})

describe("the Overview picks its page by audience", () => {
	const page = makeOverviewPage({
		operator: overviewIslandFixturePage(LOADED),
		analyst: analystIslandFixturePage("clear"),
	})
	const layer = Layer.mergeAll(overviewFixtureLayer(LOADED), analystFixtureLayer("clear"))
	const props = analystFixtureProps()

	it("an analyst gets their own page, not the engineers' and an operator keeps the engineers' page", async () => {
		{
			const text = textOf(await componentHtml(page, props, layer))
			expect(text).toContain("Open incidents")
			expect(text).toContain("Top errors")
			expect(text).not.toContain("Request volume")
		}

		{
			const text = textOf(
				await componentHtml(
					page,
					{ ...props, context: { ...props.context, audience: "operator" } },
					layer,
				),
			)
			expect(text).toContain("Request volume")
			expect(text).not.toContain("Open incidents")
		}
	})
})

it("shows a top error's type beside its service, so two types with one message stay apart", async () => {
	const typed = Option.getOrThrow(Arr.findFirst(TOP_ERRORS, (error) => error.detail !== ""))
	const text = textOf(
		await componentHtml(
			AnalystOverviewNoDeps,
			analystFixtureProps(),
			analystFixtureLayer("clear", { errors: [typed] }),
		),
	)
	expect(text).toContain(`${typed.serviceName} · ${typed.detail} · last seen`)
})
