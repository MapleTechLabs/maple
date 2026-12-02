// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { READ_ONLY_NOTE } from "../../../../page/kit/retention"
import { ShowToast } from "../../../app-requests"
import { retentionPolicy, retentionSources } from "./fixture-retention"
import {
	changedSignals,
	ReadRetentionClock,
	RetentionTab,
	RetentionTabMessage as Msg,
	RetryRetention,
	SaveRetention,
} from "./RetentionTab"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const NOW = Date.UTC(2026, 10, 25, 12)
const props = (grants = ADMIN) => ({
	orgId: "org_parity",
	grants,
	timeZone: "UTC",
	canOpenDataPlatform: false,
})

const loaded = (grants = ADMIN, logs: 60 | null = null) =>
	Effect.gen(function* () {
		const s = yield* Story.make(RetentionTab, props(grants))
		s.loaded("policy", retentionPolicy({ logs }))
		s.loaded("sources", retentionSources())
		return s
	})

/** A period picked, with the clock read that picking it asks for. */
const pick = (
	s: Effect.Success<ReturnType<typeof loaded>>,
	signal: "traces" | "logs",
	value: string,
) => {
	s.send(Msg.ChangedPeriod({ signal, value }))
	s.resolve(ReadRetentionClock, Msg.ReadClock({ nowMs: NOW }))
}

describe("Retention tab", () => {
	it("save sends only what changed, and picking the default clears the override", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded(ADMIN, 60)
				pick(s, "logs", "30")
				pick(s, "traces", "90")
				expect(changedSignals(s)).toEqual(["traces", "logs"])
				s.send(Msg.ClickedSave()).expectExact(SaveRetention)
				expect(argsOf(s)).toEqual({ orgId: "org_parity", payload: { traces: 90, logs: null } })
				const saved = retentionPolicy()
				s.resolve(SaveRetention, Msg.SavedRetention({ policy: saved }))
				expect(argsOf(s)).toMatchObject({ type: "success", title: "Retention saved" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.edits).toBeNull()
			}),
		))

	it("discard goes back to what is stored", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				pick(s, "logs", "7")
				expect(changedSignals(s)).toEqual(["logs"])
				s.send(Msg.ClickedDiscard())
				expect(changedSignals(s)).toEqual([])
			}),
		))

	it("a retry after a failed refresh keeps the periods picked but not saved", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				pick(s, "logs", "7")
				s.send(Msg.ClickedRetry()).expectExact(RetryRetention)
				s.resolve(RetryRetention, Component.noop)
				expect(changedSignals(s)).toEqual(["logs"])
			}),
		))

	it("without Manage retention the periods are read only and saving does nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded(MEMBER)
				s.send(Msg.ChangedPeriod({ signal: "logs", value: "7" })).expectNone()
				expect(s.model.edits).toBeNull()
				s.send(Msg.ClickedSave()).expectNone()
			}),
		))

	it.each([
		["an admin", ADMIN],
		["a member", MEMBER],
		[
			"a custom role with retention:manage",
			[...Policy.grantsOf(["org:analyst"]), "retention:manage"] as const,
		],
	] as const)("%s changes a period only with `retention:manage`", async (_name, grants) => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(RetentionTab, props(grants))
					s.loaded("policy", retentionPolicy())
					s.loaded("sources", retentionSources())
					const logs = HtmlLocator.role("combobox", { name: "Logs" })
					if (Policy.can(grants, "retention:manage")) {
						s.expect(logs).toExist()
						s.expect(Locator.text(READ_ONLY_NOTE)).toBeAbsent()
					} else {
						s.expect(logs).toBeDisabled()
						s.expect(Locator.text(READ_ONLY_NOTE)).toExist()
					}
				}),
			),
		).resolves.toBeUndefined()
	})
})
