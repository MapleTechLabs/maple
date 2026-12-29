import * as os from "node:os"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import {
	Number as Num,
	Clock,
	Config,
	Console,
	Duration,
	Effect,
	Fiber,
	Option,
	Redacted,
	Schema,
	Stream,
	String as Str,
} from "effect"
import { Stdio } from "effect/Stdio"
import { HttpClient, HttpClientRequest } from "effect/http"
import { MapleConfig, type StoredCredential } from "../core/config"
import { deleteNativeCredential } from "../core/credential-store"
import { Mode } from "../core/mode"
import { reportProgress } from "../core/onboarding"
import { encodeJsonEffect } from "@maple/local-server/json"
import { printJson } from "../lib/output"

class CliAuthError extends Schema.TaggedError<CliAuthError>()("@maple/cli/CliAuthError", {
	message: Schema.String,
}) {}

/**
 * A login the person has to redo or fix: bad input, a denied, expired or spent code, or
 * credentials the API refused. Expected, so the root span stays `Ok`.
 */
class CliLoginRefusedError extends Schema.TaggedError<CliLoginRefusedError>()(
	"@maple/cli/LoginRefusedError",
	{ message: Schema.String },
) {}

type Session = { readonly orgId: string; readonly userId: string; readonly roles?: ReadonlyArray<string> }
type DeviceStart = {
	readonly deviceCode: string
	readonly userCode: string
	readonly verificationUri: string
	readonly verificationUriComplete: string
	readonly expiresIn: number
	readonly interval: number
}
type DevicePoll =
	| { readonly status: "pending"; readonly interval: number }
	| { readonly status: "complete"; readonly token: string; readonly orgId: string; readonly userId: string }
	| { readonly status: "denied" }
	| { readonly status: "expired" }

/**
 * Read the first line of standard input, or everything before EOF when the
 * input never ends in a newline (a piped `--with-token` secret usually does
 * not). `Stdio.stdin` terminates at EOF and `splitLines` flushes the trailing
 * partial line, so both cases resolve rather than hanging.
 *
 * Deliberately NOT `Terminal.readLine`: that waits for a readline "line" event
 * and never resolves on EOF, so `printf tok | maple auth login --with-token`
 * would hang forever.
 */
const readStdinLine = Effect.gen(function* () {
	const stdio = yield* Stdio
	const line = yield* Stream.decodeText(stdio.stdin).pipe(Stream.splitLines, Stream.take(1), Stream.runHead)
	return Option.getOrElse(line, () => "")
}).pipe(Effect.orElseSucceed(() => ""))

const normalizeApiUrl = (value: string) =>
	Effect.try({
		try: () => {
			const url = new URL(value)
			if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("unsupported protocol")
			return url.origin
		},
		catch: () => new CliLoginRefusedError({ message: `Invalid Maple API URL: ${value}` }),
	})

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "[::1]"])

const isHttpsOrLoopback = (apiUrl: string): boolean =>
	Option.exists(
		Option.liftThrowable(() => new URL(apiUrl))(),
		(url) => url.protocol === "https:" || LOOPBACK_HOSTS.has(url.hostname),
	)

interface JsonRequestInit {
	readonly method?: "GET" | "POST" | "DELETE"
	readonly headers?: Readonly<Record<string, string>>
	readonly body?: string
}

const requestJson = <A>(
	url: string,
	init?: JsonRequestInit,
): Effect.Effect<A, CliAuthError | CliLoginRefusedError, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		let request = HttpClientRequest.make(init?.method ?? "GET")(url)
		if (init?.headers !== undefined) {
			request = HttpClientRequest.setHeaders(request, init.headers)
		}
		if (init?.body !== undefined) {
			request = HttpClientRequest.bodyText(request, init.body, "application/json")
		}

		const response = yield* client.execute(request).pipe(
			Effect.mapError(
				(error) =>
					new CliAuthError({
						message: error instanceof Error ? error.message : "Maple API request failed",
					}),
			),
		)
		const body = (yield* response.json.pipe(Effect.orElseSucceed(() => null))) as
			| ({ message?: unknown } & A)
			| null
		if (response.status < 200 || response.status >= 300) {
			const message =
				typeof body?.message === "string"
					? body.message
					: `Maple API returned HTTP ${response.status}`
			// A 4xx refuses the token or code the person gave; a 5xx is ours.
			return yield* response.status < 500
				? new CliLoginRefusedError({ message })
				: new CliAuthError({ message })
		}
		if (body === null) {
			return yield* new CliAuthError({ message: "Maple API returned an empty response" })
		}
		return body
	})

