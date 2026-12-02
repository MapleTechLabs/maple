// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Members tab's invite button, drawn in the settings page header beside the `<h1>`. */
import type * as Policy from "@maple/domain/policy"
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { GatedControl } from "../../../kit/GatedControl"

/** Locked with the `members:manage` denial for a viewer who cannot invite. */
export const MembersHeaderActions = <M>(
	h: Html.H<M>,
	options: Readonly<{ grants: ReadonlyArray<Policy.Permission>; onInvite: M }>,
) =>
	GatedControl(h, options, "members:manage", (isDisabled) => {
		const button = Button(h, { size: "sm", isDisabled }, [
			Icon(h, "PlusIcon").attr("data-icon", "inline-start"),
			"Invite member",
		])
		return isDisabled ? button : button.on("click", options.onInvite)
	})
