// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SSO & SCIM tab: verified domains, the identity provider, break-glass members and SCIM. */
import { Html } from "@effect/ui/html"
import { SsoMappedRole, SsoProvider } from "@maple/domain/http"
import { UserId } from "@maple/primitives"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { RefreshCustomer, ShowToast } from "../../../app-requests"
import { ListSsoMembers, ReadEnterpriseSso } from "../../../queries/settings-sso"
import { normalizeDomain } from "../domains/model"
import {
	actionOf,
	AttachSsoAddOn,
	IssueScimToken,
	OpenSsoAddOnCheckout,
	RefreshSso,
	type SsoWrite,
	WriteSso,
} from "./commands"
import {
	canManageSso,
	documentOf,
	editDraft,
	hasUnmappedGroup,
	isMappingsValid,
	type MappingDraft,
	mappingRows,
	moveRow,
	newDraft,
	requestOf,
	SSO_TAB_ENTRY,
	SsoTabMessage as Msg,
	SsoTabModel,
	SsoTabProps,
	type WriteAction,
} from "./model"
import { ssoTabView } from "./view"

export const SsoTabDef = Html.component({
	name: "SsoTab",
	props: SsoTabProps,
	model: SsoTabModel,
	message: Msg,
	queries: {
		document: { query: ReadEnterpriseSso, args: ({ props }) => ({ orgId: props.orgId }) },
		// Break-glass picks from the members; only a manager adds anyone.
		members: {
			query: ListSsoMembers,
			args: ({ props }) => (canManageSso(props) ? { orgId: props.orgId } : undefined),
		},
	},
})

type Impl = Parameters<typeof SsoTabDef.make>[0]
type Update = Extract<Impl["update"], { readonly ClickedRetry: unknown }>
type Step = Parameters<Update["ClickedRetry"]>[0]

const toast = (type: "success" | "error", title: string, description = "") =>
	ShowToast.make({ type, title, description })

const SUCCESS_TITLES = {
	addDomain: "Domain added. Publish the TXT record, then verify it.",
	verifyDomain: "Domain verified",
	removeDomain: "Domain removed",
	createConnection: "Identity provider connected",
	updateConnection: "Identity provider saved",
	enforce: "SSO is now required",
	unenforce: "SSO is no longer required",
	deleteConnection: "Identity provider removed",
	createDirectory: "SCIM provisioning set up",
	rotateToken: "SCIM token rotated",
	pause: "SCIM provisioning paused",
	resume: "SCIM provisioning resumed",
	deleteDirectory: "SCIM provisioning removed",
	saveMappings: "Role mappings saved",
	addBypass: "Break-glass member added",
	removeBypass: "Break-glass member removed",
} as const satisfies { readonly [A in WriteAction]: string }

/** Names the failed action; the server's message says why. */
const FAILURE_TITLES = {
	addDomain: "Couldn't add the domain",
	verifyDomain: "Couldn't verify the domain",
	removeDomain: "Couldn't remove the domain",
	createConnection: "Couldn't connect the identity provider",
	updateConnection: "Couldn't save the identity provider",
	enforce: "Couldn't require SSO",
	unenforce: "Couldn't stop requiring SSO",
	deleteConnection: "Couldn't remove the identity provider",
	createDirectory: "Couldn't set up SCIM",
	rotateToken: "Couldn't rotate the SCIM token",
	pause: "Couldn't pause SCIM",
	resume: "Couldn't resume SCIM",
	deleteDirectory: "Couldn't remove SCIM",
	saveMappings: "Couldn't save the role mappings",
	addBypass: "Couldn't add the break-glass member",
	removeBypass: "Couldn't remove the break-glass member",
} as const satisfies { readonly [A in WriteAction]: string }

/** What a successful write closes and clears. */
const AFTER_SUCCESS = {
	addDomain: { isAddDomainOpen: false, domainDraft: "" },
	removeDomain: { isRemoveDomainOpen: false, removingDomain: null },
	createConnection: { draft: null },
	updateConnection: { draft: null },
	enforce: { isEnforceOpen: false },
	deleteConnection: { isRemoveConnectionOpen: false, mappings: null },
	rotateToken: { isRotateOpen: false },
	deleteDirectory: { isRemoveDirectoryOpen: false, mappings: null },
	saveMappings: { mappings: null },
	addBypass: { isBypassOpen: false, bypassPick: null },
	removeBypass: { isRemoveBypassOpen: false, removingBypass: null },
	verifyDomain: {},
	unenforce: {},
	createDirectory: {},
	pause: {},
	resume: {},
} as const satisfies { readonly [A in WriteAction]: Partial<SsoTabModel> }

