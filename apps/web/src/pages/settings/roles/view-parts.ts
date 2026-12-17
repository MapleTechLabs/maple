// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Pieces the Roles tab, its create dialog and the role editor draw. */
import type { RoleMemberResponse } from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { Field, FieldDescription, FieldInput, FieldLabel, type FieldState } from "@maple/views/kit/Field"
import { Icon } from "@maple/views/kit/Icon"
import { Meter } from "@maple/views/kit/Meter"
import { PersonLabel } from "@maple/views/kit/PersonAvatar"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { hasNamespaceLimit, PERMISSION_TOTAL, permissionCountLabel, type RoleEntry } from "./roles"
import { Option } from "effect"

/** "Built-in" with a lock, or "Custom": the same quiet chip, since neither is a status. */
export const RoleTypeBadge = <M>(h: Html.H<M>, isBuiltIn: boolean) =>
	isBuiltIn
		? Badge(h, { variant: "meta", size: "sm" }).children(Icon(h, "LockIcon"), "Built-in")
		: Badge(h, { variant: "meta", size: "sm" }).children("Custom")

/** "2 namespaces" on a role that reads only the namespaces it names; nothing on any other. */
export const NamespaceLimitBadge = <M>(h: Html.H<M>, role: Pick<RoleEntry, "namespaces">) =>
	hasNamespaceLimit(role) &&
	Badge(h, { variant: "meta", size: "sm" }).children(
		`${role.namespaces.length} ${role.namespaces.length === 1 ? "namespace" : "namespaces"}`,
	)

/** "All 49" or "16 of 49" over a thin meter, the same tone for every role. */
export const PermissionMeter = <M>(h: Html.H<M>, count: number) =>
	HStack(h, { gap: "2.5" }).children(
		Typography(h, { size: "xs", tone: "foreground", numeric: true, className: "w-14 shrink-0" }).children(
			permissionCountLabel(count),
		),
		Meter(h, { value: count, max: PERMISSION_TOTAL, tone: "neutral", className: "w-16" }),
	)

/** Someone who holds a role: avatar, name (their email or username when they set none) and identifier. */
export const HolderLabel = <M>(h: Html.H<M>, member: RoleMemberResponse) =>
	PersonLabel(h, {
		name: member.name ?? member.identifier,
		imageUrl: member.imageUrl ?? undefined,
		detail: member.identifier,
	})

/** A labelled text input whose value lives in the owner's Model. */
export const RoleTextField = <M>(
	h: Html.H<M>,
	options: Readonly<{
		id: string
		label: string
		value: string
		onInput: (value: string) => M
		description?: string | undefined
		placeholder?: string | undefined
		isInvalid?: boolean | undefined
		isDisabled?: boolean | undefined
		maxLength?: number | undefined
	}>,
) => {
	const state: FieldState = {
		isInvalid: options.isInvalid ?? false,
		isDirty: false,
		isFilled: options.value !== "",
		isFocused: false,
		isTouched: false,
	}
	const base = { control: options.id, label: `${options.id}-label`, error: `${options.id}-error` }
	const ids =
		options.description === undefined ? base : { ...base, description: `${options.id}-description` }
	return Field(h, { state }).children(
		FieldLabel(h, { ids, state }).children(options.label),
		FieldInput(h, { ids, state, isDisabled: options.isDisabled })
			.attrs({
				placeholder: options.placeholder,
				maxlength: Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(options.maxLength), String),
				),
			})
			.value(options.value)
			.on("input", ({ value }) => options.onInput(value)),
		options.description !== undefined &&
			FieldDescription(h, { ids, state }).children(options.description),
	)
}
