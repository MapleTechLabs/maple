// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Option } from "effect"
import type { ShellClerk } from "../../native/root/shell/state"
import { AppRoute } from "../../route"
import { labShellPage } from "../native-lab"
import { nativeShellLab } from "../native-shell-lab"
import { ShellNoteLab } from "../shell-pieces-lab"

// `/lab/ios-app-prompt`: the sidebar's iPhone app card, for a signed-in user who has not closed it.
// Dismiss writes this fixture user's key, so a reload keeps it closed until the key is removed.

const LAB_CLERK: ShellClerk = {
	maybeUserId: Option.some("user_lab"),
	maybeUser: Option.some({ fullName: "Ada Lovelace", email: "ada@example.com", imageUrl: "" }),
	maybeOrganization: Option.none(),
	memberships: [],
	customer: undefined,
	customerReadAtMs: 0,
	maybeGrants: Option.none(),
}

export const lab = nativeShellLab("iPhone app prompt", {
	path: "/lab/ios-app-prompt",
	items: ["open"],
	route: AppRoute.NotFound({ path: "/lab/ios-app-prompt" }),
	orgId: "org_lab_ios_app_prompt",
	clerk: LAB_CLERK,
	stateBar: false,
	page: () =>
		labShellPage(
			"LabIosAppPrompt",
			ShellNoteLab,
			{ note: "The card sits over the sidebar's footer rows." },
			[{ label: "Lab" }, { label: "iPhone app prompt" }],
		),
})
