/** The role editor's view: title, details, the permissions and members tabs, and the save bar. */
import * as Policy from "@maple/domain/policy"
import type { Html } from "effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Grid } from "@maple/views/kit/Grid"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { TabsView } from "@maple/views/kit/Tabs"
import { Typography } from "@maple/views/kit/Typography"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { denialReason } from "../../../kit/session-grants"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitle, DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { GatedControl } from "../../../kit/GatedControl"
import { SaveBar } from "../../../kit/SaveBar"
import { RoleCreateDialog } from "../roles/create-view"
import {
	hasNamespaceLimit,
	isValidRoleDescription,
	isValidRoleName,
	memberCountLabel,
	type RoleEntry,
} from "../roles/roles"
import { RoleTextField, RoleTypeBadge } from "../roles/view-parts"
import {
	type Ctx,
	currentDraft,
	isEditable,
	hasSaveToFinish,
	isValidDraft,
	roleOf,
	unsavedChanges,
} from "./derive"
import { canManageRoles, entriesOf, grantsOf, RoleEditorMessage as Msg, TABS } from "./model"
import { MembersPanel, PermissionsPanel } from "./view-panels"

type H = Html.H<Msg>

/** "2 namespaces" on a role limited to the namespaces it names, as the Roles tab's `NamespaceLimitBadge`. */
const LimitBadge = (h: H, role: RoleEntry) =>
	Badge(h, { variant: "meta", size: "sm" }).children(
		`${role.namespaces.length} ${role.namespaces.length === 1 ? "namespace" : "namespaces"}`,
	)

const TitleBlock = (h: H, role: RoleEntry) =>
	DetailTitle(h, {
		kind: ["Role"],
		title: [role.name],
		adornment: [
			RoleTypeBadge(h, role.isBuiltIn),
			...(hasNamespaceLimit(role) ? [LimitBadge(h, role)] : []),
		],
		meta: [Typography(h, { size: "xs", tone: "muted" }).children(memberCountLabel(role.memberCount))],
	})

const DuplicateAction = (h: H, ctx: Ctx) =>
	GatedControl(h, { grants: grantsOf(ctx.queries) }, "roles:manage", (isDisabled) => {
		const button = Button(h, { size: "sm", isDisabled }, [
			Icon(h, "CopyIcon").attr("data-icon", "inline-start"),
			"Duplicate to customize",
		])
		return isDisabled ? button : button.on("click", Msg.ClickedDuplicate())
	})

const DetailsFields = (h: H, ctx: Ctx) => {
	const draft = currentDraft(ctx)
	const isEditing = isEditable(ctx)
	return Grid(h, { cols: 1, sm: 2, gap: "4" }).children(
		RoleTextField(h, {
			id: "role-name",
			label: "Name",
			value: draft.name,
			isDisabled: !isEditing || ctx.model.isSaving,
			isInvalid: isEditing && !isValidRoleName(draft.name),
			maxLength: Policy.CUSTOM_ROLE_NAME_MAX,
			onInput: (value) => Msg.ChangedName({ value }),
		}),
		RoleTextField(h, {
			id: "role-description",
			label: "Description",
			value: draft.description,
			isDisabled: !isEditing || ctx.model.isSaving,
			isInvalid: isEditing && !isValidRoleDescription(draft.description),
			description: "Shown in the role picker.",
			maxLength: Policy.CUSTOM_ROLE_DESCRIPTION_MAX,
			onInput: (value) => Msg.ChangedDescription({ value }),
		}),
	)
}

const RoleTabs = (h: H, ctx: Ctx, role: RoleEntry) =>
	TabsView(h, {
		key: "role-editor-tabs",
		idBase: 0,
		values: TABS,
		selected: ctx.model.tab,
		onSelect: (value) => Msg.PickedTab({ value }),
		variant: "underline",
		labels: [`Permissions ${currentDraft(ctx).permissions.length}`, `Members ${role.memberCount}`],
		ariaLabel: role.name,
		hasPanel: () => true,
		panel: (value) => (value === "members" ? MembersPanel(h, ctx, role) : PermissionsPanel(h, ctx, role)),
	})

