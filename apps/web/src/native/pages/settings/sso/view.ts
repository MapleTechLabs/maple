// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The SSO & SCIM tab's view: domains, the identity provider, break-glass members and SCIM. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type {
	EnterpriseSsoDocument,
	ScimDirectoryDocument,
	SsoConnectionDocument,
	SsoDomainDocument,
	SsoMappedRole,
	SsoProvider,
} from "@maple/domain/http"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, type ButtonOptions } from "@maple/views/kit/Button"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { LockedControl } from "@maple/views/kit/LockedControl"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { DividedList, Strip } from "@maple/views/kit/Rule"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { denialReason } from "../../../../page/kit/session-grants"
import { CopyKeyValue } from "../../../kit/CopyKeyValue"
import { AdminOnlyNote, SectionNote, SettingsSection, SettingsSections } from "../../../kit/SettingsSection"
import { StatusBadge } from "../../../kit/StatusBadge"
import { SwitchRow } from "../../../kit/SwitchRow"
import {
	canManageSso,
	documentOf,
	MAPPED_ROLES,
	PROVIDERS,
	type SsoQueries,
	SsoTabMessage as Msg,
	type SsoTabModel,
	type SsoTabProps,
	verifiedDomains,
} from "./model"
import { SsoDialogs } from "./view-dialogs"
import { MappingsSection } from "./view-mappings"

export type H = Html.H<Msg>
export type SsoCtx = Readonly<{ model: SsoTabModel; props: SsoTabProps; queries: SsoQueries }>

export const SSO_DESCRIPTION =
	"Sign your team in through your identity provider and provision members over SCIM."

export const PROVIDER_LABELS = {
	saml_okta: "Okta (SAML)",
	saml_microsoft: "Microsoft Entra ID (SAML)",
	saml_google: "Google Workspace (SAML)",
	saml_custom: "Other SAML provider",
	oidc_github_enterprise: "GitHub Enterprise (OIDC)",
	oidc_gitlab: "GitLab (OIDC)",
	oidc_custom: "Other OIDC provider",
} as const satisfies Record<SsoProvider, string>

export const ROLE_LABELS = {
	"org:admin": "Admin",
	"org:engineer": "Engineer",
	"org:member": "Member",
	"org:analyst": "Analyst",
} as const satisfies Record<SsoMappedRole, string>

export const PROVIDER_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(PROVIDERS, (provider) => ({
	_tag: "Item",
	item: { value: provider, label: PROVIDER_LABELS[provider] },
}))

export const ROLE_ENTRIES: ReadonlyArray<SelectEntry> = Arr.map(MAPPED_ROLES, (role) => ({
	_tag: "Item",
	item: { value: role, label: ROLE_LABELS[role] },
}))

export const ADD_ON_PRICE = "$100/month"

const DENIAL = denialReason("sso:manage")

export const isBusy = (model: SsoTabModel): boolean => model.pending !== null

/** Enabled for an admin, locked with the denial for anyone else; plan gates stay with the caller. */
export const ssoControl = (ctx: SsoCtx, h: H, control: (isLocked: boolean) => View.Content<Msg>) =>
	canManageSso(ctx.props) ? control(false) : LockedControl(h, DENIAL, control(true))

/** A button that sends `message` only while it is live, so a locked one sends nothing. */
export const ActionButton = (
	h: H,
	options: ButtonOptions,
	label: ReadonlyArray<View.Content<Msg> | string>,
	isLocked: boolean,
	message: Msg,
): View.Content<Msg> => {
	const button = Button(h, options, label)
	return isLocked ? button : button.on("click", message)
}

export type SelectControlOptions = Readonly<{
	key: string
	value: string
	label: string
	entries: ReadonlyArray<SelectEntry>
	ariaLabel?: string | undefined
	labelledBy?: string | undefined
	isDisabled?: boolean | undefined
	onChange: (value: string) => Msg
}>

