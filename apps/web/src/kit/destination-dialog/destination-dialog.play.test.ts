// The dialog with the layers it provides itself, as the rule editor mounts it. A read missing from
// them takes the whole page down when its provider is picked.
import { defaultDestinationForm } from "@maple/web-data/alerts/form-utils"
import { Effect, Layer, type Scope } from "effect"
import { HtmlPlay } from "effect/ui/html/testing"
import { Locator, TestHost } from "effect/ui/testing"
import { expect, test } from "vitest"
import { MapleApiV2Client, MapleInternalApiClient } from "../../platform/api-clients"
import { DestinationDialog } from "./DestinationDialog"
import { destinationFixtureProps } from "./fixtures"

const services = Layer.mergeAll(MapleApiV2Client.layer, MapleInternalApiClient.layer, TestHost.layer())

const run = <E>(steps: Effect.Effect<void, E, Layer.Success<typeof services> | Scope.Scope>) =>
	Effect.runPromise(steps.pipe(Effect.scoped, Effect.provide(services)))

test("a new email destination asks for the org's members", () =>
	expect(
		run(
			Effect.gen(function* () {
				const play = yield* HtmlPlay.make(
					DestinationDialog,
					destinationFixtureProps(
						{ form: defaultDestinationForm("email"), isProviderLocked: true },
						true,
					),
				)
				yield* play.expect(Locator.text("Recipients", { exact: true })).toExist()
			}),
		),
	).resolves.toBeUndefined())
