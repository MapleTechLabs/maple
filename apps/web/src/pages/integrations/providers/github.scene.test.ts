// GitHub's card, as `page/integrations/github.scene.test`: discovery notices, the picker, the
// switches (optimistic, one save at a time, back on failure), refresh, branch changes and deletes.
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { ProviderCardEvents } from "../detail/provider-card"

import { GithubCardMessage as Msg } from "./github"
import { argsOf, CONNECTED, given, run, statusOf, story } from "./github-scene"
import { ciTracesOf, SetGithubCiTraces } from "./github-model"

const role = HtmlLocator.role
const FAILURE = toLoadFailure("x")

describe("GitHub card", () => {
	it("a failed discovery offers authorization; a picker of the current account warns of nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const failed = yield* given({ status: "failedDiscovery" })
					failed.expect(Locator.text("GitHub rate limit exhausted.")).toExist()
					failed
						.click(role("button", { name: "Reconnect GitHub" }))
						.emitted(ProviderCardEvents.ClickedConnect())
					const picker = yield* given({ status: "connected", selection: "full" })
					picker.expect(role("button", { name: "Connect acme-shop" })).toExist()
					picker.expect(Locator.text("Choosing a different account replaces it")).toExist()
					picker
						.click(role("button", { name: "Connect jane-doe" }))
						.emitted(ProviderCardEvents.ClickedSelectInstallation({ installationId: "102" }))
					picker
						.click(role("button", { name: /Install on another GitHub account/ }))
						.emitted(ProviderCardEvents.ClickedInstallApp())
					const fresh = yield* given({ status: "absent", selection: "full" })
					fresh.expect(Locator.text("Choosing a different account replaces it")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the features list switches CI traces here and links pull request reviews to their repositories", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(CONNECTED)
					const ci = role("switch", { name: "CI traces and logs" })
					s.expect(ci).toHaveAttribute("aria-checked", "true")
					s.expect(role("link", { name: "Choose repositories" })).toHaveAttribute(
						"href",
						"/code-review/settings",
					)
					s.expect(Locator.text("0 of 1 repository")).toExist()
					s.click(ci).expectExact(SetGithubCiTraces)
					expect(argsOf(s)).toEqual([{ enabled: false }])
					s.expect(ci).toHaveAttribute("aria-checked", "false")
					s.expect(ci).toHaveAttribute("aria-disabled", "true")
					s.fail(SetGithubCiTraces, FAILURE)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the CI traces switch writes once and reverts on failure", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CONNECTED)
					s.send(Msg.ToggledCiTraces()).expectExact(SetGithubCiTraces)
					expect(ciTracesOf(s.model, statusOf(CONNECTED))).toBe(false)
					s.keepPending(SetGithubCiTraces)
					s.send(Msg.ToggledCiTraces())
					expect(s.pending).toHaveLength(1)
					s.fail(SetGithubCiTraces, FAILURE)
					expect(ciTracesOf(s.model, statusOf(CONNECTED))).toBe(true)
					expect(argsOf(s)).toEqual([
						{
							type: "error",
							title: "Couldn't change CI traces and logs.",
							description: FAILURE.message,
						},
					])
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
