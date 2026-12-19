import { assert, describe, it } from "@effect/vitest"
import { IncidentTriagePriorDiagnosis, IncidentTriageRequest } from "@maple/domain/http"
import { InvestigationId } from "@maple/primitives"
import { Effect, Redacted, Schema, String as Str } from "effect"
import { FetchHttpClient } from "effect/http"
import { layerDecisionModel } from "@maple/ai-platform/llm"
import { classifyIncident } from "./incident-classifier"

const env = { CLOUDFLARE_ACCOUNT_ID: "test-account", CLOUDFLARE_API_KEY: Redacted.make("test-key") }

const request = new IncidentTriageRequest({
	title: "404 Not Found /wp-admin/setup-config.php",
	incidentKind: "error",
	detectorSeverity: null,
	serviceName: "maple-api",
	deploymentEnv: "production",
	exceptionType: "NotFoundError",
	exceptionMessage: "No route for GET /wp-admin/setup-config.php",
	topFrame: null,
	occurrenceCount: 4120,
	signalType: null,
	observedValue: null,
	thresholdValue: null,
})

const run = (fetch: typeof globalThis.fetch, input: IncidentTriageRequest = request) =>
	classifyIncident({ request: input, model: "@cf/cloudflare/clef" }).pipe(
		Effect.provide(layerDecisionModel(env)),
		Effect.provideService(FetchHttpClient.Fetch, fetch),
	)

describe("classifyIncident", () => {
	it.effect("reports no match as null, and no priors as absent", () =>
		Effect.gen(function* () {
			const asInvestigationId = Schema.decodeUnknownSync(InvestigationId)
			const withPriors = new IncidentTriageRequest({
				...request,
				priorDiagnoses: [
					new IncidentTriagePriorDiagnosis({
						investigationId: asInvestigationId("11111111-1111-4111-8111-111111111111"),
						headline: "Checkout retries exhausted",
						exceptionType: "TimeoutError",
					}),
				],
			})
			const fetch: typeof globalThis.fetch = async (input, init) => {
				const body =
					init?.body != null
						? await new Response(init.body).text()
						: input instanceof Request
							? await input.text()
							: ""
				return new Response(
					JSON.stringify(
						Str.includes("prior_1")(body)
							? {
									model: "@cf/cloudflare/clef",
									answers: {
										prior: {
											type: "choice",
											choice: "none",
											probabilities: { none: 0.97, prior_1: 0.03 },
										},
									},
									usage: { input_tokens: 500, output_tokens: 40 },
								}
							: {
									model: "@cf/cloudflare/clef",
									answers: {
										disposition: {
											type: "choice",
											choice: "noise",
											probabilities: { investigate: 0.01, monitor: 0.03, noise: 0.96 },
										},
										severity: {
											type: "score",
											score: 0,
											probabilities: { "0": 0.9, "1": 0.06, "2": 0.03, "3": 0.01 },
										},
										userImpact: { type: "noul", noul: 0.12 },
									},
									usage: { input_tokens: 400, output_tokens: 60 },
								},
					),
					{ status: 200 },
				)
			}

			const matched = yield* run(fetch, withPriors)
			assert.isNull(matched.matchedPrior)

			const alone = yield* run(fetch)
			assert.isUndefined(alone.matchedPrior)
		}),
	)
})
