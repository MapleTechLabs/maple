import { Component } from "effect/ui"

import { Story } from "effect/ui/testing"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"

import { sessionOf, seededSettingsPage, settingsFixtureProps } from "./fixtures"
import { ReadSettingsClock, SettingsPageMessage } from "./SettingsPage"
import { activeTabOf } from "./state"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const ADMIN = Policy.grantsOf(["org:admin"])
const PLAIN = new BillingCustomer({ id: "org_parity", subscriptions: [] })

describe("/settings page", () => {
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
})
