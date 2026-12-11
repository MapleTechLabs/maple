import * as Policy from "@maple/domain/policy"
import type { CurrentTenant } from "@maple/domain/http"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { requireProviderAdmin } from "./model-provider.http"

type Roles = CurrentTenant.TenantSchema["roles"]

const tenant = (
	roles: Roles,
	permissions: ReadonlyArray<Policy.Permission>,
): Pick<CurrentTenant.TenantSchema, "permissions" | "roles"> => ({
	roles,
	permissions,
})

describe("model provider admin gate", () => {
	it("lets an admin through even when the permission list predates the code", async () => {
		await expect(
			Effect.runPromise(requireProviderAdmin(tenant(["org:admin"] as unknown as Roles, []))),
		).resolves.toBeUndefined()
	})

	it("turns a member away", async () => {
		const error = await Effect.runPromise(
			Effect.flip(requireProviderAdmin(tenant(["org:member"] as unknown as Roles, []))),
		)
		expect(error._tag).toContain("ModelProviderForbiddenError")
	})
})
