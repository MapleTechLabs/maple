// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The AI tab: the model provider (Maple managed or the org's OpenRouter key) and auto-triage. */
import { Command, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { OPENROUTER_BYOK_ADDON_ID } from "@maple/domain/billing"
import { AiTriageSettingsUpdateRequest, AttachRequest, OpenRouterKeyUpdateRequest } from "@maple/domain/http"
import { focusRadio } from "@maple/views/kit/RadioGroup"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema, Stream, String as Str, Option } from "effect"
import { trackProduct } from "../../../data/analytics"
import { buildCheckoutSuccessUrl } from "../../../kit/billing/checkout-return"
import { limitsUpdate } from "./ai-triage-limits"
import { MapleInternalApiClient } from "../../../platform/api-clients"
import { RefreshCustomer, toast } from "../../../app-requests"
import {
	AiTriageTag,
	OpenRouterKeyTag,
	ReadAiTriageSettings,
	ReadOpenRouterKey,
} from "../../../queries/settings-ai"
import {
	AI_TAB_ENTRY,
	AiTabMessage as Msg,
	AiTabMessage,
	AiTabModel,
	AiTabProps,
	isKeyInUse,
	isLimitsSettled,
	limitsDraftOf,
	savedLimits,
	valueOf,
} from "./model"
import { aiTabView } from "./view"

const errorText = (error: unknown) => toLoadFailure(error).message

/** Retry: a read goes again. */
export class RetryAiReads extends Command.Service<RetryAiReads>()("ai/Retry", {
	args: { read: Schema.Literals(["key", "triage"]) },
	invalidates: ({ read }) => [read === "key" ? OpenRouterKeyTag : AiTriageTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class SaveOpenRouterKey extends Command.Service<SaveOpenRouterKey>()("ai/SaveKey", {
	args: { apiKey: Schema.String },
	success: Msg,
	invalidates: () => [OpenRouterKeyTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ apiKey }) =>
					client.openRouterKey.set({ payload: new OpenRouterKeyUpdateRequest({ apiKey }) }).pipe(
						Effect.match({
							onSuccess: () => Msg.SavedKey(),
							onFailure: (error) => Msg.FailedSaveKey({ error: errorText(error) }),
						}),
					),
		),
	)
}

export class RemoveOpenRouterKey extends Command.Service<RemoveOpenRouterKey>()("ai/RemoveKey", {
	success: Msg,
	invalidates: () => [OpenRouterKeyTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				client.openRouterKey.remove().pipe(
					Effect.match({
						onSuccess: () => Msg.RemovedKey(),
						onFailure: (error) => Msg.FailedRemoveKey({ error: errorText(error) }),
					}),
				),
		),
	)
}

/** Stripe's checkout returns to this tab; with a card on file the attach charges at once. */
export class AttachOpenRouterAddOn extends Command.Service<AttachOpenRouterAddOn>()("ai/AttachAddOn", {
	success: Msg,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) => () =>
				Effect.sync(() => buildCheckoutSuccessUrl(window.location.href)).pipe(
					Effect.flatMap((successUrl) =>
						client.billing.attach({
							payload: new AttachRequest({ planId: OPENROUTER_BYOK_ADDON_ID, successUrl }),
						}),
					),
					Effect.match({
						onSuccess: ({ paymentUrl }) =>
							Msg.AttachedAddOn({
								paymentUrl:
									paymentUrl === undefined || paymentUrl === null || paymentUrl === ""
										? null
										: paymentUrl,
							}),
						onFailure: (error) => Msg.FailedAttachAddOn({ error: errorText(error) }),
					}),
				),
		),
	)
}

