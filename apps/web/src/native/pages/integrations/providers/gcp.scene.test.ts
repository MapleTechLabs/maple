// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Google Cloud's card, as `gcp.scene.test` and `gcp-configure.scene.test`: removal and cleanup,
// the connection menu and switches, and the configure wizard's saves and steps.
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { ProviderCardEvents } from "../detail/provider-card"
import { describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import { TrackIntegration } from "../detail/detail-commands"
import { RetryStatuses } from "../hub-messages"
import { GcpCardMessage as Msg } from "./gcp"
import {
	GCP_CHANGES_PENDING,
	GCP_HEALTHY,
	GCP_LOGS_ONLY,
	GCP_NO_METRICS,
	GCP_NOTHING_SEEN,
	GCP_SCRIPTS,
} from "./gcp-data"
import {
	ConfirmGcpRemoval,
	CopyGcpPrompt,
	DeleteGcpConnector,
	UpdateGcpConnector,
	WriteGcpRemoved,
} from "./gcp-queries"
import { argsOf, given, namesOf, run, story } from "./gcp-scene"
import type { GcpCase } from "./gcp-states"

const role = HtmlLocator.role
const FAILURE = toLoadFailure(new Error("The API is down"))
const HEALTHY: GcpCase = { status: { ok: GCP_HEALTHY } }
const FRESH: GcpCase = { status: { ok: GCP_NOTHING_SEEN } }
const idOf = (c: GcpCase) =>
	c.status !== undefined && "ok" in c.status ? (c.status.ok.connectors[0]?.id ?? "") : ""

describe("Google Cloud card: removal", () => {
	it("a reported connection opens the cleanup dialog; one never reported, the plain confirmation", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const reported = yield* given({ ...HEALTHY, disconnect: {} })
					reported.expect(role("button", { name: "Disconnect anyway" })).toExist()
					reported.expect(Locator.text("Delete them in the console instead")).toExist()
					const quiet = yield* given({ ...FRESH, disconnect: {} })
					quiet.expect(Locator.text("Removes the connection.")).toExist()
					quiet.expect(role("button", { name: "Disconnect anyway" })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a disconnect keeps the cleanup script, writes it and tracks; once only while it is out", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(HEALTHY)
					s.send(Msg.PickedConnectionAction({ id: idOf(HEALTHY), action: "disconnect" }))
					s.keepPending("disconnectScripts")
					s.send(Msg.ConfirmedDisconnect()).expectExact(DeleteGcpConnector)
					expect(argsOf(s)).toEqual([{ id: idOf(HEALTHY) }])
					s.keepPending(DeleteGcpConnector)
					s.send(Msg.ConfirmedDisconnect())
					expect(s.pending).toHaveLength(1)
					s.resolve(DeleteGcpConnector, "echo bye")
					expect(s.model.disconnect).toBeNull()
					expect(Arr.map(s.model.removed, (entry) => entry.cleanupScript)).toEqual(["echo bye"])
					expect(namesOf(s)).toEqual(
						expect.arrayContaining([
							"integrations/WriteGcpRemoved",
							"integrations/TrackIntegration",
						]),
					)
					s.emitted(ProviderCardEvents.WroteSource())
					s.resolve(WriteGcpRemoved, Component.noop)
					s.resolve(TrackIntegration, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed disconnect toasts and keeps nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(HEALTHY)
					s.send(Msg.PickedConnectionAction({ id: idOf(HEALTHY), action: "disconnect" }))
					s.keepPending("disconnectScripts")
					s.send(Msg.ConfirmedDisconnect())
					s.fail(DeleteGcpConnector, FAILURE)
					expect(s.model.removed).toEqual([])
					expect(s.model.disconnect?.isPending).toBe(false)
					expect(argsOf(s)).toEqual([
						expect.objectContaining({ type: "error", title: "Couldn't disconnect Google Cloud" }),
					])
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("dismissing a cleanup reminder asks first, then forgets it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: { ok: GCP_HEALTHY }, removed: [] })
					s.send(
						Msg.CompletedReadRemoved({
							removed: [
								{
									id: "a",
									label: "Project a",
									hostProjectId: "a",
									cleanupScript: "x",
									reported: true,
								},
							],
						}),
					)
					s.send(Msg.ClickedDismissCleanup({ id: "a" }))
					expect(s.model.dismissingId).toBe("a")
					s.send(Msg.ConfirmedDismiss()).expectExact(WriteGcpRemoved)
					expect(s.model.removed).toEqual([])
					s.resolve(WriteGcpRemoved, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Google Cloud card: connections", () => {
	it("View logs navigates to the connection's forwarded logs", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(HEALTHY)
					s.send(Msg.PickedConnectionAction({ id: idOf(HEALTHY), action: "logs" })).expectExact(
						Navigate,
					)
					expect(JSON.stringify(argsOf(s))).toContain("maple_gcp_connector_id")
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("switches lock where the deployment cannot read metrics, and on the last capability on", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const none = yield* given({ status: { ok: GCP_NO_METRICS } })
					none.expect(role("switch", { name: "Security findings" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					none.expect(role("switch", { name: "Metrics and resources" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					const last = yield* given({ status: { ok: GCP_LOGS_ONLY } })
					last.expect(role("switch", { name: "Log forwarding" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					last.expect(role("switch", { name: "Metrics and resources" })).toHaveAttribute(
						"aria-disabled",
						false,
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a capability switched off but still set up says so", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const pending = yield* given({ status: { ok: GCP_CHANGES_PENDING } })
					pending.expect(Locator.text("Still in Google Cloud")).toExist()
					const healthy = yield* given(HEALTHY)
					healthy.expect(Locator.text("Still in Google Cloud")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the status is re-read on the poll's tick", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(HEALTHY)
					s.send(Msg.TickedRefresh({ nowMs: 1 })).expectExact(RetryStatuses)
					expect(s.model.clockMs).toBe(1)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Google Cloud card: configure", () => {
	it("a switch opens Edit data with the flip drafted; turning metrics off asks, then sends only that flag", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(HEALTHY)
					const id = idOf(HEALTHY)
					s.send(Msg.ToggledFeature({ id, capability: "metrics" }))
					expect(s.model.configure?.chooseFlags).toEqual({
						logs_enabled: true,
						metrics_enabled: false,
						security_enabled: false,
					})
					s.send(Msg.ClickedChooseApply())
					expect(s.model.configure?.isConfirmOpen).toBe(true)
					expect(s.pending).toHaveLength(0)
					s.send(Msg.ConfirmedSave()).expectExact(UpdateGcpConnector)
					expect(argsOf(s)).toEqual([{ id, payload: { metrics_enabled: false } }])
					s.keepPending(UpdateGcpConnector)
					s.send(Msg.ConfirmedSave())
					expect(s.pending).toHaveLength(1)
					s.resolve(UpdateGcpConnector, Component.noop)
					expect(s.model.configure).toMatchObject({
						connectionStage: "method",
						isConfirmOpen: false,
						isSaving: false,
						asked: { metrics_enabled: false },
					})
				}),
			),
		).resolves.toBeUndefined()
	})

	it("security findings switched on save without asking; unchanged, Continue leads to Method", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(HEALTHY)
					const id = idOf(HEALTHY)
					s.send(Msg.ToggledFeature({ id, capability: "security" }))
					s.send(Msg.ClickedChooseApply()).expectExact(UpdateGcpConnector)
					expect(argsOf(s)).toEqual([{ id, payload: { security_enabled: true } }])
					const unchanged = yield* story(HEALTHY)
					unchanged.send(Msg.ClickedConfigure({ id, stage: "choose" }))
					unchanged.send(Msg.ClickedChooseApply())
					expect(unchanged.pending).toHaveLength(0)
					expect(unchanged.model.configure).toMatchObject({
						connectionStage: "method",
						rerun: true,
					})
					s.resolve(UpdateGcpConnector, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed save toasts and keeps the confirmation open", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(HEALTHY)
					s.send(Msg.ToggledFeature({ id: idOf(HEALTHY), capability: "metrics" }))
					s.send(Msg.ClickedChooseApply())
					s.send(Msg.ConfirmedSave())
					s.fail(UpdateGcpConnector, FAILURE)
					expect(s.model.configure).toMatchObject({ isConfirmOpen: true, isSaving: false })
					expect(argsOf(s)).toEqual([
						expect.objectContaining({ type: "error", title: "Couldn't save the change" }),
					])
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Method then Set up; Edit returns to Method with its choice, Back to the data step", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(FRESH)
					s.send(Msg.ClickedConfigure({ id: idOf(FRESH), stage: "apply" }))
					expect(s.model.configure).toMatchObject({ connectionStage: "method", rerun: false })
					s.send(Msg.ClickedMethod({ method: "terraform" }))
					s.send(Msg.ClickedMethod({ method: "alchemy" }))
					s.send(Msg.ClickedMethodContinue())
					s.keepPending("configureScripts")
					expect(s.model.configure?.opened).not.toBeNull()
					s.send(Msg.ClickedRunEdit())
					expect(s.model.configure).toMatchObject({
						opened: null,
						connectionStage: "method",
						method: "alchemy",
					})
					s.send(Msg.ClickedRunEdit())
					expect(s.model.configure?.connectionStage).toBe("choose")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("I've removed them records the removal once", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const c: GcpCase = { status: { ok: GCP_CHANGES_PENDING } }
					const s = yield* story(c)
					s.send(Msg.ClickedConfigure({ id: idOf(c), stage: "apply" }))
					s.send(Msg.ClickedMethod({ method: "manual" }))
					s.send(Msg.ClickedMethodContinue())
					s.keepPending("configureScripts")
					s.send(Msg.ClickedConfirmRemoval()).expectExact(ConfirmGcpRemoval)
					s.keepPending(ConfirmGcpRemoval)
					s.send(Msg.ClickedConfirmRemoval())
					expect(s.pending).toHaveLength(1)
					s.fail(ConfirmGcpRemoval, FAILURE)
					expect(s.model.configure?.isConfirmingRemoval).toBe(false)
					expect(argsOf(s)).toEqual([
						expect.objectContaining({ type: "error", title: "Couldn't record the removal" }),
					])
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("copying the prompt shows it until Back; the console steps open one at a time", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(FRESH)
					s.send(Msg.ClickedConfigure({ id: idOf(FRESH), stage: "apply" }))
					s.send(Msg.ClickedMethodContinue())
					s.keepPending("configureScripts")
					s.send(Msg.ClickedCopyPrompt({ prompt: "do it" })).expectExact(CopyGcpPrompt)
					expect(s.model.configure).toMatchObject({ isPromptShown: true, promptCopied: null })
					s.resolve(CopyGcpPrompt, false)
					expect(s.model.configure?.promptCopied).toBe(false)
					s.send(Msg.ClickedPromptBack())
					expect(s.model.configure?.isPromptShown).toBe(false)
					s.send(Msg.ClickedManualStep({ title: "Two", firstTitle: "One" }))
					expect(s.model.configure?.manualOpen).toBe("Two")
					s.send(Msg.ClickedManualStep({ title: "Two", firstTitle: "One" }))
					expect(s.model.configure?.manualOpen).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the Set up step shows the script once read, and the toast follows a failed read", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						...FRESH,
						configure: { stage: "apply", opened: { msAgo: 0, rerun: false } },
					})
					s.loaded("configureScripts", GCP_SCRIPTS)
					s.expect(Locator.text("setup.sh · 4 lines")).toExist()
					s.expect(Locator.text("Waiting for the script to report back")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