export const SelectControl = (h: H, options: SelectControlOptions) => {
	const id = `sso-select-${options.key}`
	return Select(h, {
		key: id,
		props: { id, value: options.value, entries: options.entries },
		onEmit: { ChangedValue: ({ value }) => options.onChange(value) },
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries: options.entries,
					ariaLabel: options.ariaLabel,
					labelledBy: options.labelledBy,
					size: "sm",
					isDisabled: options.isDisabled ?? false,
					className: "w-full min-w-0",
					renderValue: () => [options.label],
				}),
			),
	})
}

/** A value to paste elsewhere, with its own copy button. */
export const CopyValue = (h: H, key: string, label: string, value: string) =>
	CopyKeyValue(h, { key, props: { label, value } })

const PlainValue = (h: H, label: string, value: string, mono = false) => KeyValue(h, { label, mono }, [value])

const Prose = (h: H, text: string) =>
	Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(text)

// Not entitled

/** An add-on button for admins, a pointer to them for everyone else. */
export const AddOnAction = (ctx: SsoCtx, h: H, addOn: "sso" | "scim", label: string) =>
	ssoControl(ctx, h, (isLocked) =>
		ActionButton(
			h,
			{
				size: "sm",
				isLoading: ctx.model.isAttachingAddOn && ctx.model.addOn === addOn,
				isDisabled: isLocked || ctx.model.isAttachingAddOn,
			},
			[label],
			isLocked,
			Msg.ClickedAddAddOn({ addOn }),
		),
	)

const NotEntitled = (ctx: SsoCtx, h: H) =>
	Alert(h, { role: "status" }).children(
		Icon(h, "LockIcon"),
		AlertTitle(h).children(`Single sign-on is a ${ADD_ON_PRICE} add-on`),
		AlertDescription(h).children(
			Typography(h, { size: "sm", tone: "muted", as: "p", className: "font-prose" }).children(
				"Sign in through Okta, Entra ID, Google Workspace or any SAML or OIDC provider. SCIM provisioning is a separate add-on once single sign-on is connected.",
			),
			HStack(h, { gap: "2", className: "mt-3" }).children(
				AddOnAction(ctx, h, "sso", "Add single sign-on"),
			),
		),
	)

// Domains

const lockedItem = (ctx: SsoCtx): Pick<Extract<MenuEntry<Msg>, { _tag: "Item" }>, "isDisabled" | "tooltip"> =>
	canManageSso(ctx.props) ? {} : { isDisabled: true, tooltip: { content: [DENIAL] } }

const DomainRow = (ctx: SsoCtx, h: H, domain: SsoDomainDocument, isEntitled: boolean) => {
	const menuId = `sso-domain-${domain.domain}`
	return TableRow(h)
		.key(domain.domain)
		.children(
			TableCell(h).children(
				Typography(h, { size: "xs", weight: "medium", truncate: true }).children(domain.domain),
			),
			TableCell(h, "w-28").children(
				StatusBadge(h, domain.status === "verified" ? "verified" : "pending"),
			),
			// Removing stays open after the plan lapses, as the API allows; verifying needs the plan.
			TableCell(h, "w-12").children(
				RowActionsMenu(h, {
					key: menuId,
					id: menuId,
					label: `Actions for ${domain.domain}`,
					entries: [
						...(domain.status === "verified" || !isEntitled
							? []
							: [
									{
										_tag: "Item" as const,
										value: "verify",
										label: "Verify",
										icon: "CircleCheckIcon" as const,
										...lockedItem(ctx),
									},
								]),
						{
							_tag: "Item",
							value: "remove",
							label: "Remove",
							icon: "TrashIcon",
							variant: "destructive",
							...lockedItem(ctx),
						},
					],
					onEmit: (event) =>
						event._tag === "SelectedItem"
							? Msg.PickedDomainAction({ domain: domain.domain, value: event.value })
							: undefined,
				}),
			),
		)
}

