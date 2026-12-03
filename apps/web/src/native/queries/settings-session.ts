// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What `/settings` reads before it draws a tab: the session (with the org's rollout flags) and the customer. */
import { organizationFeatureFlagsFrom } from "@maple/domain/organization-feature-flags"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Query } from "@effect/ui"
import { NetworkErrorBody } from "@maple/web-data/lib/error-messages"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Duration, Effect, Schema } from "effect"
import { BillingCustomerCache } from "../../data/billing-customer"
import { SessionTenant } from "../../data/session-tenant"

/** The permissions the session holds and the org's rollout flags the nav reads. */
export const SettingsSession = Schema.Struct({
	grants: Schema.Array(Policy.PermissionName),
	userId: Schema.NullOr(Schema.String),
	/** The org's `aiAutoTriage` rollout flag from Clerk metadata. */
	hasAiAutoTriage: Schema.Boolean,
	/** The org's `dataSources` rollout flag. */
	hasDataSources: Schema.Boolean,
})
export type SettingsSession = typeof SettingsSession.Type

/** The session, shared with the shell through `SessionTenant`; read in Clerk mode only. */
export class ReadSettingsSession extends Query.Service<ReadSettingsSession>()("maple/ReadSettingsSession", {
	args: { orgId: Schema.String },
	success: SettingsSession,
	error: LoadFailure,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			SessionTenant,
			(tenant) => () =>
				tenant.get.pipe(
					Effect.mapBoth({
						onSuccess: (session): SettingsSession => {
							const flags = organizationFeatureFlagsFrom(
								window.Clerk?.organization?.publicMetadata,
							)
							return {
								grants: session.permissions,
								userId: session.userId,
								hasAiAutoTriage: flags.aiAutoTriage,
								hasDataSources: flags.dataSources,
							}
						},
						onFailure: toLoadFailure,
					}),
				),
		),
	)
}

/** Every read of the settings customer; a plan change or a cap save invalidates it. */
export const SettingsCustomerTag = Query.Tag("settingsCustomer")

/** A customer read still pending after this reads as unreachable, so Billing shows Retry, not shimmer. */
const CUSTOMER_TIMEOUT = Duration.seconds(10)

/** The billing customer, for the nav's data-platform gate and the Billing tab. */
export class ReadSettingsCustomer extends Query.Service<ReadSettingsCustomer>()(
	"maple/ReadSettingsCustomer",
	{
		args: { orgId: Schema.String },
		success: BillingCustomer,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SettingsCustomerTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			BillingCustomerCache,
			(cache) =>
				({ orgId }: { readonly orgId: string }) =>
					cache.get({ orgId }).pipe(
						Effect.timeoutOrElse({
							duration: CUSTOMER_TIMEOUT,
							orElse: () => Effect.fail(NetworkErrorBody),
						}),
						Effect.mapError(toLoadFailure),
					),
		),
	)
}
