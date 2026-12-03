// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The role editor in an HtmlScene on fixture reads, for its story and grants tests. */
import type { RoleListResponse } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { Ctx } from "./derive"
import { customRole, ON_CALL, roleList, roleMembers, STATUS_EDITOR } from "../roles/test-roles"
import { roleEditorFixtureProps } from "./fixtures"
import { ROLE_EDITOR_ENTRY, RoleEditorMessage, type RoleEditorModel } from "./model"
import { RoleEditorPageNoDeps } from "./RoleEditorPage"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
export const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

export const text = (value: string, exact = false) => Locator.text(value, { exact })
export const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
export const checkbox = (name: string | RegExp) => HtmlLocator.role("checkbox", { name })
export const switchFor = (name: string) => HtmlLocator.role("switch", { name })

export const ORG = "org_acme"
export const ADMIN = Policy.grantsOf(["org:admin"])
export const MEMBER = Policy.grantsOf(["org:member"])

export const CHECKOUT = customRole({
	id: Policy.CustomRoleId.make("role_checkout0000"),
	name: "Checkout team",
	permissions: [Policy.SCOPED_READ, "support:join"],
	namespaces: ["checkout"],
	memberCount: 2,
})

export const BARE = customRole({
	id: Policy.CustomRoleId.make("role_bare00000000"),
	name: "Bare",
	permissions: [],
})

export const LIST = roleList([ON_CALL, STATUS_EDITOR, CHECKOUT, BARE])

export type Given = Readonly<{
	/** `"pending"`: the session has not answered. */
	grants?: ReadonlyArray<Policy.Permission> | "pending"
	list?: RoleListResponse
	namespaces?: ReadonlyArray<string>
	model?: Partial<RoleEditorModel>
}>

/** The editor on `roleId` for an admin, drawn, every read answered unless `options` says otherwise. */
export const given = (roleId: string, options: Given = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(RoleEditorPageNoDeps, roleEditorFixtureProps(ORG, { roleId }))
		const grants = options.grants ?? ADMIN
		s.given({ ...ROLE_EDITOR_ENTRY, ...options.model }, grants === "pending" ? {} : { grants })
		if (grants === "pending") s.keepPending("grants")
		s.loaded("list", options.list ?? LIST)
		s.loaded("members", roleMembers([]))
		s.loaded("namespaces", options.namespaces ?? ["checkout", "payments", "search", "", "it's"])
		return s
	})

/** The same editor as a Story, to send messages and read the Model and requests. */
export const story = (roleId: string, options: Given = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(RoleEditorPageNoDeps, roleEditorFixtureProps(ORG, { roleId }))
		const grants = options.grants ?? ADMIN
		s.given({ ...ROLE_EDITOR_ENTRY, ...options.model }, grants === "pending" ? {} : { grants })
		if (grants === "pending") s.keepPending("grants")
		s.loaded("list", options.list ?? LIST)
		s.loaded("members", roleMembers([]))
		s.loaded("namespaces", options.namespaces ?? ["checkout", "payments", "search", "", "it's"])
		return s
	})

export const tick = (permission: Policy.Permission) => RoleEditorMessage.ToggledPermission({ permission })

/** The first request the page has waiting: its arguments. */
export const argsOf = (s: {
	readonly pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }>
}) => s.pending[0]?.command.args

export const sorted = (values: ReadonlyArray<string>) => [...values].sort()

const NAMESPACES = AsyncResult.success(["checkout", "payments", "search", "", "it's"])

/** The editor's Model, props and reads as its view sees them, for the rules it derives. */
export const ctxOf = (
	roleId: string,
	model: Partial<RoleEditorModel> = {},
	namespaces: Ctx["queries"]["namespaces"] = NAMESPACES,
): Ctx => ({
	model: { ...ROLE_EDITOR_ENTRY, ...model },
	props: roleEditorFixtureProps(ORG, { roleId }),
	queries: {
		list: AsyncResult.success(LIST),
		members: AsyncResult.success(roleMembers([])),
		namespaces,
		grants: AsyncResult.success(ADMIN),
	},
})
