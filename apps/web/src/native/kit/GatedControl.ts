// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { denialReason, denialTooltip, type Grants } from "../../page/kit/session-grants"

// `GatedControl` (Effect UI), as `page/kit/session-grants`' `gatedControl`.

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
