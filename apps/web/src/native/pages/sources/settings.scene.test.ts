// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// A source's Settings tab: the form and its rules, the one save bar over both saves, and retention.
import { Component } from "@effect/ui"
import { HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { READ_ONLY_NOTE } from "../../../page/kit/retention"
import { OWN_WAREHOUSE_NOTE } from "./detail/view-retention"
import * as Policy from "@maple/domain/policy"
import type { V2Source } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../app-requests"
import {
	ReadSettingsClock,
	SaveSource,
	SaveSourceRetention,
	SettingsTabMessage as Msg,
} from "./detail/settings-messages"
import { SettingsTabDef, settingsTabImpl } from "./detail/SettingsTab"
import { CLOUDFLARE, KUBERNETES, OWN_WAREHOUSE, RETENTION, RULED } from "./detail-fixture-data"
import { SOURCES_NOW } from "./fixture-data"
import { argsOf, button, run, text } from "./detail-scene"

const FAILURE = toLoadFailure(new Error("The API is down"))
const ADMIN = Policy.allPermissions
const SOURCE_MANAGER: ReadonlyArray<Policy.Permission> = ["telemetry:read", "sources:manage"]
const SettingsTab = SettingsTabDef.make(settingsTabImpl)

const props = (source: V2Source, grants: ReadonlyArray<Policy.Permission> = ADMIN, hasProfiling = false) => ({
	source,
	orgId: "org_scene",
	grants,
	nowMs: SOURCES_NOW,
	timeZone: "UTC",
	hasProfiling,
	busy: null,
})

const story = (source: V2Source, grants?: ReadonlyArray<Policy.Permission>) =>
	Effect.gen(function* () {
		const s = yield* Story.make(SettingsTab, props(source, grants))
		s.loaded("policy", RETENTION)
		return s
	})

const toastOf = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

describe("source settings", () => {
	it("a token source saves its name and rules, toasts, and the form is clean again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(RULED)
					s.send(Msg.ChangedName({ value: "  Cart  " }))
					s.send(Msg.ChangedRateLimit({ value: "50" }))
					s.send(Msg.Submitted()).expectExact(SaveSource)
					expect(argsOf(s)).toEqual([
						{
							id: RULED.id,
							payload: {
								name: "Cart",
								description: "Payments and the cart",
								allowed_signals: ["traces", "logs"],
								rate_limit_rps: 50,
								resource_attributes: RULED.resource_attributes,
							},
							expiry: "keep",
						},
					])
					// A second submit waits for the first.
					s.keepPending(SaveSource)
					s.send(Msg.Submitted())
					expect(s.pending).toHaveLength(1)
					s.resolve(
						SaveSource,
						Msg.CompletedSave({ saved: { ...RULED, name: "Cart" }, failure: null }),
					).expectExact(
						toastOf("success", "Source saved. Changes reach the gateway within a minute."),
					)
					expect(s.model.name).toBe("Cart")
					expect(s.model.isSaving).toBe(false)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("discard restores the saved name; an empty name blocks the save", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(RULED)
					s.send(Msg.ChangedName({ value: "" }))
					s.send(Msg.Submitted())
					expect(s.pending).toHaveLength(0)
					s.send(Msg.ClickedDiscard())
					expect(s.model.name).toBe(RULED.name)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an integration saves its basics only; its Pause and Delete are the page's", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(CLOUDFLARE)
					s.send(Msg.ChangedDescription({ value: "Edge" }))
					s.send(Msg.Submitted()).expectExact(SaveSource)
					expect(argsOf(s)).toEqual([
						{
							id: CLOUDFLARE.id,
							payload: { name: CLOUDFLARE.name, description: "Edge" },
							expiry: null,
						},
					])
					s.keepPending(SaveSource)
					s.send(Msg.ClickedPause()).emitted({ _tag: "ClickedPause" })
					s.send(Msg.ClickedDelete()).emitted({ _tag: "ClickedDelete" })
					s.resolve(SaveSource, Msg.CompletedSave({ saved: null, failure: FAILURE }))
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a period pick reads the clock; save sends only the changed signal, one toast for both saves", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(RULED)
					s.send(Msg.ChangedRetentionPeriod({ signal: "logs", value: "30" })).expectExact(
						ReadSettingsClock,
					)
					s.resolve(ReadSettingsClock, Msg.ReadClock({ nowMs: SOURCES_NOW + 1000 }))
					s.send(Msg.ChangedName({ value: "Cart" }))
					s.send(Msg.Submitted())
					expect(argsOf(s)).toEqual(
						expect.arrayContaining([{ orgId: "org_scene", id: RULED.id, payload: { logs: 30 } }]),
					)
					s.resolve(
						SaveSourceRetention,
						Msg.CompletedSaveRetention({ policy: RETENTION, failure: null }),
					)
					// The source's answer toasts for both; retention said nothing of its own.
					expect(s.pending.length).toBe(1)
					s.resolve(SaveSource, Msg.CompletedSave({ saved: null, failure: FAILURE })).expectExact(
						toastOf("error", "Couldn't save source. Retention was saved.", FAILURE.message),
					)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("retention alone toasts on its own, and a failure keeps the edit", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(RULED)
					s.send(Msg.ChangedRetentionPeriod({ signal: "traces", value: "inherit" }))
					s.resolve(ReadSettingsClock, Msg.ReadClock({ nowMs: SOURCES_NOW }))
					s.send(Msg.Submitted()).expectExact(SaveSourceRetention)
					expect(argsOf(s)).toEqual([
						{ orgId: "org_scene", id: RULED.id, payload: { traces: null } },
					])
					s.resolve(
						SaveSourceRetention,
						Msg.CompletedSaveRetention({ policy: null, failure: FAILURE }),
					).expectExact(toastOf("error", "Couldn't save retention", FAILURE.message))
					expect(s.model.retention.draft?.traces).toBeNull()
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("without Manage retention, picks do nothing and the section says so", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(RULED, SOURCE_MANAGER)
					s.send(Msg.ChangedRetentionPeriod({ signal: "logs", value: "30" }))
					expect(s.model.retention.draft).toBeNull()
					const scene = yield* HtmlScene.make(SettingsTab, props(RULED, SOURCE_MANAGER))
					scene.loaded("policy", RETENTION)
					scene.expect(Locator.text(READ_ONLY_NOTE)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org on its own ClickHouse gets a note, not periods", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SettingsTab, props(RULED))
					s.loaded("policy", OWN_WAREHOUSE)
					s.expect(text(OWN_WAREHOUSE_NOTE)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the Profiles signal is offered only to an org in the profiling rollout", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const off = yield* HtmlScene.make(SettingsTab, props(KUBERNETES))
					off.keepPending("policy")
					off.expect(text("/v1development/profiles")).toBeAbsent()
					const on = yield* HtmlScene.make(SettingsTab, props(KUBERNETES, ADMIN, true))
					on.keepPending("policy")
					on.expect(text("/v1development/profiles")).toExist()
					on.expect(button("Delete source")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
