import * as Argument from "effect/cli/Argument"
import * as Command from "effect/cli/Command"
import * as Flag from "effect/cli/Flag"
import {
	Array as Arr,
	Number as Num,
	DateTime,
	Config,
	Console,
	Effect,
	Option,
	Redacted,
	Schema,
	String as Str,
} from "effect"
import { FileSystem } from "effect/FileSystem"
import { HttpClient, HttpClientRequest } from "effect/http"
import * as crypto from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { MapleConfig } from "../core/config"
import { probeLocal, resolveLocalTargetUrl } from "../core/mode"
import { ingestEndpointFor } from "../core/onboarding"
import { storeBlocker, type StoreBlocker } from "@maple/local-server/store-gate"
import { validateToken } from "./auth"
import { jsonFormatRequested, writeJson } from "./json-output"
import { type CommandScope, commandScope, defaultDataDir, mapleCommand } from "./server-args"
import { LocalServerUnreachableError } from "../lib/errors"
import { amber, bold, cyan, dim, green, red } from "../lib/style"

/** Resolve the target local server URL honoring explicit `MAPLE_LOCAL_URL` and live discovery. */
const discoverLocalUrl = (fs: FileSystem, fallback: string): Effect.Effect<string> =>
	Effect.gen(function* () {
		const localUrlFromEnv = yield* Config.option(Config.String("MAPLE_LOCAL_URL")).pipe(
			Config.map(Option.isSome),
			Effect.orElseSucceed(() => false),
		)
		return yield* resolveLocalTargetUrl(fs, fallback, localUrlFromEnv)
	})

const PackageJsonName = Schema.fromJsonString(Schema.Struct({ name: Schema.optional(Schema.String) }))

const readTextSafe = (filePath: string): Option.Option<string> =>
	existsSync(filePath)
		? Effect.runSync(
				Effect.option(
					Effect.try({
						try: () => readFileSync(filePath, "utf8"),
						catch: () => "read-failed" as const,
					}),
				),
			)
		: Option.none()

