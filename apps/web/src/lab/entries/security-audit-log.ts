// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage } from "../../native/island"
import { auditLogPageSpec } from "../../native/pages/security/audit-log"
import {
	AUDIT_LOG_STATES,
	auditLogFixtureProps,
	auditLogIslandFixturePage,
} from "../../native/pages/security/audit-log/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-audit-log?item=<state>`: the Security audit log (Effect UI) in the real shell, over
// the answers its parity baselines are drawn from. The hosted product: the session's grants decide.

const ITEMS = [
	"audit-log",
	"audit-log-detail",
	"audit-log-empty",
	"audit-log-filtered-empty",
	"audit-log-member",
	"audit-log-error",
	"audit-log-filtered",
] as const

const FALLBACK = { grants: "admin", search: {}, events: null, sources: null } as const

export const lab = nativeShellLab("Security audit log", {
	path: "/lab/security-audit-log",
	items: ITEMS,
	route: AppRoute.SecurityAuditLog({ search: {} }),
	orgId: "org_lab",
	page: (item) => {
		const fixture = stateNamed(AUDIT_LOG_STATES, item, FALLBACK)
		return defineNativePage("SecurityAuditLog", auditLogIslandFixturePage(fixture), {
			...auditLogPageSpec,
			props: (_route, envelope) => auditLogFixtureProps(securityLabEnvelope(envelope), fixture),
		})
	},
})
