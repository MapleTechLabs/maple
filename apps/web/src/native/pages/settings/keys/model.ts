// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Keys tab's props, Model, messages and events, and what its view and update derive. */
import { ApiKeyPublicId, V2ApiKey } from "@maple/domain/http/v2"
import { CreatableApiKeyKind } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { UiSchema } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { LiveApiKeys } from "../../../queries/settings-keys"

export const KeyTypeFilter = Schema.Literals(["all", "api", "mcp"])
export type KeyTypeFilter = typeof KeyTypeFilter.Type
export const KeyStatusFilter = Schema.Literals(["active", "expired", "revoked"])
export type KeyStatusFilter = typeof KeyStatusFilter.Type
export const STATUS_VALUES = KeyStatusFilter.literals

export const KeysTabProps = Schema.Struct({
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	userId: Schema.NullOr(Schema.String),
	nowMs: Schema.Number,
	timeZone: Schema.String,
	/** The create dialog's kind while the page header's button holds it open, else `null`. */
	createKind: Schema.NullOr(CreatableApiKeyKind),
})
export type KeysTabProps = typeof KeysTabProps.Type

export const KeysTabModel = Schema.Struct({
	typeFilter: KeyTypeFilter,
	statusFilter: KeyStatusFilter,
	search: Schema.String,
	revoking: Schema.NullOr(V2ApiKey),
	isRevokeOpen: Schema.Boolean,
	isRevoking: Schema.Boolean,
	/** The key the roll dialog is open for. */
	rolling: Schema.NullOr(V2ApiKey),
	isScopesOpen: Schema.Boolean,
})
export type KeysTabModel = typeof KeysTabModel.Type

export const KEYS_TAB_ENTRY: KeysTabModel = {
	typeFilter: "all",
	statusFilter: "active",
	search: "",
	revoking: null,
	isRevokeOpen: false,
	isRevoking: false,
	rolling: null,
	isScopesOpen: false,
}

export const KeysTabMessage = UiSchema.TaggedEnum({
	ClickedRetryLoad: {},
	ClickedTypeFilter: { type: KeyTypeFilter },
	ChangedStatusSelect: { value: Schema.String },
	ChangedSearch: { value: Schema.String },
	ClickedClearSearch: {},
	PickedRowAction: { keyId: ApiKeyPublicId, value: Schema.String },
	ClosedRevoke: {},
	ClickedConfirmRevoke: {},
	SucceededRevoke: {},
	FailedRevoke: { failure: LoadFailure },
	ClosedRoll: {},
	FailedRoll: { description: Schema.String },
	ClosedCreate: {},
	FailedCreate: { title: Schema.String, description: Schema.String },
	ToggledScopes: {},
})
export type KeysTabMessage = typeof KeysTabMessage.Type

/** The create dialog closed: the page stops holding it open. */
export const KeysTabEvents = UiSchema.TaggedEnum({ ClosedCreate: {} })
export type KeysTabEvents = typeof KeysTabEvents.Type

/** The viewer may manage every API key, not only their own (`api_keys:manage`). */
export const canManage = (props: Pick<KeysTabProps, "grants">): boolean =>
	Policy.can(props.grants, "api_keys:manage")

/** The viewer may create API keys: any access with `api_keys:manage`, restricted ones as an engineer. */
export const canCreateApiKey = (props: Pick<KeysTabProps, "grants">): boolean =>
	canManage(props) || Policy.can(props.grants, "api_keys:create_restricted")

export type KeysQueries = Readonly<{ keys: AsyncResult.AsyncResult<LiveApiKeys> }>

/** The synced keys, `null` until the shape's first answer. */
export const apiKeysOf = (queries: KeysQueries): ReadonlyArray<V2ApiKey> | null =>
	AsyncResult.isSuccess(queries.keys) && queries.keys.value._tag === "Rows" ? queries.keys.value.rows : null

/** The shape failed before its first answer: the list shows the sync error, not a skeleton. */
export const isLoadFailed = (queries: KeysQueries): boolean =>
	apiKeysOf(queries) === null &&
	(AsyncResult.isFailure(queries.keys) ||
		(AsyncResult.isSuccess(queries.keys) && queries.keys.value._tag === "Unavailable"))
