// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SSO & SCIM tab's props, Model, messages, and what its view and update derive. */
import { UiSchema } from "effect/ui"
import {
	type EnterpriseSsoDocument,
	SsoConnectionRequest,
	SsoMappedRole,
	SsoProvider,
	ssoProtocolOf,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { SsoMemberOption } from "../../../queries/settings-sso"

export const PROVIDERS = SsoProvider.literals
export const MAPPED_ROLES = SsoMappedRole.literals

/** Each write the tab makes; it names the toast and which dialog closes on success. */
export const WriteAction = Schema.Literals([
	"addDomain",
	"verifyDomain",
	"removeDomain",
	"createConnection",
	"updateConnection",
	"enforce",
	"unenforce",
	"deleteConnection",
	"createDirectory",
	"rotateToken",
	"pause",
	"resume",
	"deleteDirectory",
	"saveMappings",
	"addBypass",
	"removeBypass",
])
export type WriteAction = typeof WriteAction.Type

/** The two self-serve add-ons the tab sells: single sign-on, and SCIM provisioning on top. */
export const AddOn = Schema.Literals(["sso", "scim"])
export type AddOn = typeof AddOn.Type

export const SamlMode = Schema.Literals(["metadata", "manual"])
export type SamlMode = typeof SamlMode.Type

/** The connection dialog's text fields. */
export const DraftField = Schema.Literals([
	"name",
	"metadataUrl",
	"ssoUrl",
	"entityId",
	"certificate",
	"discoveryUrl",
	"clientId",
	"clientSecret",
])
export type DraftField = typeof DraftField.Type

export const ConnectionDraft = Schema.Struct({
	mode: Schema.Literals(["create", "edit"]),
	provider: SsoProvider,
	domains: Schema.Array(Schema.String),
	samlMode: SamlMode,
	fields: Schema.Record(DraftField, Schema.String),
})
export type ConnectionDraft = typeof ConnectionDraft.Type

/** One role-mapping row being edited; `key` keeps the row's identity across reorders. */
export const MappingDraft = Schema.Struct({ key: Schema.String, groupId: Schema.String, role: SsoMappedRole })
export type MappingDraft = typeof MappingDraft.Type

export const SsoTabProps = Schema.Struct({
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	/** The session answered: only then does the tab say what the viewer's role lacks. */
	isKnownMember: Schema.Boolean,
})
export type SsoTabProps = typeof SsoTabProps.Type

export const SsoTabModel = Schema.Struct({
	/** The write in flight, one at a time. */
	pending: Schema.NullOr(WriteAction),
	isAddDomainOpen: Schema.Boolean,
	domainDraft: Schema.String,
	removingDomain: Schema.NullOr(Schema.String),
	isRemoveDomainOpen: Schema.Boolean,
	/** The connection dialog's draft, while it is open. */
	draft: Schema.NullOr(ConnectionDraft),
	isEnforceOpen: Schema.Boolean,
	isRemoveConnectionOpen: Schema.Boolean,
	isBypassOpen: Schema.Boolean,
	bypassPick: Schema.NullOr(Schema.String),
	removingBypass: Schema.NullOr(Schema.String),
	isRemoveBypassOpen: Schema.Boolean,
	isRemoveDirectoryOpen: Schema.Boolean,
	isRotateOpen: Schema.Boolean,
	/** The SCIM token, only while its reveal dialog is open. */
	issuedToken: Schema.NullOr(Schema.String),
	/** The add-on the confirm dialog offers, while it is open or its checkout is starting. */
	addOn: Schema.NullOr(AddOn),
	isAddOnOpen: Schema.Boolean,
	isAttachingAddOn: Schema.Boolean,
	/** `null` while the rows match the saved mappings. */
	mappings: Schema.NullOr(Schema.Array(MappingDraft)),
	nextMappingKey: Schema.Number,
})
export type SsoTabModel = typeof SsoTabModel.Type

export const SSO_TAB_ENTRY: SsoTabModel = {
	pending: null,
	isAddDomainOpen: false,
	domainDraft: "",
	removingDomain: null,
	isRemoveDomainOpen: false,
	draft: null,
	isEnforceOpen: false,
	isRemoveConnectionOpen: false,
	isBypassOpen: false,
	bypassPick: null,
	removingBypass: null,
	isRemoveBypassOpen: false,
	isRemoveDirectoryOpen: false,
	isRotateOpen: false,
	issuedToken: null,
	addOn: null,
	isAddOnOpen: false,
	isAttachingAddOn: false,
	mappings: null,
	nextMappingKey: 0,
}

export const SsoTabMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	SucceededWrite: { action: WriteAction },
	FailedWrite: { action: WriteAction, error: Schema.String },
	SucceededIssueToken: { action: WriteAction, token: Schema.String },
	// Domains
	ClickedAddDomain: {},
	ClosedAddDomain: {},
	ChangedDomain: { value: Schema.String },
	SubmittedAddDomain: {},
	ClickedVerifyDomain: { domain: Schema.String },
	PickedDomainAction: { domain: Schema.String, value: Schema.String },
	ClosedRemoveDomain: {},
	ClickedConfirmRemoveDomain: {},
	// Identity provider
	ClickedConnect: {},
	ClickedEditConnection: {},
	ClosedConnection: {},
	ChangedDraftField: { field: DraftField, value: Schema.String },
	PickedProvider: { value: Schema.String },
	PickedSamlMode: { mode: SamlMode },
	ToggledDraftDomain: { domain: Schema.String },
	SubmittedConnection: {},
	ToggledEnforcement: {},
	ClosedEnforce: {},
	ClickedConfirmEnforce: {},
	ClickedRemoveConnection: {},
	ClosedRemoveConnection: {},
	ClickedConfirmRemoveConnection: {},
	// Break-glass
	ClickedAddBypass: {},
	ClosedBypass: {},
	PickedBypass: { value: Schema.String },
	SubmittedBypass: {},
	ClickedRemoveBypass: { userId: Schema.String },
	ClosedRemoveBypass: {},
	ClickedConfirmRemoveBypass: {},
	// SCIM
	ClickedSetUpScim: {},
	ClickedTogglePaused: {},
	ClickedRotateToken: {},
	ClosedRotate: {},
	ClickedConfirmRotate: {},
	ClosedToken: {},
	ClickedRemoveDirectory: {},
	ClosedRemoveDirectory: {},
	ClickedConfirmRemoveDirectory: {},
	// Add-ons
	ClickedAddAddOn: { addOn: AddOn },
	ClosedAddOn: {},
	ClickedConfirmAddOn: {},
	AttachedAddOn: { paymentUrl: Schema.NullOr(Schema.String) },
	FailedAttachAddOn: { error: Schema.String },
	// Role mapping
	ClickedAddMapping: {},
	PickedMappingGroup: { key: Schema.String, value: Schema.String },
	PickedMappingRole: { key: Schema.String, value: Schema.String },
	ClickedMoveMapping: { key: Schema.String, by: Schema.Literals([-1, 1]) },
	ClickedRemoveMapping: { key: Schema.String },
	ClickedDiscardMappings: {},
	ClickedSaveMappings: {},
})
export type SsoTabMessage = typeof SsoTabMessage.Type

