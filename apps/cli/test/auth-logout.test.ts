import * as BunServices from "@effect/platform-bun/BunServices"
import { expect, it } from "bun:test"
import { ConfigProvider, Console, Effect, FileSystem, Array as Arr } from "effect"
import * as Command from "effect/cli/Command"
import { HttpClient, HttpClientResponse } from "effect/http"
import { encodeJson } from "@maple/local-server/json"
import { auth } from "../src/commands/auth"
import { MapleConfig, type StoredConfig } from "../src/core/config"

const ISSUER = "https://first.maple.test"
const OTHER = "https://second.maple.test"
const LOGIN: StoredConfig = {
	apiUrl: ISSUER,
	token: "maple_ak_first",
	credentialManaged: true,
	credentialStore: "file",
}

/** `maple auth logout` on a config file read from memory; nothing is written to the real one. */
const logout = async (stored: StoredConfig, status: number) => {
	const sent: Array<string> = []
	const out: Array<string> = []
	const err: Array<string> = []
	let cleared = 0
	const console: Console.Console = {
		...globalThis.console,
		log: (...args) => void out.push(Arr.join(Arr.map(args, String), " ")),
		error: (...args) => void err.push(Arr.join(Arr.map(args, String), " ")),
	}
	const api = HttpClient.make((request, url) => {
		sent.push(`${request.method} ${url.origin}${url.pathname} ${request.headers.authorization}`)
		return Effect.succeed(
			HttpClientResponse.fromWeb(request, Response.json({ message: "down" }, { status })),
		)
	})
	const previousExitCode = process.exitCode
	process.exitCode = 0
	await Effect.runPromise(
		Effect.gen(function* () {
			const config = yield* MapleConfig.make.pipe(
				Effect.provideService(
					FileSystem.FileSystem,
					FileSystem.makeNoop({ readFileString: () => Effect.succeed(encodeJson(stored)) }),
				),
				Effect.provideService(
					ConfigProvider.ConfigProvider,
					ConfigProvider.fromUnknown({ MAPLE_API_URL: OTHER }),
				),
			)
			yield* Command.runWith(auth, { version: "0" })(["logout"]).pipe(
				Effect.provideService(MapleConfig, {
					...config,
					clearRemoteCredential: Effect.sync(() => {
						cleared++
					}),
				}),
			)
		}).pipe(
			Effect.provideService(Console.Console, console),
			Effect.provideService(HttpClient.HttpClient, api),
			Effect.provide(BunServices.layer),
		),
	)
	const exitCode = process.exitCode
	process.exitCode = previousExitCode ?? 0
	return { sent, out, err: Arr.join(err, "\n"), cleared, exitCode }
}

it("logout revokes the key at the API that issued it when MAPLE_API_URL names another", async () => {
	const result = await logout(LOGIN, 200)
	expect(result.sent).toEqual([`DELETE ${ISSUER}/api/auth/cli/session Bearer maple_ak_first`])
	expect(result.cleared).toBe(1)
	expect(result.out).toEqual(["✓ Logged out and removed the stored credential."])
	expect(result.exitCode).toBe(0)
})

it("logout never claims success when the key was not revoked", async () => {
	const result = await logout(LOGIN, 503)
	expect(result.cleared).toBe(1)
	expect(result.out).toEqual([])
	expect(result.err).toContain(`could not revoke its API key at ${ISSUER}: down`)
	expect(result.exitCode).toBe(1)
})

it("logout only forgets a pasted token, which it did not issue", async () => {
	const result = await logout({ ...LOGIN, credentialManaged: false }, 200)
	expect(result.sent).toEqual([])
	expect(result.cleared).toBe(1)
	expect(result.exitCode).toBe(0)
})
