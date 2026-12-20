// The OpenAI Admin API key an org's OpenAI spend is read with: checked with OpenAI, then kept in the
// shared cost connection store. Admin keys cannot be scoped to costs, which the Cost page says.
import {
	CostConnectionPersistenceError,
	CostConnectionValidationError,
	OPENAI_COST_KEY_MAX_LENGTH,
} from "@maple/domain/http"
import { Array as Arr, Clock, Context, Effect, Layer, type Redacted } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import {
	CostConnectionStore,
	type CostConnectionServiceApi,
	makeCostConnectionMethods,
	refused,
} from "./CostConnectionStore"
import * as OpenAiCosts from "./providers/openai/openai-costs-api"
import { MAX_PULL_PAGES, unixDayStart } from "./providers/openai/OpenAiCostProvider"
import { addDays, utcToday } from "./sync-plan"

/** Days of spend the check reads for the key's organization: one page of daily buckets. */
const VALIDATE_DAYS = 180

const toKeyError = (
	error: OpenAiCosts.OpenAiCostsError,
): CostConnectionValidationError | CostConnectionPersistenceError => {
	// OpenAI answers 400 for text that is not shaped like a key it knows.
	if (error.kind === "unauthorized" || error.kind === "bad_request") {
		return refused("OpenAI rejected this key. Use an Admin API key from the organization's settings.")
	}
	if (error.kind === "forbidden") {
		return refused("This key cannot read the organization's costs. Use an Admin API key.")
	}
	return new CostConnectionPersistenceError({ message: "Could not check this key with OpenAI. Try again." })
}

/** An Admin API key: `sk-admin-` and printable text, unbroken. Nothing else is ever sent as one. */
const couldBeKey = (key: string): boolean =>
	key.length <= OPENAI_COST_KEY_MAX_LENGTH && /^sk-admin-[\x21-\x7e]+$/.test(key)

export type OpenAiCostConnectionServiceApi = CostConnectionServiceApi

export class OpenAiCostConnectionService extends Context.Service<
	OpenAiCostConnectionService,
	OpenAiCostConnectionServiceApi
>()("@maple/backend/services/cost/OpenAiCostConnectionService", {
	make: Effect.gen(function* () {
		const connections = yield* CostConnectionStore
		const httpClient = yield* HttpClient.HttpClient

		/**
		 * The organization the key reads: the one `organization_id` its cost results carry. No endpoint
		 * names it otherwise; the `openai-organization` header names the key's owner, a user.
		 */
		const validateWithOpenAi = Effect.fn("OpenAiCostConnectionService.validateWithOpenAi")(function* (
			key: Redacted.Redacted,
		) {
			const now = yield* Clock.currentTimeMillis
			const tomorrow = addDays(utcToday(now), 1)
			const listing = yield* OpenAiCosts.listCosts(
				httpClient,
				key,
				{
					startTime: unixDayStart(addDays(tomorrow, -VALIDATE_DAYS)),
					endTime: unixDayStart(tomorrow),
					groupBy: [],
				},
				MAX_PULL_PAGES,
			).pipe(Effect.mapError(toKeyError))
			const fromResults = Arr.dedupe(
				Arr.flatMap(listing.buckets, (bucket) =>
					Arr.flatMap(bucket.results, (result) =>
						result.organization_id === undefined ||
						result.organization_id === null ||
						result.organization_id === ""
							? []
							: [result.organization_id],
					),
				),
			)
			const charges = Arr.some(listing.buckets, (bucket) => Arr.isReadonlyArrayNonEmpty(bucket.results))
			yield* Effect.annotateCurrentSpan({
				"maple.cost.openai.pages": listing.pages,
				"maple.cost.openai.organizations": fromResults.length,
				"maple.cost.openai.has_results": charges,
			})
			// Results of two organizations leave no telling which one the key belongs to.
			if (fromResults.length > 1) {
				return yield* refused(
					"OpenAI reports costs of more than one organization for this key, so Maple cannot tell which one it reads.",
				)
			}
			const [organization] = fromResults
			if (organization === undefined) {
				return yield* refused(
					charges
						? "OpenAI did not say which organization this key belongs to, so Maple cannot add it yet."
						: "This OpenAI organization has no API spend in the last 180 days, so there is nothing to read yet.",
				)
			}
			return { accountId: organization, accountLabel: organization }
		})

		return makeCostConnectionMethods({
			connections,
			provider: "openai",
			serviceName: "OpenAiCostConnectionService",
			isValidCredential: couldBeKey,
			invalidCredentialMessage: "That is not an OpenAI Admin API key. They start with sk-admin-.",
			validate: (secret) => validateWithOpenAi(secret),
			timeoutMessage: "Could not reach OpenAI to check this key. Try again.",
			otherAccountMessage:
				"This key belongs to another OpenAI organization than the source does. Remove the source first to switch organizations.",
		})
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(FetchHttpClient.layer, CostConnectionStore.layer)),
	)
}
