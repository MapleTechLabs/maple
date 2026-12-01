import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import { CurrentTenant, OrgId, RepoScanFindingView, RoleName, UserId } from "@maple/domain/http"
import { Array as Arr, Effect, Layer, Schema, String as Str } from "effect"
import { AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { RepoScanService } from "@maple/backend/services/repo-scan/RepoScanService"
import { repoScanTenant, triageRepoScanFinding } from "./repo-scan.http"

const tenantAs = (role: string) =>
	new CurrentTenant.TenantSchema({
		orgId: Schema.decodeSync(OrgId)("org_security"),
		userId: Schema.decodeSync(UserId)("user_security"),
		roles: [Schema.decodeSync(RoleName)(role)],
		permissions: Policy.grantsOf([Schema.decodeSync(RoleName)(role)]),
		authMode: "clerk",
	})

const resolveAs = (role: string) =>
	repoScanTenant.pipe(Effect.provideService(CurrentTenant.Context, tenantAs(role)), Effect.result)

describe("the repository scan endpoints' tenant", () => {
	it.effect("admits engineers and admins, who hold security:manage", () =>
		Effect.gen(function* () {
			expect((yield* resolveAs("org:engineer"))._tag).toBe("Success")
			expect((yield* resolveAs("org:admin"))._tag).toBe("Success")
		}),
	)

	it.effect("refuses members and analysts with the tabs' own forbidden error", () =>
		Effect.gen(function* () {
			const member = yield* resolveAs("org:member")
			const analyst = yield* resolveAs("org:analyst")
			expect([member._tag, analyst._tag]).toEqual(["Failure", "Failure"])
			if (member._tag === "Failure") {
				expect(member.failure._tag).toBe("@maple/http/repo-scan/RepoScanForbiddenError")
			}
		}),
	)
})

describe("triaging a repository scan finding", () => {
	const finding = Schema.decodeSync(RepoScanFindingView)({
		id: "0123456789abcdef0123456789abcdef",
		repositoryId: "7f0c1a52-4d8e-4b6a-9b1e-2a3c4d5e6f70",
		repositoryFullName: "octo/api",
		repositoryHtmlUrl: "https://github.com/octo/api",
		kind: "secret",
		ruleId: "aws-access-token",
		title: "aws-access-token",
		description: null,
		severity: "critical",
		filePath: "config.ini",
		startLine: 1,
		endLine: 1,
		commitSha: Str.repeat(40)("1"),
		authoredAt: 1,
		fingerprint: "x",
		resolution: null,
		resourceType: null,
		resource: null,
		primaryUrl: null,
		status: "dismissed",
		firstSeenScanId: "5b2a6c1e-0d3f-4a8b-9c7e-1f2a3b4c5d6e",
		lastSeenScanId: "5b2a6c1e-0d3f-4a8b-9c7e-1f2a3b4c5d6e",
		firstSeenSha: Str.repeat(40)("a"),
		lastSeenSha: Str.repeat(40)("a"),
		fixedScanId: null,
		fixedSha: null,
		statusReason: "rotated",
		statusChangedBy: "user_security",
		statusChangedAt: 2,
		createdAt: 1,
		updatedAt: 2,
	})

	it.effect("records one audit entry with the finding and the change", () => {
		const recorded: Array<{
			readonly action: string
			readonly orgId: string
			readonly metadata: unknown
		}> = []
		return Effect.gen(function* () {
			const result = yield* triageRepoScanFinding(finding.id, {
				status: "dismissed",
				reason: "rotated",
			})
			expect(result.status).toBe("dismissed")
			expect(Arr.map(recorded, (entry) => [entry.action, entry.orgId, entry.metadata])).toEqual([
				[
					"repo_scan_finding.triaged",
					"org_security",
					{
						findingId: finding.id,
						kind: "secret",
						ruleId: "aws-access-token",
						repositoryId: finding.repositoryId,
						repository: "octo/api",
						filePath: "config.ini",
						from: "open",
						to: "dismissed",
						reason: "rotated",
					},
				],
			])
		}).pipe(
			Effect.provideService(CurrentTenant.Context, tenantAs("org:engineer")),
			Effect.provide([
				Layer.mock(RepoScanService)({
					updateFinding: () => Effect.succeed({ finding, previousStatus: "open" }),
				}),
				Layer.mock(AuditLogService)({
					record: ({ action, orgId, metadata }) =>
						Effect.sync(() => void recorded.push({ action, orgId, metadata })),
				}),
			]),
		)
	})

	it.effect("records nothing when the caller may not triage", () => {
		const recorded: Array<unknown> = []
		return Effect.gen(function* () {
			const result = yield* Effect.result(triageRepoScanFinding(finding.id, { status: "open" }))
			expect(result._tag).toBe("Failure")
			expect(recorded).toEqual([])
		}).pipe(
			Effect.provideService(CurrentTenant.Context, tenantAs("org:member")),
			Effect.provide([
				Layer.mock(RepoScanService)({
					updateFinding: () => Effect.succeed({ finding, previousStatus: "open" }),
				}),
				Layer.mock(AuditLogService)({
					record: (input) => Effect.sync(() => void recorded.push(input)),
				}),
			]),
		)
	})
})