const PendingRecord = (ctx: SsoCtx, h: H, domain: SsoDomainDocument, isEntitled: boolean) =>
	Strip(h, { kind: "block" })
		.key(`record-${domain.domain}`)
		.children(
			VStack(h, { gap: "3", align: "stretch" }).children(
				HStack(h, { gap: "2", justify: "between" }).children(
					Typography(h, { size: "sm", weight: "medium" }).children(`Verify ${domain.domain}`),
					isEntitled &&
						ssoControl(ctx, h, (isLocked) =>
							ActionButton(
								h,
								{
									variant: "outline",
									size: "sm",
									isLoading: ctx.model.pending === "verifyDomain",
									isDisabled: isLocked || isBusy(ctx.model),
								},
								["Verify"],
								isLocked,
								Msg.ClickedVerifyDomain({ domain: domain.domain }),
							),
						),
				),
				Prose(
					h,
					"Add this TXT record at your DNS provider and keep it there: it is checked again when you connect an identity provider or require SSO. DNS changes can take a few minutes to show.",
				),
				KeyValueList(h, { layout: "stacked" }).children(
					CopyValue(h, `record-name-${domain.domain}`, "Name", domain.recordName),
					CopyValue(h, `record-value-${domain.domain}`, "Value", domain.recordValue),
				),
			),
		)

const DomainsSection = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument) => {
	const isEntitled = document.ssoEntitled
	const pending = Arr.filter(document.domains, (domain) => domain.status === "pending")
	return SettingsSection(
		h,
		{
			id: "settings-sso-domains",
			title: "Domains",
			description: [
				"The email domains your identity provider signs in. Prove you own each one with a DNS record.",
			],
			padded: false,
			actions: isEntitled
				? ssoControl(ctx, h, (isLocked) =>
						ActionButton(
							h,
							{ size: "sm", variant: "outline", isDisabled: isLocked },
							[Icon(h, "PlusIcon").attr("data-icon", "inline-start"), "Add domain"],
							isLocked,
							Msg.ClickedAddDomain(),
						),
					)
				: undefined,
		},
		document.domains.length === 0
			? [SectionNote(h, "No domains yet. Add the domain your team's email addresses use.")]
			: [
					Table(h, { className: "table-fixed" }).children(
						TableHeader(h).children(
							TableRow(h).children(
								TableHead(h, ["Domain"]),
								TableHead(h, ["Status"], "w-28"),
								TableHead(h, [], "w-12"),
							),
						),
						TableBody(h).children(
							Arr.map(document.domains, (domain) => DomainRow(ctx, h, domain, isEntitled)),
						),
					),
					...Arr.map(pending, (domain) => PendingRecord(ctx, h, domain, isEntitled)),
				],
	)
}

// Identity provider

const SpValues = (h: H, connection: SsoConnectionDocument) =>
	Arr.flatMap(
		[
			["acs", "ACS URL", connection.acsUrl],
			["entity", "SP entity ID", connection.spEntityId],
			["metadata", "SP metadata URL", connection.spMetadataUrl],
			["redirect", "Redirect URI", connection.oidcRedirectUri],
		] as const,
		([key, label, value]) => (value === null ? [] : [CopyValue(h, `sp-${key}`, label, value)]),
	)

const IdpValues = (h: H, connection: SsoConnectionDocument) =>
	Arr.flatMap(
		[
			["Provider", PROVIDER_LABELS[connection.provider], false],
			["Domains", Arr.join(connection.domains, ", "), false],
			["Metadata URL", connection.idpMetadataUrl, true],
			["SSO URL", connection.idpSsoUrl, true],
			["Entity ID", connection.idpEntityId, true],
			[
				"Certificate expires",
				connection.idpCertificateExpiresAt === null
					? null
					: formatDateInTimezone(connection.idpCertificateExpiresAt, { timeZone: "UTC" }),
				false,
			],
			["Discovery URL", connection.oidcDiscoveryUrl, true],
			["Client ID", connection.oidcClientId, true],
		] as const,
		([label, value, mono]) => (value === null ? [] : [PlainValue(h, label, value, mono)]),
	)

