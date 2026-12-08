// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { breadcrumbsOf } from "../sources"
import { AuditLogPage, AuditLogProps } from "./AuditLogPage"
import { preloadQuery } from "../../../queries/define"
import { ListAuditSources } from "../../../queries/security-audit-log"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const auditLogPageSpec: NativePageSpec<"SecurityAuditLog", typeof AuditLogProps.Type> = {
	routes: ["SecurityAuditLog"],
	key: () => "security-audit-log",
	propsSchema: AuditLogProps,
	props: (route, envelope) => ({ ...envelope, search: route.search }),
	breadcrumbs: breadcrumbsOf("auditLog"),
	// The rail's Audit log link warms the sources; a viewer without the grant answers it with a 403.
	preload: (_route, envelope) => [preloadQuery(ListAuditSources, { orgId: envelope.context.orgId })],
}

/** `/security/audit-log`, in the Security frame: every platform's audit events in one list, for org admins. */
export const page = defineNativePage("SecurityAuditLog", AuditLogPage, auditLogPageSpec)