/** Best-effort inference of a service name from common project manifests in `cwd`. */
export const inferServiceName = (cwd: string = process.cwd()): string => {
	const pkgText = readTextSafe(path.join(cwd, "package.json"))
	if (Option.isSome(pkgText)) {
		const decoded = Schema.decodeOption(PackageJsonName)(pkgText.value)
		if (Option.isSome(decoded) && decoded.value.name !== undefined) {
			const cleaned = Str.trim(decoded.value.name)
			if (cleaned.length > 0) return Str.replace(/^@[^/]+\//, "")(cleaned)
		}
	}
	const pyText = readTextSafe(path.join(cwd, "pyproject.toml"))
	if (Option.isSome(pyText)) {
		const matched = Str.match(/^\s*name\s*=\s*["']([^"']+)["']/m)(pyText.value)
		if (Option.isSome(matched) && matched.value[1]) return Str.trim(matched.value[1])
	}
	const cargoText = readTextSafe(path.join(cwd, "Cargo.toml"))
	if (Option.isSome(cargoText)) {
		const matched = Str.match(/^\s*name\s*=\s*["']([^"']+)["']/m)(cargoText.value)
		if (Option.isSome(matched) && matched.value[1]) return Str.trim(matched.value[1])
	}
	const goModText = readTextSafe(path.join(cwd, "go.mod"))
	if (Option.isSome(goModText)) {
		const matched = Str.match(/^module\s+(\S+)/m)(goModText.value)
		if (Option.isSome(matched) && matched.value[1]) {
			const parts = Str.split("/")(matched.value[1])
			const last = parts[Num.decrement(parts.length)]
			if (last) return last
		}
	}
	return path.basename(cwd) || "my-service"
}

/** Locate libchdb using the same search order as `@maple/local-server/chdb`. */
const findLibchdb = (): string | null => {
	const candidates = [
		process.env.MAPLE_LIBCHDB,
		path.join(path.dirname(process.execPath), "libchdb.so"),
		path.join(path.dirname(process.execPath), "libchdb.dylib"),
		path.join(os.homedir(), ".maple", "bin", "libchdb.so"),
		path.join(os.homedir(), ".maple", "bin", "libchdb.dylib"),
	]
	for (const candidate of candidates) {
		if (candidate && existsSync(candidate)) return candidate
	}
	return null
}

/** Build a minimal valid OTLP/JSON 2-span test trace payload. */
export const buildTestTracePayload = (serviceName: string) => {
	const traceId = crypto.randomBytes(16).toString("hex")
	const spanId = crypto.randomBytes(8).toString("hex")
	const childSpanId = crypto.randomBytes(8).toString("hex")
	const nowMs = DateTime.nowUnsafe().epochMilliseconds
	return {
		traceId,
		payload: {
			resourceSpans: [
				{
					resource: {
						attributes: [{ key: "service.name", value: { stringValue: serviceName } }],
					},
					scopeSpans: [
						{
							scope: { name: "maple-cli" },
							spans: [
								{
									traceId,
									spanId,
									name: "GET /test",
									kind: 2,
									startTimeUnixNano: `${Num.subtract(nowMs, 45)}000000`,
									endTimeUnixNano: `${nowMs}000000`,
									attributes: [
										{ key: "http.request.method", value: { stringValue: "GET" } },
										{ key: "http.route", value: { stringValue: "/test" } },
										{ key: "http.response.status_code", value: { intValue: "200" } },
									],
									status: { code: 1 },
								},
								{
									traceId,
									spanId: childSpanId,
									parentSpanId: spanId,
									name: "SELECT healthcheck",
									kind: 3,
									startTimeUnixNano: `${Num.subtract(nowMs, 30)}000000`,
									endTimeUnixNano: `${Num.subtract(nowMs, 10)}000000`,
									attributes: [
										{ key: "db.system.name", value: { stringValue: "postgresql" } },
									],
									status: { code: 1 },
								},
							],
						},
					],
				},
			],
		},
	}
}

export const status = Command.make("status", {}).pipe(
	Command.withDescription("Show local server and remote workspace status"),
	Command.withHandler(
		Effect.fnUntraced(function* () {
			const fs = yield* FileSystem
			const config = yield* MapleConfig
			const http = yield* HttpClient.HttpClient
			const localUrl = yield* discoverLocalUrl(fs, config.localUrl)
			const localState = yield* probeLocal(http, localUrl)
			const remoteConfigured = Option.isSome(config.token)
			const summary = {
				defaultMode: Option.getOrElse(config.defaultMode, () => "auto"),
				local: {
					url: localUrl,
					status: localState,
					running: localState === "maple" || localState === "busy",
				},
				remote: {
					configured: remoteConfigured,
					apiUrl: Option.getOrElse(config.apiUrl, () => config.defaultApiUrl),
					orgId: Option.getOrNull(config.orgId),
					tokenSource: config.tokenSource,
				},
			}
			if (jsonFormatRequested()) {
				yield* writeJson(summary)
				return
			}
			const localBadge =
				localState === "maple"
					? `${green("●")} running at ${cyan(localUrl)}`
					: localState === "busy"
						? `${amber("●")} busy at ${cyan(localUrl)}`
						: localState === "foreign"
							? `${amber("!")} non-Maple listener on ${localUrl}`
							: `${dim("○")} not running (${localUrl})`
			const remoteBadge = remoteConfigured
				? `${green("●")} signed in (${summary.remote.apiUrl}${summary.remote.orgId ? `, org ${summary.remote.orgId}` : ""})`
				: `${dim("○")} not signed in (run \`maple login\`)`
			yield* Console.log(`Mode:   ${bold(summary.defaultMode)}`)
			yield* Console.log(`Local:  ${localBadge}`)
			yield* Console.log(`Remote: ${remoteBadge}`)
		}),
	),
)

interface DoctorCheck {
	readonly name: string
	readonly status: "ok" | "warn" | "fail"
	readonly detail: string
	readonly hint?: string | undefined
}

/** What `maple start` would refuse about the default store, before it is started. */
export const storeCheck = (blocker: StoreBlocker | undefined, scope: CommandScope): DoctorCheck => {
	if (blocker === undefined)
		return { name: "local-store", status: "ok", detail: "`maple start` can open the local store" }
	const blocked = (detail: string, hint: string): DoctorCheck => ({
		name: "local-store",
		status: "warn",
		detail: `\`maple start\` will refuse the local store: ${detail}`,
		hint,
	})
	const startOver = `Run \`${mapleCommand("start --reset", scope)}\` to discard its live data and start over.`
	switch (blocker.kind) {
		case "newer-schema":
			return blocked("a newer maple wrote it", "Run `maple update` (or `brew upgrade maple`).")
		case "incompatible":
			return blocked("another chDB build wrote it", startOver)
		case "dirty":
			return blocked(
				"its last server was killed before closing it",
				`Run \`${mapleCommand("restore --yes", scope)}\` to go back to its last checkpoint. ${startOver}`,
			)
		case "schema-stale":
			return blocked(
				"it was built from an older schema",
				`Run \`${mapleCommand("schema plan", scope)}\`, then \`${mapleCommand("schema migrate --yes", scope)}\`.`,
			)
	}
}

export const doctor = Command.make("doctor", {}).pipe(
	Command.withDescription("Diagnose local server, libchdb, auth, and OpenTelemetry environment setup"),
	Command.withHandler(
		Effect.fnUntraced(function* () {
			const fs = yield* FileSystem
			const config = yield* MapleConfig
			const http = yield* HttpClient.HttpClient
			const checks: DoctorCheck[] = []

			// 1. libchdb
			const libchdb = findLibchdb()
			checks.push(
				libchdb !== null
					? { name: "libchdb", status: "ok", detail: `found at ${libchdb}` }
					: {
							name: "libchdb",
							status: "warn",
							detail: "libchdb not found beside binary or in ~/.maple/bin",
							hint: "Required for `maple start`. Reinstall via `brew install Makisuo/tap/maple` or `curl -fsSL https://maple.dev/cli/install | sh`.",
						},
			)

			// 2. Local server probe
			const localUrl = yield* discoverLocalUrl(fs, config.localUrl)
			const localState = yield* probeLocal(http, localUrl)
			checks.push(
				localState === "maple"
					? { name: "local-server", status: "ok", detail: `Maple Local listening at ${localUrl}` }
					: localState === "busy"
						? {
								name: "local-server",
								status: "warn",
								detail: `Maple Local at ${localUrl} is busy`,
							}
						: localState === "foreign"
							? {
									name: "local-server",
									status: "warn",
									detail: `Another process is listening on ${localUrl}`,
									hint: "Run `maple start` (auto-picks a free port) or pass `--port <n>`.",
								}
							: {
									name: "local-server",
									status: "ok",
									detail: `No local server running (${localUrl} is free)`,
									hint: "Run `maple start` to launch local OTLP ingest + dashboard.",
								},
			)

			// 3. Local store: a running server holds it open, which reads like an unclean stop.
			if (localState !== "maple" && localState !== "busy") {
				const dataDir = defaultDataDir()
				const store = yield* storeBlocker(dataDir).pipe(
					Effect.map((blocker) => storeCheck(blocker, commandScope({ dataDir }))),
					Effect.catchTag("@maple/cli/ServerStateFileError", (error) =>
						Effect.succeed<DoctorCheck>({
							name: "local-store",
							status: "warn",
							detail: error.message,
						}),
					),
				)
				checks.push(store)
			}

			// 4. Remote auth
			const apiUrl = Str.replace(/\/$/, "")(Option.getOrElse(config.apiUrl, () => config.defaultApiUrl))
			if (Option.isSome(config.token)) {
				const login = (
					status: DoctorCheck["status"],
					detail: string,
					hint?: string,
				): DoctorCheck => ({
					name: "remote-auth",
					status,
					detail,
					hint,
				})
				const checked = yield* validateToken(apiUrl, Redacted.value(config.token.value)).pipe(
					Effect.as(login("ok", `signed in to ${apiUrl}`)),
					Effect.catchTags({
						"@maple/cli/LoginRefusedError": (error) =>
							Effect.succeed(
								login(
									"fail",
									`${apiUrl} refused the login: ${error.message}`,
									config.envTokenOverride
										? "Set MAPLE_API_TOKEN to a valid token, or unset it."
										: "Run `maple login` to sign in again.",
								),
							),
						"@maple/cli/CliAuthError": (error) =>
							Effect.succeed(
								login(
									"fail",
									`could not check the login with ${apiUrl}: ${error.message}`,
									"Check network connectivity or MAPLE_API_URL.",
								),
							),
					}),
				)
				checks.push(checked)
			} else {
				checks.push({
					name: "remote-auth",
					status: "ok",
					detail: "not signed in to Maple Cloud (local-only)",
					hint: "Run `maple login` when you want to query a hosted Maple workspace.",
				})
			}

			// 5. Shell OTel env vars audit
			const readOptEnv = (name: string) =>
				Config.option(Config.String(name)).pipe(
					Effect.map(Option.getOrUndefined),
					Effect.orElseSucceed((): string | undefined => undefined),
				)
			const otelEndpoint = yield* readOptEnv("OTEL_EXPORTER_OTLP_ENDPOINT")
			const otelProtocol = yield* readOptEnv("OTEL_EXPORTER_OTLP_PROTOCOL")
			const otelHeaders = yield* readOptEnv("OTEL_EXPORTER_OTLP_HEADERS")
			if (otelHeaders && /Authorization\s*=\s*Bearer\s+/i.test(otelHeaders)) {
				checks.push({
					name: "otel-headers",
					status: "warn",
					detail: "OTEL_EXPORTER_OTLP_HEADERS contains an unencoded space in `Authorization=Bearer ...`",
					hint: "Use `x-maple-ingest-key=<key>` instead to avoid OTel header-parsing failures.",
				})
			} else if (otelHeaders) {
				checks.push({
					name: "otel-headers",
					status: "ok",
					detail: "OTEL_EXPORTER_OTLP_HEADERS is set",
				})
			}
			if (otelEndpoint) {
				const isLocalTarget = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(otelEndpoint)
				if (isLocalTarget && otelProtocol !== "http/protobuf" && otelProtocol !== "http/json") {
					checks.push({
						name: "otel-protocol",
						status: "warn",
						detail: `OTEL_EXPORTER_OTLP_ENDPOINT targets local (${otelEndpoint}) without OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`,
						hint: "Local Maple serves OTLP/HTTP only; set `export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf` (Python/.NET default to gRPC).",
					})
				} else {
					checks.push({
						name: "otel-endpoint",
						status: "ok",
						detail: `OTEL_EXPORTER_OTLP_ENDPOINT=${otelEndpoint}${otelProtocol ? ` (${otelProtocol})` : ""}`,
					})
				}
			}

			if (Arr.some(checks, (check) => check.status === "fail")) process.exitCode = 1
			if (jsonFormatRequested()) {
				yield* writeJson({ checks })
				return
			}
			yield* Effect.forEach(
				checks,
				(check) =>
					Effect.gen(function* () {
						const icon =
							check.status === "ok"
								? green("✓")
								: check.status === "warn"
									? amber("!")
									: red("✗")
						yield* Console.log(`${icon} ${bold(check.name)}: ${check.detail}`)
						if (check.hint) yield* Console.log(`  ${dim(check.hint)}`)
					}),
				{ discard: true },
			)
		}),
	),
)

const sendTestEndpointFlag = Flag.optional(
	Flag.String("endpoint").pipe(
		Flag.withDescription(
			"OTLP/HTTP base URL (default: running local server, or your Maple region's ingest when --key is set)",
		),
	),
)
const sendTestKeyFlag = Flag.optional(
	Flag.String("key").pipe(Flag.withDescription("Maple ingest key (sent as x-maple-ingest-key)")),
)
const sendTestServiceFlag = Flag.String("service").pipe(
	Flag.withAlias("s"),
	Flag.withDescription("Service name for the synthetic trace"),
	Flag.withDefault("maple-test"),
)

const readNonBlankEnv = (name: string): Effect.Effect<string | undefined> =>
	Config.option(Config.String(name)).pipe(
		Effect.map((opt) =>
			Option.match(opt, {
				onNone: () => undefined,
				onSome: (raw) => (Str.trim(raw).length > 0 ? raw : undefined),
			}),
		),
		Effect.orElseSucceed((): string | undefined => undefined),
	)

/** Keys only work in their own region: `MAPLE_REGION` names it, else the workspace signed in to. */
const cloudIngestUrl = (apiUrl: Option.Option<string>): Effect.Effect<string> =>
	Effect.map(readNonBlankEnv("MAPLE_REGION"), (region) =>
		region === undefined
			? ingestEndpointFor(Option.getOrElse(apiUrl, () => ""))
			: Str.toLowerCase(Str.trim(region)) === "eu"
				? "https://ingest.eu.maple.dev"
				: "https://ingest.maple.dev",
	)

const isLocalEndpointUrl = (url: string): boolean =>
	/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(url)

const isLocalIngestTarget = (
	flagEndpoint: string | undefined,
	explicitKey: string | undefined,
	endpoint: string,
): boolean => (flagEndpoint === undefined && explicitKey === undefined) || isLocalEndpointUrl(endpoint)

/**
 * Resolve the target OTLP endpoint and ingest key for `send-test` / `run`.
 * `MAPLE_LOCAL_INGEST_KEY` is only applied after a local target is selected so it never switches
 * the destination to Maple Cloud, and explicit `--key` / `MAPLE_INGEST_KEY` keep precedence.
 */
export const resolveIngestTarget = (opts: {
	readonly flagEndpoint: string | undefined
	readonly flagKey: string | undefined
	readonly envIngestKey: string | undefined
	readonly envLocalIngestKey: string | undefined
	readonly localUrl: string
	readonly cloudUrl: string
}): Readonly<{ endpoint: string; key: string | undefined }> => {
	const explicitKey = opts.flagKey ?? opts.envIngestKey
	const endpoint = opts.flagEndpoint ?? (explicitKey ? opts.cloudUrl : opts.localUrl)
	const isLocalTarget = isLocalIngestTarget(opts.flagEndpoint, explicitKey, endpoint)
	const key = explicitKey ?? (isLocalTarget ? opts.envLocalIngestKey : undefined)
	return { endpoint, key }
}

export const sendTest = Command.make("send-test", {
	endpoint: sendTestEndpointFlag,
	key: sendTestKeyFlag,
	service: sendTestServiceFlag,
}).pipe(
	Command.withDescription("Send a synthetic 2-span OTLP/HTTP test trace to verify ingest end-to-end"),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const fs = yield* FileSystem
			const config = yield* MapleConfig
			const http = yield* HttpClient.HttpClient
			const envIngestKey = yield* readNonBlankEnv("MAPLE_INGEST_KEY")
			const envLocalIngestKey = yield* readNonBlankEnv("MAPLE_LOCAL_INGEST_KEY")
			const flagEndpoint = Option.getOrUndefined(a.endpoint)
			const flagKey = Option.getOrUndefined(a.key)
			const localUrl =
				flagEndpoint === undefined && (flagKey ?? envIngestKey) === undefined
					? yield* discoverLocalUrl(fs, config.localUrl)
					: config.localUrl
			const { endpoint: baseUrl, key } = resolveIngestTarget({
				flagEndpoint,
				flagKey,
				envIngestKey,
				envLocalIngestKey,
				localUrl,
				cloudUrl: yield* cloudIngestUrl(config.apiUrl),
			})
			const isLocalTarget = isLocalIngestTarget(flagEndpoint, flagKey ?? envIngestKey, baseUrl)
			const url = `${Str.replace(/\/+$/, "")(baseUrl)}/v1/traces`
			const { traceId, payload } = buildTestTracePayload(a.service)

			let request = HttpClientRequest.post(url).pipe(
				HttpClientRequest.setHeader("content-type", "application/json"),
				HttpClientRequest.bodyJsonUnsafe(payload),
			)
			if (key) {
				request = HttpClientRequest.setHeader(request, "x-maple-ingest-key", key)
			}

			const response = yield* http.execute(request).pipe(
				Effect.mapError((error) =>
					isLocalTarget && error.reason._tag === "TransportError"
						? new LocalServerUnreachableError({
								url: baseUrl,
								message: `could not reach the local Maple server at ${baseUrl}`,
								hint: "start it with `maple start`, or set MAPLE_LOCAL_URL to the address it printed",
							})
						: error,
				),
			)
			const body = yield* response.text.pipe(Effect.orElseSucceed(() => ""))
			const ok = response.status >= 200 && response.status < 300

			if (jsonFormatRequested()) {
				yield* writeJson({ ok, status: response.status, url, traceId, service: a.service, body })
				if (!ok) process.exitCode = 1
				return
			}
			if (ok) {
				yield* Console.log(
					`${green("✓")} Test trace accepted by ${cyan(url)} (trace_id=${bold(traceId)}, service=${a.service})`,
				)
			} else {
				yield* Console.error(
					`${red("✗")} Ingest returned HTTP ${response.status} from ${url}${body ? `: ${body}` : ""}`,
				)
				process.exitCode = 1
			}
		}),
	),
)

