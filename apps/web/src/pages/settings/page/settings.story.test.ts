// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Scene, Story } from "effect/ui/testing"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { DataSourcesTab } from "../data-sources/DataSourcesTab"
import { shopSource } from "../data-sources/fixture-data-sources"
import { DataSourcesTabProps } from "../data-sources/model"
import { sessionOf, seededSettingsPage, settingsFixtureProps } from "./fixtures"
import {
	ReadSettingsClock,
	SETTINGS_PAGE_ENTRY,
	SettingsPageMessage,
	SettingsPageNoDeps,
} from "./SettingsPage"
import { activeTabOf } from "./state"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const ADMIN = Policy.grantsOf(["org:admin"])
const PLAIN = new BillingCustomer({ id: "org_parity", subscriptions: [] })

describe("/settings page", () => {
	it("entry reads the clock, the session and the customer", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(seededSettingsPage(), settingsFixtureProps())
				s.expectExact(ReadSettingsClock)
				s.resolve(ReadSettingsClock, SettingsPageMessage.ReadClock({ nowMs: 42 }))
				expect(s.model.nowMs).toBe(42)
				s.loaded("session", sessionOf(ADMIN))
				s.loaded("customer", PLAIN)
			}),
		))

	it("a tab stays bound once opened, so coming back finds it as it was left", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(seededSettingsPage(), settingsFixtureProps({ tab: "members" }))
				s.expectExact(ReadSettingsClock)
				s.resolve(ReadSettingsClock, SettingsPageMessage.ReadClock({ nowMs: 0 }))
				s.loaded("session", sessionOf(ADMIN))
				s.loaded("customer", PLAIN)
				s.expectBound({ members: { key: "members" } })
				s.subscription('opened-tab:"members"', SettingsPageMessage.OpenedTab({ tab: "members" }))
				s.props(settingsFixtureProps({ tab: "roles" }))
				s.expectBound({ members: { key: "members" }, roles: { key: "roles" } })
				expect(s.subscriptions).toContain('opened-tab:"roles"')
			}),
		))

	it("self-hosted holds every permission and lands on Ingestion", () => {
		expect(
			activeTabOf({
				requiresSession: false,
				requestedTab: undefined,
				session: AsyncResult.initial(),
				customer: AsyncResult.success(PLAIN),
			}),
		).toBe("ingestion")
	})

	it.each([
		["confirmed", true],
		["timed out", false],
	] as const)(
		"a %s checkout return drops the marker from the URL; only a confirmed one re-reads the app's customer",
		(_name, isConfirmed) =>
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						seededSettingsPage(),
						settingsFixtureProps({ tab: "billing", checkout: "complete" }),
					)
					s.resolve(ReadSettingsClock, SettingsPageMessage.ReadClock({ nowMs: 0 }))
					s.loaded("session", sessionOf(ADMIN))
					s.loaded("customer", PLAIN)
					s.send(SettingsPageMessage.SettledCheckout({ isConfirmed })).expectExact(Navigate)
					expect(argsOf(s)).toEqual({
						url: "/settings/billing",
						isReplace: true,
						refreshesCustomer: isConfirmed,
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
	)

	it("a data sources list with a source shows Connect in the header, which opens the kind picker", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const page = yield* HtmlScene.make(
						SettingsPageNoDeps,
						settingsFixtureProps({ tab: "data-sources" }),
					)
					page.given(SETTINGS_PAGE_ENTRY, { session: sessionOf(ADMIN), customer: PLAIN })
					page.loaded("dataSources", [shopSource()])
					page.click(HtmlLocator.role("button", { name: "Connect a source" }))
					const tab = Arr.findFirst(Scene.children(page.view, DataSourcesTab), () => true)
					expect(
						Option.map(
							tab,
							(child) => Schema.decodeUnknownSync(DataSourcesTabProps)(child.props).screen,
						),
					).toEqual(Option.some({ _tag: "PickKind" }))
				}),
			),
		).resolves.toBeUndefined()
	})
})
