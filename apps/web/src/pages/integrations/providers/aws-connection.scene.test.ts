// The AWS card's disconnect and its stacks, modules, a setup a status read verifies, and what each
// connection's card shows, as the Foldkit card's scene tests had them.
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"

import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { TrackIntegration } from "../detail/detail-commands"

import { ProviderCardEvents } from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { AwsCardMessage as Msg } from "./aws"
import { DeleteAwsConnection, WriteAwsRemoved } from "./aws-model"
import { argsOf, button, given, run, story, text } from "./aws-scene"
import { awsStatus, INGEST, PENDING, RECEIVING } from "./aws-states"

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
