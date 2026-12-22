import * as Clerk from "@distilled.cloud/clerk"
import { clerkModeApi } from "@maple/auth"
import { organizationHomeRegion } from "@maple/domain/organization-regions"
import { Array as Arr, Effect, Number as Num } from "effect"
import type { PaidOrgsApi } from "@maple/backend-core/billing/PaidOrgs"
import type { EnvApi } from "@maple/backend-platform/Env"

/** The org's home is the US: the worker reads that region's warehouse only. */
export const shadowEligible = (metadata: unknown) => organizationHomeRegion(metadata) === "us"

/** The orgs the Smart Alerts worker scores: paying ones (`PaidOrgs`) whose home is this region. */
export const shadowDirectory = (
	env: Pick<EnvApi, "MAPLE_REGION" | "MAPLE_ENVIRONMENT" | "MAPLE_AUTH_MODE" | "CLERK_SECRET_KEY">,
	paid: PaidOrgsApi,
) => {
	if (env.MAPLE_REGION !== "us" || env.MAPLE_ENVIRONMENT !== "production") return undefined
	const api = clerkModeApi(env)
	if (!api) return undefined
	return {
		page: (offset: number) =>
			Effect.gen(function* () {
				const paying: ReadonlySet<string> = yield* paid.list
				const page = yield* api.run(Clerk.listOrganizations({ offset, limit: 100 }))
				const next = Num.sum(offset, page.data.length)
				return {
					orgs: Arr.map(
						Arr.filter(page.data, (o) => paying.has(o.id) && shadowEligible(o.public_metadata)),
						(o) => o.id,
					),
					next: page.data.length > 0 && next < page.total_count ? next : null,
				}
			}),
		// Never use discovery results as authorization. Check the plan and the current Clerk record
		// on every read.
		allowed: (id: string) =>
			Effect.gen(function* () {
				const paying: ReadonlySet<string> = yield* paid.list
				if (!paying.has(id)) return false
				const o = yield* api.run(Clerk.getOrganization({ organization_id: id }))
				return o.id === id && shadowEligible(o.public_metadata)
			}),
	}
}