export const validateToken = (
	apiUrl: string,
	token: string,
): Effect.Effect<Session, CliAuthError | CliLoginRefusedError, HttpClient.HttpClient> =>
	requestJson<Session>(`${apiUrl}/api/auth/session`, {
		headers: { authorization: `Bearer ${token}` },
	}).pipe(
		Effect.filterOrFail(
			(session) => typeof session.orgId === "string" && typeof session.userId === "string",
			() => new CliAuthError({ message: "Maple returned an invalid session response" }),
		),
	)

const revokeManagedToken = (apiUrl: string, token: string) =>
	requestJson(`${apiUrl}/api/auth/cli/session`, {
		method: "DELETE",
		headers: { authorization: `Bearer ${token}` },
	}).pipe(Effect.asVoid)

const openBrowser = (url: string) => {
	const command = process.platform === "darwin" ? ["open", url] : ["xdg-open", url]
	const fail = () => new CliAuthError({ message: "Could not open a browser" })
	return Effect.try({
		try: () => Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
		catch: fail,
	}).pipe(
		Effect.flatMap((child) => Effect.tryPromise({ try: () => child.exited, catch: fail })),
		Effect.filterOrFail((code) => code === 0, fail),
		Effect.asVoid,
	)
}

const saveCredential = (apiUrl: string, token: string, session: Session, managed: boolean) =>
	Effect.gen(function* () {
		const config = yield* MapleConfig
		const previousApiUrl = Option.getOrUndefined(config.apiUrl)
		const previousToken = Option.map(config.token, Redacted.value).pipe(Option.getOrUndefined)
		const previousManaged = config.credentialManaged
		const store = yield* config.saveRemoteCredential({
			apiUrl,
			token,
			orgId: session.orgId,
			userId: session.userId,
			managed,
		})
		if (store === "file") {
			yield* Console.error(
				"Warning: no native credential store was available; the token was saved to ~/.maple/config.json (0600).",
			)
		}
		if (previousToken && previousApiUrl && previousManaged && previousToken !== token) {
			yield* revokeManagedToken(previousApiUrl, previousToken).pipe(Effect.ignore)
		}
		if (previousApiUrl && previousApiUrl !== apiUrl) {
			yield* deleteNativeCredential(previousApiUrl)
		}
		return store
	})

const HandoffAnswer = Schema.Union([
	Schema.Struct({
		status: Schema.Literal("complete"),
		token: Schema.String,
		orgId: Schema.String,
		userId: Schema.String,
	}),
	Schema.Struct({ status: Schema.Literals(["pending", "denied", "expired"]) }),
])
const decodeHandoffAnswer = Schema.decodeUnknownEffect(HandoffAnswer)

export const HANDOFF_SPENT_MESSAGE =
	"handoff code expired or already used: ask the user to click Copy prompt in Maple again and paste you the new prompt; keep setting up meanwhile"
export const ONBOARDING_NEXT_STEP =
	"Follow https://maple.dev/SKILL.md; report progress with `maple onboarding report <stage> <status>`."

/**
 * Sign in with a dashboard handoff code: a device code Maple approved when it minted it, so one
 * token request completes the login. The code is never printed.
 */
