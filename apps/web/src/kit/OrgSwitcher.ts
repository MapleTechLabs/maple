import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { parseMapleRegion } from "@maple/domain/organization-regions"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { Dialog } from "@maple/views/kit/Dialog"
import {
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogPanel,
	DialogPortal,
	DialogTitle,
} from "@maple/views/kit/DialogView"
import { Menu } from "@maple/views/kit/Menu"
import { type MenuTriggerRender, MenuView } from "@maple/views/kit/MenuView"
import { focusRadio } from "@maple/views/kit/RadioGroup"
import { Icon } from "@maple/views/kit/Icon"
import { IdentityLabel } from "@maple/views/kit/IdentityLabel"
import { SidebarMenu, SidebarMenuItem, SidebarMenuTriggerButton } from "@maple/views/kit/Sidebar"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Schema, String as Str } from "effect"
import { CREATE_VALUE, ORG_PREFIX, createdTargetOf, switchTargetOf } from "../root/shell/org-switcher"
import { ClerkOrganization } from "../platform/clerk"
import { currentRegion } from "../platform/region"
import {
	CreateOrganization,
	OrgSwitcherEvents,
	OrgSwitcherMessage,
	SwitchOrganization,
} from "./org-switcher-messages"
import { NamespaceScope, namespaceOfValue, namespaceSubmenu } from "./org-switcher-namespaces"
import {
	CreateActions,
	CreateFields,
	OrgAvatar,
	OrgSwitcherModel,
	initialOrgSwitcher,
	switcherEntries,
} from "./org-switcher-view"

// `OrgSwitcher` (Effect UI): the workspace card of `/cli-login` and `/mcp-authorize` in Clerk mode, as
// `page/onboarding/view`'s `clerkWorkspace` over `shell/clerk-org-switcher`: the active org's name, its
// "Switch" menu of the user's orgs and "Create organization" with its dialog. A pick switches here
// (`setActive`, then a reload or the org's region); a new org is created, then switched to.
// The sidebar's namespace submenu stays with the shell's port.

export const OrgSwitcherLayout = UiSchema.TaggedEnum({
	WorkspaceCard: {},
	/** "Open in <region>" (`openHref`, absent when that region has no app URL) beside "Switch organization". */
	RegionActions: { openHref: Schema.NullOr(Schema.String), openLabel: Schema.String },
	/** The onboarding header's trigger: the org's avatar and name, opening below, end-aligned. */
	Header: {},
	/** The sidebar header's row: the org's avatar, name and pin (or "Organization"), opening to the right. */
	Sidebar: { imageUrl: Schema.String, pinned: Schema.NullOr(Schema.String), regionSuffix: Schema.String },
})
export type OrgSwitcherLayout = typeof OrgSwitcherLayout.Type

export const OrgSwitcherProps = Schema.Struct({
	/** The menu's id; the create dialog is `<id>-create`. */
	id: Schema.String,
	memberships: Schema.Array(ClerkOrganization),
	activeOrgId: Schema.NullOr(Schema.String),
	/** The card's name: the active org's, or "Current workspace". */
	name: Schema.String,
	/** Where the trigger sits: the workspace card (default), or the wrong-region notice's actions. */
	layout: Schema.optional(OrgSwitcherLayout),
	/** The sidebar's namespace submenu, after "Create organization". */
	namespaceScope: Schema.optional(NamespaceScope),
	/** Starts with the menu open (a lab state). */
	initialMenuOpen: Schema.optional(Schema.Boolean),
	/** Starts with the create dialog open (a lab state). */
	initialCreateOpen: Schema.optional(Schema.Boolean),
})
export type OrgSwitcherProps = typeof OrgSwitcherProps.Type

type H = Html.H<OrgSwitcherMessage>

