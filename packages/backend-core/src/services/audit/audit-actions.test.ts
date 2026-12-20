import { expect, it } from "vitest"
import { decodePublicId, PublicIdPrefixes } from "@maple/domain/http/v2"
import { ErrorIssueEventType } from "@maple/domain/http"
import { AuditResources, auditResourceFields } from "./audit-actions"
import { Record as Rec } from "effect"

it("AuditResources", () => {
	// names every resource in the `<resource>.<verb>` snake_case shape the rows store
	for (const [resource, { verbs }] of Rec.toEntries(AuditResources)) {
		expect.soft(resource).toMatch(/^[a-z][a-z0-9_]*$/)
		for (const verb of verbs) expect.soft(verb).toMatch(/^[a-z][a-z0-9_]*$/)
	}

	// The issue workflow audits `error_issue.${type}` for every event type it
	// attributes, so a new event type must not silently produce an undeclared action.
	// declares an `error_issue` verb for every issue event type
	expect.soft([...AuditResources.error_issue.verbs]).toEqual([...ErrorIssueEventType.literals])
})

it("auditResourceFields", () => {
	// derives the resource type from the action
	expect.soft(auditResourceFields("alert_rule.created").resourceType).toBe("alert_rule")
	expect.soft(auditResourceFields("dashboard_share.rotated").resourceType).toBe("dashboard_share")
	expect.soft(auditResourceFields("dashboard.version_restored").resourceType).toBe("dashboard")

	// encodes the internal ID with the resource's own public prefix
	const internal = "3f1b7c02-9a44-4d1e-8b2f-0c5d6e7a8b91"
	const { resourceId } = auditResourceFields("alert_rule.created", internal)
	expect.soft(resourceId).toMatch(/^alrt_/)
	expect.soft(decodePublicId(PublicIdPrefixes.alertRule, resourceId!)).toBe(internal)

	// omits the resource ID for org-singleton resources
	expect.soft(auditResourceFields("ingest_key.rolled")).toEqual({ resourceType: "ingest_key" })
	expect.soft(auditResourceFields("api.request")).toEqual({ resourceType: "api" })
})
