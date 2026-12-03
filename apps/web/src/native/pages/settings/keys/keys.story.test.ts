// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { fixtureKeys, KEYS_NOW, VIEWER_ID } from "./fixture-keys"
import { KeysTab, RevokeApiKey } from "./KeysTab"
import { isLoadFailed, KEYS_TAB_ENTRY, KeysTabEvents, KeysTabMessage as Msg } from "./model"
import { RollApiKey, RollKeyDialog, RollKeyEvents, RollKeyMessage } from "./RollKeyDialog"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const keyNamed = (name: string) => Option.getOrThrow(Arr.findFirst(fixtureKeys(), (key) => key.name === name))
const props = (grants: ReadonlyArray<Policy.Permission>) => ({
	orgId: "org_acme",
	grants,
	userId: VIEWER_ID,
	nowMs: KEYS_NOW,
	timeZone: "UTC",
	createKind: null,
})

const loaded = (grants: ReadonlyArray<Policy.Permission> = ADMIN) =>
	Effect.gen(function* () {
		const s = yield* Story.make(KeysTab, props(grants))
		s.loaded("keys", { _tag: "Rows", rows: fixtureKeys() })
		return s
	})

const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

describe("Keys tab", () => {
	it("revoking asks first, then toasts and closes", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				const grafana = keyNamed("Grafana")
				s.send(Msg.PickedRowAction({ keyId: grafana.id, value: "revoke" })).expectNone()
				assert.strictEqual(s.model.revoking?.id, grafana.id)
				assert.isTrue(s.model.isRevokeOpen)
				s.send(Msg.ClickedConfirmRevoke()).expectExact(RevokeApiKey)
				expect(argsOf(s)).toEqual({ id: grafana.id })
				// Escape while revoking keeps the dialog up.
				s.keepPending(RevokeApiKey)
				s.send(Msg.ClosedRevoke())
				assert.isTrue(s.model.isRevokeOpen)
				s.resolve(RevokeApiKey, Msg.SucceededRevoke())
				assert.isFalse(s.model.isRevoking)
				assert.isFalse(s.model.isRevokeOpen)
				expect(argsOf(s)).toEqual({ type: "success", title: "Key revoked", description: "" })
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("a failed revoke keeps the dialog and says why", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedRowAction({ keyId: keyNamed("Grafana").id, value: "revoke" }))
				s.send(Msg.ClickedConfirmRevoke()).expectExact(RevokeApiKey)
				s.resolve(RevokeApiKey, Msg.FailedRevoke({ failure: toLoadFailure(new Error("Gone")) }))
				assert.isTrue(s.model.isRevokeOpen)
				expect(argsOf(s)).toMatchObject({ type: "error", title: "Couldn't revoke key" })
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("a member revokes their own phone's device key from its row", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded(MEMBER)
				const phone = keyNamed("iPhone 17")
				s.send(Msg.PickedRowAction({ keyId: phone.id, value: "revoke" }))
				assert.strictEqual(s.model.revoking?.id, phone.id)
				s.send(Msg.ClickedConfirmRevoke()).expectExact(RevokeApiKey)
				expect(argsOf(s)).toEqual({ id: phone.id })
				s.resolve(RevokeApiKey, Msg.SucceededRevoke())
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("Roll opens the roll dialog for that key; closing clears it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedRowAction({ keyId: keyNamed("CI deploy").id, value: "roll" }))
				assert.strictEqual(s.model.rolling?.name, "CI deploy")
				s.send(Msg.ClosedRoll())
				assert.isNull(s.model.rolling)
			}),
		))

	it("Try again on a stalled sync asks the app to reconnect its collections", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(KeysTab, props(ADMIN))
				s.loaded("keys", { _tag: "Unavailable" })
				assert.isTrue(isLoadFailed(s.queries))
				s.send(Msg.ClickedRetryLoad()).expectExact(ReconnectOrgCollections)
				s.resolve(ReconnectOrgCollections, Component.noop)
			}),
		))

	it("filters follow the toolbar; an unknown status is ignored", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ChangedStatusSelect({ value: "revoked" }))
				assert.strictEqual(s.model.statusFilter, "revoked")
				s.send(Msg.ChangedStatusSelect({ value: "nope" }))
				assert.strictEqual(s.model.statusFilter, "revoked")
				s.send(Msg.ClickedTypeFilter({ type: "mcp" }))
				s.send(Msg.ChangedSearch({ value: "claude" }))
				s.send(Msg.ClickedClearSearch())
				assert.deepStrictEqual([s.model.typeFilter, s.model.search], ["mcp", ""])
			}),
		))

	it("a closed create dialog tells the page", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(KeysTab, { ...props(ADMIN), createKind: "standard" })
				s.loaded("keys", { _tag: "Rows", rows: [] })
				s.send(Msg.ClosedCreate()).emitted(KeysTabEvents.ClosedCreate())
				assert.deepStrictEqual(s.model, KEYS_TAB_ENTRY)
			}),
		))
})

describe("Roll key dialog", () => {
	it("rolls once, shows the new secret, and starts over when closed", () =>
		story(
			Effect.gen(function* () {
				const key = keyNamed("CI deploy")
				const s = yield* Story.make(RollKeyDialog, { id: "keys-roll", apiKey: key })
				s.send(RollKeyMessage.ClickedRoll()).expectExact(RollApiKey)
				expect(argsOf(s)).toEqual({ id: key.id })
				// A roll in flight cannot be dismissed: the secret would land in a closed dialog.
				s.keepPending(RollApiKey)
				s.send(RollKeyMessage.RequestedClose())
				s.send(RollKeyMessage.ClickedRoll())
				assert.isTrue(s.model.isRolling)
				assert.lengthOf(s.pending, 1)
				s.resolve(RollApiKey, RollKeyMessage.SucceededRoll({ secret: "maple_ak_new" }))
				assert.strictEqual(s.model.newSecret, "maple_ak_new")
				s.send(RollKeyMessage.RequestedClose()).emitted(RollKeyEvents.RequestedClose())
				assert.isNull(s.model.newSecret)
			}),
		))

	it("a failed roll reports why and stays on the confirm step", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(RollKeyDialog, { id: "keys-roll", apiKey: keyNamed("CI deploy") })
				s.send(RollKeyMessage.ClickedRoll()).expectExact(RollApiKey)
				s.resolve(RollApiKey, RollKeyMessage.FailedRoll({ description: "Quota" }))
				s.emitted(RollKeyEvents.FailedRoll({ description: "Quota" }))
				assert.isFalse(s.model.isRolling)
				assert.isNull(s.model.newSecret)
			}),
		))
})
