/** Sample Clerk orgs for the org switcher's tests and labs. */
import { OrgId } from "@maple/domain"
import type { ClerkOrganization } from "../platform/clerk"

export const orgOf = (id: string, name: string): ClerkOrganization => ({
	id: OrgId.make(id),
	name,
	imageUrl: "",
	homeRegion: "us",
	isServedHere: true,
	isRegionOpen: false,
	flags: {
		aiAutoTriage: false,
		alertFlows: false,
		dataSources: false,
		deployments: false,
		llmEvals: false,
		securityAudit: false,
		securityPosture: false,
		smartAlertsShadow: false,
	},
})

export const ORGS = [orgOf("org_acme", "Acme Inc"), orgOf("org_globex", "Globex")] as const