const UnsavedBar = (h: H, ctx: Ctx, role: RoleEntry) =>
	SaveBar(h, {
		isDirty: unsavedChanges(ctx) > 0 || hasSaveToFinish(ctx),
		isPending: ctx.model.isSaving,
		...(hasSaveToFinish(ctx)
			? { context: "Some members may still have the old permissions. Save again to finish." }
			: {
					changeCount: unsavedChanges(ctx),
					context: `Applies to ${memberCountLabel(role.memberCount)} on their next request.`,
				}),
		onDiscard: Msg.ClickedDiscard(),
		onSave: Msg.ClickedSave(),
		saveLabel: "Save role",
		isSaveDisabled: !isValidDraft(currentDraft(ctx)),
	})

/** Built-in roles are fixed presets: say so up front, and point at duplicating one to change it. */
const BuiltInBanner = (h: H) =>
	Alert(h, { variant: "info", role: "status" }).children(
		Icon(h, "LockIcon"),
		AlertTitle(h).children("Built-in role, read-only"),
		AlertDescription(h).children(
			"Maple manages this role's permissions, so they can't be changed. Duplicate it to make a custom role you can edit.",
		),
	)

const ReadOnlyNote = (h: H, ctx: Ctx, role: RoleEntry) =>
	role.isBuiltIn
		? [BuiltInBanner(h)]
		: canManageRoles(grantsOf(ctx.queries))
			? []
			: [Typography(h, { size: "xs", tone: "muted", as: "p" }).children(denialReason("roles:manage"))]

const DuplicateDialog = (h: H, ctx: Ctx) => {
	const { create } = ctx.model
	return RoleCreateDialog(h, {
		id: "role-duplicate",
		isOpen: create.isOpen,
		name: create.name,
		description: create.description,
		template: create.template,
		isCreating: create.isCreating,
		error: create.error,
		entries: entriesOf(ctx.model, ctx.queries),
		onClose: Msg.ClosedCreate(),
		onName: (value) => Msg.ChangedCreateName({ value }),
		onDescription: (value) => Msg.ChangedCreateDescription({ value }),
		onTemplate: (value) => Msg.ChangedTemplate({ value }),
		onSubmit: Msg.SubmittedCreate(),
	})
}

export const roleEditorView = (h: H, ctx: Ctx) => {
	const list = ctx.queries.list
	if (AsyncResult.isFailure(list) && !list.waiting)
		return DashboardPage(h, { title: "Role", width: "settings" }, [
			ErrorState(h, {
				failure: Option.getOrElse(AsyncResult.error(list), () => toLoadFailure(list.cause)),
				title: "Couldn't load the role",
				onRetry: Msg.ClickedRetry(),
			}),
		])
	if (!AsyncResult.isSuccess(list))
		return DashboardPage(h, { titleContent: DetailTitleSkeleton(h), width: "settings" }, [
			Skeleton(h, { className: "h-16 w-full" }),
			Skeleton(h, { className: "h-80 w-full" }),
		])
	return Option.match(roleOf(ctx), {
		onNone: () =>
			DashboardPage(h, { title: "Role", width: "settings" }, [
				Alert(h, { variant: "warn" }).children(
					Icon(h, "CircleWarningIcon"),
					AlertTitle(h).children("This role doesn't exist"),
				),
			]),
		onSome: (role) =>
			DashboardPage(
				h,
				{
					titleContent: TitleBlock(h, role),
					actions: role.isBuiltIn ? DuplicateAction(h, ctx) : undefined,
					width: "settings",
				},
				[
					VStack(h, { gap: "6" }).children(
						...ReadOnlyNote(h, ctx, role),
						DetailsFields(h, ctx),
						RoleTabs(h, ctx, role),
						...UnsavedBar(h, ctx, role),
					),
					DuplicateDialog(h, ctx),
				],
			),
	})
}
