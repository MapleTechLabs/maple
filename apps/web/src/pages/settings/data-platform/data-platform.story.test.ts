// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import {
	ApplyClickHouseSchema,
	DataPlatformTab,
	DisconnectClickHouse,
	DownloadCollectorConfig,
	RefreshDataPlatform,
	SaveClickHouseConnection,
	WaitStartingHandoff,
} from "./DataPlatformTab"
import * as fx from "./fixture-data-platform"
import { DataPlatformTabMessage as Msg } from "./model"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const PROPS = { orgId: "org_parity", nowMs: Date.UTC(2026, 10, 20, 12), timeZone: "UTC" }

const connected = (status = fx.applyStatus()) =>
	Effect.gen(function* () {
		const s = yield* Story.make(DataPlatformTab, PROPS)
		s.loaded("settings", fx.clickHouseSettings())
		s.loaded("diff", fx.schemaDiff())
		s.loaded("applyStatus", status)
		s.loaded("collectorConfig", fx.collectorConfig())
		s.loaded("usage", fx.usageTotals())
		return s
	})

describe("Data platform tab", () => {
	it("the apply status is read only once the cluster is configured", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(DataPlatformTab, PROPS)
				s.loaded("settings", fx.clickHouseSettings({ configured: false }))
				s.keepPending("diff")
				s.keepPending("usage")
				expect(s.queries.applyStatus._tag).toBe("Initial")
			}),
		))

	it("save sends the trimmed edits; the edits stay up until the saved value catches up", () =>
		run(
			Effect.gen(function* () {
				const s = yield* connected()
				s.send(Msg.ChangedConnection({ field: "database", value: " maple_prod " }))
				s.send(Msg.ChangedConnection({ field: "accessClientId", value: " cf-id.access " }))
				s.send(Msg.ChangedPassword({ value: "hunter2" }))
				s.send(Msg.ChangedAccessClientSecret({ value: "cf-secret" }))
				s.send(Msg.ClickedSave()).expectExact(SaveClickHouseConnection)
				expect(argsOf(s)).toMatchObject({
					request: {
						url: "https://ch.acme.test:8443",
						user: "maple_writer",
						database: "maple_prod",
						password: "hunter2",
						accessClientId: "cf-id.access",
						accessClientSecret: "cf-secret",
					},
				})
				s.resolve(SaveClickHouseConnection, Msg.SavedConnection())
				expect(s.model.password).toBe("")
				expect(s.model.accessClientSecret).toBe("")
				expect(s.model.draft?.database).toBe("maple_prod")
				expect(argsOf(s)).toEqual({ reads: ["settings", "diff", "collectorConfig"] })
				s.resolve(RefreshDataPlatform, Component.noop)
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("downloads the collector YAML when requested", () =>
		run(
			Effect.gen(function* () {
				const s = yield* connected()
				s.send(Msg.ClickedDownloadCollectorConfig()).expectExact(DownloadCollectorConfig)
				expect(argsOf(s)).toEqual({ yaml: fx.collectorConfig().yaml })
				s.resolve(DownloadCollectorConfig, Component.noop)
			}),
		))

	it("a failed save keeps the form and names the failure", () =>
		run(
			Effect.gen(function* () {
				const s = yield* connected()
				s.send(Msg.ClickedSave()).expectExact(SaveClickHouseConnection)
				s.resolve(SaveClickHouseConnection, Msg.FailedSave({ error: "Code: 516" }))
				expect(s.model.isSaving).toBe(false)
				expect(argsOf(s)).toMatchObject({
					type: "error",
					title: "Connection test failed",
					description: "Code: 516",
				})
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("disconnect asks first and holds the dialog while it runs", () =>
		run(
			Effect.gen(function* () {
				const s = yield* connected()
				s.send(Msg.ClickedDisconnect())
				s.send(Msg.ClickedConfirmDisconnect()).expectExact(DisconnectClickHouse)
				s.keepPending(DisconnectClickHouse)
				s.send(Msg.ClosedDisconnect())
				expect(s.model.isDisconnectOpen).toBe(true)
				s.resolve(DisconnectClickHouse, Msg.Disconnected())
				expect(s.model.isDisconnectOpen).toBe(false)
				s.resolve(RefreshDataPlatform, Component.noop)
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("a confirmed apply closes the dialog, starts once and reads the run's status", () =>
		run(
			Effect.gen(function* () {
				const s = yield* connected()
				s.send(Msg.ClickedReviewApply())
				s.send(Msg.ClickedConfirmApply()).expectExact(ApplyClickHouseSchema)
				expect(s.model).toMatchObject({ isApplyOpen: false, isStarting: true })
				s.keepPending(ApplyClickHouseSchema)
				s.send(Msg.ClickedConfirmApply())
				expect(s.pending).toHaveLength(1)
				s.resolve(ApplyClickHouseSchema, Msg.StartedApply({ isAlreadyRunning: true }))
				expect(argsOf(s)).toEqual({ reads: ["applyStatus"] })
				s.resolve(RefreshDataPlatform, Component.noop)
				expect(argsOf(s)).toMatchObject({
					type: "info",
					title: "A schema apply is already in progress",
				})
				s.resolve(ShowToast, Component.noop)
				s.resolve(WaitStartingHandoff, Msg.ElapsedStartingHandoff())
				expect(s.model.isStarting).toBe(false)
			}),
		))

	it("a run seen running that then succeeds says so and reads the connection again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* connected(fx.applyStatus({ status: "running" }))
				s.send(Msg.SawRunActive())
				s.send(Msg.FinishedRun({ isFailed: false, error: "" }))
				expect(argsOf(s)).toEqual({ reads: ["settings", "diff"] })
				s.resolve(RefreshDataPlatform, Component.noop)
				expect(argsOf(s)).toMatchObject({ type: "success", title: "Schema applied" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.isWatchingRun).toBe(false)
			}),
		))

	it("an apply refused while a run is active sends nothing", () =>
		run(
			Effect.gen(function* () {
				const s = yield* connected(fx.applyStatus({ status: "running" }))
				s.send(Msg.ClickedConfirmApply()).expectNone()
				expect(s.model.isStarting).toBe(false)
			}),
		))
})
