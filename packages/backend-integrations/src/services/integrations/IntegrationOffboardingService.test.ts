import { assert, it } from "@effect/vitest"
import { Effect, Layer, Array as Arr } from "effect"

import { IntegrationsPersistenceError, type OrgId } from "@maple/domain/http"
import {
	fakeOffboardingProviders,
	OFFBOARDED_PROVIDERS,
	type FakeOffboardingOptions,
	type OffboardedProvider,
} from "@maple/backend-integrations/offboarding-providers-test-support"
import { ORG_A } from "@maple/backend-testing/test-two-orgs"
import { IntegrationOffboardingService } from "./IntegrationOffboardingService"

const offboardingOver = (options: FakeOffboardingOptions) =>
	Layer.effect(IntegrationOffboardingService, IntegrationOffboardingService.make).pipe(
		Layer.provide(fakeOffboardingProviders(options)),
	)

const vendorDown = (provider: OffboardedProvider) =>
	Effect.fail(new IntegrationsPersistenceError({ message: `${provider} is down` }))

/** The providers whose teardown ended as `outcome`. */
const withOutcome = (
	results: ReadonlyArray<{ readonly provider: string; readonly outcome: string }>,
	outcome: string,
) =>
	Arr.map(
		Arr.filter(results, (result) => result.outcome === outcome),
		(result) => result.provider,
	)

it.effect("IntegrationOffboardingService.teardown", () =>
	Effect.gen(function* () {
		{
			// runs every integration's vendor teardown for the org
			const calls: Array<{ readonly provider: OffboardedProvider; readonly orgId: OrgId }> = []
			yield* Effect.gen(function* () {
				const offboarding = yield* IntegrationOffboardingService
				const results = yield* offboarding.teardown(ORG_A)
				assert.sameMembers(
					Arr.map(calls, (call) => call.provider),
					[...OFFBOARDED_PROVIDERS],
				)
				assert.isTrue(Arr.every(calls, (call) => call.orgId === ORG_A))
				assert.sameMembers(withOutcome(results, "ok"), [...OFFBOARDED_PROVIDERS])
			}).pipe(
				Effect.provide(
					offboardingOver({
						teardown: (provider, orgId) =>
							Effect.sync(() => void calls.push({ provider, orgId })),
					}),
				),
			)
		}

		// reports a vendor that fails or dies and still runs the others
		yield* Effect.gen(function* () {
			const offboarding = yield* IntegrationOffboardingService
			const results = yield* offboarding.teardown(ORG_A)
			assert.sameMembers(withOutcome(results, "failed"), ["linear", "vercel"])
			assert.lengthOf(withOutcome(results, "ok"), OFFBOARDED_PROVIDERS.length - 2)
		}).pipe(
			Effect.provide(
				offboardingOver({
					teardown: (provider) =>
						provider === "linear"
							? vendorDown(provider)
							: provider === "vercel"
								? Effect.die("a bug in the teardown")
								: Effect.void,
				}),
			),
		)
	}),
)