export type SsoQueries = Readonly<{
	document: AsyncResult.AsyncResult<EnterpriseSsoDocument, LoadFailure>
	members: AsyncResult.AsyncResult<ReadonlyArray<SsoMemberOption>, LoadFailure>
}>

/** The viewer holds `sso:manage`; everyone else reads. */
export const canManageSso = (props: Pick<SsoTabProps, "grants">): boolean =>
	Policy.can(props.grants, "sso:manage")

export const documentOf = (queries: Pick<SsoQueries, "document">): EnterpriseSsoDocument | null =>
	AsyncResult.isSuccess(queries.document) ? queries.document.value : null

export const verifiedDomains = (document: EnterpriseSsoDocument): ReadonlyArray<string> =>
	Arr.flatMap(document.domains, (domain) => (domain.status === "verified" ? [domain.domain] : []))

/** The rows on screen: the draft while editing, else the saved mappings. */
export const mappingRows = (
	model: Pick<SsoTabModel, "mappings">,
	document: EnterpriseSsoDocument | null,
): ReadonlyArray<MappingDraft> =>
	model.mappings ??
	Arr.map(document?.roleMappings ?? [], (mapping, index) => ({
		key: `saved-${index}`,
		groupId: mapping.groupId,
		role: mapping.role,
	}))

/** Why the rows can't be saved (a row without a group, or a group twice), or null when they can. */
export const mappingsProblem = (rows: ReadonlyArray<MappingDraft>): string | null =>
	Arr.some(rows, (row) => row.groupId === "")
		? "Pick a group for every row."
		: Arr.dedupe(Arr.map(rows, (row) => row.groupId)).length !== rows.length
			? "Map each group to one role only."
			: null

/** Whether a group the IdP pushed is not mapped yet, so another row can be added. */
export const hasUnmappedGroup = (
	document: EnterpriseSsoDocument,
	rows: ReadonlyArray<MappingDraft>,
): boolean => Arr.some(document.groups, (group) => !Arr.some(rows, (row) => row.groupId === group.groupId))

/** One rule: what disables Save is exactly what the footer explains. */
export const isMappingsValid = (rows: ReadonlyArray<MappingDraft>): boolean => mappingsProblem(rows) === null

const isHttps = (value: string): boolean => Str.startsWith("https://")(Str.trim(value))

const draftValue = (draft: ConnectionDraft, field: DraftField): string => Str.trim(draft.fields[field] ?? "")