const CreateDialog = (h: H, dialogId: string, model: OrgSwitcherModel) =>
	Dialog(h, {
		key: dialogId,
		props: { id: dialogId, kind: "dialog", open: model.isCreateOpen, hasTrigger: false },
		onEmit: (event) =>
			event._tag === "RequestedClose" ? OrgSwitcherMessage.RequestedCloseCreate() : undefined,
		view: (dialog) => {
			const actions = CreateActions(h, model)
			return (
				DialogPortal(h, dialog, { className: "sm:max-w-md", hasDescription: true })?.children(
					h.form
						.class("contents")
						.on("submit", OrgSwitcherMessage.SubmittedCreate())
						.children(
							DialogHeader(h, "dialog").children(
								DialogTitle(h, "dialog", dialogId).children("Create organization"),
								DialogDescription(h, "dialog", dialogId).children(
									"Create a new organization to collaborate with your team.",
								),
							),
							DialogPanel(h, "dialog", dialogId, { className: "space-y-4" }).children(
								CreateFields(h, dialogId, model),
							),
							DialogFooter(h, "dialog").children(
								model.isCreating ? actions.cancel : dialog.close(actions.cancel),
								actions.create,
							),
						),
				) ?? h.text("")
			)
		},
	})

/** A switch Clerk refused: the page stays on its org, so say so and offer it again. */
const SwitchFailureDialog = (h: H, id: string, model: OrgSwitcherModel) =>
	ConfirmDialog(h, {
		id: `${id}-switch-failed`,
		open: model.switchFailure !== null,
		onClose: OrgSwitcherMessage.ClosedSwitchFailure(),
		title: "Couldn't switch organization",
		description: model.switchFailure?.message,
		confirmLabel: "Try again",
		tone: "default",
		onConfirm: OrgSwitcherMessage.ClickedRetrySwitch(),
	})

type Trigger = MenuTriggerRender<OrgSwitcherMessage>

/** The workspace card: the name under "Workspace" and the "Switch" trigger, with the dialog after it. */
const WorkspaceCardLayout = (h: H, props: OrgSwitcherProps, model: OrgSwitcherModel, render: Trigger) =>
	HStack(h, {
		gap: "3",
		align: "center",
		justify: "between",
		className: "border border-border bg-surface-sunken px-3 py-2",
	}).children(
		h.div
			.class("min-w-0")
			.children(
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children("Workspace"),
				Typography(h, { size: "sm", weight: "medium", truncate: true, as: "p" }).children(props.name),
			),
		...render.withTrigger(render.trigger(Button(h, { variant: "outline", size: "sm" }, ["Switch"]))),
		CreateDialog(h, `${props.id}-create`, model),
		SwitchFailureDialog(h, props.id, model),
	)

/** The wrong-region notice's row: "Open in <region>", then "Switch organization" and the dialog. */
const RegionActionsLayout = (
	h: H,
	props: OrgSwitcherProps,
	model: OrgSwitcherModel,
	render: Trigger,
	layout: Extract<OrgSwitcherLayout, { _tag: "RegionActions" }>,
) =>
	HStack(h, { gap: "2", align: "center", wrap: true, className: "mt-6" }).children(
		layout.openHref !== null && LinkButton(h, { href: layout.openHref }, [layout.openLabel]),
		...render.withTrigger(render.trigger(Button(h, { variant: "outline" }, ["Switch organization"]))),
		CreateDialog(h, `${props.id}-create`, model),
		SwitchFailureDialog(h, props.id, model),
	)

const OPEN_STATE = "data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"

