// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// GitHub on the detail page: an authorization's accounts reach the picker, a choice in flight blocks
// every new connect, and the install page's popup replaces the picker once it is out.
import { Component } from "@effect/ui"
import { Array as Arr, Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { IntegrationsHubMessage as Msg, RetryStatuses } from "../hub-messages"
import { givenHubStory, run } from "../hub-scene"
import { ALL_ABSENT } from "../hub-states"
import { GITHUB_CONNECTED, SELECTION } from "../providers/github-states"
import { CompleteOAuthReturn, SelectGithubInstallation, TrackIntegration } from "./detail-commands"

const popupKeys = (subscriptions: ReadonlyArray<string>) =>
	Arr.filter(subscriptions, Str.startsWith("connect-popup:"))
const IDLE = 'connect-popup:"",0,"","idle"'

const story = () =>
	Effect.gen(function* () {
		const s = yield* givenHubStory({
			statuses: { ...ALL_ABSENT, github: { ok: GITHUB_CONNECTED } },
			integration: "github",
		})
		s.resolve(CompleteOAuthReturn, null)
		return s
	})

describe("GitHub on the integration detail", () => {
	it("listens for GitHub's callback, whose accounts open the picker without a toast", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					expect(s.subscriptions).toContain('connect-callback:"github"')
					s.send(
						Msg.ReceivedConnectMessage({
							provider: "github",
							status: "success",
							message: "",
							github: SELECTION,
						}),
					)
					expect(s.model.picker).toEqual({ selection: SELECTION, selecting: null })
					expect(s.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a choice connects once and blocks new connects until it answers", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(
						Msg.ReceivedConnectRelay({
							provider: "github",
							status: "success",
							message: "",
							github: SELECTION,
						}),
					)
					s.send(Msg.ClickedSelectInstallation({ installationId: "102" })).expectExact(
						SelectGithubInstallation,
					)
					expect(s.pending[0]?.command.args).toEqual({
						state: "selection-1",
						installationId: "102",
					})
					s.keepPending(SelectGithubInstallation)
					s.send(Msg.ClickedSelectInstallation({ installationId: "101" }))
					s.send(Msg.ClickedConnect())
					s.send(Msg.ClickedOpenGithubInstallPage())
					expect(s.pending).toHaveLength(1)
					expect(popupKeys(s.subscriptions)).toEqual([IDLE])
					s.resolve(SelectGithubInstallation, Component.noop)
					expect(s.model.picker).toEqual({ selection: null, selecting: null })
					expect(s.model.connected).toEqual({ github: 1 })
					expect(Arr.map(s.pending, (pending) => pending.command.args)).toEqual([
						{ event: "integration_connected", provider: "github" },
						{ type: "success", title: "GitHub connected", description: "" },
						{ names: ["github"] },
					])
					s.resolve(TrackIntegration, Component.noop)
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Install on another account opens the install page; its popup out drops the picker", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					s.send(
						Msg.ReceivedConnectRelay({
							provider: "github",
							status: "success",
							message: "",
							github: SELECTION,
						}),
					)
					s.send(Msg.ClickedOpenGithubInstallPage())
					const popup = 'connect-popup:"github",1,"install","popup"'
					expect(popupKeys(s.subscriptions)).toEqual([popup])
					// Still the picker while the popup starts: a blocked one keeps it.
					expect(s.model.picker.selection).toEqual(SELECTION)
					s.send(Msg.SucceededStartConnect({ attempt: 1 })).expectExact(
						RetryStatuses.make({ names: ["github"] }),
					)
					s.resolve(RetryStatuses, Component.noop)
					expect(s.model.picker.selection).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})
})
