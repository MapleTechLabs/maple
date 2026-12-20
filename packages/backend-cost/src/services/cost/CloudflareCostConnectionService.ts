// The Cloudflare API token an org's Cloudflare charges are read with: checked with Cloudflare, then
// kept in the shared cost connection store. A pasted token only until Cloudflare offers OAuth
// clients a billing scope, when the org's Cloudflare connection takes over (docs/cloud-cost-plan.md).
import {
	CLOUDFLARE_COST_TOKEN_MAX_LENGTH,
	CostConnectionPersistenceError,
	CostConnectionValidationError,
} from "@maple/domain/http"
import { Array as Arr, Clock, Context, Effect, Layer, type Redacted } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import {
	CostConnectionStore,
	type CostConnectionServiceApi,
	makeCostConnectionMethods,
	refused,
} from "./CostConnectionStore"
import * as CloudflareBilling from "./providers/cloudflare/cloudflare-billing-api"
import { readsBeyondBilling } from "./providers/cloudflare/cloudflare-token-probes"
import { addDays, utcToday } from "./sync-plan"

const NO_BILLING_ACCESS =
	"This token cannot read the account's billing. Create a custom token with the Billing: Read permission."

const UNCHECKED = "Could not check this token with Cloudflare. Try again."

const listed = new Intl.ListFormat("en", { type: "conjunction" })

/** Which call of the check failed decides what a 403 means: the token itself, or its permission. */
const toTokenError =
	(step: "accounts" | "billing") =>
	(
		error: CloudflareBilling.CloudflareBillingError,
	): CostConnectionValidationError | CostConnectionPersistenceError => {
		// Listing accounts answers 403 for a token Cloudflare does not know, where billing answers 401,
		// and 400 for text that is not shaped like a token at all.
		const onAccounts = step === "accounts" && (error.kind === "forbidden" || error.kind === "bad_request")
		if (error.kind === "unauthorized" || onAccounts) {
			return refused("Cloudflare rejected this token.")
		}
		if (error.kind === "forbidden") return refused(NO_BILLING_ACCESS)
		return new CostConnectionPersistenceError({ message: UNCHECKED })
	}

/** Printable and unbroken, as every Cloudflare token is: nothing else is ever sent as one. */
const couldBeToken = (token: string): boolean =>
	token.length <= CLOUDFLARE_COST_TOKEN_MAX_LENGTH && /^[\x21-\x7e]+$/.test(token)

export type CloudflareCostConnectionServiceApi = CostConnectionServiceApi

export class CloudflareCostConnectionService extends Context.Service<
	CloudflareCostConnectionService,
	CloudflareCostConnectionServiceApi
>()("@maple/backend/services/cost/CloudflareCostConnectionService", {
	make: Effect.gen(function* () {
		const connections = yield* CostConnectionStore
		const httpClient = yield* HttpClient.HttpClient

		const asked = <A>(
			step: "accounts" | "billing",
			call: Effect.Effect<A, CloudflareBilling.CloudflareBillingError>,
		) => Effect.mapError(call, toTokenError(step))

		/**
		 * The one account the token reads, once it has proved it can read that account's billing
		 * (a token that cannot would save and then fail every sync) and nothing the probes ask for.
		 */
		const validateWithCloudflare = Effect.fn("CloudflareCostConnectionService.validateWithCloudflare")(
			function* (token: Redacted.Redacted) {
				const { accounts, total } = yield* asked(
					"accounts",
					CloudflareBilling.listAccounts(httpClient, token),
				)
				const [account] = accounts
				// A token for several accounts would make one source of whichever is listed first.
				if (account === undefined || total !== 1) {
					return yield* refused(
						`This token can read ${total} accounts. Create one limited to a single account.`,
					)
				}
				const info = yield* asked(
					"billing",
					CloudflareBilling.getBillableUsageInfo(httpClient, token, account.id),
				)
				if (!info.covered) {
					return yield* refused(CloudflareBilling.NOT_COVERED)
				}
				const now = yield* Clock.currentTimeMillis
				// Yesterday is the newest day Cloudflare serves.
				const yesterday = addDays(utcToday(now), -1)
				yield* asked(
					"billing",
					CloudflareBilling.getBillableUsage(httpClient, token, account.id, {
						startDay: yesterday,
						endDay: yesterday,
					}),
				)
				// Least privilege: the stored token should read billing and no more. A probe Cloudflare
				// does not answer fails the save: passing the token on it would be a guess.
				const excess = yield* readsBeyondBilling(httpClient, token, account.id).pipe(
					Effect.mapError(() => new CostConnectionPersistenceError({ message: UNCHECKED })),
				)
				if (Arr.isReadonlyArrayNonEmpty(excess)) {
					return yield* refused(
						`This token can do more than read billing: it can also read ${listed.format(excess)}. Create one with only the Billing: Read permission.`,
					)
				}
				return { accountId: account.id, accountLabel: account.name }
			},
		)

		return makeCostConnectionMethods({
			connections,
			provider: "cloudflare",
			serviceName: "CloudflareCostConnectionService",
			isValidCredential: couldBeToken,
			invalidCredentialMessage: "That is not a Cloudflare API token.",
			validate: (secret) => validateWithCloudflare(secret),
			timeoutMessage: "Could not reach Cloudflare to check this token. Try again.",
			otherAccountMessage:
				"This token reads another Cloudflare account than the source does. Remove the source first to switch accounts.",
		})
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(FetchHttpClient.layer, CostConnectionStore.layer)),
	)
}