/** The request a draft submits, or none while a required field is missing. */
export const requestOf = (draft: ConnectionDraft): Option.Option<SsoConnectionRequest> => {
	const value = (field: DraftField) => draftValue(draft, field)
	const isCreate = draft.mode === "create"
	if (value("name") === "" || draft.domains.length === 0) return Option.none()
	const base = { name: value("name"), provider: draft.provider, domains: draft.domains }
	const decode = Schema.decodeUnknownOption(SsoConnectionRequest)
	if (ssoProtocolOf(draft.provider) === "oidc") {
		if (!isHttps(value("discoveryUrl")) || value("clientId") === "") return Option.none()
		if (isCreate && value("clientSecret") === "") return Option.none()
		return decode({
			...base,
			oidc: {
				discoveryUrl: value("discoveryUrl"),
				clientId: value("clientId"),
				...(value("clientSecret") !== "" && { clientSecret: value("clientSecret") }),
			},
		})
	}
	if (draft.samlMode === "metadata")
		return isHttps(value("metadataUrl"))
			? decode({ ...base, saml: { metadataUrl: value("metadataUrl") } })
			: Option.none()
	if (!isHttps(value("ssoUrl")) || value("entityId") === "") return Option.none()
	if (isCreate && value("certificate") === "") return Option.none()
	return decode({
		...base,
		saml: {
			ssoUrl: value("ssoUrl"),
			entityId: value("entityId"),
			...(value("certificate") !== "" && { certificate: value("certificate") }),
		},
	})
}

/** What keeps a draft from submitting, in words, or null when `requestOf` accepts it. */
export const draftProblem = (draft: ConnectionDraft): string | null => {
	const value = (field: DraftField) => draftValue(draft, field)
	const isCreate = draft.mode === "create"
	if (value("name") === "") return "Give the connection a name."
	if (value("name").length > 120) return "Keep the name to 120 characters."
	if (draft.domains.length === 0) return "Pick at least one verified domain."
	if (draft.domains.length > 20) return "Pick at most 20 domains."
	if (ssoProtocolOf(draft.provider) === "oidc") {
		if (!isHttps(value("discoveryUrl"))) return "The discovery URL must start with https://."
		if (value("clientId") === "") return "Add the client ID."
		if (isCreate && value("clientSecret") === "") return "Add the client secret."
	} else if (draft.samlMode === "metadata") {
		if (!isHttps(value("metadataUrl"))) return "The metadata URL must start with https://."
	} else {
		if (!isHttps(value("ssoUrl"))) return "The SSO URL must start with https://."
		if (value("entityId") === "") return "Add the IdP entity ID."
		if (isCreate && value("certificate") === "") return "Add the IdP signing certificate."
	}
	return Option.isNone(requestOf(draft)) ? "One of the values is too long." : null
}

const fieldsOf = (values: Partial<Record<DraftField, string>>): ConnectionDraft["fields"] => ({
	name: values.name ?? "",
	metadataUrl: values.metadataUrl ?? "",
	ssoUrl: values.ssoUrl ?? "",
	entityId: values.entityId ?? "",
	certificate: values.certificate ?? "",
	discoveryUrl: values.discoveryUrl ?? "",
	clientId: values.clientId ?? "",
	clientSecret: values.clientSecret ?? "",
})

export const newDraft = (document: EnterpriseSsoDocument): ConnectionDraft => ({
	mode: "create",
	provider: "saml_okta",
	domains: verifiedDomains(document),
	samlMode: "metadata",
	fields: fieldsOf({}),
})

export const editDraft = (connection: NonNullable<EnterpriseSsoDocument["connection"]>): ConnectionDraft => ({
	mode: "edit",
	provider: connection.provider,
	domains: connection.domains,
	samlMode: connection.idpMetadataUrl === null && connection.idpSsoUrl !== null ? "manual" : "metadata",
	fields: fieldsOf({
		name: connection.name,
		metadataUrl: connection.idpMetadataUrl ?? "",
		ssoUrl: connection.idpSsoUrl ?? "",
		entityId: connection.idpEntityId ?? "",
		discoveryUrl: connection.oidcDiscoveryUrl ?? "",
		clientId: connection.oidcClientId ?? "",
	}),
})

/** Swaps the row at `key` with its neighbour `by` away; at either end the rows stay. */
export const moveRow = (
	rows: ReadonlyArray<MappingDraft>,
	key: string,
	by: -1 | 1,
): ReadonlyArray<MappingDraft> =>
	Option.match(
		Arr.findFirstIndex(rows, (row) => row.key === key),
		{
			onNone: () => rows,
			onSome: (index) => {
				const target = Num.sum(index, by)
				const row = rows[index]
				const other = rows[target]
				if (row === undefined || other === undefined) return rows
				return Arr.map(rows, (current, at) => (at === index ? other : at === target ? row : current))
			},
		},
	)