const runServiceFlag = Flag.optional(
	Flag.String("service").pipe(
		Flag.withAlias("s"),
		Flag.withDescription(
			"OTEL_SERVICE_NAME (default: inferred from package.json / pyproject.toml / go.mod / Cargo.toml)",
		),
	),
)
const runEndpointFlag = Flag.optional(
	Flag.String("endpoint").pipe(
		Flag.withDescription(
			"OTEL_EXPORTER_OTLP_ENDPOINT (default: running local server, or your Maple region's ingest when --key is set)",
		),
	),
)
const runKeyFlag = Flag.optional(
	Flag.String("key").pipe(
		Flag.withDescription("Maple ingest key (sets OTEL_EXPORTER_OTLP_HEADERS=x-maple-ingest-key=...)"),
	),
)
const runCmdArg = Argument.String("command").pipe(
	Argument.withDescription(
		"Command and arguments to run with Maple OTLP env vars injected (use `--` before flags)",
	),
	Argument.variadic({ min: 1 }),
)

const PER_SIGNAL_OTLP_OVERRIDES = [
	"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT",
	"OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
	"OTEL_EXPORTER_OTLP_METRICS_ENDPOINT",
	"OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
	"OTEL_EXPORTER_OTLP_LOGS_PROTOCOL",
	"OTEL_EXPORTER_OTLP_METRICS_PROTOCOL",
] as const