const ConnectionPanel = (
	ctx: SsoCtx,
	h: H,
	document: EnterpriseSsoDocument,
	connection: SsoConnectionDocument,
) => {
	const canManage = canManageSso(ctx.props)
	const isEditable = canManage && document.ssoEntitled
	const sp = SpValues(h, connection)
	return [
		VStack(h, { gap: "4", align: "stretch" }).children(
			HStack(h, { gap: "2", justify: "between", wrap: true }).children(
				HStack(h, { gap: "2" }).children(
					Typography(h, { size: "sm", weight: "medium" }).children(connection.name),
					StatusBadge(h, connection.enforced ? "required" : "off"),
				),
				HStack(h, { gap: "2" }).children(
					// Stays without the plan: a certificate or client secret can still be replaced.
					ssoControl(ctx, h, (isLocked) =>
						ActionButton(
							h,
							{ variant: "outline", size: "sm", isDisabled: isLocked || isBusy(ctx.model) },
							["Edit"],
							isLocked,
							Msg.ClickedEditConnection(),
						),
					),
					ssoControl(ctx, h, (isLocked) =>
						ActionButton(
							h,
							{
								variant: isLocked ? "outline" : "destructive-outline",
								size: "sm",
								isDisabled: isLocked || isBusy(ctx.model),
							},
							["Remove"],
							isLocked,
							Msg.ClickedRemoveConnection(),
						),
					),
				),
			),
			sp.length > 0 && [
				Prose(
					h,
					connection.protocol === "saml"
						? "Paste these into your identity provider. Its SAML response must send the email as mail; firstName and lastName are optional."
						: "Add this redirect URI to the OIDC application. Request the openid, email and profile scopes; the IdP must return the email and email_verified claims.",
				),
				KeyValueList(h, { layout: "stacked" }).children(sp),
			],
			KeyValueList(h, { layout: "split", divided: true }).children(IdpValues(h, connection)),
		),
		Strip(h, { kind: "block", className: "-mx-4 -mb-4 mt-4" }).children(
			SwitchRow(h, {
				id: "sso-enforce",
				label: "Require SSO",
				description: `Everyone with an email on ${Arr.join(connection.domains, ", ")} must sign in through ${connection.name}. Break-glass members can still sign in with an email code.`,
				isChecked: connection.enforced,
				// Without the plan, an enforced connection can still be relaxed, never enforced again.
				isDisabled: !(isEditable || (canManage && connection.enforced)) || isBusy(ctx.model),
				onToggle: Msg.ToggledEnforcement(),
			}),
		),
	]
}

const NoConnection = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument) => {
	const hasVerified = verifiedDomains(document).length > 0
	return Empty(h).children(
		EmptyHeader(h).children(
			EmptyMedia(h).children(Icon(h, "ShieldIcon", { size: 20 })),
			EmptyTitle(h).children("No identity provider"),
			EmptyDescription(h).children(
				hasVerified
					? "Connect Okta, Entra ID, Google Workspace or any SAML or OIDC provider."
					: "Verify a domain first, then connect your identity provider.",
			),
		),
		document.ssoEntitled &&
			EmptyContent(h).children(
				ssoControl(ctx, h, (isLocked) =>
					ActionButton(
						h,
						{ size: "sm", isDisabled: isLocked || !hasVerified || isBusy(ctx.model) },
						["Connect identity provider"],
						isLocked,
						Msg.ClickedConnect(),
					),
				),
			),
	)
}

const ConnectionSection = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument) =>
	SettingsSection(
		h,
		{ id: "settings-sso-connection", title: "Identity provider", padded: document.connection !== null },
		document.connection === null
			? [NoConnection(ctx, h, document)]
			: ConnectionPanel(ctx, h, document, document.connection),
	)

// Break-glass

