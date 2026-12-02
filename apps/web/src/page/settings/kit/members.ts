// The Foldkit admin-only notice, kept for the parity test that holds the Effect UI notice to it.
import type * as Policy from "@maple/domain/policy"
import type { Html, HtmlBuilder } from "foldkit/html"
import { alert, alertDescription } from "@maple/views/ui/alert"
import { icon } from "@maple/views/ui/icon"
import { denialReason } from "../../kit/session-grants"

/** The denial for `permission`, plus "Ask <name>." when an admin's name is known. */
const adminOnlyNoticeText = (permission: Policy.Permission, adminName: string | null): string => {
	const lead = denialReason(permission)
	return adminName === null ? lead : `${lead} Ask ${adminName}.`
}

/**
 * The slim notice atop a tab a viewer can see but not change, naming the `permission` the change
 * needs. `isKnownMember`: the session read says so; while it is unknown or failed, nothing claims
 * the viewer lacks it.
 */
export const adminOnlyNotice = <M>(
	h: HtmlBuilder<M>,
	options: Readonly<{
		isKnownMember: boolean
		permission: Policy.Permission
		adminName: string | null
		className?: string
	}>,
): ReadonlyArray<Html> =>
	!options.isKnownMember
		? []
		: [
				alert(h, { size: "sm", className: options.className }, [
					icon(h, "ShieldIcon"),
					alertDescription(h, [adminOnlyNoticeText(options.permission, options.adminName)]),
				]),
			]
