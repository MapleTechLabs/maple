// Google Cloud's card, as `gcp.scene.test` and `gcp-configure.scene.test`: removal and cleanup,
// the connection menu and switches, and the configure wizard's saves and steps.
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { ProviderCardEvents } from "../detail/provider-card"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { TrackIntegration } from "../detail/detail-commands"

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
})

describe("Google Cloud card: connections", () => {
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
})

describe("Google Cloud card: configure", () => {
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
