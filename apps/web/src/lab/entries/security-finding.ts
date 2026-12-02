// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { SecurityAuditTargetId } from "@maple/domain/security-audit"
import { Schema } from "effect"
import { defineNativePage } from "../../native/island"
import { findingPageSpec } from "../../native/pages/security/finding"
import {
	FINDING_STATES,
	findingFixtureProps,
	findingIslandFixturePage,
} from "../../native/pages/security/finding/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"
import { TARGET_IDS } from "../security-fixture"
import { securityLabEnvelope, stateNamed } from "../security-lab/native"

// `/lab/security-finding?item=<state>`: one code audit finding (Effect UI) in the real shell, over the
// answers its parity baselines are drawn from.

const ITEMS = ["finding", "finding-triage", "finding-member", "finding-lead"] as const

export const lab = nativeShellLab("Security finding", {
	path: "/lab/security-finding",
	items: ITEMS,
	route: AppRoute.SecurityFinding({
		targetId: Schema.decodeSync(SecurityAuditTargetId)(TARGET_IDS.gateway),
		fingerprint: "exports-tenant-body-8b9e",
	}),
	orgId: "org_lab",
	page: (item) => {
		const fixture = stateNamed(FINDING_STATES, item, {
			targetId: TARGET_IDS.gateway,
			fingerprint: "exports-tenant-body-8b9e",
		})
		return defineNativePage("SecurityFinding", findingIslandFixturePage(fixture), {
			...findingPageSpec,
			props: (_route, envelope) => findingFixtureProps(fixture, securityLabEnvelope(envelope)),
		})
	},
})