/** The sidebar header's switcher row, as the Foldkit shell's `clerkOrgSwitcher`. */
const SidebarLayout = (
	h: H,
	props: OrgSwitcherProps,
	model: OrgSwitcherModel,
	render: Trigger,
	layout: Extract<OrgSwitcherLayout, { _tag: "Sidebar" }>,
) =>
	SidebarMenu(h).children(
		SidebarMenuItem(h).children(
			...render.withTrigger(
				render.trigger(
					SidebarMenuTriggerButton(h, {
						size: "lg",
						className: OPEN_STATE,
						slot: "dropdown-menu-trigger",
					}).children(
						OrgAvatar(h, props.name, undefined, layout.imageUrl),
						IdentityLabel(h).children(
							Typography(h, { weight: "medium", truncate: true })
								.attr("title", props.name)
								.children(props.name),
							layout.pinned === null
								? Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
										...(layout.regionSuffix === ""
											? ["Organization"]
											: ["Organization", layout.regionSuffix]),
									)
								: Typography(h, { size: "xs", truncate: true }).children(
										Typography(h, { tone: "primary", weight: "medium" }).children(
											layout.pinned,
										),
										Typography(h, { tone: "muted" }).children(layout.regionSuffix),
									),
						),
						Icon(h, "ChevronExpandYIcon", { size: 16, className: "ml-auto" }),
					),
				),
			),
			CreateDialog(h, `${props.id}-create`, model),
			SwitchFailureDialog(h, props.id, model),
		),
	)

/** The onboarding header's trigger: an outline button with the org's avatar and name. */
const HeaderLayout = (h: H, props: OrgSwitcherProps, model: OrgSwitcherModel, render: Trigger) =>
	// One box-less wrapper: the trigger, its focus guards and the dialog sit in the header row.
	h.div
		.class("contents")
		.children(
			...render.withTrigger(
				render.trigger(
					Button(h, { variant: "outline", size: "sm", className: "pl-1.5" }, [
						OrgAvatar(h, props.name, "size-5"),
						Typography(h, { truncate: true, className: "max-w-40" })
							.attr("title", props.name)
							.children(props.name),
						Icon(h, "ChevronExpandYIcon", { className: "ml-0.5 text-muted-foreground" }),
					]),
				),
			),
			CreateDialog(h, `${props.id}-create`, model),
			SwitchFailureDialog(h, props.id, model),
		)

/** The trigger in its layout, its menu, and the create dialog beside the trigger. */
export const OrgSwitcherView = (h: H, props: OrgSwitcherProps, model: OrgSwitcherModel) => {
	const layout = props.layout ?? OrgSwitcherLayout.WorkspaceCard()
	return Menu(h, {
		props: {
			id: props.id,
			side: layout._tag === "Sidebar" ? "right" : "bottom",
			align: layout._tag === "WorkspaceCard" || layout._tag === "Header" ? "end" : "start",
			sideOffset: 4,
			initialOpen: props.initialMenuOpen,
			reportsOpen: layout._tag === "Sidebar",
		},
		onEmit: (event) => {
			switch (event._tag) {
				case "SelectedItem":
					return OrgSwitcherMessage.PickedMenuItem({ value: event.value })
				case "SelectedSubmenuItem":
					return OrgSwitcherMessage.PickedSubmenuItem({ value: event.value })
				case "ChangedOpen":
					return OrgSwitcherMessage.ChangedMenuOpen({ open: event.open })
				default:
					return undefined
			}
		},
		view: (menu) =>
			MenuView(h, menu, {
				entries: [
					...switcherEntries(h, props.memberships, props.activeOrgId),
					...(props.namespaceScope === undefined
						? []
						: [
								{ _tag: "Separator" } as const,
								namespaceSubmenu(h, props.id, props.namespaceScope, model.namespaceQuery),
							]),
				],
				className: "min-w-56",
				toView: (render) => {
					switch (layout._tag) {
						case "WorkspaceCard":
							return WorkspaceCardLayout(h, props, model, render)
						case "RegionActions":
							return RegionActionsLayout(h, props, model, render, layout)
						case "Header":
							return HeaderLayout(h, props, model, render)
						case "Sidebar":
							return SidebarLayout(h, props, model, render, layout)
					}
				},
			}),
	})
}

const closedCreate = { isCreateOpen: false, name: "", region: currentRegion, errorMessage: null }

const OrgSwitcherDef = Html.component({
	name: "OrgSwitcher",
	props: OrgSwitcherProps,
	model: OrgSwitcherModel,
	message: OrgSwitcherMessage,
	events: OrgSwitcherEvents,
})

