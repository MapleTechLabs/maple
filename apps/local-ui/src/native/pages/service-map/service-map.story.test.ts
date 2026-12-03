// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Local service map's own behaviour, ported from the Foldkit page's scene tests: the map read
// in the minute's window, the graph built once the rows and the stored state are in, presence on
// an empty map, and the declutter prefs saved when they change (a focus change saves nothing).
// The Foldkit cache and superseded-answer tests have no counterpart: queries key reads.
import { Command, Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { RunElkLayout, WaitLayoutGrace } from "@maple/views/kit/service-map/MapCommands"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { boundsForRange, snapToMinute } from "../../../lib/time"
import { RequestPresence } from "../../requests"
import { TEST_NOW_MS } from "../../testing/context"
import type { LocalServiceMapData } from "./data"
import { LocalServiceMapMessage, SaveServiceMapPrefs } from "./def"
import { mapProps, STORED } from "./fixtures"
import { LocalServiceMapPageNoDeps } from "./LocalServiceMapPage"
import { FIXTURE_EMPTY, FIXTURE_MAP } from "./map-data"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ANCHOR_MS = snapToMinute(TEST_NOW_MS)
const BOUNDS = boundsForRange("1h", ANCHOR_MS)

type Steps = Story.Steps<typeof LocalServiceMapPageNoDeps>

const commandNames = (s: Steps) => Arr.map(s.pending, (run) => run.command.name)

/** The page with its window answered and the stored state read. */
const opened = () =>
	Effect.gen(function* () {
		const s = yield* Story.make(LocalServiceMapPageNoDeps, mapProps())
		s.loaded("window", { window: BOUNDS, anchorMs: ANCHOR_MS, nowMs: TEST_NOW_MS })
		return s
	})

/** The rows answered and the stored state read: the map's reads settle and build it. */
const answered = (s: Steps, data: LocalServiceMapData) => {
	s.loaded("stored", STORED).loaded("data", data)
	return laidOut(s)
}

const SignatureArgs = Schema.Struct({ signature: Schema.String })

/** Every layout the map asked for: ELK fails and the grace runs out, so the synchronous one shows. */
const laidOut = (s: Steps): Steps =>
	Arr.reduce(s.pending, s, (current, pending) => {
		const args = Schema.decodeUnknownOption(SignatureArgs)(pending.command.args)
		if (Option.isNone(args)) return current
		const { signature } = args.value
		return pending.command.name === Command.nameOf(RunElkLayout)
			? current.resolve(RunElkLayout, ServiceMap.Message.FailedElkLayout({ signature }))
			: pending.command.name === Command.nameOf(WaitLayoutGrace)
				? current.resolve(WaitLayoutGrace, ServiceMap.Message.ElapsedLayoutGrace({ signature }))
				: current
	})

const mapOf = (s: Steps) => Option.getOrThrow(s.model.map)

describe("local service map", () => {
	it("entry asks the map once for the minute's window", () =>
		story(
			Effect.gen(function* () {
				const s = yield* opened()
				const info = Arr.findFirst(s.queryInfo, (query) => query.name === "data")
				assert.deepStrictEqual(Option.getOrUndefined(info)?.args, {
					...BOUNDS,
					durationSeconds: 3600,
					apiBase: "",
				})
				s.keepPending("data").keepPending("stored")
			}),
		))

	it("rows build the graph once the stored state is in", () =>
		story(
			Effect.gen(function* () {
				const s = yield* opened()
				s.keepPending("stored").loaded("data", FIXTURE_MAP)
				assert.isTrue(Option.isNone(s.model.map))
				laidOut(s.loaded("stored", STORED))
				assert.deepStrictEqual(mapOf(s).source.services, ["checkout-api", "payments", "storefront"])
			}),
		))

	it("an empty map asks for signal presence", () =>
		story(
			Effect.gen(function* () {
				const s = answered(yield* opened(), FIXTURE_EMPTY)
				assert.include(commandNames(s), RequestPresence.key)
				s.resolve(RequestPresence, Component.noop)
			}),
		))

	it("focusing a selected service saves no prefs", () =>
		story(
			Effect.gen(function* () {
				const s = answered(yield* opened(), FIXTURE_MAP)
				s.send(
					LocalServiceMapMessage.GotMapMessage({
						message: ServiceMap.Message.ClickedNode({ nodeId: "storefront" }),
					}),
				)
				s.send(
					LocalServiceMapMessage.GotMapMessage({
						message: ServiceMap.Message.ClickedFocusSelected(),
					}),
				)
				assert.deepStrictEqual(
					Option.map(mapOf(s).focus, (focus) => focus.serviceId),
					Option.some("storefront"),
				)
				assert.notInclude(commandNames(s), SaveServiceMapPrefs.key)
			}),
		))
})
