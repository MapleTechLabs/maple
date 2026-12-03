// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The workspace card of `/cli-login` and `/mcp-authorize`: the session's org id self-hosted, or in
 * Clerk mode the active org with its switcher (`OrgSwitcher`, whose two Commands the screen provides).
 */
import { Command, UiSchema } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Effect, Schema } from "effect"
import { ClerkOrganization } from "../../../platform/clerk"
import { OrgSwitcherNoDeps } from "../../kit/OrgSwitcher"

export const Workspace = UiSchema.TaggedEnum({
	/** The session's org id (empty with none). */
	SelfHosted: { orgId: Schema.String },
	Clerk: {
		memberships: Schema.Array(ClerkOrganization),
		activeOrgId: Schema.NullOr(Schema.String),
		/** The active org's name, or "Current workspace". */
		name: Schema.String,
	},
})
export type Workspace = typeof Workspace.Type

/** The card with no switcher: a name under "Workspace". */
export const WorkspaceCard = <M>(h: Html.H<M>, name: string) =>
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
				Typography(h, { size: "sm", weight: "medium", truncate: true, as: "p" }).children(name),
			),
	)

/** The screen's workspace card; Clerk's switcher is `onboarding-org-switcher`, as the Foldkit root's. */
export const WorkspaceView = <M>(h: Html.H<M>, workspace: Workspace) =>
	Workspace.match(workspace, {
		SelfHosted: ({ orgId }) => WorkspaceCard(h, orgId),
		Clerk: ({ memberships, activeOrgId, name }) =>
			OrgSwitcherNoDeps(h, {
				props: { id: "onboarding-org-switcher", memberships, activeOrgId, name },
			}),
	})

/** A full page load off this app (an MCP client's redirect, another region's dashboard). */
export class LeaveForUrl extends Command.Service<LeaveForUrl>()("onboarding/LeaveForUrl", {
	args: { url: Schema.String },
}) {
	static readonly layer = this.toLayer(({ url }) =>
		Effect.sync(() => {
			window.location.href = url
		}),
	)
}
