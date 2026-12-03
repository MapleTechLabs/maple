// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Keys tab: API and MCP keys in one filterable list, the API reference and the roll and revoke flows. */
import { ApiKeyPublicId } from "@maple/domain/http/v2"
import { Command } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option } from "effect"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { ReconnectOrgCollections, ShowToast } from "../../../app-requests"
import { ApiKeyRows, KEYS_LOAD_TIMEOUT_MS } from "../../../queries/settings-keys"
import { CreateApiKey } from "./create-key"
import {
	apiKeysOf,
	KEYS_TAB_ENTRY,
	KeysTabEvents,
	KeysTabMessage,
	KeysTabModel,
	KeysTabProps,
	STATUS_VALUES,
} from "./model"
import { RollApiKey } from "./RollKeyDialog"
import { keysTabView } from "./view"

/** Revokes a key; the list follows the synced shape. */
export class RevokeApiKey extends Command.Service<RevokeApiKey>()("keys/RevokeApiKey", {
	args: { id: ApiKeyPublicId },
	success: KeysTabMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					client.apiKeys.revoke({ params: { id } }).pipe(
						Effect.match({
							onSuccess: () => KeysTabMessage.SucceededRevoke(),
							onFailure: (error) =>
								KeysTabMessage.FailedRevoke({ failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

export const KeysTabDef = Html.component({
	name: "KeysTab",
	props: KeysTabProps,
	model: KeysTabModel,
	message: KeysTabMessage,
	events: KeysTabEvents,
	queries: {
		keys: {
			query: ApiKeyRows,
			args: ({ props }) => ({ orgId: props.orgId, loadTimeoutMs: KEYS_LOAD_TIMEOUT_MS }),
		},
	},
})

type KeysTabImpl = Parameters<typeof KeysTabDef.make>[0]

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const update: KeysTabImpl["update"] = {
	// A stopped shape syncs again only on fresh collections; the failure stays up until it answers.
	ClickedRetryLoad: ($) => $.run(ReconnectOrgCollections.make({})),
	ClickedTypeFilter: ($, { type }) => $.evolve({ typeFilter: type }),
	ChangedStatusSelect: ($, { value }) =>
		Option.match(
			Arr.findFirst(STATUS_VALUES, (status) => status === value),
			{ onNone: () => $.model, onSome: (status) => $.evolve({ statusFilter: status }) },
		),
	ChangedSearch: ($, { value }) => $.evolve({ search: value }),
	ClickedClearSearch: ($) => $.evolve({ search: "" }),
	// A row menu's pick: roll or revoke the key it belongs to (a locked item never picks).
	PickedRowAction: ($, { keyId, value }) =>
		Option.match(
			Arr.findFirst(apiKeysOf($.queries) ?? [], (key) => key.id === keyId),
			{
				onNone: () => $.model,
				onSome: (key) =>
					value === "revoke"
						? $.evolve({ revoking: key, isRevokeOpen: true })
						: value === "roll"
							? $.evolve({ rolling: key })
							: $.model,
			},
		),
	ClosedRevoke: ($) => ($.model.isRevoking ? $.model : $.evolve({ isRevokeOpen: false })),
	ClickedConfirmRevoke: ($) =>
		$.model.isRevoking || $.model.revoking === null
			? $.model
			: $.evolve({ isRevoking: true }).run(RevokeApiKey.make({ id: $.model.revoking.id })),
	SucceededRevoke: ($) =>
		$.evolve({ isRevoking: false, isRevokeOpen: false }).run(toast("success", "Key revoked")),
	FailedRevoke: ($, { failure }) =>
		$.evolve({ isRevoking: false }).run(toast("error", "Couldn't revoke key", failure.message)),
	ClosedRoll: ($) => $.evolve({ rolling: null }),
	FailedRoll: ($, { description }) => $.run(toast("error", "Couldn't roll API key", description)),
	// A created key needs nothing here: the table follows the synced shape.
	ClosedCreate: ($) => $.emit(KeysTabEvents.ClosedCreate()),
	FailedCreate: ($, { title, description }) => $.run(toast("error", title, description)),
	ToggledScopes: ($) => $.evolve({ isScopesOpen: (isOpen) => !isOpen }),
}

const view: KeysTabImpl["view"] = (h, model) => keysTabView(h, model, h.props, h.queries)

export const KeysTab = KeysTabDef.make({ init: () => KEYS_TAB_ENTRY, update, view })

/** The tab entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededKeysTab = (seed: Partial<KeysTabModel>) =>
	KeysTabDef.make({ init: () => ({ ...KEYS_TAB_ENTRY, ...seed }), update, view })

/** The tab's reads and writes, for the page that mounts it to provide (with the app requests). */
export const keysTabLayers = [
	ApiKeyRows.layer,
	RevokeApiKey.layer,
	RollApiKey.layer,
	CreateApiKey.layer,
] as const