export const memberLabel = (ctx: SsoCtx, userId: string, identifier: string | null): string =>
	Option.match(
		AsyncResult.isSuccess(ctx.queries.members)
			? Arr.findFirst(ctx.queries.members.value, (member) => member.userId === userId)
			: Option.none(),
		{ onNone: () => identifier ?? userId, onSome: (member) => member.name },
	)

const BypassSection = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument) =>
	SettingsSection(
		h,
		{
			id: "settings-sso-bypass",
			title: "Break-glass access",
			description: [
				"These members can sign in with an email code when the identity provider is down. Only members with a verified email on the SSO domains can be added.",
			],
			padded: false,
			// Nobody qualifies before a connection names the SSO domains.
			actions:
				document.ssoEntitled && document.connection !== null
					? ssoControl(ctx, h, (isLocked) =>
							ActionButton(
								h,
								{ size: "sm", variant: "outline", isDisabled: isLocked || isBusy(ctx.model) },
								["Add member"],
								isLocked,
								Msg.ClickedAddBypass(),
							),
						)
					: undefined,
		},
		document.bypassUsers.length === 0
			? [SectionNote(h, "No break-glass members. Add one before you require SSO.")]
			: [BypassList(ctx, h, document)],
	)

const BypassList = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument) =>
	DividedList(h, { as: "ul", bordered: false }).children(
		Arr.map(document.bypassUsers, (user) => {
			const name = memberLabel(ctx, user.userId, user.identifier)
			return h.li.key(user.userId).children(
				HStack(h, { gap: "2", justify: "between", className: "px-4 py-2.5" }).children(
					VStack(h, { gap: "0.5", align: "start", className: "min-w-0" }).children(
						Typography(h, { size: "sm", weight: "medium", truncate: true }).children(name),
						user.identifier !== null &&
							Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
								user.identifier,
							),
					),
					ssoControl(ctx, h, (isLocked) => {
						const button = IconButton(
							h,
							{
								label: `Remove break-glass access for ${name}`,
								isDisabled: isLocked || isBusy(ctx.model),
								hasTooltip: !isLocked,
							},
							[Icon(h, "TrashIcon")],
						)
						return isLocked
							? button
							: button.on("click", Msg.ClickedRemoveBypass({ userId: user.userId }))
					}),
				),
			)
		}),
	)

// SCIM

const DirectoryPanel = (
	ctx: SsoCtx,
	h: H,
	document: EnterpriseSsoDocument,
	directory: ScimDirectoryDocument,
) => {
	// Pausing, removing and rotating the token stay open without the plan; resuming needs it.
	const showsPauseToggle = directory.paused ? document.scimEntitled : true
	const busy = isBusy(ctx.model)
	return [
		VStack(h, { gap: "4", align: "stretch" }).children(
			HStack(h, { gap: "2", justify: "between", wrap: true }).children(
				HStack(h, { gap: "2" }).children(
					Typography(h, { size: "sm", weight: "medium" }).children("SCIM 2.0"),
					StatusBadge(h, directory.paused ? "paused" : "active"),
				),
				HStack(h, { gap: "2", wrap: true }).children(
					showsPauseToggle &&
						ssoControl(ctx, h, (isLocked) =>
							ActionButton(
								h,
								{
									variant: "outline",
									size: "sm",
									isLoading:
										ctx.model.pending === "pause" || ctx.model.pending === "resume",
									isDisabled: isLocked || busy,
								},
								[directory.paused ? "Resume" : "Pause"],
								isLocked,
								Msg.ClickedTogglePaused(),
							),
						),
					ssoControl(ctx, h, (isLocked) =>
						ActionButton(
							h,
							{ variant: "outline", size: "sm", isDisabled: isLocked || busy },
							["Rotate token"],
							isLocked,
							Msg.ClickedRotateToken(),
						),
					),
					ssoControl(ctx, h, (isLocked) =>
						ActionButton(
							h,
							{
								variant: isLocked ? "outline" : "destructive-outline",
								size: "sm",
								isDisabled: isLocked || busy,
							},
							["Remove"],
							isLocked,
							Msg.ClickedRemoveDirectory(),
						),
					),
				),
			),
			// Absent for a viewer who cannot manage SSO.
			directory.endpointUrl !== undefined &&
				KeyValueList(h, { layout: "stacked" }).children(
					CopyValue(h, "scim-endpoint", "Endpoint URL", directory.endpointUrl),
				),
			Prose(
				h,
				directory.paused
					? "Your identity provider's pushes are refused while provisioning is paused."
					: "Your identity provider creates, updates and removes members through this endpoint.",
			),
		),
	]
}

