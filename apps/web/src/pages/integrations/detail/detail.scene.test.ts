// The detail view's shared behaviour: the OAuth return on entry, the header's Connect and the popup
// it opens, and the shared disconnect, on the page in an HtmlScene.
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"

import { ABSENT } from "../fixture-data"
import { IntegrationsHubMessage as Msg, RetryStatuses } from "../hub-messages"
import { button, givenHub, givenHubStory, run } from "../hub-scene"
import { ALL_ABSENT } from "../hub-states"
import { VERCEL_CONNECTED } from "../providers/vercel-states"
import { CompleteOAuthReturn } from "./detail-commands"

const MEMBER = Policy.grantsOf(["org:member"])

const popupKeys = (subscriptions: ReadonlyArray<string>) =>
	Arr.filter(subscriptions, Str.startsWith("connect-popup:"))

describe("integration detail", () => {
	it("entry finishes the provider return the load carries", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHubStory({ statuses: ALL_ABSENT, integration: "linear" })
					expect(Arr.some(s.pending, (run) => run.command.name === CompleteOAuthReturn.key)).toBe(
						true,
					)
					s.resolve(CompleteOAuthReturn, null)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the header's Connect opens the popup; its start re-reads the status", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({
						statuses: { ...ALL_ABSENT, linear: { ok: ABSENT.linear } },
						integration: "linear",
					})
					expect(popupKeys(s.subscriptions)).toEqual(['connect-popup:"",0,"","idle"'])
					s.click(button(/^Connect Linear/))
					const popup = 'connect-popup:"linear",1,"","popup"'
					expect(popupKeys(s.subscriptions)).toEqual([popup])
					s.subscription(popup, Msg.SucceededStartConnect({ attempt: 1 })).expectExact(
						RetryStatuses.make({ names: ["linear"] }),
					)
					s.resolve(RetryStatuses, Component.noop)
					s.subscription(popup, Msg.ClosedConnectPopup({ attempt: 1 })).expectExact(
						RetryStatuses.make({ names: ["linear"] }),
					)
					s.resolve(RetryStatuses, Component.noop)
					expect(popupKeys(s.subscriptions)).toEqual(['connect-popup:"",0,"","idle"'])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member's Connect is locked and starts nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({
						statuses: { ...ALL_ABSENT, linear: { ok: ABSENT.linear } },
						grants: MEMBER,
						integration: "linear",
					})
					s.expect(button(/^Connect Linear/)).toHaveAttribute("disabled")
					expect(popupKeys(s.subscriptions)).toEqual(['connect-popup:"",0,"","idle"'])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a provider's own header actions survive the shared header actions (Vercel keeps its dashboard link)", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({
						statuses: { ...ALL_ABSENT, vercel: { ok: VERCEL_CONNECTED } },
						integration: "vercel",
					})
					s.expect(HtmlLocator.role("link", { name: /Open Vercel dashboard/ })).toHaveAttribute(
						"href",
						"/infra/vercel",
					)
				}),
			),
		).resolves.toBeUndefined()
	})
})
