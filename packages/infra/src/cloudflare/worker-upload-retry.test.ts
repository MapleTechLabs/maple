import * as Credentials from "@distilled.cloud/cloudflare/Credentials"
import { putWorkerScript } from "@alchemy.run/cloudflare/Workers/WorkerProvider"
import { Effect, Exit, Fiber, Redacted } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"

const CPU_LIMIT = "Error: Script startup exceeded CPU time limit."

/** Uploads against an API that refuses the first `refusals` uploads with `message`, on a test clock. */
const upload = (refusals: number, message: string, dispatchNamespace?: string) => {
	let uploads = 0
	const client = HttpClient.make((request) =>
		Effect.sync(() => {
			uploads++
			const refused = uploads <= refusals
			return HttpClientResponse.fromWeb(
				request,
				Response.json(
					refused
						? { success: false, errors: [{ code: 10021, message }], messages: [], result: null }
						: {
								success: true,
								errors: [],
								messages: [],
								result: { id: "api", startup_time_ms: 5 },
							},
					{ status: refused ? 400 : 200 },
				),
			)
		}),
	)
	return Effect.gen(function* () {
		const fiber = yield* Effect.forkChild(
			putWorkerScript({
				accountId: "account",
				scriptName: "api",
				dispatchNamespace,
				metadata: { mainModule: "main.js" },
				files: [
					new File(["export default {}"], "main.js", { type: "application/javascript+module" }),
				],
			}),
		)
		yield* TestClock.adjust("75 seconds")
		const exit = yield* Fiber.await(fiber)
		return { uploaded: Exit.isSuccess(exit), uploads }
	}).pipe(
		Effect.provideService(HttpClient.HttpClient, client),
		Effect.provideService(
			Credentials.Credentials,
			Effect.succeed(
				Credentials.apiTokenCredentials({
					apiToken: Redacted.make("token"),
					apiBaseUrl: "https://cloudflare.test/client/v4",
				}),
			),
		),
		Effect.provide(TestClock.layer()),
		Effect.scoped,
		Effect.runPromise,
	)
}

// Guards the `@alchemy.run/cloudflare` patch in `patches/`: without it the first refusal is final.
it("uploads a Worker again when Cloudflare refuses it for startup CPU time", async () => {
	expect(await upload(2, CPU_LIMIT)).toEqual({ uploaded: true, uploads: 3 })
	expect(await upload(2, CPU_LIMIT, "namespace")).toEqual({ uploaded: true, uploads: 3 })
	expect(await upload(99, CPU_LIMIT)).toEqual({ uploaded: false, uploads: 5 })
	// Same error code, but the script itself is broken.
	expect(await upload(99, "Uncaught ReferenceError: x is not defined")).toEqual({
		uploaded: false,
		uploads: 1,
	})
})