const NoDirectory = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument) =>
	Empty(h).children(
		EmptyHeader(h).children(
			EmptyMedia(h).children(Icon(h, "UsersIcon", { size: 20 })),
			EmptyTitle(h).children("SCIM is not set up"),
			EmptyDescription(h).children(
				document.scimEntitled
					? "Let your identity provider add and remove members, and set their role from its groups."
					: `Let your identity provider add and remove members, and set their role from its groups. SCIM provisioning is a ${ADD_ON_PRICE} add-on.`,
			),
		),
		EmptyContent(h).children(
			document.scimEntitled
				? ssoControl(ctx, h, (isLocked) =>
						ActionButton(
							h,
							{
								size: "sm",
								isLoading: ctx.model.pending === "createDirectory",
								isDisabled: isLocked || isBusy(ctx.model),
							},
							["Set up SCIM"],
							isLocked,
							Msg.ClickedSetUpScim(),
						),
					)
				: AddOnAction(ctx, h, "scim", "Add SCIM provisioning"),
		),
	)

const ScimSection = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument) =>
	SettingsSection(
		h,
		{ id: "settings-sso-scim", title: "SCIM provisioning", padded: document.directory !== null },
		document.directory === null
			? [NoDirectory(ctx, h, document)]
			: DirectoryPanel(ctx, h, document, document.directory),
	)

const Loaded = (ctx: SsoCtx, h: H, document: EnterpriseSsoDocument) => {
	const canManage = canManageSso(ctx.props)
	const hasState = document.domains.length > 0 || document.connection !== null
	if (!document.ssoEntitled && !hasState) return [NotEntitled(ctx, h)]
	return [
		...(document.ssoEntitled ? [] : [NotEntitled(ctx, h)]),
		// While the role is unknown the page banner speaks; nothing claims the viewer is not an admin.
		...(canManage || !ctx.props.isKnownMember ? [] : [AdminOnlyNote(h, [DENIAL])]),
		DomainsSection(ctx, h, document),
		ConnectionSection(ctx, h, document),
		// The API sends the bypass list and the IdP groups to managers only: no empty lists for others.
		...(canManage ? [BypassSection(ctx, h, document)] : []),
		...(document.connection === null
			? []
			: [
					ScimSection(ctx, h, document),
					...(document.directory === null || !canManage ? [] : [MappingsSection(ctx, h, document)]),
				]),
	]
}

const LoadingSkeleton = (h: H) =>
	VStack(h, { gap: "3", align: "stretch" }).children(
		Skeleton(h, { className: "h-32 w-full" }),
		Skeleton(h, { className: "h-40 w-full" }),
	)

const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.isFailure(result)
		? Option.getOrElse(AsyncResult.error(result), () => toLoadFailure(result.cause))
		: null

const Body = (ctx: SsoCtx, h: H) => {
	const document = documentOf(ctx.queries)
	if (document !== null) return Loaded(ctx, h, document)
	const failure = failureOf(ctx.queries.document)
	return failure === null
		? [LoadingSkeleton(h)]
		: [
				ErrorState(h, {
					failure,
					title: "Couldn't load SSO settings",
					variant: "row",
					onRetry: Msg.ClickedRetry(),
				}),
			]
}

export const ssoTabView = (h: H, ctx: SsoCtx) => SettingsSections(h, [...Body(ctx, h), ...SsoDialogs(ctx, h)])
