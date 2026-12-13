// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/planetscale/$dbName` reads and asks for, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { DateTime, Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RefreshPlanetscaleDatabase, RetryPlanetscaleBranchStats } from "../../../queries/planetscale"
import { status } from "../planetscale-list/fixture-data"
import { BRANCH_STATS, DB, INVENTORY, NOW } from "./fixture-data"
import { databaseFixtureProps } from "./fixtures"
import {
	CompletePlanetscaleDatabaseReloadSpin,
	PlanetscaleDatabaseMessage,
	PlanetscaleDatabasePageNoDeps,
} from "./PlanetscaleDatabasePage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }
const windowed = { window: WINDOW, nowMs: NOW, locale: "en-US" }

/** The reads the page starts at entry, before the window resolves. */
const ENTRY_READS = ["window", "status", "databases", "chartRuntime", "themeColors"] as const
/** The reads the window starts. */
const WINDOWED_READS = ["branchStats", "timeseries", "events", "insights"] as const

const argsOf = (
	s: { readonly queryInfo: ReadonlyArray<{ readonly name: string; readonly args: unknown }> },
	name: string,
) =>
	Option.getOrUndefined(
		Option.map(
			Arr.findFirst(s.queryInfo, (info) => info.name === name),
			(info) => info.args,
		),
	)

const ScopedArgs = Schema.Struct({
	input: Schema.Struct({
		database: Schema.String,
		startTime: Schema.Union([Schema.String, Schema.Number]),
		endTime: Schema.Union([Schema.String, Schema.Number]),
		branch: Schema.optionalKey(Schema.String),
	}),
})

/** A scoped read's input, without its bucket width or limit. */
const inputOf = (args: unknown) => Schema.decodeUnknownSync(ScopedArgs)(args).input

describe("planetscale database", () => {
	it("entry asks for status and inventory; the window brings the branch stats and the scoped reads", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						PlanetscaleDatabasePageNoDeps,
						databaseFixtureProps("org_acme", {}),
					)
					s.resolve(ReadRememberedFilterSections, {})
					assert.deepStrictEqual(argsOf(s, "status"), { orgId: "org_acme" })
					assert.deepStrictEqual(argsOf(s, "databases"), { orgId: "org_acme" })
					assert.isUndefined(argsOf(s, "branchStats"))
					s.loaded("window", windowed)
					assert.deepStrictEqual(argsOf(s, "branchStats"), {
						orgId: "org_acme",
						...WINDOW,
						database: DB,
					})
					assert.isDefined(argsOf(s, "timeseries"))
					assert.isDefined(argsOf(s, "insights"))
					// The events read takes the window's bounds read as browser-local time (UTC in tests).
					assert.deepStrictEqual(inputOf(argsOf(s, "events")), {
						database: DB,
						startTime:
							Option.getOrUndefined(DateTime.make(WINDOW.startTime))?.epochMilliseconds ??
							Number.NaN,
						endTime:
							Option.getOrUndefined(DateTime.make(WINDOW.endTime))?.epochMilliseconds ??
							Number.NaN,
					})
					Arr.forEach([...Arr.drop(ENTRY_READS, 1), ...WINDOWED_READS], (name) =>
						s.keepPending(name),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("the inventory resolves the production branch, which re-keys the scoped reads", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						PlanetscaleDatabasePageNoDeps,
						databaseFixtureProps("org_acme", {}),
					)
					s.resolve(ReadRememberedFilterSections, {})
					s.loaded("window", windowed)
					expect(inputOf(argsOf(s, "timeseries"))).not.toHaveProperty("branch")
					s.loaded("status", status())
					s.loaded("databases", INVENTORY)
					s.loaded("branchStats", BRANCH_STATS)
					expect(inputOf(argsOf(s, "timeseries"))).toHaveProperty("branch", "main")
					expect(inputOf(argsOf(s, "insights"))).toHaveProperty("branch", "main")
					Arr.forEach([...Arr.drop(ENTRY_READS, 3), ...Arr.drop(WINDOWED_READS, 1)], (name) =>
						s.keepPending(name),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("the breakdown writes the plural branches filter and drops the legacy ?branch=", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						PlanetscaleDatabasePageNoDeps,
						databaseFixtureProps("org_acme", {}, { branch: "main" }),
					)
					s.resolve(ReadRememberedFilterSections, {})
					Arr.forEach(ENTRY_READS, (name) => s.keepPending(name))
					s.send(PlanetscaleDatabaseMessage.ToggledBranch({ branch: "dev" }))
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						url: `/infra/planetscale/${DB}?branches=%5B%22main%22%2C%22dev%22%5D`,
						isReplace: false,
					})
					s.expectExact(Navigate).resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("the measure pivot is local state; clearing filters keeps the window", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						PlanetscaleDatabasePageNoDeps,
						databaseFixtureProps("org_acme", {}, { timePreset: "1d", branches: ["dev"] }),
					)
					s.resolve(ReadRememberedFilterSections, {})
					Arr.forEach(ENTRY_READS, (name) => s.keepPending(name))
					s.send(PlanetscaleDatabaseMessage.ClickedMeasure({ measure: "cpu" }))
					assert.strictEqual(s.model.measure, "cpu")
					s.send(PlanetscaleDatabaseMessage.ClickedClearFilters())
					assert.deepStrictEqual(s.pending[0]?.command.args, {
						url: `/infra/planetscale/${DB}?timePreset=1d`,
						isReplace: false,
					})
					s.expectExact(Navigate).resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("Try again on the branch table and Reload re-read the windowed reads", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						PlanetscaleDatabasePageNoDeps,
						databaseFixtureProps("org_acme", {}),
					)
					s.resolve(ReadRememberedFilterSections, {})
					Arr.forEach(ENTRY_READS, (name) => s.keepPending(name))
					s.send(PlanetscaleDatabaseMessage.ClickedRetryBranchStats())
					s.expectExact(RetryPlanetscaleBranchStats).resolve(
						RetryPlanetscaleBranchStats,
						Component.noop,
					)
					s.send(PlanetscaleDatabaseMessage.ClickedReload())
					s.expectHas(RefreshPlanetscaleDatabase).resolve(
						RefreshPlanetscaleDatabase,
						Component.noop,
					)
					s.resolve(
						CompletePlanetscaleDatabaseReloadSpin,
						PlanetscaleDatabaseMessage.CompletedReloadSpin({ version: 1 }),
					)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())
})