export const handoffLogin = Effect.fnUntraced(function* (apiUrl: string, code: string) {
	// The code is a credential: it never crosses the network in clear, only to a local API.
	if (!isHttpsOrLoopback(apiUrl)) {
		return yield* new CliLoginRefusedError({
			message: `Refusing to send a handoff code over plain HTTP to ${apiUrl}; use the https:// API URL`,
		})
	}
	// oxlint-disable-next-line maple/no-effect-or-die -- encoding plain data to JSON cannot fail
	const body = yield* encodeJsonEffect({ deviceCode: code }).pipe(Effect.orDie)
	const answer = yield* requestJson<unknown>(`${apiUrl}/api/auth/cli/device/token`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body,
	}).pipe(
		Effect.flatMap((raw) =>
			decodeHandoffAnswer(raw).pipe(
				Effect.mapError(
					() => new CliAuthError({ message: "Maple returned an invalid handoff response" }),
				),
			),
		),
	)
	if (answer.status !== "complete")
		return yield* new CliLoginRefusedError({ message: HANDOFF_SPENT_MESSAGE })
	const session = yield* validateToken(apiUrl, answer.token)
	const store = yield* saveCredential(apiUrl, answer.token, session, true)
	yield* Console.log(`✓ Logged in to ${apiUrl} as ${session.userId} (${session.orgId}) via ${store}.`)
	const reported = yield* reportProgress(
		{ apiUrl, token: answer.token },
		{ stage: "connect_agent", status: "completed", note: "maple CLI" },
	)
	if (reported._tag === "failed") {
		yield* Console.error(`Warning: could not report onboarding progress: ${reported.message}`)
	}
	yield* Console.log(ONBOARDING_NEXT_STEP)
})

const handoffFromEnv = Config.option(Config.String("MAPLE_HANDOFF")).pipe(
	Config.map(Option.filter((value) => Str.trim(value) !== "")),
)

const loginFlags = {
	apiUrl: Flag.optional(
		Flag.String("api-url").pipe(
			Flag.withDescription("Maple API base URL (default: https://api.maple.dev)"),
		),
	),
	withToken: Flag.Boolean("with-token").pipe(
		Flag.withDescription("Read an existing API token from standard input instead of opening a browser"),
		Flag.withDefault(false),
	),
}

const loginHandler = Effect.fnUntraced(function* (a: {
	readonly apiUrl: Option.Option<string>
	readonly withToken: boolean
}) {
	const config = yield* MapleConfig
	if (config.envTokenOverride) {
		return yield* new CliLoginRefusedError({
			message:
				"MAPLE_API_TOKEN is set and overrides stored credentials. Unset it before running maple auth login.",
		})
	}
	const apiUrl = yield* normalizeApiUrl(Option.getOrElse(a.apiUrl, () => config.defaultApiUrl))
	// Env only, never a flag: a flag would leave the code in shell history and `ps`.
	const envHandoff = yield* handoffFromEnv.pipe(Effect.orElseSucceed(() => Option.none<string>()))
	const handoff = Option.map(envHandoff, Str.trim)
	if (Option.isSome(handoff)) {
		if (a.withToken) {
			return yield* new CliLoginRefusedError({
				message: "Pass either a handoff code or --with-token, not both",
			})
		}
		return yield* handoffLogin(apiUrl, handoff.value)
	}

	if (a.withToken) {
		const token = yield* Effect.map(readStdinLine, Str.trim)
		if (!token)
			return yield* new CliLoginRefusedError({ message: "No token was provided on standard input" })
		const session = yield* validateToken(apiUrl, token)
		const store = yield* saveCredential(apiUrl, token, session, false)
		yield* Console.log(`✓ Logged in to ${apiUrl} as ${session.userId} (${session.orgId}) via ${store}.`)
		return
	}

	const startBody = yield* encodeJsonEffect({ deviceName: `Maple CLI on ${os.hostname()}` }).pipe(
		// oxlint-disable-next-line maple/no-effect-or-die -- encoding plain data to JSON cannot fail
		Effect.orDie,
	)
	const started = yield* requestJson<DeviceStart>(`${apiUrl}/api/auth/cli/device`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: startBody,
	})
	yield* Console.error(`! First copy your one-time code: ${started.userCode}`)
	yield* Console.error(`  ${started.verificationUri}`)
	// Poll from the start: approving in a tab opened by hand must not wait on a keypress.
	const browser = yield* Effect.forkChild(
		process.stdin.isTTY && process.stdout.isTTY
			? Console.error("Press Enter to open Maple in your browser, or open the link above…").pipe(
					Effect.andThen(readStdinLine),
					Effect.andThen(openBrowser(started.verificationUriComplete)),
					Effect.catchTag("@maple/cli/CliAuthError", () =>
						Console.error(`Could not open a browser. Visit ${started.verificationUriComplete}`),
					),
				)
			: Console.error(`Open ${started.verificationUriComplete} to continue.`),
	)
	const token = yield* pollDeviceToken(apiUrl, started).pipe(
		Effect.ensuring(
			Fiber.interrupt(browser).pipe(
				// An interrupted stdin read stays referenced and would keep the process alive.
				Effect.andThen(Effect.sync(() => process.stdin.destroy())),
			),
		),
	)
	const session = yield* validateToken(apiUrl, token)
	const store = yield* saveCredential(apiUrl, token, session, true)
	yield* Console.log(`✓ Logged in to ${apiUrl} as ${session.userId} (${session.orgId}) via ${store}.`)
})

