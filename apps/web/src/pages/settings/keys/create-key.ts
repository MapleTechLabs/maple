/** The create-key dialog's state, rules and writes, shared by the Keys tab and the MCP page. */
import { CreatableApiKeyKind } from "@maple/domain/http"
import { V2ApiKeyCreateParams, V2ApiKeyWithSecret, type V2Scope } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Command, UiSchema } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import * as Field from "@maple/views/kit/Field"
import { Number as Num, Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { trackProduct } from "../../../data/analytics"
import { type ApiKeyCreateOptions, buildApiKeyCreatePayload } from "./api-key-create-payload"
import { MapleApiV2Client } from "../../../platform/api-clients"

export const EXPIRATION_OPTIONS = [
	{ value: "never", label: "Never" },
	{ value: "7", label: "7 days" },
	{ value: "30", label: "30 days" },
	{ value: "90", label: "90 days" },
	{ value: "365", label: "1 year" },
] as const

export const SCOPE_FAMILIES = Policy.apiKeyScopeFamilies

export const ScopeLevel = Schema.Literals(["none", "read", "write"])
export type ScopeLevel = typeof ScopeLevel.Type
export const AccessMode = Schema.Literals(["full", "restricted"])
export type AccessMode = typeof AccessMode.Type

export const CreateKeyProps = Schema.Struct({
	/** The dialog's id; element ids derive from it. */
	id: Schema.String,
	open: Schema.Boolean,
	kind: CreatableApiKeyKind,
	/** The opener's grants: without `api_keys:manage` the key is restricted to scopes they can use. */
	grants: Schema.Array(Policy.PermissionName),
})
export type CreateKeyProps = typeof CreateKeyProps.Type

export const CreateKeyModel = Schema.Struct({
	name: Field.Model,
	probeService: Field.Model,
	probeEnvironment: Field.Model,
	description: Field.Model,
	expiration: Schema.String,
	/** `null` until picked: the opener's grants decide (Full with `api_keys:manage`, else Restricted). */
	accessMode: Schema.NullOr(AccessMode),
	/** Families with a level other than `none`. */
	scopeLevels: Schema.Record(Schema.String, ScopeLevel),
	scopeFilter: Schema.String,
	isCreating: Schema.Boolean,
	created: Schema.NullOr(V2ApiKeyWithSecret),
	isSecretVisible: Schema.Boolean,
})
export type CreateKeyModel = typeof CreateKeyModel.Type

export const emptyForm = (isCreating: boolean): CreateKeyModel => ({
	name: Field.init(),
	probeService: Field.init(),
	probeEnvironment: Field.init(),
	description: Field.init(),
	expiration: "never",
	accessMode: null,
	scopeLevels: {},
	scopeFilter: "",
	isCreating,
	created: null,
	isSecretVisible: false,
})

export const CreateKeyMessage = UiSchema.TaggedEnum({
	ChangedName: { value: Schema.String },
	ChangedProbeScope: { field: Schema.Literals(["probeService", "probeEnvironment"]), value: Schema.String },
	FocusedProbeScope: { field: Schema.Literals(["probeService", "probeEnvironment"]) },
	BlurredProbeScope: { field: Schema.Literals(["probeService", "probeEnvironment"]) },
	FocusedName: {},
	BlurredName: {},
	ChangedDescription: { value: Schema.String },
	FocusedDescription: {},
	BlurredDescription: {},
	ChangedExpiration: { value: Schema.String },
	ClickedAccessMode: { mode: AccessMode },
	ClickedAllScopes: { level: ScopeLevel },
	ClickedClearScopes: {},
	ClickedScopeLevel: { family: Schema.String, level: ScopeLevel },
	ChangedScopeFilter: { value: Schema.String },
	ClickedClearScopeFilter: {},
	PressedScopeFilterEnter: {},
	/** Cancel, Done, Escape, the close button or a press outside. */
	RequestedClose: {},
	ClickedCreate: {},
	SucceededCreate: { kind: CreatableApiKeyKind, created: V2ApiKeyWithSecret },
	FailedCreate: { kind: CreatableApiKeyKind, failure: LoadFailure },
	ToggledSecretVisible: {},
	TrackedKeyCreated: {},
})
export type CreateKeyMessage = typeof CreateKeyMessage.Type

/** What the dialog tells its owner: close it, the new secret, or a failure to toast. */
export const CreateKeyEvents = UiSchema.TaggedEnum({
	RequestedClose: {},
	CreatedKey: { secret: Schema.String },
	FailedCreate: { title: Schema.String, description: Schema.String },
})

/** Creates the key; the secret comes back once, in the answer. */
export class CreateApiKey extends Command.Service<CreateApiKey>()("keys/CreateApiKey", {
	args: { kind: CreatableApiKeyKind, payload: V2ApiKeyCreateParams },
	success: CreateKeyMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			return ({ kind, payload }) =>
				client.apiKeys.create({ payload }).pipe(
					Effect.match({
						onSuccess: (created) => CreateKeyMessage.SucceededCreate({ kind, created }),
						onFailure: (error) =>
							CreateKeyMessage.FailedCreate({ kind, failure: toLoadFailure(error) }),
					}),
				)
		}),
	)
}

