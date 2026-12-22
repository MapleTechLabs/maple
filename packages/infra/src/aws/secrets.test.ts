import { Providers } from "@alchemy.run/aws"
import { expect, it } from "@effect/vitest"
import * as Stack from "alchemy/Stack"
import { Effect } from "effect"
import { ecsSecrets } from "./secrets.ts"

it.effect("only the secret that held an ID before scoping claims it", () =>
	Effect.gen(function* () {
		const scraper = yield* ecsSecrets("scraper", "maple-scraper", {})("otel-ingest-key", "a")
		const shadow = yield* ecsSecrets("shadow", "maple-shadow", {})("otel-ingest-key", "b")
		const added = yield* ecsSecrets("ingest", "maple-ingest", {})("added-later", "c")
		expect(scraper.FormerFqns).toEqual(["otel-ingest-key"])
		expect(shadow.FormerFqns ?? []).toEqual([])
		expect(added.FormerFqns ?? []).toEqual([])
	}).pipe(
		Effect.provideService(Providers, {
			kind: "ProviderCollection",
			get: () => undefined,
			providers: {},
		}),
		Effect.provideService(Stack.Stack, {
			name: "test",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}),
	),
)
