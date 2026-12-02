// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Parity tests' workspace: what the Foldkit onboarding container hands a screen, and the same as a prop. */
import { button } from "@maple/views/ui/button"
import { Option } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import * as Onboarding from "../../../page/onboarding"
import { selfHostedWorkspace, workspaceCard } from "../../../page/onboarding/workspace"
import * as FoldkitSwitcher from "../../../shell/clerk-org-switcher"
import * as FoldkitSwitcherView from "../../../shell/clerk-org-switcher-view"
import { ORGS } from "../../kit/org-switcher-fixtures"
import { Workspace } from "./workspace"

export type WorkspaceKind = "self-hosted" | "clerk"

/** `selfHostedWorkspace`, or `clerkWorkspace` with the switcher closed, as `page/onboarding/view` draws it. */
export const foldkitWorkspace = (h: HtmlBuilder<Onboarding.Message>, kind: WorkspaceKind): Html =>
	kind === "self-hosted"
		? selfHostedWorkspace(h, Option.some("org_selfhosted"))
		: h.submodel({
				slotId: "onboarding-org-switcher",
				model: FoldkitSwitcher.init("onboarding-org-switcher"),
				view: FoldkitSwitcherView.view,
				viewInputs: {
					memberships: ORGS,
					activeOrgId: Option.some(ORGS[0].id),
					align: "end",
					toView: ({ trigger, withTrigger }) =>
						workspaceCard(
							h,
							ORGS[0].name,
							withTrigger(
								button(h, { variant: "outline", size: "sm", attributes: trigger }, [
									"Switch",
								]),
							),
						),
				},
				toParentMessage: Onboarding.toSwitcher,
			})

export const nativeWorkspace = (kind: WorkspaceKind): Workspace =>
	kind === "self-hosted"
		? Workspace.SelfHosted({ orgId: "org_selfhosted" })
		: Workspace.Clerk({ memberships: ORGS, activeOrgId: ORGS[0].id, name: ORGS[0].name })