/** Poll until the browser approves, denies, or the code expires. */
const pollDeviceToken = Effect.fnUntraced(function* (apiUrl: string, started: DeviceStart) {
	const currentTimeMs = yield* Clock.currentTimeMillis
	const deadline = Num.sum(currentTimeMs, Num.multiply(started.expiresIn, 1000))
	const expired = new CliLoginRefusedError({
		message: "CLI login code expired; run maple auth login again",
	})
	const poll = (interval: number): Effect.Effect<string, CliLoginRefusedError, HttpClient.HttpClient> =>
		Effect.gen(function* () {
			// Written as `!(now < deadline)` so a missing `expiresIn` (NaN deadline) refuses, as the old loop did.
			if (!((yield* Clock.currentTimeMillis) < deadline)) return yield* expired
			yield* Effect.sleep(Duration.seconds(interval))
			// oxlint-disable-next-line maple/no-effect-or-die -- encoding plain data to JSON cannot fail
			const pollBody = yield* encodeJsonEffect({ deviceCode: started.deviceCode }).pipe(Effect.orDie)
			const result = yield* requestJson<DevicePoll>(`${apiUrl}/api/auth/cli/device/token`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: pollBody,
			}).pipe(Effect.option)
			if (Option.isNone(result)) return yield* poll(interval)
			if (result.value.status === "pending")
				return yield* poll(Num.ReducerMax.combine(interval, result.value.interval))
			if (result.value.status === "denied") {
				return yield* new CliLoginRefusedError({ message: "CLI login was denied in the browser" })
			}
			if (result.value.status === "expired") return yield* expired
			return result.value.token
		})
	return yield* poll(Num.ReducerMax.combine(1, started.interval))
})

const makeLogin = (name: string) =>
	Command.make(name, loginFlags).pipe(
		Command.withDescription("Authenticate to a Maple workspace in your browser"),
		Command.withHandler(loginHandler),
	)

const statusHandler = Effect.fnUntraced(function* () {
	const config = yield* MapleConfig
	const apiUrl = Option.getOrUndefined(config.apiUrl)
	const token = Option.map(config.token, Redacted.value).pipe(Option.getOrUndefined)
	if (!apiUrl || !token) {
		process.exitCode = 1
		yield* Console.error("Not logged in. Run `maple auth login`.")
		return
	}
	const session = yield* validateToken(apiUrl, token).pipe(
		Effect.asSome,
		Effect.catchTags({
			"@maple/cli/LoginRefusedError": (error) =>
				Effect.as(Console.error(`${apiUrl} refused the login: ${error.message}`), Option.none()),
			"@maple/cli/CliAuthError": (error) =>
				Effect.as(
					Console.error(`Could not check the login with ${apiUrl}: ${error.message}`),
					Option.none(),
				),
		}),
	)
	if (Option.isNone(session)) {
		process.exitCode = 1
		return
	}
	yield* Console.log(`✓ Logged in to ${apiUrl}`)
	yield* Console.log(`  User: ${session.value.userId}`)
	yield* Console.log(`  Workspace: ${session.value.orgId}`)
	yield* Console.log(`  Credential: ${config.tokenSource}`)
})

