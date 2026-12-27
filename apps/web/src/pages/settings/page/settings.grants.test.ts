import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Scene, Story } from "effect/ui/testing"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Cause, Effect, Option, Schema, type Scope } from "effect"
import { AsyncResult } from "effect/reactivity"
import { describe, expect, it } from "vitest"
import { CloseRailSheet, Navigate } from "../../../app-requests"
import { ACME_ORG } from "../general/fixtures"
import { GeneralTab } from "../general/GeneralTab"
import { GeneralTabProps } from "../general/model"
import { sessionOf, seededSettingsPage, settingsFixtureProps } from "./fixtures"
import {
	ReadSettingsClock,
	SETTINGS_PAGE_ENTRY,
	SettingsPageMessage,
	SettingsPageNoDeps,
} from "./SettingsPage"
import { activeTabOf, deniedRequestOf, type SettingsReads } from "./state"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const button = (name: string) => HtmlLocator.role("button", { name })

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const ANALYST = Policy.grantsOf(["org:analyst"])
const BYOC = new BillingCustomer({ id: "org_parity", subscriptions: [], flags: { bringyourowncloud: true } })
const PLAIN = new BillingCustomer({ id: "org_parity", subscriptions: [] })

/** Each gated nav row and whether `grants` shows it, as `page/settings/nav` decides (no add-on). */
const gatedRows = (grants: ReadonlyArray<Policy.Permission>) =>
	[
		["Verified domains", Policy.can(grants, "organization:manage")],
		["Audit log", Policy.can(grants, "audit_log:read")],
		["AI", Policy.can(grants, "llm_keys:manage") || Policy.can(grants, "ai_triage:configure")],
		// Without the add-on, the row shows (locked) only to those who could buy it.
		["Data platform", Policy.can(grants, "warehouse:manage")],
	] as const

const reads = (grants: ReadonlyArray<Policy.Permission>, requestedTab: SettingsReads["requestedTab"]) => ({
	requiresSession: true,
	requestedTab,
	session: AsyncResult.success(sessionOf(grants)),
	customer: AsyncResult.success(PLAIN),
})