/** The attach left nothing to pay now: the key's standing reads again. */
export class RefreshOpenRouterKey extends Command.Service<RefreshOpenRouterKey>()("ai/RefreshKey", {
	invalidates: () => [OpenRouterKeyTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class OpenAddOnCheckout extends Command.Service<OpenAddOnCheckout>()("ai/OpenAddOnCheckout", {
	args: { url: Schema.String },
}) {
	static readonly layer = this.toLayer(({ url }) =>
		trackProduct("plan_checkout_started", { plan_id: OPENROUTER_BYOK_ADDON_ID }).pipe(
			Effect.andThen(
				Effect.sync(() => {
					window.location.href = url
				}),
			),
		),
	)
}

export class UpdateAiTriage extends Command.Service<UpdateAiTriage>()("ai/UpdateTriage", {
	args: {
		enabled: Schema.optional(Schema.Boolean),
		maxRunsPerDay: Schema.optional(Schema.Number),
		maxPassesPerDay: Schema.optional(Schema.Number),
		purpose: Schema.Literals(["toggle", "limits"]),
	},
	success: Msg,
	invalidates: () => [AiTriageTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleInternalApiClient,
			(client) =>
				({ enabled, maxRunsPerDay, maxPassesPerDay, purpose }) =>
					client.aiTriage
						.updateSettings({
							payload: new AiTriageSettingsUpdateRequest({
								...Option.match(Option.fromUndefinedOr(enabled), {
									onNone: () => undefined,
									onSome: (enabled) => ({ enabled }),
								}),
								...Option.match(Option.fromUndefinedOr(maxRunsPerDay), {
									onNone: () => undefined,
									onSome: (maxRunsPerDay) => ({ maxRunsPerDay }),
								}),
								...Option.match(Option.fromUndefinedOr(maxPassesPerDay), {
									onNone: () => undefined,
									onSome: (maxPassesPerDay) => ({ maxPassesPerDay }),
								}),
							}),
						})
						.pipe(
							Effect.match({
								onSuccess: () =>
									purpose === "toggle"
										? Msg.ToggledTriageTo({ isEnabled: enabled ?? false })
										: Msg.SavedLimits(),
								onFailure: (error) =>
									purpose === "toggle"
										? Msg.FailedToggleTriage({ error: errorText(error) })
										: Msg.FailedSaveLimits({ error: errorText(error) }),
							}),
						),
		),
	)
}

export const AiTabDef = Html.component({
	name: "AiTab",
	props: AiTabProps,
	model: AiTabModel,
	message: AiTabMessage,
	queries: {
		key: { query: ReadOpenRouterKey, args: ({ props }) => ({ orgId: props.orgId }) },
		triage: {
			query: ReadAiTriageSettings,
			args: ({ props }) => (props.isTriageAvailable ? { orgId: props.orgId } : undefined),
		},
	},
})

type Impl = Parameters<typeof AiTabDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedSaveLimits: unknown }>
type Step = Parameters<Update["ClickedSaveLimits"]>[0]

/** Managed while the key is in use asks before removing it; otherwise the pick opens its card. */
const picked = ($: Step, provider: "managed" | "openrouter"): Partial<AiTabModel> =>
	provider === "managed" && isKeyInUse($.queries)
		? $.model.keyWrite !== "Idle"
			? {}
			: { isRemoveOpen: true }
		: { picked: provider }

const saveLimits = ($: Step) => {
	const triage = valueOf($.queries.triage)
	if (triage === null) return $.model
	const update = limitsUpdate(limitsDraftOf($.model, $.queries), triage)
	if (!update.ok || $.model.isSavingLimits) return $.model
	return $.evolve({ isSavingLimits: true }).run(
		UpdateAiTriage.make({
			purpose: "limits",
			...(update.maxRunsPerDay !== null && { maxRunsPerDay: update.maxRunsPerDay }),
			...(update.maxPassesPerDay !== null && { maxPassesPerDay: update.maxPassesPerDay }),
		}),
	)
}

const update: Update = {
	ClickedRetryKey: ($) => $.run(RetryAiReads.make({ read: "key" })),
	ClickedRetryTriage: ($) => $.run(RetryAiReads.make({ read: "triage" })),
	PickedProvider: ($, { provider }) => $.evolve(picked($, provider)),
	MovedProvider: ($, { provider, id }) =>
		$.evolve(picked($, provider)).run(focusRadio(id, Msg.CompletedFocusProvider())),
	CompletedFocusProvider: ($) => $.model,
	ClickedReplace: ($) => $.evolve({ isReplacing: true }),
	ClickedCancelReplace: ($) =>
		$.evolve({ isReplacing: false, keyDraft: "", isKeyFocused: false, isKeyTouched: false }),
	ChangedKey: ($, { value }) => ($.model.keyWrite === "Saving" ? $.model : $.evolve({ keyDraft: value })),
	FocusedKey: ($) => $.evolve({ isKeyFocused: true }),
	BlurredKey: ($) => $.evolve({ isKeyFocused: false, isKeyTouched: true }),
	SubmittedKey: ($) => {
		const apiKey = Str.trim($.model.keyDraft)
		return apiKey === "" || $.model.keyWrite !== "Idle"
			? $.model
			: $.evolve({ keyWrite: "Saving" }).run(SaveOpenRouterKey.make({ apiKey }))
	},
	SavedKey: ($) =>
		$.evolve({
			keyWrite: "Idle",
			isReplacing: false,
			keyDraft: "",
			isKeyFocused: false,
			isKeyTouched: false,
		}).run(toast("success", "OpenRouter key saved")),
	FailedSaveKey: ($, { error }) =>
		$.evolve({ keyWrite: "Idle" }).run(toast("error", "Couldn't save the key", error)),
	ClickedRemoveKey: ($) => ($.model.keyWrite !== "Idle" ? $.model : $.evolve({ isRemoveOpen: true })),
	ClosedRemove: ($) => ($.model.keyWrite === "Removing" ? $.model : $.evolve({ isRemoveOpen: false })),
	ClickedConfirmRemove: ($) =>
		$.model.keyWrite !== "Idle"
			? $.model
			: $.evolve({ keyWrite: "Removing" }).run(RemoveOpenRouterKey.make({})),
	RemovedKey: ($) =>
		$.evolve({ keyWrite: "Idle", isRemoveOpen: false, picked: null }).run(
			toast("success", "Switched to Maple managed"),
		),
	FailedRemoveKey: ($, { error }) =>
		$.evolve({ keyWrite: "Idle", isRemoveOpen: false }).run(
			toast("error", "Couldn't remove the key", error),
		),
	ClickedAddOn: ($) => ($.model.isAttachingAddOn ? $.model : $.evolve({ isAddOnOpen: true })),
	ClosedAddOn: ($) => ($.model.isAttachingAddOn ? $.model : $.evolve({ isAddOnOpen: false })),
	ClickedConfirmAddOn: ($) =>
		$.model.isAttachingAddOn
			? $.model
			: $.evolve({ isAttachingAddOn: true }).run(AttachOpenRouterAddOn.make({})),
	// With a card on file the attach charges at once; otherwise checkout follows.
	AttachedAddOn: ($, { paymentUrl }) => {
		const closed = $.evolve({ isAttachingAddOn: false, isAddOnOpen: false })
		return paymentUrl !== null
			? closed.run(OpenAddOnCheckout.make({ url: paymentUrl }))
			: closed.run(
					RefreshOpenRouterKey.make({}),
					// The add-on is on the app's customer too: the root re-reads it.
					RefreshCustomer.make({
						toast: { type: "success", title: "Add-on added", description: "" },
					}),
				)
	},
	FailedAttachAddOn: ($, { error }) =>
		$.evolve({ isAttachingAddOn: false, isAddOnOpen: false }).run(
			toast("error", "Couldn't add the add-on", error),
		),
	ToggledTriage: ($) => {
		const triage = valueOf($.queries.triage)
		return triage === null || $.model.isToggling
			? $.model
			: $.evolve({ isToggling: true }).run(
					UpdateAiTriage.make({ purpose: "toggle", enabled: !triage.enabled }),
				)
	},
	ToggledTriageTo: ($, { isEnabled }) =>
		$.evolve({ isToggling: false }).run(
			toast("success", isEnabled ? "Auto-triage turned on" : "Auto-triage turned off"),
		),
	FailedToggleTriage: ($, { error }) =>
		$.evolve({ isToggling: false }).run(toast("error", "Couldn't update auto-triage settings", error)),
	// The save in flight sends what was typed; edits wait for it, as the disabled inputs do.
	ChangedLimit: ($, { field, value }) =>
		$.model.isSavingLimits
			? $.model
			: $.evolve({
					limits: { ...limitsDraftOf($.model, $.queries), [field]: value },
					committedOver: null,
				}),
	ToggledAdvanced: ($) => $.evolve({ isAdvancedOpen: !$.model.isAdvancedOpen }),
	ClickedDiscardLimits: ($) =>
		$.model.isSavingLimits ? $.model : $.evolve({ limits: null, committedOver: null }),
	ClickedSaveLimits: ($) => saveLimits($),
	SavedLimits: ($) =>
		$.evolve({ isSavingLimits: false, committedOver: savedLimits($.queries) }).run(
			toast("success", "Auto-triage limits saved"),
		),
	FailedSaveLimits: ($, { error }) =>
		$.evolve({ isSavingLimits: false }).run(
			toast("error", "Couldn't update auto-triage settings", error),
		),
	SettledLimits: ($) => $.evolve({ limits: null, committedOver: null }),
}

const subscriptions: Impl["subscriptions"] = ($) => {
	const saved = savedLimits($.queries)
	return [
		isLimitsSettled($.model, $.queries) &&
			saved !== null &&
			Subscription.make("limits-settled", `${saved.maxRunsPerDay}|${saved.maxPassesPerDay}`, () =>
				Stream.make(Msg.SettledLimits()),
			),
	]
}

const view: Impl["view"] = (h, model) => aiTabView(h, { model, props: h.props, queries: h.queries })

export const AiTab = AiTabDef.make({ init: () => AI_TAB_ENTRY, update, subscriptions, view })

/** The tab entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededAiTab = (seed: Partial<AiTabModel>) =>
	AiTabDef.make({ init: () => ({ ...AI_TAB_ENTRY, ...seed }), update, subscriptions, view })

/** The tab's reads and writes, for the page that mounts it to provide (with the app requests). */
export const aiTabLayers = [
	ReadOpenRouterKey.layer,
	ReadAiTriageSettings.layer,
	RetryAiReads.layer,
	SaveOpenRouterKey.layer,
	RemoveOpenRouterKey.layer,
	AttachOpenRouterAddOn.layer,
	RefreshOpenRouterKey.layer,
	OpenAddOnCheckout.layer,
	UpdateAiTriage.layer,
] as const
