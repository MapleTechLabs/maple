// The Anthropic Admin API key an org's Anthropic API spend is read with: checked with Anthropic,
// then kept in the shared cost connection store. Anthropic has no admin key limited to cost
// reads, so any Admin API key is accepted and the Cost page warns about its reach.
import {
	ANTHROPIC_COST_KEY_MAX_LENGTH,
	CostConnectionPersistenceError,
	CostConnectionValidationError,
} from "@maple/domain/http"
import { Clock, Context, Effect, Layer, type Redacted } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import {
	CostConnectionStore,
	type CostConnectionServiceApi,
	makeCostConnectionMethods,
	refused,
} from "./CostConnectionStore"
import * as AnthropicCost from "./providers/anthropic/anthropic-cost-api"
import { addDays, utcToday } from "./sync-plan"

const UNCHECKED = "Could not check this key with Anthropic. Try again."

/** Which call of the check failed decides what a refusal means: the key itself, or its access. */
const toKeyError =
	(step: "organization" | "costs") =>
	(
		error: AnthropicCost.AnthropicCostApiError,
	): CostConnectionValidationError | CostConnectionPersistenceError => {
		const rejected =
			error.kind === "unauthorized" || error.kind === "forbidden" || error.kind === "bad_request"
		if (step === "organization" && rejected) {
			return refused("Anthropic rejected this key. Use an Admin API key from the Claude Console.")
		}
		// A key that read the organization and is then refused its costs is not an admin key's access.
		if (step === "costs" && (error.kind === "forbidden" || error.kind === "unauthorized")) {
			return refused("This key cannot read the organization's costs. Use an Admin API key.")
		}
		return new CostConnectionPersistenceError({ message: UNCHECKED })
	}

/** Shaped like an Admin API key: anything else is never sent to Anthropic. */
const couldBeAdminKey = (key: string): boolean =>
	key.length <= ANTHROPIC_COST_KEY_MAX_LENGTH && /^sk-ant-admin[\x21-\x7e]+$/.test(key)

export type AnthropicCostConnectionServiceApi = CostConnectionServiceApi

export class AnthropicCostConnectionService extends Context.Service<
	AnthropicCostConnectionService,
	AnthropicCostConnectionServiceApi
>()("@maple/backend/services/cost/AnthropicCostConnectionService", {
	make: Effect.gen(function* () {
		const connections = yield* CostConnectionStore
		const httpClient = yield* HttpClient.HttpClient

		/** The key's organization, once the key has proved it reads that organization's cost report. */
		const validateWithAnthropic = Effect.fn("AnthropicCostConnectionService.validateWithAnthropic")(
			function* (key: Redacted.Redacted) {
				const organization = yield* AnthropicCost.getOrganization(httpClient, key).pipe(
					Effect.mapError(toKeyError("organization")),
				)
				const now = yield* Clock.currentTimeMillis
				const today = utcToday(now)
				yield* AnthropicCost.getCostReport(httpClient, key, {
					startDay: addDays(today, -1),
					endDay: today,
				}).pipe(Effect.mapError(toKeyError("costs")))
				return { accountId: organization.id, accountLabel: organization.name }
			},
		)

		return makeCostConnectionMethods({
			connections,
			provider: "anthropic",
			serviceName: "AnthropicCostConnectionService",
			isValidCredential: couldBeAdminKey,
			invalidCredentialMessage:
				"That is not an Anthropic Admin API key. They start with sk-ant-admin.",
			validate: (secret) => validateWithAnthropic(secret),
			timeoutMessage: "Could not reach Anthropic to check this key. Try again.",
			otherAccountMessage:
				"This key belongs to another Anthropic organization than the source does. Remove the source first to switch organizations.",
		})
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(Layer.mergeAll(FetchHttpClient.layer, CostConnectionStore.layer)),
	)
}
