// Linear's card in an HtmlScene: what it shows per status, its switches and what it asks the page.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"

import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ProviderCardEvents } from "../detail/provider-card"
import { ABSENT, LINEAR_CONNECTED } from "../fixture-data"
import { MEMBER } from "../detail/piece-states"
import { linearProps, seededLinearCard } from "./linear-fixtures"
import { LINEAR_REVOKED, type LinearCase } from "./linear-states"
import { SaveLinearFeatures } from "./linear"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const toggle = (name: string) => HtmlLocator.role("switch", { name })

const given = (c: LinearCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededLinearCard(c), linearProps(c))
		if (c.status === undefined) s.keepPending("status")
		else if ("ok" in c.status) s.loaded("status", c.status.ok)
		else s.loadFailed("status", c.status.failed)
		return s
	})

describe("Linear card", () => {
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
