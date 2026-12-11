import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import * as Command from "effect/cli/Command"
import { Deferred, Effect, Option } from "effect"
import * as f from "../src/lib/flags"

type Parsed = {
	readonly service: Option.Option<string>
	readonly environment: Option.Option<string>
	readonly search: Option.Option<string>
}

/** Parses the shared text flags the way a command does and hands back what its handler sees. */
const parse = (args: ReadonlyArray<string>) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const seen = yield* Deferred.make<Parsed>()
			const probe = Command.make(
				"probe",
				{ service: f.service, environment: f.environment, search: f.search },
				(flags) => Effect.asVoid(Deferred.succeed(seen, flags)),
			)
			yield* Command.runWith(probe, { version: "0" })(args)
			return yield* Deferred.await(seen)
		}).pipe(Effect.provide(BunServices.layer)),
	)

describe("optional text flags", () => {
	test("a flag that is not passed is none", async () => {
		expect(await parse([])).toEqual({
			service: Option.none(),
			environment: Option.none(),
			search: Option.none(),
		})
	})

	test("an empty value counts as not given", async () => {
		expect(await parse(["-s", "", "--env", "", "-q", ""])).toEqual({
			service: Option.none(),
			environment: Option.none(),
			search: Option.none(),
		})
	})

	test("a value is kept as written, spaces included", async () => {
		expect(await parse(["-s", "api", "-e", " prod ", "--search", "timed out"])).toEqual({
			service: Option.some("api"),
			environment: Option.some(" prod "),
			search: Option.some("timed out"),
		})
	})
})
