import * as Policy from "@maple/domain/policy"
import { describe, expect, it } from "@effect/vitest"
import { CurrentTenant, OrgId, RoleName, UserId } from "@maple/domain/http"
import { Effect, Schema } from "effect"
import { repoScanTenant } from "./repo-scan.http"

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
