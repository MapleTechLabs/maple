// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The island's inbox: what the root tells a mounted native page reaches only that page, and the
// stale-data notice's Try again becomes a refresh request for the open native page.
import { Array as Arr, Effect, PubSub, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { refreshPage } from "../page/registry"
import { pageContextOf } from "./context"
import { deliverToIsland, openInbox } from "./island"
import { NativeLogsPage } from "./pages"
import { fixtureContext } from "./pages/logs/fixtures"

const REFRESH = { _tag: "RequestedRefresh" } as const

const scoped = <A>(steps: Effect.Effect<A, never, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

describe("native island inbox", () => {
	it("an event for a mounted page reaches its inbox", () =>
		scoped(
			Effect.gen(function* () {
				const heard = yield* PubSub.subscribe(yield* openInbox("logs|a"))
				yield* deliverToIsland("logs|a", REFRESH)
				assert.deepStrictEqual(yield* PubSub.take(heard), REFRESH)
			}),
		))

	it("an event for another island key does not reach the page", () =>
		scoped(
			Effect.gen(function* () {
				const other = yield* PubSub.subscribe(yield* openInbox("logs|b"))
				yield* openInbox("logs|a")
				yield* deliverToIsland("logs|a", REFRESH)
				assert.deepStrictEqual(yield* PubSub.takeUpTo(other, 10), [])
			}),
		))

	it("Try again on a native page delivers a refresh to its island", () => {
		const model = NativeLogsPage.init("logs").model
		const step = refreshPage(model, pageContextOf(fixtureContext()))
		assert.deepStrictEqual(
			Arr.map(step.commands ?? [], ({ name, args }) => ({ name, args })),
			[{ name: "DeliverToLocalNativePage", args: { islandKey: model.islandKey, event: REFRESH } }],
		)
	})
})
