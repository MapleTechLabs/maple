// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type * as Policy from "@maple/domain/policy"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { denialReason } from "../../page/kit/session-grants"
import { SettingsSections } from "./SettingsSection"

// What a settings or account section shows while its Clerk resource loads, the "No organization"
// state, and the admin-only notice (Effect UI), as `page/settings/kit/account-skeleton` and `members`.

export const AccountSectionSkeleton = <M>(h: Html.H<M>, children?: ReadonlyArray<View.Content<M>>) =>
	SettingsSections(h, [
		VStack(h, { gap: "3" }).children(
			h.div
				.class("space-y-1.5")
				.children(Skeleton(h, { className: "h-4 w-32" }), Skeleton(h, { className: "h-4 w-64" })),
			Panel(h, { padded: true }).children(children ?? [Skeleton(h, { className: "h-9 w-full" })]),
		),
	])

/** The "No organization" empty state the organization tabs show without an active org. */
export const NoOrganization = <M>(h: Html.H<M>, description: string) =>
	Empty(h).children(
		EmptyHeader(h).children(
			EmptyMedia(h).children(Icon(h, "UserIcon", { size: 20 })),
			EmptyTitle(h).children("No organization"),
			EmptyDescription(h).children(description),
		),
	)

/**
 * The slim notice atop a tab a viewer can see but not change, naming the `permission` the change
 * needs, as a list to spread. Only once the session says the viewer lacks it (`isKnownMember`).
 */
export const AdminOnlyNotice = <M>(
	h: Html.H<M>,
	options: Readonly<{
		isKnownMember: boolean
		permission: Policy.Permission
		adminName: string | null
		className?: string | undefined
	}>,
) => {
	if (!options.isKnownMember) return []
	const lead = denialReason(options.permission)
	return [
		Alert(h, { size: "sm", className: options.className }).children(
			Icon(h, "ShieldIcon"),
			AlertDescription(h).children(
				options.adminName === null ? lead : `${lead} Ask ${options.adminName}.`,
			),
		),
	]
}
