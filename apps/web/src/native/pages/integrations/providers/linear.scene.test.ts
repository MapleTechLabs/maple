// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// Linear's card in an HtmlScene: what it shows per status, its switches and what it asks the page.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { LinearIntegrationStatus } from "@maple/domain/http"
import { Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ProviderCardEvents } from "../detail/provider-card"
import { ABSENT, LINEAR_CONNECTED } from "../fixture-data"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { linearProps, seededLinearCard } from "./linear-fixtures"
import { LINEAR_REVOKED, type LinearCase } from "./linear-states"
import { LinearCardMessage, SaveLinearFeatures } from "./linear"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const toggle = (name: string) => HtmlLocator.role("switch", { name })

const REOPEN_OFF = Schema.decodeSync(LinearIntegrationStatus)({
	connected: true,
	workspaceName: "Acme Eng",
	connectedByUserId: null,
	revoked: false,
	features: {
		openIssuesEnabled: true,
		updateCommentsEnabled: true,
		reopenIssuesEnabled: false,
		resolveCommentsEnabled: true,
	},
})

const given = (c: LinearCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededLinearCard(c), linearProps(c))
		if (c.status === undefined) s.keepPending("status")
		else if ("ok" in c.status) s.loaded("status", c.status.ok)
		else s.loadFailed("status", c.status.failed)
		return s
	})

describe("Linear card", () => {
	it("not connected shows the connect card, and its Connect asks the page for an attempt", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: ABSENT.linear } })
					s.expect(
						text("Linear destinations will appear here after connecting your workspace."),
					).toExist()
					s.click(button(/Connect Linear/)).emitted(ProviderCardEvents.ClickedConnect())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("connected shows the workspace; a revoked grant asks for a reconnect", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: LINEAR_CONNECTED } })
					s.expect(text("Acme Eng")).toExist()
					s.expect(text("Connected")).toExist()
					s.click(button("Disconnect")).emitted(ProviderCardEvents.ClickedDisconnect())
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: LINEAR_REVOKED } })
					s.expect(text("Revoked")).toExist()
					s.click(button("Reconnect")).emitted(ProviderCardEvents.ClickedConnect())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the shared dialog shows the page's state; its confirm and close go to the page", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: LINEAR_CONNECTED }, dialog: "open" })
					s.expect(text("Disconnect Linear?")).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(seededLinearCard({}), linearProps({ dialog: "open" }))
					s.keepPending("status")
					s.send(LinearCardMessage.ClosedDisconnect()).emitted(
						ProviderCardEvents.ClosedDisconnect(),
					)
					s.send(LinearCardMessage.ConfirmedDisconnect()).emitted(
						ProviderCardEvents.ConfirmedDisconnect(),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed status read offers Try again, which asks the page to re-read Linear", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { failed: FAILURE } })
					s.expect(text("Couldn't load the Linear integration")).toExist()
					s.click(button("Try again")).emitted(
						ProviderCardEvents.ClickedRetryStatus({ name: "linear" }),
					)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Linear feature switches", () => {
	it("turning reopening off saves only that switch and keeps it off once the status re-reads", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: LINEAR_CONNECTED } })
					s.expect(toggle("Reopen closed issues")).toHaveAttribute("aria-checked", "true")
					s.click(toggle("Reopen closed issues")).expectExact(SaveLinearFeatures)
					expect(s.pending[0]?.command.args).toEqual({
						flag: "reopenIssuesEnabled",
						enabled: false,
					})
					s.expect(toggle("Reopen closed issues")).toHaveAttribute("aria-checked", "false")
					// A second toggle waits for the first save.
					s.expect(toggle("Open issues")).toHaveAttribute("aria-disabled", "true")
					// The save's answer waits for the status re-read it invalidates (`afterRefetch`).
					s.resolve(SaveLinearFeatures, Component.noop)
					s.expect(toggle("Reopen closed issues")).toHaveAttribute("aria-checked", "false")
					s.loaded("status", REOPEN_OFF)
					s.expect(toggle("Reopen closed issues")).toHaveAttribute("aria-checked", "false")
					s.expect(toggle("Open issues")).toHaveAttribute("aria-disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed save puts the switch back and says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: LINEAR_CONNECTED } })
					s.click(toggle("Open issues")).expectExact(SaveLinearFeatures)
					s.fail(SaveLinearFeatures, toLoadFailure(new Error("Linear is down")))
					s.expect(toggle("Open issues")).toHaveAttribute("aria-checked", "true")
					s.expect(text("Couldn't save that change")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("Linear card grants", () => {
	it("a member sees every switch locked, with the permission it needs", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: LINEAR_CONNECTED }, grants: MEMBER })
					s.expect(toggle("Reopen closed issues")).toHaveAttribute("aria-disabled", "true")
					s.expect(toggle("Open issues")).toHaveAttribute("aria-disabled", "true")
					s.expect(
						HtmlLocator.role("group", { name: Policy.denialFor("integrations:manage").message }),
					).toExist()
					s.expect(button("Disconnect")).toHaveAttribute("disabled")
					s.expect(button("Reconnect")).toHaveAttribute("disabled")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member cannot start a Linear connect from the card", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: ABSENT.linear }, grants: MEMBER })
					s.expect(button(/Connect Linear/)).toHaveAttribute("disabled")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an admin's switches and buttons are live", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: LINEAR_CONNECTED } })
					s.expect(toggle("Open issues")).toHaveAttribute("aria-disabled", false)
					s.expect(button("Disconnect")).toHaveAttribute("disabled", false)
					s.click(toggle("Open issues")).expectExact(SaveLinearFeatures)
					s.resolve(SaveLinearFeatures, Component.noop)
					s.loaded("status", LINEAR_CONNECTED)
				}),
			),
		).resolves.toBeUndefined()
	})
})
