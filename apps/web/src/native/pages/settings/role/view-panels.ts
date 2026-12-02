// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The role editor's tab panels: the namespace limit, the permission list and who holds the role. */
import * as Policy from "@maple/domain/policy"
import type { Html } from "@effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { Combobox } from "@maple/views/kit/Combobox"
import { ComboboxChipsView } from "@maple/views/kit/ComboboxView"
import {
	Empty,
	EmptyContent,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyMessage,
	EmptyTitle,
} from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Field, FieldDescription, FieldError, FieldLabel, type FieldState } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { RoleKey } from "@maple/domain/http"
import { ListToolbar } from "../../../kit/ListToolbar"
import { SwitchRow } from "../../../kit/SwitchRow"
import { findRole, membersHref, namespacesLabel, type RoleEntry } from "../roles/roles"
import { HolderLabel } from "../roles/view-parts"
import {
	compareKeyOf,
	type Ctx,
	currentDraft,
	isEditable,
	isNamespaceListFailed,
	namespaceChoices,
} from "./derive"
import { entriesOf, type PermissionFilter, RoleEditorMessage as Msg } from "./model"
import { compareSummary, GroupPanel } from "./view-rows"

type H = Html.H<Msg>

// Namespaces

const IDLE: FieldState = {
	isInvalid: false,
	isDirty: false,
	isFilled: false,
	isFocused: false,
	isTouched: false,
}

const NAMESPACE_IDS = {
	control: "role-namespaces-input",
	label: "role-namespaces-label",
	error: "role-namespaces-error",
	description: "role-namespaces-description",
}

const NamespacePicker = (h: H, ctx: Ctx) => {
	const { namespaces } = currentDraft(ctx)
	const isOverLimit = namespaces.length > Policy.MAX_ROLE_NAMESPACES
	const state: FieldState = {
		...IDLE,
		isFilled: namespaces.length > 0,
		isInvalid: namespaces.length === 0 || isOverLimit,
	}
	const items = namespaceChoices(ctx)
	const isTyped = ctx.model.typedNamespace !== ""
	return Field(h, { state }).children(
		FieldLabel(h, { ids: NAMESPACE_IDS, state }).children("Namespaces"),
		Combobox(h, {
			key: "role-namespaces",
			props: {
				id: "role-namespaces",
				mode: "multiple",
				items,
				selected: namespaces,
				// Read once, at mount: a page restored with text typed reopens on it.
				initialInput: isTyped ? ctx.model.typedNamespace : undefined,
				initialOpen: isTyped ? true : undefined,
			},
			// The chips mirror the draft: the combobox's own selection is replaced by the draft's.
			onEmit: (event) =>
				event._tag === "ChangedSelection"
					? Msg.ChangedNamespaces({ selected: event.selected })
					: event._tag === "ChangedInput"
						? Msg.TypedNamespace({ value: event.value })
						: undefined,
			view: (combobox) =>
				h.div.class("sm:max-w-md").children(
					ComboboxChipsView(h, combobox, {
						items,
						ariaLabelledBy: NAMESPACE_IDS.label,
						ariaDescribedBy: NAMESPACE_IDS.description,
						placeholder:
							namespaces.length === 0 ? "Choose or type a namespace…" : "Add namespace…",
						emptyText: isNamespaceListFailed(ctx)
							? "Couldn't load the namespaces. Type one's exact name."
							: "No namespaces reported in the last 7 days. Type one's exact name.",
					}),
				),
		}),
		state.isInvalid &&
			FieldError(h, { ids: NAMESPACE_IDS, state }).children(
				isOverLimit
					? `A role can name up to ${Policy.MAX_ROLE_NAMESPACES} namespaces.`
					: "Choose at least one namespace.",
			),
		FieldDescription(h, { ids: NAMESPACE_IDS, state }).children(
			"Matches the service.namespace resource attribute exactly. Telemetry sent without one is in no namespace, so this role does not read it.",
		),
	)
}

const LIMIT_DESCRIPTION =
	"Members read traces, logs, metrics and services from the namespaces you choose, and nothing else. Pages that need every namespace, like alerts, dashboards and Maple AI, stay closed to them. A chat bot in Slack or Hazel still answers anyone in its channel."

/** A custom role's namespace limit: a switch to edit, a sentence to read. Built-in roles read everything. */
const NamespaceSection = (h: H, ctx: Ctx, role: RoleEntry) => {
	if (role.isBuiltIn) return []
	const draft = currentDraft(ctx)
	if (!isEditable(ctx))
		return draft.isLimited
			? [
					Alert(h, { variant: "info", role: "status" }).children(
						Icon(h, "LockIcon"),
						AlertTitle(h).children(`Limited to ${namespacesLabel(draft.namespaces)}`),
						AlertDescription(h).children(
							"Members on this role read telemetry only from these namespaces.",
						),
					),
				]
			: []
	return [
		Panel(h).children(
			SwitchRow(h, {
				id: "role-limit",
				className: "p-4",
				label: "Limit to namespaces",
				description: LIMIT_DESCRIPTION,
				isChecked: draft.isLimited,
				isDisabled: ctx.model.isSaving,
				onToggle: Msg.ToggledLimit(),
			}).children(draft.isLimited && NamespacePicker(h, ctx)),
		),
	]
}

