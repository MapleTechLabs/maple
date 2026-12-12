// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { RefreshCustomer, ShowToast } from "../../../app-requests"
import {
	AiTab,
	AttachOpenRouterAddOn,
	OpenAddOnCheckout,
	RefreshOpenRouterKey,
	RemoveOpenRouterKey,
	SaveModelProvider,
	SaveOpenRouterKey,
	UpdateAiTriage,
} from "./AiTab"
import { keyDocument, providerDocument, triageDocument } from "./fixture-ai"
import { AiTabMessage as Msg, isLimitsDirty } from "./model"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const argsOf = (s: { readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }) =>
	s.pending[0]?.command.args

const ADMIN = Policy.grantsOf(["org:admin"])

const loaded = (entitled = true, configured = false) =>
	Effect.gen(function* () {
		const s = yield* Story.make(AiTab, { orgId: "org_parity", grants: ADMIN, isTriageAvailable: true })
		s.loaded("key", keyDocument(entitled, configured))
		s.loaded("triage", triageDocument())
		s.loaded("provider", providerDocument())
		return s
	})

describe("AI tab", () => {
	it("a changed ceiling is dirty, saves only that ceiling and stays shown until the refetch moves", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ChangedLimit({ field: "maxRunsPerDay", value: "80" }))
				expect(isLimitsDirty(s.model, s.queries)).toBe(true)
				s.send(Msg.ClickedSaveLimits()).expectExact(UpdateAiTriage)
				expect(argsOf(s)).toEqual({ purpose: "limits", maxRunsPerDay: 80 })
				s.resolve(UpdateAiTriage, Msg.SavedLimits())
				s.resolve(ShowToast, Component.noop)
				// Saved but not yet read back: the edit stays and is no longer dirty.
				expect(isLimitsDirty(s.model, s.queries)).toBe(false)
				expect(s.model.limits?.maxRunsPerDay).toBe("80")
				// The refetch lands on the saved ceiling: the edits go.
				s.loaded("triage", triageDocument(true, 80))
				s.send(Msg.SettledLimits())
				expect(s.model.limits).toBeNull()
			}),
		))

	it("edits typed while the limits save wait, so the save's echo cannot drop them", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ChangedLimit({ field: "maxRunsPerDay", value: "80" }))
				s.send(Msg.ClickedSaveLimits()).expectExact(UpdateAiTriage)
				s.keepPending(UpdateAiTriage)
				s.send(Msg.ChangedLimit({ field: "maxRunsPerDay", value: "90" }))
				expect(s.model.limits?.maxRunsPerDay).toBe("80")
				s.send(Msg.ClickedDiscardLimits())
				expect(s.model.limits?.maxRunsPerDay).toBe("80")
				s.resolve(UpdateAiTriage, Msg.SavedLimits())
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("an invalid ceiling blocks the save", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.ChangedLimit({ field: "maxPassesPerDay", value: "abc" }))
				s.send(Msg.ClickedSaveLimits()).expectNone()
				expect(s.model.isSavingLimits).toBe(false)
			}),
		))

	it("a key save and a key remove never run together", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded(true, false)
				s.send(Msg.PickedProvider({ provider: "openrouter" }))
				s.send(Msg.ChangedKey({ value: " sk-or-v1-abc " }))
				s.send(Msg.SubmittedKey()).expectExact(SaveOpenRouterKey)
				expect(argsOf(s)).toEqual({ apiKey: "sk-or-v1-abc" })
				s.keepPending(SaveOpenRouterKey)
				s.send(Msg.ClickedRemoveKey())
				expect(s.model.isRemoveOpen).toBe(false)
				s.send(Msg.ClickedConfirmRemove())
				expect(s.pending).toHaveLength(1)
				s.resolve(SaveOpenRouterKey, Msg.SavedKey())
				expect(argsOf(s)).toMatchObject({ type: "success", title: "OpenRouter key saved" })
				s.resolve(ShowToast, Component.noop)
				s.send(Msg.ClickedRemoveKey())
				s.send(Msg.ClickedConfirmRemove()).expectExact(RemoveOpenRouterKey)
				s.keepPending(RemoveOpenRouterKey)
				s.send(Msg.ChangedKey({ value: "sk-or-v1-def" }))
				s.send(Msg.SubmittedKey())
				expect(s.pending).toHaveLength(1)
				s.resolve(RemoveOpenRouterKey, Msg.RemovedKey())
				s.resolve(ShowToast, Component.noop)
			}),
		))

	it("an org without the add-on can add it: confirm, attach, then checkout or a refetch", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded(false, false)
				s.send(Msg.PickedProvider({ provider: "openrouter" }))
				s.send(Msg.ClickedAddOn())
				expect(s.model.isAddOnOpen).toBe(true)
				s.send(Msg.ClickedConfirmAddOn()).expectExact(AttachOpenRouterAddOn)
				s.keepPending(AttachOpenRouterAddOn)
				s.send(Msg.ClickedConfirmAddOn())
				expect(s.pending).toHaveLength(1)
				s.resolve(
					AttachOpenRouterAddOn,
					Msg.AttachedAddOn({ paymentUrl: "https://checkout.stripe.com/x" }),
				)
				expect(argsOf(s)).toEqual({ url: "https://checkout.stripe.com/x" })
				s.resolve(OpenAddOnCheckout, Component.noop)
				s.send(Msg.ClickedAddOn())
				s.send(Msg.ClickedConfirmAddOn()).expectExact(AttachOpenRouterAddOn)
				s.resolve(AttachOpenRouterAddOn, Msg.AttachedAddOn({ paymentUrl: null }))
				expect(s.model.isAddOnOpen).toBe(false)
				s.resolve(RefreshOpenRouterKey, Component.noop)
				expect(argsOf(s)).toMatchObject({ toast: { type: "success", title: "Add-on added" } })
				s.resolve(RefreshCustomer, Component.noop)
			}),
		))

	it("picking Maple managed while the key is in use asks before removing it", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded(true, true)
				s.send(Msg.PickedProvider({ provider: "managed" }))
				expect(s.model).toMatchObject({ isRemoveOpen: true, picked: null })
				s.send(Msg.ClickedConfirmRemove()).expectExact(RemoveOpenRouterKey)
				s.resolve(RemoveOpenRouterKey, Msg.RemovedKey())
				expect(argsOf(s)).toMatchObject({ title: "Switched to Maple managed" })
				s.resolve(ShowToast, Component.noop)
				expect(s.model.isRemoveOpen).toBe(false)
			}),
		))

	it("saving an OpenAI endpoint submits its shape and steps aside from Maple credits", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedProvider({ provider: "openai" }))
				s.send(Msg.ChangedProviderField({ field: "model", value: "gpt-5.6" }))
				s.send(Msg.ChangedProviderField({ field: "apiKey", value: "sk-live-1" }))
				s.send(Msg.SubmittedProvider()).expectExact(SaveModelProvider)
				// The shape is the fixed provider's, and the key rides with the save.
				expect(argsOf(s)).toEqual({
					provider: "openai",
					protocol: "openai",
					credential: "api_key",
					model: "gpt-5.6",
					apiKey: "sk-live-1",
				})
				s.resolve(SaveModelProvider, Msg.SavedProvider())
				s.resolve(ShowToast, Component.noop)
				expect(s.model.providerWrite).toBe("Idle")
				expect(s.model.providerDraft.apiKey).toBe("")
			}),
		))

	it("a custom endpoint without a URL does not submit at all", () =>
		run(
			Effect.gen(function* () {
				const s = yield* loaded()
				s.send(Msg.PickedProvider({ provider: "custom" }))
				s.send(Msg.ChangedProviderField({ field: "apiKey", value: "sk-1" }))
				s.send(Msg.SubmittedProvider())
				// Nothing was sent: a custom endpoint has no default to fall back on.
				expect(s.pending).toHaveLength(0)
			}),
		))
})
