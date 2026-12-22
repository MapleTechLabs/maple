// A source's Settings tab: the form and its rules, the one save bar over both saves, and retention.
import { Component } from "effect/ui"
import { HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { READ_ONLY_NOTE } from "../../kit/retention"
import { OWN_WAREHOUSE_NOTE } from "./detail/view-retention"
import * as Policy from "@maple/domain/policy"
import type { V2Source } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { expect, it } from "vitest"
import { ShowToast } from "../../app-requests"
import {
	ReadSettingsClock,
	SaveSource,
	SaveSourceRetention,
	SettingsTabMessage as Msg,
} from "./detail/settings-messages"
import { SettingsTabDef, settingsTabImpl } from "./detail/SettingsTab"
import { CLOUDFLARE, OWN_WAREHOUSE, RETENTION, RULED } from "./detail-fixture-data"
import { SOURCES_NOW } from "./fixture-data"
import { argsOf, run, text } from "./detail-scene"
import { settingsKeyOf } from "./detail/view"
import * as Rules from "./model/kit/rules"

const FAILURE = toLoadFailure(new Error("The API is down"))
const ADMIN = Policy.allPermissions
const SOURCE_MANAGER: ReadonlyArray<Policy.Permission> = ["telemetry:read", "sources:manage"]
const SettingsTab = SettingsTabDef.make(settingsTabImpl)

const props = (source: V2Source, grants: ReadonlyArray<Policy.Permission> = ADMIN) => ({
	source,
	orgId: "org_scene",
	grants,
	nowMs: SOURCES_NOW,
	timeZone: "UTC",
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

it("source settings", async () => {
	// a token source saves its name and rules, toasts, and the form is clean again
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
				).expectExact(toastOf("success", "Source saved. Changes reach the gateway within a minute."))
				expect(s.model.name).toBe("Cart")
				expect(s.model.isSaving).toBe(false)
				s.resolve(ShowToast, Component.noop)
			}),
		),
	).resolves.toBeUndefined()

	// an integration saves its basics only; its Pause and Delete are the page's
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

	// a period pick reads the clock; save sends only the changed signal, one toast for both saves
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

	// without Manage retention, picks do nothing and the section says so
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

	// an org on its own ClickHouse gets a note, not periods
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

it("an attribute with a value but no key is refused, not dropped", () => {
	const attribute = { rowId: "new-0", key: " ", value: "checkout", mode: "default" as const }
	const named = { ...Rules.init(RULED), attributes: [attribute] }
	expect(Rules.rulesOutcome(named)).toMatchObject({
		valid: false,
		attributeProblem: "Give every attribute a key, or remove it.",
	})
	expect(Rules.rulesOutcome({ ...named, attributes: [{ ...attribute, value: "" }] }).valid).toBe(true)
})

it("a pause or a rolled token keeps the settings draft, an edit made elsewhere rebuilds it", () => {
	const touched = { ...RULED, updated_at: "2026-10-02T12:00:00.000Z" }
	expect(settingsKeyOf(touched)).toBe(settingsKeyOf(RULED))
	expect(settingsKeyOf({ ...touched, name: "Renamed" })).not.toBe(settingsKeyOf(RULED))
})
