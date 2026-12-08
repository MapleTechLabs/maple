/** The role editor's states, as the answers and edits both page versions were drawn from. */
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Option } from "effect"
import { builtInEntries, findRole } from "../roles/roles"
import { CHECKOUT_TEAM, ON_CALL, roleList, roleMembers, STATUS_EDITOR } from "../roles/test-roles"
import { toggled, toggledLimit } from "./derive"
import { CLOSED_CREATE, type Draft } from "./model"
import type { RoleEditorAnswers } from "./fixtures"

export const ORG = "org_parity"
export const ADMIN = Policy.grantsOf(["org:admin"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const DOWN = toLoadFailure(new Error("down"))
export const LIST = roleList([CHECKOUT_TEAM, ON_CALL, STATUS_EDITOR])
export const HOLDERS = roleMembers([
	{ id: "user_grace", name: "Grace Hopper" },
	{ id: "user_alan", name: "Alan Turing" },
])
const NAMESPACES = ["checkout", "payments", "search"]

/** The editor on `roleId` once the session, the list, the holders and the namespaces answered. */
export const opened = (
	roleId: string,
	grants: ReadonlyArray<Policy.Permission> = ADMIN,
	seed?: RoleEditorAnswers["seed"],
): RoleEditorAnswers => ({
	roleId,
	grants,
	list: { ok: LIST },
	members: { ok: roleMembers([]) },
	namespaces: { ok: NAMESPACES },
	seed,
})

const edit = (change: (draft: Draft) => Draft) => (draft: Draft) => ({ draft: change(draft) })
const tick = (permission: Policy.Permission) => (draft: Draft) => toggled(draft, permission)
const EDITED = (draft: Draft) => ({ ...tick("uptime_monitors:manage")(draft), name: "Responder" })

/** With the session and the list answered, the Members tab open. */
const onMembers = (members: RoleEditorAnswers["members"]): RoleEditorAnswers => ({
	roleId: ON_CALL.id,
	grants: ADMIN,
	list: { ok: LIST },
	members,
	seed: () => ({ tab: "members" }),
})

export const ROLE_EDITOR_STATES: ReadonlyArray<readonly [string, RoleEditorAnswers]> = [
	["loading", { roleId: ON_CALL.id }],
	["failed", { roleId: ON_CALL.id, list: { failed: DOWN } }],
	["unknown", opened("role_missing00000")],
	["custom-admin", opened(ON_CALL.id)],
	["custom-member", opened(ON_CALL.id, MEMBER)],
	["custom-session-unknown", { roleId: ON_CALL.id, list: { ok: LIST } }],
	["custom-edited", opened(ON_CALL.id, ADMIN, edit(EDITED))],
	[
		"custom-invalid-name",
		opened(
			ON_CALL.id,
			ADMIN,
			edit((draft) => ({ ...draft, name: "" })),
		),
	],
	[
		"custom-saving",
		opened(ON_CALL.id, ADMIN, (draft) => ({
			draft: tick("uptime_monitors:manage")(draft),
			isSaving: true,
		})),
	],
	["custom-required", opened(STATUS_EDITOR.id, ADMIN, edit(tick("query:sql")))],
	["custom-filtered", opened(ON_CALL.id, ADMIN, () => ({ filter: "sql" }))],
	["custom-no-match", opened(ON_CALL.id, ADMIN, () => ({ filter: "zzzz" }))],
	["custom-granted", opened(ON_CALL.id, ADMIN, () => ({ show: "granted" }))],
	["custom-sensitive", opened(ON_CALL.id, ADMIN, () => ({ show: "sensitive" }))],
	["custom-collapsed", opened(ON_CALL.id, ADMIN, () => ({ collapsedGroups: ["alerting"] }))],
	["custom-compare-admin", opened(ON_CALL.id, ADMIN, () => ({ compare: "admin" }))],
	["limit-on-empty", opened(ON_CALL.id, ADMIN, edit(toggledLimit))],
	["limited", opened(CHECKOUT_TEAM.id)],
	["limited-typed", opened(CHECKOUT_TEAM.id, ADMIN, () => ({ typedNamespace: "audit" }))],
	["limited-list-failed", { ...opened(CHECKOUT_TEAM.id), namespaces: { failed: DOWN } }],
	["limited-member", opened(CHECKOUT_TEAM.id, MEMBER)],
	["builtin-admin", opened("engineer")],
	["builtin-member", opened("engineer", MEMBER)],
	["builtin-analyst", opened("analyst")],
	["builtin-member-role", opened("member")],
	[
		"builtin-duplicate",
		opened("engineer", ADMIN, () => ({
			create: {
				...CLOSED_CREATE,
				isOpen: true,
				name: "Engineer copy",
				description: Option.match(findRole(builtInEntries, "engineer"), {
					onNone: () => "",
					onSome: (role) => role.description,
				}),
				template: "engineer",
			},
		})),
	],
	["members-empty", { ...opened(STATUS_EDITOR.id), seed: () => ({ tab: "members" }) }],
	["members-loading", onMembers(undefined)],
	["members-failed", onMembers({ failed: DOWN })],
	["members-loaded", onMembers({ ok: HOLDERS })],
]