const makeStatus = (name: string) =>
	Command.make(name, {}).pipe(
		Command.withDescription("Show and validate the active Maple login"),
		Command.withHandler(statusHandler),
	)

const revokeStoredCredential = (credential: StoredCredential) =>
	Option.match(credential.token, {
		onNone: () => Effect.fail(new CliAuthError({ message: "the credential store did not return it" })),
		onSome: (token) => revokeManagedToken(credential.apiUrl, Redacted.value(token)),
	})

const logoutHandler = Effect.fnUntraced(function* () {
	const config = yield* MapleConfig
	if (config.envTokenOverride) {
		return yield* new CliLoginRefusedError({
			message: "MAPLE_API_TOKEN is set and cannot be removed by Maple. Unset it to log out.",
		})
	}
	// The saved login, not the resolved target: `MAPLE_API_URL` may name another API than its issuer.
	const stored = yield* config.storedCredential
	const credential = Option.filter(stored, ({ managed }) => managed)
	const failure = Option.isSome(credential)
		? yield* revokeStoredCredential(credential.value).pipe(
				Effect.as(Option.none<string>()),
				Effect.catch((error) => Effect.succeedSome(error.message)),
			)
		: Option.none<string>()
	yield* config.clearRemoteCredential
	if (Option.isSome(credential) && Option.isSome(failure)) {
		process.exitCode = 1
		yield* Console.error(
			`Removed the login from this machine, but could not revoke its API key at ${credential.value.apiUrl}: ${failure.value}\n` +
				"The key may still work until it expires. Revoke it in Maple under Settings → Keys.",
		)
		return
	}
	yield* Console.log("✓ Logged out and removed the stored credential.")
})

const makeLogout = (name: string) =>
	Command.make(name, {}).pipe(
		Command.withDescription("Revoke and remove the active Maple login"),
		Command.withHandler(logoutHandler),
	)

export const login = makeLogin("login")
export const logout = makeLogout("logout")
const authLogin = makeLogin("login")
const authStatus = makeStatus("status")
const authLogout = makeLogout("logout")

export const auth = Command.make("auth").pipe(
	Command.withDescription("Manage Maple authentication"),
	Command.withSubcommands([authLogin, authStatus, authLogout]),
)

export const whoami = Command.make("whoami", {}).pipe(
	Command.withDescription("Show the resolved mode (local/remote) and target"),
	Command.withHandler(
		Effect.fnUntraced(function* () {
			const config = yield* MapleConfig
			const mode = yield* Mode
			const defaultMode = Option.getOrElse(config.defaultMode, () => "auto" as const)
			const resolved = yield* mode.resolve.pipe(
				Effect.map((m) => ({ ok: true as const, m })),
				Effect.catch((error) =>
					Effect.succeed({ ok: false as const, message: error.message, hint: error.hint }),
				),
			)
			if (!resolved.ok) {
				yield* printJson({
					mode: "none",
					defaultMode,
					message: resolved.message,
					...Option.match(Option.fromUndefinedOr(resolved.hint), {
						onNone: () => undefined,
						onSome: (hint) => ({ hint }),
					}),
				})
				return
			}
			yield* printJson(
				resolved.m._tag === "local"
					? { mode: "local", defaultMode, url: resolved.m.baseUrl }
					: {
							mode: "remote",
							defaultMode,
							apiUrl: resolved.m.apiUrl,
							orgId: resolved.m.orgId ?? null,
						},
			)
		}),
	),
)