/** Starts a write unless one is already running, or the viewer only reads. */
const startWrite = ($: Step, write: SsoWrite) =>
	$.model.pending !== null || !canManageSso($.props)
		? $.model
		: $.evolve({ pending: actionOf(write) }).run(WriteSso.make({ write }))

const startIssue = ($: Step, kind: "create" | "rotate") =>
	$.model.pending !== null || !canManageSso($.props)
		? $.model
		: $.evolve({ pending: kind === "create" ? "createDirectory" : "rotateToken" }).run(
				IssueScimToken.make({ kind }),
			)

/** A dialog closes on its own unless its write is in flight. */
const close = ($: Step, patch: Partial<SsoTabModel>) => ($.model.pending !== null ? $.model : $.evolve(patch))

/** The rows edited: they become the draft. */
const withRows = ($: Step, rows: ReadonlyArray<MappingDraft>) => $.evolve({ mappings: rows })

const rowsOf = ($: Step) => mappingRows($.model, documentOf($.queries))

const isFailed = <A, E>(result: AsyncResult.AsyncResult<A, E>) => AsyncResult.isFailure(result)

const update: Update = {
	ClickedRetry: ($) =>
		$.run(
			RefreshSso.make({
				read: canManageSso($.props) && isFailed($.queries.members) ? "both" : "document",
			}),
		),
	SucceededWrite: ($, { action }) => {
		// A pasted URL is saved as its domain: the toast names what was actually added.
		const title =
			action === "addDomain"
				? `Added ${normalizeDomain($.model.domainDraft)}. Publish the TXT record, then verify it.`
				: SUCCESS_TITLES[action]
		return $.evolve({ pending: null, ...AFTER_SUCCESS[action] }).run(toast("success", title))
	},
	FailedWrite: ($, { action, error }) =>
		$.evolve({ pending: null }).run(toast("error", FAILURE_TITLES[action], error)),
	SucceededIssueToken: ($, { action, token }) =>
		$.evolve({ pending: null, ...AFTER_SUCCESS[action], issuedToken: token }).run(
			toast("success", SUCCESS_TITLES[action]),
		),

	// Domains
	ClickedAddDomain: ($) => (canManageSso($.props) ? $.evolve({ isAddDomainOpen: true }) : $.model),
	ClosedAddDomain: ($) => close($, { isAddDomainOpen: false }),
	ChangedDomain: ($, { value }) => $.evolve({ domainDraft: value }),
	SubmittedAddDomain: ($) => {
		const domain = normalizeDomain($.model.domainDraft)
		return domain === "" ? $.model : startWrite($, { _tag: "AddDomain", domain })
	},
	ClickedVerifyDomain: ($, { domain }) => startWrite($, { _tag: "VerifyDomain", domain }),
	PickedDomainAction: ($, { domain, value }) =>
		value === "verify"
			? startWrite($, { _tag: "VerifyDomain", domain })
			: value === "remove" && canManageSso($.props)
				? $.evolve({ removingDomain: domain, isRemoveDomainOpen: true })
				: $.model,
	ClosedRemoveDomain: ($) => close($, { isRemoveDomainOpen: false }),
	ClickedConfirmRemoveDomain: ($) =>
		$.model.removingDomain === null
			? $.model
			: startWrite($, { _tag: "RemoveDomain", domain: $.model.removingDomain }),

	// Identity provider
	ClickedConnect: ($) => {
		const document = documentOf($.queries)
		return document === null || !canManageSso($.props) ? $.model : $.evolve({ draft: newDraft(document) })
	},
	ClickedEditConnection: ($) => {
		const connection = documentOf($.queries)?.connection ?? null
		return connection === null || !canManageSso($.props)
			? $.model
			: $.evolve({ draft: editDraft(connection) })
	},
	ClosedConnection: ($) => close($, { draft: null }),
	ChangedDraftField: ($, { field, value }) =>
		$.model.draft === null
			? $.model
			: $.evolve({ draft: { ...$.model.draft, fields: { ...$.model.draft.fields, [field]: value } } }),
	PickedProvider: ($, { value }) => {
		const draft = $.model.draft
		return draft === null
			? $.model
			: Option.match(Schema.decodeUnknownOption(SsoProvider)(value), {
					onNone: () => $.model,
					onSome: (provider) => $.evolve({ draft: { ...draft, provider } }),
				})
	},
	PickedSamlMode: ($, { mode }) =>
		$.model.draft === null ? $.model : $.evolve({ draft: { ...$.model.draft, samlMode: mode } }),
	ToggledDraftDomain: ($, { domain }) => {
		const draft = $.model.draft
		if (draft === null) return $.model
		const domains = draft.domains.includes(domain)
			? Arr.filter(draft.domains, (current) => current !== domain)
			: [...draft.domains, domain]
		return $.evolve({ draft: { ...draft, domains } })
	},
	SubmittedConnection: ($) => {
		const draft = $.model.draft
		return draft === null
			? $.model
			: Option.match(requestOf(draft), {
					onNone: () => $.model,
					onSome: (request) => startWrite($, { _tag: "SaveConnection", mode: draft.mode, request }),
				})
	},
	ToggledEnforcement: ($) => {
		const connection = documentOf($.queries)?.connection ?? null
		if (connection === null || !canManageSso($.props) || $.model.pending !== null) return $.model
		return connection.enforced
			? startWrite($, { _tag: "SetEnforcement", enforced: false })
			: $.evolve({ isEnforceOpen: true })
	},
	ClosedEnforce: ($) => close($, { isEnforceOpen: false }),
	ClickedConfirmEnforce: ($) => startWrite($, { _tag: "SetEnforcement", enforced: true }),
	ClickedRemoveConnection: ($) =>
		canManageSso($.props) ? $.evolve({ isRemoveConnectionOpen: true }) : $.model,
	ClosedRemoveConnection: ($) => close($, { isRemoveConnectionOpen: false }),
	ClickedConfirmRemoveConnection: ($) => startWrite($, { _tag: "DeleteConnection" }),

	// Break-glass: a failed member list loads again as the dialog opens.
	ClickedAddBypass: ($) => {
		if (!canManageSso($.props)) return $.model
		const opened = $.evolve({ isBypassOpen: true, bypassPick: null })
		return isFailed($.queries.members) ? opened.run(RefreshSso.make({ read: "members" })) : opened
	},
	ClosedBypass: ($) => close($, { isBypassOpen: false }),
	PickedBypass: ($, { value }) => $.evolve({ bypassPick: value }),
	SubmittedBypass: ($) =>
		Option.match(Schema.decodeUnknownOption(UserId)($.model.bypassPick), {
			onNone: () => $.model,
			onSome: (userId) => startWrite($, { _tag: "AddBypass", userId }),
		}),
	ClickedRemoveBypass: ($, { userId }) =>
		canManageSso($.props) ? $.evolve({ removingBypass: userId, isRemoveBypassOpen: true }) : $.model,
	ClosedRemoveBypass: ($) => close($, { isRemoveBypassOpen: false }),
	ClickedConfirmRemoveBypass: ($) =>
		Option.match(Schema.decodeUnknownOption(UserId)($.model.removingBypass), {
			onNone: () => $.model,
			onSome: (userId) => startWrite($, { _tag: "RemoveBypass", userId }),
		}),

	// SCIM
	ClickedSetUpScim: ($) => startIssue($, "create"),
	ClickedTogglePaused: ($) => {
		const directory = documentOf($.queries)?.directory ?? null
		return directory === null
			? $.model
			: startWrite($, { _tag: "SetDirectoryState", paused: !directory.paused })
	},
	ClickedRotateToken: ($) => (canManageSso($.props) ? $.evolve({ isRotateOpen: true }) : $.model),
	ClosedRotate: ($) => close($, { isRotateOpen: false }),
	ClickedConfirmRotate: ($) => startIssue($, "rotate"),
	// Closed: the token leaves the Model for good.
	ClosedToken: ($) => $.evolve({ issuedToken: null }),
	ClickedRemoveDirectory: ($) =>
		canManageSso($.props) ? $.evolve({ isRemoveDirectoryOpen: true }) : $.model,
	ClosedRemoveDirectory: ($) => close($, { isRemoveDirectoryOpen: false }),
	ClickedConfirmRemoveDirectory: ($) => startWrite($, { _tag: "DeleteDirectory" }),

	// Add-ons
	ClickedAddAddOn: ($, { addOn }) =>
		!canManageSso($.props) || $.model.isAttachingAddOn ? $.model : $.evolve({ addOn, isAddOnOpen: true }),
	ClosedAddOn: ($) => ($.model.isAttachingAddOn ? $.model : $.evolve({ isAddOnOpen: false })),
	ClickedConfirmAddOn: ($) =>
		$.model.isAttachingAddOn || $.model.addOn === null
			? $.model
			: $.evolve({ isAttachingAddOn: true }).run(AttachSsoAddOn.make({ addOn: $.model.addOn })),
	// With a card on file the attach charges at once; otherwise checkout follows.
	AttachedAddOn: ($, { paymentUrl }) => {
		const addOn = $.model.addOn
		const closed = $.evolve({ isAttachingAddOn: false, isAddOnOpen: false, addOn: null })
		return paymentUrl !== null && addOn !== null
			? closed.run(OpenSsoAddOnCheckout.make({ url: paymentUrl, addOn }))
			: closed.run(
					RefreshSso.make({ read: "document" }),
					// The add-on is on the app's customer too: the root re-reads it.
					RefreshCustomer.make({
						toast: { type: "success", title: "Add-on added", description: "" },
					}),
				)
	},
	FailedAttachAddOn: ($, { error }) =>
		$.evolve({ isAttachingAddOn: false, isAddOnOpen: false, addOn: null }).run(
			toast("error", "Couldn't add the add-on", error),
		),

	// Role mapping
	ClickedAddMapping: ($) => {
		const rows = rowsOf($)
		const document = documentOf($.queries)
		// Every group already has a row: another would only be a duplicate.
		if (document === null || !hasUnmappedGroup(document, rows)) return $.model
		const used = Arr.map(rows, (row) => row.groupId)
		const groupId = Option.match(
			Arr.findFirst(document.groups, (group) => !used.includes(group.groupId)),
			{ onNone: () => "", onSome: (group) => group.groupId },
		)
		return $.evolve({
			mappings: [...rows, { key: `new-${$.model.nextMappingKey}`, groupId, role: "org:member" }],
			nextMappingKey: $.model.nextMappingKey + 1,
		})
	},
	PickedMappingGroup: ($, { key, value }) =>
		withRows(
			$,
			Arr.map(rowsOf($), (row) => (row.key === key ? { ...row, groupId: value } : row)),
		),
	PickedMappingRole: ($, { key, value }) =>
		Option.match(Schema.decodeUnknownOption(SsoMappedRole)(value), {
			onNone: () => $.model,
			onSome: (role) =>
				withRows(
					$,
					Arr.map(rowsOf($), (row) => (row.key === key ? { ...row, role } : row)),
				),
		}),
	ClickedMoveMapping: ($, { key, by }) => withRows($, moveRow(rowsOf($), key, by)),
	ClickedRemoveMapping: ($, { key }) =>
		withRows(
			$,
			Arr.filter(rowsOf($), (row) => row.key !== key),
		),
	ClickedDiscardMappings: ($) => $.evolve({ mappings: null }),
	ClickedSaveMappings: ($) => {
		const rows = rowsOf($)
		return $.model.mappings === null || !isMappingsValid(rows)
			? $.model
			: startWrite($, {
					_tag: "SetRoleMappings",
					mappings: Arr.map(rows, (row) => ({ groupId: row.groupId, role: row.role })),
				})
	},
}

const view: Impl["view"] = (h, model) => ssoTabView(h, { model, props: h.props, queries: h.queries })

export const SsoTab = SsoTabDef.make({ init: () => SSO_TAB_ENTRY, update, view })

/** The tab entered with `seed` over its entry Model, as if those messages had already arrived. */
export const seededSsoTab = (seed: Partial<SsoTabModel>) =>
	SsoTabDef.make({ init: () => ({ ...SSO_TAB_ENTRY, ...seed }), update, view })

/** The tab's reads and writes, for the page that mounts it to provide (with the app requests). */
export const ssoTabLayers = [
	ReadEnterpriseSso.layer,
	ListSsoMembers.layer,
	WriteSso.layer,
	IssueScimToken.layer,
	AttachSsoAddOn.layer,
	OpenSsoAddOnCheckout.layer,
	RefreshSso.layer,
] as const
