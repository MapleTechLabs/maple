// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Shared steps for the builder's story and scene tests: entering the page, reading what it issued. */
import { HtmlScene } from "@effect/ui/html/testing"
import { Story } from "@effect/ui/testing"
import type { V2UptimeMonitor } from "@maple/domain/http/v2"
import type * as Policy from "@maple/domain/policy"
import { statusPageOrgKey } from "@maple/domain/status-page"
import { Array as Arr, Effect, type Scope } from "effect"
import { httpMonitor, monitorId } from "../../../../page/kit/uptime/test-monitors"
import { BUILDER_NOW } from "../builder-states"
import { ENGINEER } from "../list-states"
import { PickerMessage } from "../shared/picker"
import { BuilderPageNoDeps } from "./BuilderPage"
import { builderFixtureProps } from "./fixtures"
import { BuilderMessage as Msg, ComputeBuilderOrgKey, ReadBuilderClock } from "./messages"
import type { BuilderModel } from "./state"

export const ORG = "org_builder"
export const KEY = await Effect.runPromise(statusPageOrgKey(ORG))

export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const tcpMonitor = () =>
	httpMonitor({
		id: monitorId(6),
		name: "postgres",
		kind: "tcp",
		config: { type: "tcp", host: "db.acme.dev", port: 5432, timeout_ms: 10000 },
	})

export type Setup = "agent" | "manual" | null

/**
 * The builder entered on `setup`: the clock read, the org key computed unless `withKey` is false,
 * the grants and `monitors` answered. The preview's debounce stays pending (it never blocks a step).
 */
export const entered = (
	monitors: ReadonlyArray<V2UptimeMonitor>,
	options: Readonly<{ grants?: ReadonlyArray<Policy.Permission>; setup?: Setup; withKey?: boolean }> = {},
) => {
	const s = Story.start(
		BuilderPageNoDeps,
		builderFixtureProps(ORG, options.setup === undefined ? "manual" : options.setup),
	)
	s.resolve(ReadBuilderClock, Msg.ReadClock({ nowMs: BUILDER_NOW }))
	if (options.withKey === false) s.keepPending(ComputeBuilderOrgKey)
	else s.resolve(ComputeBuilderOrgKey, Msg.ComputedOrgKey({ orgKey: KEY }))
	s.loaded("grants", options.grants ?? ENGINEER)
	s.loaded("monitors", monitors)
	return s
}

export type Cursor = ReturnType<typeof entered>

/** The names of the Commands pending now, oldest first. */
export const pendingNames = (s: Cursor): ReadonlyArray<string> =>
	Arr.map(s.pending, (pending) => pending.command.name)

/** The args of the newest pending Command named `name`. */
export const argsOf = (s: Cursor, name: string): object | undefined => {
	const found = Arr.findLast(s.pending, (pending) => pending.command.name === name)
	const args = found._tag === "Some" ? found.value.command.args : undefined
	return typeof args === "object" && args !== null ? args : undefined
}

export const named = (s: Cursor, name = "Acme Status") => s.send(Msg.ChangedName({ value: name }))

export const picker = (message: PickerMessage) => Msg.GotAddPickerMessage({ message })

export const rowNames = (model: BuilderModel) => Arr.map(model.rows, (row) => row.form.name)

/** A scene over `model` with the monitors and grants answered, to read what the page draws. */
export const drawn = (
	model: BuilderModel,
	monitors: ReadonlyArray<V2UptimeMonitor>,
	options: Readonly<{ grants?: ReadonlyArray<Policy.Permission>; setup?: Setup }> = {},
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			BuilderPageNoDeps,
			builderFixtureProps(ORG, options.setup === undefined ? "manual" : options.setup),
		)
		s.given(model, { monitors, grants: options.grants ?? ENGINEER })
		return s
	})
