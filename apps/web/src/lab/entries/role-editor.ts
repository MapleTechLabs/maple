// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { defineNativePage } from "../../native/island"
import { roleEditorPageSpec } from "../../native/pages/settings/role"
import { toggled, toggledLimit } from "../../native/pages/settings/role/derive"
import {
	type RoleEditorAnswers,
	roleEditorIslandFixturePage,
} from "../../native/pages/settings/role/fixtures"
import {
	CHECKOUT_TEAM,
	ON_CALL,
	roleList,
	roleMembers,
	STATUS_EDITOR,
} from "../../native/pages/settings/roles/test-roles"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/role-editor?item=<state>`: one role's editor (Effect UI) inside the real shell, seen by an
// admin: a custom role with unsaved changes compared with Member (`custom`), the built-in Engineer
// role read-only (`built-in`), a custom role nobody holds on its Members tab (`members-empty`), a
// role limited to two namespaces (`limited`), or a custom role whose limit was just turned on, with
// no namespace chosen yet (`limiting`).

const ITEMS = ["custom", "built-in", "members-empty", "limited", "limiting"] as const
type Item = (typeof ITEMS)[number]

const HOLDERS = roleMembers([
	{ id: "user_grace", name: "Grace Hopper" },
	{ id: "user_alan", name: "Alan Turing" },
	{ id: "user_katherine", name: "Katherine Johnson" },
])

const answers = (roleId: string, fields: Partial<RoleEditorAnswers> = {}): RoleEditorAnswers => ({
	roleId,
	grants: Policy.grantsOf(["org:admin"]),
	list: { ok: roleList([CHECKOUT_TEAM, ON_CALL, STATUS_EDITOR]) },
	namespaces: { ok: ["checkout", "payments", "platform", "search"] },
	members: { ok: HOLDERS },
	...fields,
})

const STATES = {
	// Two permissions added, one removed and a new description.
	custom: answers(ON_CALL.id, {
		seed: (draft) => ({
			draft: {
				...toggled(toggled(toggled(draft, "uptime_monitors:manage"), "status_pages:edit"), "ai:act"),
				description: "Member, plus alerting, on-call, SLOs and uptime.",
			},
		}),
	}),
	"built-in": answers("engineer"),
	"members-empty": answers(STATUS_EDITOR.id, {
		members: { ok: roleMembers([]) },
		seed: () => ({ tab: "members" }),
	}),
	limited: answers(CHECKOUT_TEAM.id),
	limiting: answers(ON_CALL.id, { seed: (draft) => ({ draft: toggledLimit(draft) }) }),
} satisfies { readonly [K in Item]: RoleEditorAnswers }

export const lab = nativeShellLab("Role editor", {
	path: "/lab/role-editor",
	items: ITEMS,
	route: AppRoute.RoleEditor({ roleId: ON_CALL.id }),
	orgId: "org_lab",
	page: (item) => {
		const state = STATES[item]
		return defineNativePage("RoleEditor", roleEditorIslandFixturePage(state), {
			...roleEditorPageSpec,
			props: (_route, envelope) => ({ roleId: state.roleId, ...envelope }),
		})
	},
})
