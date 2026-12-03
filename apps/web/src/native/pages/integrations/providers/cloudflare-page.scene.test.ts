// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Cloudflare on the detail page: its header actions, the multi-account disconnect, and the popup
// attempt and close the card hears through its props.
import { Component } from "@effect/ui"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import * as Flow from "../detail/connect-flow"
import { FAILURE } from "../detail/piece-states"
import { attemptOf } from "../detail/detail-page"
import { CompleteOAuthReturn, DisconnectIntegration, TrackIntegration } from "../detail/detail-commands"
import { button, givenHub, givenHubStory, run } from "../hub-scene"
import { ALL_ABSENT } from "../hub-states"
import { IntegrationsHubMessage as Msg, RetryStatuses } from "../hub-messages"
import { CF_LIVE, CF_MULTI } from "./cloudflare-fixtures-data"

describe("Cloudflare on the detail page", () => {
	it("a connected grant offers Reconnect and Disconnect in the header; several accounts, Disconnect all", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({
						statuses: { ...ALL_ABSENT, cloudflare: { ok: CF_LIVE } },
						integration: "cloudflare",
					})
					s.expect(button("Reconnect")).toExist()
					s.expect(button("Disconnect")).toExist()
					const t = yield* givenHub({
						statuses: { ...ALL_ABSENT, cloudflare: { ok: CF_MULTI } },
						integration: "cloudflare",
					})
					t.expect(button("Disconnect all")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("disconnecting several accounts removes every one, and tracks it as Cloudflare", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHubStory({
						statuses: { ...ALL_ABSENT, cloudflare: { ok: CF_MULTI } },
						integration: "cloudflare",
					})
					s.resolve(CompleteOAuthReturn, null)
					s.send(Msg.ClickedDisconnect())
					s.send(Msg.ConfirmedDisconnect()).expectExact(DisconnectIntegration)
					expect(s.pending[0]?.command.args).toEqual({ integration: "cloudflare-multi" })
					s.resolve(DisconnectIntegration, "cloudflare-multi")
					expect(Arr.map(s.pending, (pending) => pending.command.args)).toEqual([
						{ type: "success", title: "Cloudflare accounts disconnected", description: "" },
						{ event: "integration_disconnected", provider: "cloudflare" },
						{ names: ["cloudflare"] },
					])
					s.resolve(ShowToast, Component.noop)
					s.resolve(TrackIntegration, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHubStory({
						statuses: { ...ALL_ABSENT, cloudflare: { ok: CF_LIVE } },
						integration: "cloudflare",
					})
					s.resolve(CompleteOAuthReturn, null)
					s.send(Msg.ClickedDisconnect())
					s.send(Msg.ConfirmedDisconnect()).expectExact(DisconnectIntegration)
					expect(s.pending[0]?.command.args).toEqual({ integration: "cloudflare" })
					s.fail(DisconnectIntegration, FAILURE).expectExact(
						ShowToast.make({
							type: "error",
							title: "Couldn't disconnect Cloudflare",
							description: FAILURE.message,
						}),
					)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the card hears its own provider's attempt, and the close only once the popup closed", () => {
		const out = Flow.clickedConnect(Flow.initDetail(), "cloudflare", true).state
		expect(attemptOf(out, "cloudflare")).toEqual({ connectAttempt: 1, closedAttempt: 0 })
		expect(attemptOf(out, "linear")).toEqual({ connectAttempt: 0, closedAttempt: 0 })
		const closed = Flow.closedPopup(out, 1).state
		expect(attemptOf(closed, "cloudflare")).toEqual({ connectAttempt: 1, closedAttempt: 1 })
		const ended = Flow.endedGrace(closed, 1).state
		expect(attemptOf(ended, "cloudflare")).toEqual({ connectAttempt: 0, closedAttempt: 0 })
	})
})