/** `api_key_created`: the key's kind and access (an MCP key is always full access). */
export const TrackKeyCreated = Command.make(
	"keys/TrackApiKeyCreated",
	{ args: { kind: CreatableApiKeyKind, access: Schema.String } },
	({ kind, access }) =>
		trackProduct("api_key_created", { kind, access }).pipe(
			Effect.as(CreateKeyMessage.TrackedKeyCreated()),
		),
)

type Grants = Pick<CreateKeyProps, "grants">

/** Whether the opener may create a full-access key, not only a restricted one. */
export const canGrantFullAccess = (props: Grants): boolean => Policy.can(props.grants, "api_keys:manage")

/** The access picked, or the opener's default. */
export const accessModeOf = (model: CreateKeyModel, props: Grants): AccessMode =>
	model.accessMode ?? (canGrantFullAccess(props) ? "full" : "restricted")

/** Whether the opener may put `level` on `family`; `none` always. */
export const canGrantLevel = (props: Grants, family: Policy.ApiKeyScopeFamily, level: ScopeLevel): boolean =>
	level === "none" ||
	Policy.canGrantFamily(
		(permission) => canGrantFullAccess(props) || Policy.can(props.grants, permission),
		family,
		level,
	)

/** The most of `level` the opener may put on `family`: write falls back to read, then none. */
export const grantableLevel = (
	props: Grants,
	family: Policy.ApiKeyScopeFamily,
	level: ScopeLevel,
): ScopeLevel =>
	Arr.findFirst(level === "write" ? (["write", "read"] as const) : ([level] as const), (candidate) =>
		canGrantLevel(props, family, candidate),
	).pipe(Option.getOrElse((): ScopeLevel => "none"))

const levelOf = (model: CreateKeyModel, family: string): ScopeLevel => model.scopeLevels[family] ?? "none"

export const selectedFamilyCount = (model: CreateKeyModel): number =>
	Arr.filter(SCOPE_FAMILIES, (family) => levelOf(model, family.id) !== "none").length

const reportScope = (model: CreateKeyModel) =>
	Policy.probeReportScope(model.probeService.value, model.probeEnvironment.value)
const needsDeployment = (model: CreateKeyModel, props: CreateKeyProps) =>
	props.kind !== "mcp" &&
	accessModeOf(model, props) === "restricted" &&
	levelOf(model, "probe_reports") === "write" &&
	!Policy.isProbeReportScope(reportScope(model))

const scopesOf = (model: CreateKeyModel): ReadonlyArray<V2Scope> =>
	Arr.flatMap(SCOPE_FAMILIES, (family) => {
		const level = levelOf(model, family.id)
		if (family.id === "probe_reports") return level === "write" ? [reportScope(model)] : []
		return level === "read" || level === "write" ? [`${family.id}:${level}`] : []
	})

const restrictedScopes = (model: CreateKeyModel, props: CreateKeyProps): ReadonlyArray<V2Scope> | undefined =>
	props.kind !== "mcp" && accessModeOf(model, props) === "restricted" ? scopesOf(model) : undefined

const isMissingScopes = (model: CreateKeyModel, props: CreateKeyProps): boolean =>
	restrictedScopes(model, props)?.length === 0

export const canCreate = (model: CreateKeyModel, props: CreateKeyProps): boolean =>
	Str.trim(model.name.value).length > 0 &&
	!isMissingScopes(model, props) &&
	!needsDeployment(model, props) &&
	!model.isCreating

/** A disabled Create says which field is missing. */
export const blockedReason = (model: CreateKeyModel, props: CreateKeyProps): string | null =>
	Str.trim(model.name.value).length === 0
		? "Name the key so you can tell it apart later."
		: isMissingScopes(model, props)
			? "Give at least one resource family read or write access."
			: needsDeployment(model, props)
				? "Enter the exact service and environment for probe reports."
				: null

/** The request for the form, or `None` while Create is blocked. */
export const createRequest = (model: CreateKeyModel, props: CreateKeyProps) => {
	if (!canCreate(model, props)) return Option.none()
	const scopes = restrictedScopes(model, props)
	const expiry: ApiKeyCreateOptions =
		model.expiration === "never"
			? {}
			: { expiresInSeconds: Num.multiply(Number(model.expiration), 86_400) }
	const options: ApiKeyCreateOptions = scopes === undefined ? expiry : { ...expiry, scopes }
	return Option.some({
		kind: props.kind,
		payload: buildApiKeyCreatePayload(model.name.value, model.description.value, props.kind, options),
	})
}
