import * as Clerk from "@distilled.cloud/clerk"
import { clerkModeApi } from "@maple/auth"
import { organizationFeatureFlagsFrom } from "@maple/domain/organization-feature-flags"
import { organizationHomeRegion } from "@maple/domain/organization-regions"
import { Array as Arr, Effect, Number as Num } from "effect"
import type { EnvApi } from "@maple/backend/platform/Env"

export const shadowEligible = (metadata: unknown) =>
	organizationHomeRegion(metadata) === "us" &&
	organizationFeatureFlagsFrom(metadata).smartAlertsShadow === true

export const shadowDirectory = (
	env: Pick<EnvApi, "MAPLE_REGION" | "MAPLE_ENVIRONMENT" | "MAPLE_AUTH_MODE" | "CLERK_SECRET_KEY">,
) => {
	if (env.MAPLE_REGION !== "us" || env.MAPLE_ENVIRONMENT !== "production") return undefined
	const api = clerkModeApi(env)
	if (!api) return undefined
	return {
		page: (offset: number) =>
			api.run(Clerk.listOrganizations({ offset, limit: 100 })).pipe(
				Effect.map((page) => {
					const next = Num.sum(offset, page.data.length)
					return {
						orgs: Arr.map(
							Arr.filter(page.data, (o) => shadowEligible(o.public_metadata)),
							(o) => o.id,
						),
						next: page.data.length > 0 && next < page.total_count ? next : null,
					}
				}),
			),
		// Never use discovery results as authorization. Check the current Clerk record on every read.
		allowed: (id: string) =>
			api
				.run(Clerk.getOrganization({ organization_id: id }))
				.pipe(Effect.map((o) => o.id === id && shadowEligible(o.public_metadata))),
	}
}
