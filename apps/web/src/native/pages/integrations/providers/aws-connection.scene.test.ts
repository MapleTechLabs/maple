// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The AWS card's disconnect and its stacks, modules, a setup a status read verifies, and what each
// connection's card shows, as the Foldkit card's scene tests had them.
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import type { V2AwsConnection } from "@maple/domain/http/v2"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { TrackIntegration } from "../detail/detail-commands"
import { FAILURE } from "../detail/piece-states"
import { ProviderCardEvents } from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { AwsCardMessage as Msg } from "./aws"
import {
	DeleteAwsConnection,
	RereadAws,
	RereadAwsSetup,
	UpdateAwsModules,
	WriteAwsRemoved,
} from "./aws-model"
import { argsOf, button, given, run, story, text } from "./aws-scene"
import { awsStatus, INGEST, MODULES, MODULES_INFO, PENDING, RECEIVING } from "./aws-states"

const ok = <A>(value: A) => ({ ok: value })
const CLEANUP = "aws cloudformation delete-stack --stack-name maple-integration"

describe("AWS card: disconnect", () => {
	it("while the delete is out the dialog stays open on its account; its answer keeps the cleanup script", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({
						status: ok(awsStatus([RECEIVING])),
						ingest: { [RECEIVING.id]: ok(INGEST) },
					})
					s.send(Msg.ClickedDisconnect({ id: RECEIVING.id }))
					s.send(Msg.ConfirmedDisconnect()).expectExact(DeleteAwsConnection)
					s.keepPending(DeleteAwsConnection)
					s.send(Msg.ClosedDisconnect())
					s.send(Msg.ConfirmedDisconnect())
					expect(s.pending).toHaveLength(1)
					expect(s.model.disconnect).toEqual({ id: RECEIVING.id, isOpen: true, isPending: true })
					s.resolve(DeleteAwsConnection, CLEANUP)
					expect(s.model.disconnect?.isOpen).toBe(false)
					const stack = {
						connectionId: RECEIVING.id,
						accountId: RECEIVING.account_id,
						cleanupScript: CLEANUP,
					}
					expect(s.model.removed).toEqual([stack])
					expect(argsOf(s)).toEqual([
						{ orgId: "org_parity", removed: [stack] },
						{
							type: "success",
							title: "AWS disconnected",
							description: "Delete the stack in AWS to remove the role.",
						},
						{ names: ["aws"] },
						{ event: "integration_disconnected", provider: "aws" },
					])
					s.emitted(ProviderCardEvents.WroteSource())
					s.resolve(WriteAwsRemoved, Component.noop)
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
					s.resolve(TrackIntegration, Component.noop)
					s.send(Msg.DismissedRemoved({ connectionId: RECEIVING.id })).expectExact(
						WriteAwsRemoved.make({ orgId: "org_parity", removed: [] }),
					)
					expect(s.model.removed).toEqual([])
					s.resolve(WriteAwsRemoved, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused delete toasts why and leaves the dialog open for a retry", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story({ status: ok(awsStatus([PENDING])) })
					s.send(Msg.ClickedDisconnect({ id: PENDING.id }))
					s.send(Msg.ConfirmedDisconnect())
					s.fail(DeleteAwsConnection, "Not allowed.").expectExact(
						ShowToast.make({
							type: "error",
							title: "Couldn't disconnect AWS",
							description: "Not allowed.",
						}),
					)
					expect(s.model.disconnect).toEqual({ id: PENDING.id, isOpen: true, isPending: false })
					expect(s.model.removed).toEqual([])
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("AWS card: modules", () => {
	it("a switch asks for the module beside the others; the save opens the setup to update the stack", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const status = awsStatus([MODULES], { modules: MODULES_INFO })
					const s = yield* story({ status: ok(status), ingest: { [MODULES.id]: ok(INGEST) } })
					s.send(Msg.ToggledModule({ id: MODULES.id, module: "security" })).expectExact(
						UpdateAwsModules,
					)
					expect(argsOf(s)).toEqual([{ id: MODULES.id, modules: ["cost", "audit", "security"] }])
					// A second switch waits for the first save.
					s.keepPending(UpdateAwsModules)
					s.send(Msg.ToggledModule({ id: MODULES.id, module: "cost" }))
					expect(s.pending).toHaveLength(1)
					const saved: V2AwsConnection = { ...MODULES, modules: ["cost", "audit", "security"] }
					// The save's answer waits for the status re-read it invalidates: the switch never flips back.
					s.resolve(UpdateAwsModules, saved)
					expect(s.model.moduleSave._tag).toBe("Saving")
					s.loaded("status", awsStatus([saved], { modules: MODULES_INFO }))
					expect(s.model.moduleSave).toEqual({ _tag: "Idle" })
					expect(s.model.setupId).toBe(MODULES.id)
					s.keepPending("setup")
					expect(argsOf(s)).toEqual([
						{},
						{
							type: "success",
							title: "Security scan turned on",
							description: "Run the setup again in AWS to grant it.",
						},
					])
					s.resolve(RereadAwsSetup, Component.noop)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a refused change says why on its own row and leaves the switch as it was", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const status = awsStatus([MODULES], { modules: MODULES_INFO })
					const s = yield* story({ status: ok(status), ingest: { [MODULES.id]: ok(INGEST) } })
					s.send(Msg.ToggledModule({ id: MODULES.id, module: "cost" })).expectExact(
						UpdateAwsModules,
					)
					expect(argsOf(s)).toEqual([{ id: MODULES.id, modules: ["audit"] }])
					s.fail(UpdateAwsModules, "Not allowed.")
					expect(s.model.moduleSave).toEqual({
						_tag: "Refused",
						id: MODULES.id,
						module: "cost",
						error: "Not allowed.",
					})
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("AWS card: what it shows", () => {
	it("a stack never deployed leads with Finish setup; a verified one offers Reconnect", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: ok(awsStatus([PENDING])) })
					s.expect(button("Finish setup")).toExist()
					s.expect(button("Reconnect")).toBeAbsent()
					s.expect(text("Finish setup")).toExist()
					const t = yield* given({
						status: ok(awsStatus([RECEIVING])),
						ingest: { [RECEIVING.id]: ok(INGEST) },
					})
					t.expect(button("Reconnect")).toExist()
					t.expect(text("Receiving metrics")).toExist()
					t.expect(text("18.4K data points from 2 namespaces in the last hour ·")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Try again on a failed ingest read reads the status and every ingest again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						status: ok(awsStatus([RECEIVING])),
						ingest: { [RECEIVING.id]: { failed: FAILURE } },
					})
					s.expect(text("Couldn't read what this account sends")).toExist()
					s.click(button("Try again"))
						.emitted(ProviderCardEvents.ClickedRetryStatus({ name: "aws" }))
						.expectExact(RereadAws)
					s.resolve(RereadAws, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Finish setup opens the script for the picked method", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: ok(awsStatus([PENDING])) })
					s.click(button("Finish setup"))
					s.keepPending("setup")
					s.expect(HtmlLocator.role("button", { name: "Finish setup", expanded: true })).toExist()
					s.expect(
						text("Maple checks the connection every 10 seconds while this is open."),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
