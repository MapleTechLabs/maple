// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { roleEditorBreadcrumbs, RoleEditorPage } from "./RoleEditorPage"
import type { RoleEditorProps } from "./model"
import { RoleEditorProps as RoleEditorPropsSchema } from "./model"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const roleEditorPageSpec: NativePageSpec<"RoleEditor", RoleEditorProps> = {
	routes: ["RoleEditor"],
	// One instance per role.
	key: (route) => route.roleId,
	propsSchema: RoleEditorPropsSchema,
	props: (route, envelope) => ({ roleId: route.roleId, ...envelope }),
	breadcrumbs: roleEditorBreadcrumbs,
}

/** `/settings/roles/:roleId`. */
export const page = defineNativePage("RoleEditor", RoleEditorPage, roleEditorPageSpec)
