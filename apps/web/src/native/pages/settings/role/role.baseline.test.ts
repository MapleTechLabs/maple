// Baselines: the Foldkit /settings/roles/$roleId editor's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/settings/role/message"
import type { Model } from "../../../../page/settings/role/model"
import { init, update } from "../../../../page/settings/role/update"
import { view } from "../../../../page/settings/role/view"
import * as Combobox from "@maple/views/ui/combobox"
import * as Select from "@maple/views/ui/select"
import { CHECKOUT_TEAM, ON_CALL, roleList, roleMembers, STATUS_EDITOR } from "../roles/test-roles"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}

const html = (model: Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({ slotId: "page", model, view, viewInputs: { context }, toParentMessage: (m) => m }),
	)

const run = (model: Model, messages: ReadonlyArray<Message>): Model =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const DOWN = toLoadFailure(new Error("down"))
const LIST = roleList([CHECKOUT_TEAM, ON_CALL, STATUS_EDITOR])
const HOLDERS = roleMembers([
	{ id: "user_grace", name: "Grace Hopper" },
	{ id: "user_alan", name: "Alan Turing" },
])

const entered = (roleKey: string) => init({ _tag: "RoleEditor", roleId: roleKey }, context).model

/** The editor on `roleKey` once the session, the list, the holders and the namespaces answered. */
const opened = (roleKey: string, grants = ADMIN, extra: ReadonlyArray<Message> = []) =>
	run(entered(roleKey), [
		Message.CompletedFetchSession({ orgId: "org_parity", grants }),
		Message.CompletedFetchRoles({ result: Result.succeed(LIST) }),
		Message.CompletedFetchMembers({ result: Result.succeed(roleMembers([])) }),
		Message.CompletedFetchNamespaces({ result: Result.succeed(["checkout", "payments", "search"]) }),
		...extra,
	])

const toggle = (permission: Policy.Permission) => Message.ToggledPermission({ permission })
const membersTab = Message.GotTabsMessage({ message: { _tag: "ClickedTab", index: 1 } })
const pickCompare = (value: string) =>
	Message.GotCompareMessage({ message: Select.Message.SelectedItem({ index: 0, value }) })
const typeNamespace = (value: string) =>
	Message.GotNamespacesMessage({ message: Combobox.Message.ChangedInput({ value }) })

type Case = readonly [string, Model]

const STATES: ReadonlyArray<Case> = [
	["loading", entered(ON_CALL.id)],
	["failed", run(entered(ON_CALL.id), [Message.CompletedFetchRoles({ result: Result.fail(DOWN) })])],
	["unknown", opened("role_missing00000")],
	["custom-admin", opened(ON_CALL.id)],
	["custom-member", opened(ON_CALL.id, MEMBER)],
	[
		"custom-session-unknown",
		run(entered(ON_CALL.id), [Message.CompletedFetchRoles({ result: Result.succeed(LIST) })]),
	],
	[
		"custom-edited",
		opened(ON_CALL.id, ADMIN, [
			toggle("uptime_monitors:manage"),
			Message.ChangedName({ value: "Responder" }),
		]),
	],
	["custom-invalid-name", opened(ON_CALL.id, ADMIN, [Message.ChangedName({ value: "" })])],
	["custom-saving", opened(ON_CALL.id, ADMIN, [toggle("uptime_monitors:manage"), Message.ClickedSave()])],
	["custom-required", opened(STATUS_EDITOR.id, ADMIN, [toggle("query:sql")])],
	["custom-filtered", opened(ON_CALL.id, ADMIN, [Message.ChangedFilter({ value: "sql" })])],
	["custom-no-match", opened(ON_CALL.id, ADMIN, [Message.ChangedFilter({ value: "zzzz" })])],
	["custom-granted", opened(ON_CALL.id, ADMIN, [Message.ChangedShow({ show: "granted" })])],
	["custom-sensitive", opened(ON_CALL.id, ADMIN, [Message.ChangedShow({ show: "sensitive" })])],
	["custom-collapsed", opened(ON_CALL.id, ADMIN, [Message.ToggledGroup({ group: "alerting" })])],
	["custom-compare-admin", opened(ON_CALL.id, ADMIN, [pickCompare("admin")])],
	["limit-on-empty", opened(ON_CALL.id, ADMIN, [Message.ToggledLimit()])],
	["limited", opened(CHECKOUT_TEAM.id)],
	["limited-typed", opened(CHECKOUT_TEAM.id, ADMIN, [typeNamespace("audit")])],
	[
		"limited-list-failed",
		opened(CHECKOUT_TEAM.id, ADMIN, [Message.CompletedFetchNamespaces({ result: Result.fail(DOWN) })]),
	],
	["limited-member", opened(CHECKOUT_TEAM.id, MEMBER)],
	["builtin-admin", opened("engineer")],
	["builtin-member", opened("engineer", MEMBER)],
	["builtin-analyst", opened("analyst")],
	["builtin-member-role", opened("member")],
	["builtin-duplicate", opened("engineer", ADMIN, [Message.ClickedDuplicate()])],
	["members-empty", opened(STATUS_EDITOR.id, ADMIN, [membersTab])],
	[
		"members-loading",
		run(entered(ON_CALL.id), [
			Message.CompletedFetchSession({ orgId: "org_parity", grants: ADMIN }),
			Message.CompletedFetchRoles({ result: Result.succeed(LIST) }),
			membersTab,
		]),
	],
	[
		"members-failed",
		run(entered(ON_CALL.id), [
			Message.CompletedFetchSession({ orgId: "org_parity", grants: ADMIN }),
			Message.CompletedFetchRoles({ result: Result.succeed(LIST) }),
			Message.CompletedFetchMembers({ result: Result.fail(DOWN) }),
			membersTab,
		]),
	],
	[
		"members-loaded",
		run(entered(ON_CALL.id), [
			Message.CompletedFetchSession({ orgId: "org_parity", grants: ADMIN }),
			Message.CompletedFetchRoles({ result: Result.succeed(LIST) }),
			Message.CompletedFetchMembers({ result: Result.succeed(HOLDERS) }),
			membersTab,
		]),
	],
]

describe("Foldkit role editor baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await html(model)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