const PER_SIGNAL_OTLP_HEADER_OVERRIDES = [
	"OTEL_EXPORTER_OTLP_TRACES_HEADERS",
	"OTEL_EXPORTER_OTLP_LOGS_HEADERS",
	"OTEL_EXPORTER_OTLP_METRICS_HEADERS",
] as const

export const buildRunChildEnv = (
	opts: {
		readonly endpoint: string
		readonly serviceName: string
		readonly key: string | undefined
	},
	baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv => {
	const merged: NodeJS.ProcessEnv = {
		...baseEnv,
		MAPLE_ENDPOINT: opts.endpoint,
		OTEL_EXPORTER_OTLP_ENDPOINT: opts.endpoint,
		OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
		OTEL_SERVICE_NAME: opts.serviceName,
	}
	for (const name of PER_SIGNAL_OTLP_OVERRIDES) {
		delete merged[name]
	}
	for (const name of PER_SIGNAL_OTLP_HEADER_OVERRIDES) {
		delete merged[name]
	}
	if (opts.key) {
		merged.MAPLE_INGEST_KEY = opts.key
		merged.OTEL_EXPORTER_OTLP_HEADERS = `x-maple-ingest-key=${encodeURIComponent(opts.key)}`
	} else {
		delete merged.MAPLE_INGEST_KEY
		delete merged.OTEL_EXPORTER_OTLP_HEADERS
	}
	return merged
}

export const runCommand = Command.make("run", {
	service: runServiceFlag,
	endpoint: runEndpointFlag,
	key: runKeyFlag,
	command: runCmdArg,
}).pipe(
	Command.withDescription("Run a command with Maple OpenTelemetry environment variables pre-configured"),
	Command.withHandler(
		Effect.fnUntraced(function* (a) {
			const fs = yield* FileSystem
			const config = yield* MapleConfig
			const envIngestKey = yield* readNonBlankEnv("MAPLE_INGEST_KEY")
			const envLocalIngestKey = yield* readNonBlankEnv("MAPLE_LOCAL_INGEST_KEY")
			const flagEndpoint = Option.getOrUndefined(a.endpoint)
			const flagKey = Option.getOrUndefined(a.key)
			const localUrl =
				flagEndpoint === undefined && (flagKey ?? envIngestKey) === undefined
					? yield* discoverLocalUrl(fs, config.localUrl)
					: config.localUrl
			const { endpoint, key } = resolveIngestTarget({
				flagEndpoint,
				flagKey,
				envIngestKey,
				envLocalIngestKey,
				localUrl,
				cloudUrl: yield* cloudIngestUrl(config.apiUrl),
			})
			const serviceName = Option.getOrUndefined(a.service) ?? inferServiceName()
			const childEnv = buildRunChildEnv({ endpoint, serviceName, key })
			yield* Effect.sync(() =>
				process.stderr.write(
					`${dim("maple run")} ${cyan(endpoint)} ${dim(`(service=${serviceName}${key ? ", authenticated" : ", local"})`)}\n`,
				),
			)
			const cmd = Array.from(a.command)
			const exitCode = yield* Effect.scoped(
				Effect.acquireRelease(
					Effect.try({
						try: () =>
							Bun.spawn(cmd, {
								env: childEnv,
								stdin: "inherit",
								stdout: "inherit",
								stderr: "inherit",
							}),
						catch: (err) => (err instanceof Error ? err.message : String(err)),
					}),
					(proc) =>
						Effect.suspend(() => {
							if (proc.exitCode !== null) return Effect.void
							return Effect.sync(() => {
								proc.kill("SIGTERM")
							}).pipe(
								Effect.andThen(
									Effect.promise(() => proc.exited).pipe(
										Effect.timeoutOption("5 seconds"),
										Effect.flatMap((exited) =>
											Option.isSome(exited)
												? Effect.void
												: Effect.sync(() => {
														proc.kill("SIGKILL")
													}).pipe(
														Effect.andThen(Effect.promise(() => proc.exited)),
													),
										),
									),
								),
								Effect.ignore,
							)
						}),
				).pipe(
					Effect.flatMap((proc) =>
						Effect.tryPromise({
							try: () => proc.exited,
							catch: (err) => (err instanceof Error ? err.message : String(err)),
						}),
					),
				),
			).pipe(
				Effect.catch((message) =>
					Console.error(`${red("✗")} cannot run ${cmd[0] ?? "command"}: ${message}`).pipe(
						Effect.as(127),
					),
				),
			)
			if (exitCode !== 0) {
				process.exitCode = exitCode
			}
		}),
	),
)