/** The switcher with no requests wired: tests and labs give its two Commands fakes. */
export const OrgSwitcherNoDeps = OrgSwitcherDef.make({
	init: ($) => ({ ...initialOrgSwitcher, isCreateOpen: $.props.initialCreateOpen ?? false }),
	update: {
		PickedMenuItem: ($, { value }) => {
			if (value === CREATE_VALUE) return $.evolve({ isCreateOpen: true })
			if (!Str.startsWith(ORG_PREFIX)(value)) return $.model
			const orgId = Str.slice(ORG_PREFIX.length)(value)
			const picked = Arr.findFirst($.props.memberships, (organization) => organization.id === orgId)
			return orgId === $.props.activeOrgId || picked._tag === "None"
				? $.model
				: $.run(SwitchOrganization.make({ orgId, targetUrl: switchTargetOf(picked.value) }))
		},
		// A create in flight keeps the dialog; a close empties the form for next time.
		RequestedCloseCreate: ($) => ($.model.isCreating ? $.model : $.evolve(closedCreate)),
		ChangedName: ($, { value }) => $.evolve({ name: value }),
		PickedRegion: ($, { value }) =>
			$.model.isCreating ? $.model : $.evolve({ region: parseMapleRegion(value) }),
		MovedRegion: ($, { value }) =>
			$.model.isCreating
				? $.model
				: $.evolve({ region: parseMapleRegion(value) }).run(
						focusRadio(
							`${$.props.id}-create-region-${value}`,
							OrgSwitcherMessage.CompletedFocusRegion(),
						),
					),
		SubmittedCreate: ($) =>
			$.model.isCreating || Str.trim($.model.name) === ""
				? $.model
				: $.evolve({ isCreating: true, errorMessage: null }).run(
						CreateOrganization.make({ name: $.model.name, region: $.model.region }),
					),
		// Stays pending while the page reloads onto the new org.
		SucceededCreateOrganization: ($, { orgId }) =>
			$.run(SwitchOrganization.make({ orgId, targetUrl: createdTargetOf($.model.region) })),
		FailedCreateOrganization: ($, { message }) => $.evolve({ isCreating: false, errorMessage: message }),
		CompletedSwitchOrganization: ($) => $.model,
		// After a create the org exists, so its form closes rather than offering to make a second one.
		FailedSwitchOrganization: ($, { orgId, targetUrl, message }) =>
			$.evolve({
				...($.model.isCreating ? closedCreate : undefined),
				isCreating: false,
				switchFailure: { orgId, targetUrl, message },
			}),
		ClosedSwitchFailure: ($) => $.evolve({ switchFailure: null }),
		ClickedRetrySwitch: ($) => {
			const failure = $.model.switchFailure
			return failure === null
				? $.model
				: $.evolve({ switchFailure: null }).run(
						SwitchOrganization.make({ orgId: failure.orgId, targetUrl: failure.targetUrl }),
					)
		},
		CompletedFocusRegion: ($) => $.model,
		ChangedNamespaceQuery: ($, { value }) => $.evolve({ namespaceQuery: value }),
		PickedSubmenuItem: ($, { value }) =>
			$.emit(OrgSwitcherEvents.PickedNamespace({ namespace: namespaceOfValue(value) })),
		// Each opening starts the namespace search empty, and the root reads the namespaces.
		ChangedMenuOpen: ($, { open }) =>
			open ? $.evolve({ namespaceQuery: "" }).emit(OrgSwitcherEvents.OpenedMenu()) : $.model,
	},
	view: (h, model) => OrgSwitcherView(h, h.props, model),
})

/** The switcher with Clerk's `setActive` and the API's org creation. */
export const OrgSwitcher = OrgSwitcherNoDeps.pipe(
	Component.provide([SwitchOrganization.layer, CreateOrganization.layer]),
)
