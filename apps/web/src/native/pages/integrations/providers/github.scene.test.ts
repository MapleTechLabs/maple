// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// GitHub's card, as `page/integrations/github.scene.test`: discovery notices, the picker, the
// switches (optimistic, one save at a time, back on failure), refresh, branch changes and deletes.
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { ProviderCardEvents } from "../detail/provider-card"
import { RetryStatuses } from "../hub-messages"
import { GithubCardMessage as Msg } from "./github"
import { argsOf, CONNECTED, given, run, statusOf, story } from "./github-scene"
import { auditLogOf, ciTracesOf, SetGithubAuditLog, SetGithubCiTraces } from "./github-model"
import { GITHUB_STATUSES } from "./github-states"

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

	it("a choice in flight disables every account's Connect, its own loading", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: "connected", selection: "full", selecting: "102" })
					s.expect(role("button", { name: "Connect acme-shop" })).toHaveAttribute("disabled")
					s.expect(role("button", { name: "Connect jane-doe" })).toHaveAttribute("data-loading")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed rediscovery keeps the synced repositories listed under its error", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: "connectedFailed" })
					s.expect(Locator.text("GitHub rate limit exhausted.")).toExist()
					s.expect(Locator.text("acme-shop/shop")).toExist()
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

	it("the audit log switch saves once, leaves the other switch alone, and reverts and re-reads on failure", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const view = yield* given(CONNECTED)
					view.click(role("switch", { name: "Audit log" })).expectExact(SetGithubAuditLog)
					view.expect(role("switch", { name: "Audit log" })).toHaveAttribute(
						"aria-checked",
						"false",
					)
					view.expect(role("switch", { name: "Audit log" })).toHaveAttribute(
						"aria-disabled",
						"true",
					)
					view.expect(role("switch", { name: "CI traces and logs" })).toHaveAttribute(
						"aria-checked",
						"true",
					)
					view.fail(SetGithubAuditLog, FAILURE)
					view.expect(role("switch", { name: "Audit log" })).toHaveAttribute("aria-checked", "true")
					view.resolve(ShowToast, Component.noop)
					view.resolve(RetryStatuses, Component.noop)
					const s = yield* story(CONNECTED)
					s.send(Msg.ToggledAuditLog()).expectExact(SetGithubAuditLog)
					expect(argsOf(s)).toEqual([{ enabled: false }])
					s.keepPending(SetGithubAuditLog)
					s.send(Msg.ToggledAuditLog())
					expect(s.pending).toHaveLength(1)
					s.fail(SetGithubAuditLog, FAILURE)
					expect(auditLogOf(s.model, statusOf(CONNECTED))).toBe(true)
					expect(argsOf(s)).toEqual([
						{
							type: "error",
							title: "Couldn't change the audit log.",
							description: FAILURE.message,
						},
						{ names: ["github"] },
					])
					s.resolve(ShowToast, Component.noop)
					s.resolve(RetryStatuses, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a saved switch answers once its re-read landed, then shows the server's value", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CONNECTED)
					s.send(Msg.ToggledAuditLog()).expectExact(SetGithubAuditLog)
					// The answer waits for the status re-read the save invalidates.
					s.resolve(SetGithubAuditLog, Component.noop)
					expect(s.model.isSavingAuditLog).toBe(true)
					s.loaded("status", GITHUB_STATUSES.auditOff)
					expect(s.model.isSavingAuditLog).toBe(false)
					expect(s.model.auditLog).toBe(null)
					expect(auditLogOf(s.model, GITHUB_STATUSES.auditOff)).toBe(false)
					expect(argsOf(s)).toEqual([
						{ type: "success", title: "GitHub audit log turned off", description: "" },
					])
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