describe("/settings grants", () => {
	it("sees the nav rows their permissions open", async () => {
		for (const [_name, grants] of [
			["an admin", ADMIN],
			["a member", MEMBER],
			["an analyst", ANALYST],
		] as const) {
			await expect(
				scene(
					Effect.gen(function* () {
						const s = yield* HtmlScene.make(SettingsPageNoDeps, settingsFixtureProps())
						s.given(SETTINGS_PAGE_ENTRY, { session: sessionOf(grants), customer: PLAIN })
						s.expect(button("General")).toExist()
						s.expect(button("MCP")).toExist()
						yield* Effect.forEach(gatedRows(grants), ([name, isShown]) =>
							Effect.sync(() =>
								isShown
									? s.expect(button(name)).toExist()
									: s.expect(button(name)).toBeAbsent(),
							),
						)
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})

	it("before the session answers, the page holds its skeleton and draws no nav", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SettingsPageNoDeps, settingsFixtureProps())
					s.expect(button("General")).toBeAbsent()
					s.resolve(ReadSettingsClock, SettingsPageMessage.ReadClock({ nowMs: 0 }))
					s.loaded("session", sessionOf(MEMBER))
					s.loaded("customer", PLAIN)
					s.expect(button("General")).toExist()
					s.expect(button("Audit log")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// a deep link to a tab the role cannot open is denied once the session answers; one it can is kept
		expect.soft(deniedRequestOf(reads(MEMBER, "audit-log"))).toBe("audit-log")
		expect.soft(activeTabOf(reads(MEMBER, "audit-log"))).toBe("general")
		expect.soft(deniedRequestOf(reads(ADMIN, "audit-log"))).toBeNull()
		expect
			.soft(deniedRequestOf({ ...reads(MEMBER, "audit-log"), session: AsyncResult.initial() }))
			.toBeNull()
		// Data platform needs the permission and the add-on; an admin without the add-on sees the locked page.
		expect.soft(deniedRequestOf(reads(ADMIN, "data-platform"))).toBeNull()
		expect
			.soft(deniedRequestOf({ ...reads(ADMIN, "data-platform"), customer: AsyncResult.success(BYOC) }))
			.toBeNull()
		expect.soft(deniedRequestOf(reads(MEMBER, "data-platform"))).toBe("data-platform")
		// A failed session read hides the gated tabs too.
		expect
			.soft(
				deniedRequestOf({
					...reads(ADMIN, "audit-log"),
					session: AsyncResult.failure(Cause.fail(toLoadFailure(new Error("down")))),
				}),
			)
			.toBe("audit-log")

		// a denied tab drops from the URL without a history entry and keeps its note until a tab is picked
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* Story.make(
						seededSettingsPage(),
						settingsFixtureProps({ tab: "audit-log", range: "7d" }),
					)
					s.resolve(ReadSettingsClock, SettingsPageMessage.ReadClock({ nowMs: 0 }))
					s.loaded("session", sessionOf(MEMBER))
					s.loaded("customer", PLAIN)
					s.send(SettingsPageMessage.DeniedTab({ tab: "audit-log" })).expectExact(Navigate)
					expect(s.pending[0]?.command.args).toEqual({ url: "/settings?range=7d", isReplace: true })
					s.resolve(Navigate, Component.noop)
					expect(s.model.deniedTab).toBe("audit-log")
					s.send(SettingsPageMessage.ClickedTab({ tab: "keys" })).expectExact(
						Navigate,
						CloseRailSheet,
					)
					expect(s.pending[0]?.command.args).toEqual({
						url: "/settings/keys?range=7d",
						isReplace: false,
					})
					s.resolve(Navigate, Component.noop).resolve(CloseRailSheet, Component.noop)
					expect(s.model.deniedTab).toBeNull()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("shows Agent feedback only to a hosted session the API gave the triage permission", () => {
		const canOpen = (state: SettingsReads) => activeTabOf(state) === "agent-feedback"
		expect.soft(canOpen(reads(ADMIN, "agent-feedback"))).toBe(true)
		expect.soft(canOpen(reads(MEMBER, "agent-feedback"))).toBe(false)
		// Any other organization's admin: the session leaves the permission out.
		const customerAdmin = Arr.filter(ADMIN, (permission) => permission !== "agent_feedback:triage")
		expect.soft(canOpen(reads(customerAdmin, "agent-feedback"))).toBe(false)
		expect.soft(canOpen({ ...reads(ADMIN, "agent-feedback"), requiresSession: false })).toBe(false)
	})

	it("edits the name, changes the logo and deletes the organization only with `organization:manage`", async () => {
		for (const [_name, grants] of [
			["an admin", ADMIN],
			["a member", MEMBER],
			["an analyst", ANALYST],
		] as const) {
			const canManage = Policy.can(grants, "organization:manage")
			await expect(
				scene(
					Effect.gen(function* () {
						const page = yield* HtmlScene.make(SettingsPageNoDeps, settingsFixtureProps())
						page.given(SETTINGS_PAGE_ENTRY, { session: sessionOf(grants), customer: PLAIN })
						const tab = Arr.findFirst(Scene.children(page.view, GeneralTab), () => true)
						expect(
							Option.map(tab, (child) =>
								Schema.decodeUnknownSync(GeneralTabProps)(child.props),
							),
							String(_name),
						).toEqual(Option.some({ orgId: "org_parity", grants, isKnownMember: true }))
						const s = yield* HtmlScene.make(GeneralTab, {
							orgId: "org_parity",
							grants,
							isKnownMember: true,
						})
						s.loaded("org", ACME_ORG)
						s.loaded("admins", { count: 2, firstAdminName: "Ada Lovelace" })
						if (canManage) {
							s.expect(button("Change logo")).toExist()
							s.expect(HtmlLocator.role("textbox", { name: "Name" })).toExist()
							s.expect(button("Delete organization")).toBeDisabled(false)
							s.expect(Locator.text("Ask Ada Lovelace.", { exact: false })).toBeAbsent()
						} else {
							s.expect(button("Change logo")).toBeAbsent()
							s.expect(HtmlLocator.role("textbox", { name: "Name" })).toBeAbsent()
							s.expect(button("Delete organization")).toBeDisabled()
							s.expect(Locator.text("Ask Ada Lovelace.", { exact: false })).toExist()
						}
					}),
				),
				String(_name),
			).resolves.toBeUndefined()
		}
	})
})
