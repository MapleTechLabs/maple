// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { LockedControl } from "@maple/views/kit/LockedControl"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { Array as Arr } from "effect"
import { denialReason, denialTooltip, type Grants } from "../../page/kit/session-grants"

// `GatedControl`, `GatedSwitch` and `GatedLinkButton` (Effect UI), as `page/kit/session-grants`'
// `gatedControl` and `page/kit/gated-controls`' `gatedSwitch` and `gatedLinkButton`.

/**
 * A control behind `permission`: enabled when the viewer holds it, else drawn disabled with the
 * denial as its tooltip, so people see what exists and who can use it instead of a gap.
 */
export const GatedControl = <M>(
	h: Html.H<M>,
	model: Grants,
	permission: Policy.Permission,
	control: (isDisabled: boolean) => View.Content<M>,
	options: Readonly<{ className?: string | undefined }> = {},
): View.Content<M> =>
	Policy.can(model.grants, permission)
		? control(false)
		: LockedControl(h, denialReason(permission), control(true), {
				...options,
				tooltip: denialTooltip(permission),
			})

/** A page header's "+ Label" button behind `permission`, locked with the denial for a viewer without it. */
export const GatedButton = <M>(
	h: Html.H<M>,
	options: Readonly<{
		grants: ReadonlyArray<Policy.Permission>
		permission: Policy.Permission
		label: string
		onClick: M
	}>,
): View.Content<M> =>
	GatedControl(h, options, options.permission, (isDisabled) => {
		const button = Button(h, { size: "sm", isDisabled }, [
			Icon(h, "PlusIcon").attr("data-icon", "inline-start"),
			options.label,
		])
		return isDisabled ? button : button.on("click", options.onClick)
	})

/**
 * A `SwitchControl`'s parts behind `permission`, as `page/kit/gated-controls`' `gatedSwitch`: for a
 * viewer without it the track (drawn disabled by the caller) carries the denial, and the hidden
 * input stays outside the hover target.
 */
export const GatedSwitch = <M>(
	h: Html.H<M>,
	model: Grants,
	permission: Policy.Permission,
	parts: ReadonlyArray<View.Content<M>>,
): ReadonlyArray<View.Content<M>> =>
	Policy.can(model.grants, permission)
		? parts
		: Arr.map(parts, (part, index) =>
				index === 0
					? LockedControl(h, denialReason(permission), part, { tooltip: denialTooltip(permission) })
					: part,
			)

/** A link button behind `permission`: a plain locked button for a viewer without it, since a disabled link still follows. */
export const GatedLinkButton = <M>(
	h: Html.H<M>,
	model: Grants,
	permission: Policy.Permission,
	options: Readonly<{
		href: string
		size?: "sm" | undefined
		variant?: "outline" | "ghost" | undefined
		className?: string | undefined
	}>,
	children: ReadonlyArray<View.Content<M> | string>,
): View.Content<M> =>
	GatedControl(h, model, permission, (isDisabled) =>
		isDisabled
			? Button(
					h,
					{
						size: options.size,
						variant: options.variant,
						className: options.className,
						isDisabled,
					},
					children,
				)
			: LinkButton(
					h,
					{
						href: options.href,
						size: options.size,
						variant: options.variant,
						className: options.className,
					},
					children,
				),
	)

/**
 * Menu entries behind `permission`, as `page/kit/gated-controls`' `gatedEntries`: for a viewer
 * without it every item but the read-only ones is disabled and says why.
 */
export const GatedMenuEntries = <M>(
	model: Grants,
	permission: Policy.Permission,
	entries: ReadonlyArray<MenuEntry<M>>,
	readOnly: ReadonlyArray<string> = [],
): ReadonlyArray<MenuEntry<M>> => {
	if (Policy.can(model.grants, permission)) return entries
	const reason = denialReason(permission)
	return Arr.map(entries, (entry): MenuEntry<M> =>
		entry._tag === "Item" && !readOnly.includes(entry.value)
			? { ...entry, isDisabled: true, tooltip: { content: [reason] } }
			: entry,
	)
}