// Permissions

const SHOW_OPTIONS: ReadonlyArray<{ value: PermissionFilter; label: string }> = [
	{ value: "all", label: "All" },
	{ value: "granted", label: "Granted" },
	{ value: "sensitive", label: "Sensitive" },
]

const compareRole = (ctx: Ctx): Option.Option<RoleEntry> =>
	findRole(entriesOf(ctx.model, ctx.queries), compareKeyOf(ctx))

const CompareSelect = (h: H, ctx: Ctx, role: RoleEntry) => {
	const entries = entriesOf(ctx.model, ctx.queries)
	const list = Arr.flatMap(entries, (entry): ReadonlyArray<SelectEntry> =>
		entry.key === role.key ? [] : [{ _tag: "Item", item: { value: entry.key, label: entry.name } }],
	)
	return HStack(h, { gap: "2" }).children(
		Option.match(compareRole(ctx), {
			onNone: () => null,
			onSome: (compared) =>
				Typography(h, { size: "xs", tone: "muted", numeric: true })
					.attr("aria-live", "polite")
					.children(compareSummary(ctx, role, compared)),
		}),
		Typography(h, { size: "xs", tone: "muted", as: "span" })
			.attr("id", "role-compare-label")
			.children("Compare with"),
		Select(h, {
			key: "role-compare",
			props: { id: "role-compare", value: compareKeyOf(ctx), entries: list },
			onEmit: { ChangedValue: ({ value }) => Msg.PickedCompare({ value }) },
			view: (select) =>
				h.div.class("contents").children(
					SelectView(h, select, {
						entries: list,
						labelledBy: "role-compare-label",
						size: "sm",
						className: "w-36",
						renderValue: (value) => [
							Option.match(findRole(entries, value), {
								onNone: () => value,
								onSome: (entry) => entry.name,
							}),
						],
					}),
				),
		}),
	)
}

export const PermissionsPanel = (h: H, ctx: Ctx, role: RoleEntry) => {
	const compared = compareRole(ctx)
	const groups = Arr.flatMap(Policy.permissionGroups, (group) => GroupPanel(h, ctx, role, group, compared))
	return [
		VStack(h, { gap: "3", className: "pt-4" }).children(
			...NamespaceSection(h, ctx, role),
			ListToolbar(h, {
				className: "pb-0",
				leading: SegmentedSelect(h, {
					options: SHOW_OPTIONS,
					value: ctx.model.show,
					onChange: (show) => Msg.ChangedShow({ show }),
					size: "sm",
					ariaLabel: "Show",
				}),
				trailing: [
					SearchInput(h, {
						id: "role-permission-filter",
						value: ctx.model.filter,
						placeholder: "Filter permissions…",
						ariaLabel: "Filter permissions",
						size: "sm",
						className: "w-56",
						onInput: (value) => Msg.ChangedFilter({ value }),
						onClear: Msg.ClearedFilter(),
					}),
					CompareSelect(h, ctx, role),
				],
			}),
			...(groups.length === 0 ? [EmptyMessage(h).children("No permissions match")] : groups),
		),
	]
}

// Members

const MembersEmpty = (h: H, role: RoleEntry) =>
	Empty(h).children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "UserIcon")),
			EmptyTitle(h).children(`No one holds ${role.name} yet`),
			EmptyDescription(h).children(
				"Assign it from the Members page. A member holds one role at a time.",
			),
		),
		EmptyContent(h).children(
			LinkButton(h, { size: "sm", variant: "outline", href: membersHref() }, ["Open Members page"]),
		),
	)

const isRoleKey = Schema.is(RoleKey)

const MembersBody = (h: H, ctx: Ctx, role: RoleEntry) => {
	// A key that names no role has none to read.
	if (!isRoleKey(ctx.props.roleId)) return MembersEmpty(h, role)
	const members = ctx.queries.members
	if (AsyncResult.isSuccess(members))
		return members.value.members.length === 0
			? MembersEmpty(h, role)
			: DividedList(h, { as: "ul", bordered: true }).children(
					Arr.map(members.value.members, (member) =>
						h.li.key(member.userId).class("px-3 py-2.5").children(HolderLabel(h, member)),
					),
				)
	if (AsyncResult.isFailure(members) && !members.waiting)
		return ErrorState(h, {
			variant: "row",
			failure: Option.getOrElse(AsyncResult.error(members), () => toLoadFailure(members.cause)),
			title: "Couldn't load who holds it",
		})
	return Skeleton(h, { className: "h-24 w-full" })
}

export const MembersPanel = (h: H, ctx: Ctx, role: RoleEntry) => [
	h.div.class("pt-4").children(MembersBody(h, ctx, role)),
]
