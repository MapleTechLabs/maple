// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Parity tests' workspace, as the root hands it to a screen. */
import { ORGS } from "../../kit/org-switcher-fixtures"
import { Workspace } from "./workspace"

export type WorkspaceKind = "self-hosted" | "clerk"

export const nativeWorkspace = (kind: WorkspaceKind): Workspace =>
	kind === "self-hosted"
		? Workspace.SelfHosted({ orgId: "org_selfhosted" })
		: Workspace.Clerk({ memberships: ORGS, activeOrgId: ORGS[0].id, name: ORGS[0].name })
