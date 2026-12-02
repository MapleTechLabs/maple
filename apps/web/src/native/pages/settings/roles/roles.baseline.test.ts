// Baselines: the Foldkit /settings Roles tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const { Message: RolesMessage } = await import("../../../../page/settings/roles/model")
const CreateDialog = await import("../../../../page/settings/roles/create-dialog")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, BASELINE_NOW, MEMBER, entered, pageHtml, sessionFailed, settled, steps } =
	await import("../page/baseline-support")
const { fixtureRoleList, fixtureRoleHolders, ON_CALL, STATUS_EDITOR } = await import("./fixture-roles")
const { Result } = await import("effect")
const { toLoadFailure } = await import("@maple/views/data/load-failure")

const roles = (message: typeof RolesMessage.Type) => Message.GotRolesMessage({ message })
const LIST = roles(RolesMessage.CompletedFetchRoles({ result: Result.succeed(fixtureRoleList()) }))
const menu = (key: string, value: string) =>
	roles(
		RolesMessage.GotRowMenuMessage({
			menuId: `role-actions-${key}`,
			message: { _tag: "ClickedItem", index: 0, item: { kind: "Item", value } },
		}),
	)
const create = (message: typeof CreateDialog.Message.Type) =>
	roles(RolesMessage.GotCreateMessage({ message }))

const at = (grants: typeof ADMIN) => settled({ tab: "roles" }, { grants })
const admin = steps(at(ADMIN), [LIST])
const createOpen = steps(admin, [roles(RolesMessage.ClickedCreate())])

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at(ADMIN)],
	[
		"failed",
		steps(at(ADMIN), [
			roles(
				RolesMessage.CompletedFetchRoles({ result: Result.fail(toLoadFailure(new Error("down"))) }),
			),
		]),
	],
	["admin", admin],
	["member", steps(at(MEMBER), [LIST])],
	[
		"role-unknown",
		steps(entered({ tab: "roles" }), [Message.ReadClock({ nowMs: BASELINE_NOW }), sessionFailed, LIST]),
	],
	["create-open", createOpen],
	["create-typed", steps(createOpen, [create(CreateDialog.Message.ChangedName({ value: "Support" }))])],
	["create-duplicate", steps(admin, [menu("engineer", "duplicate")])],
	[
		"create-error",
		steps(createOpen, [
			create(CreateDialog.Message.ChangedName({ value: "On-call responder" })),
			create(
				CreateDialog.Message.CompletedCreate({
					result: Result.fail(
						toLoadFailure(new Error("A role named On-call responder already exists")),
					),
				}),
			),
		]),
	],
	["delete-empty", steps(admin, [menu(STATUS_EDITOR.id, "delete")])],
	["delete-held-loading", steps(admin, [menu(ON_CALL.id, "delete")])],
	[
		"delete-held",
		steps(admin, [
			menu(ON_CALL.id, "delete"),
			roles(
				RolesMessage.CompletedFetchDeleteMembers({
					roleId: ON_CALL.id,
					result: Result.succeed(fixtureRoleHolders()),
				}),
			),
		]),
	],
	[
		"delete-held-failed",
		steps(admin, [
			menu(ON_CALL.id, "delete"),
			roles(
				RolesMessage.CompletedFetchDeleteMembers({
					roleId: ON_CALL.id,
					result: Result.fail(toLoadFailure(new Error("down"))),
				}),
			),
		]),
	],
]

describe("Foldkit /settings Roles baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
