// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Array as Arr } from "effect"
import { denialReason, denialTooltip, type Grants } from "../../page/kit/session-grants"

// `GatedControl` and `GatedSwitch` (Effect UI), as `page/kit/session-grants`' `gatedControl` and
// `page/kit/gated-controls`' `gatedSwitch`.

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
