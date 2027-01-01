import { describe, expect, test } from "bun:test"
import * as BunServices from "@effect/platform-bun/BunServices"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as Command from "effect/cli/Command"
import { ConfigProvider, Effect, FileSystem, Layer, Option, Redacted, Schema } from "effect"
import { HttpClient, HttpClientError } from "effect/http"
import { MapleConfig, resolveEnvToken, type MapleConfigValues } from "../core/config"
import { LocalServerUnreachableError } from "../lib/errors"
import {
	buildRunChildEnv,
	buildTestTracePayload,
	inferServiceName,
	resolveIngestTarget,
	sendTest,
	storeCheck,
} from "./setup-tools"

const withTempDir = (run: (dir: string) => void) => {
	const dir = mkdtempSync(path.join(os.tmpdir(), "maple-setup-tools-"))
	try {
		run(dir)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
}

test("inferServiceName", () => {
	// strips npm scope from package.json name
	withTempDir((dir) => {
		writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@acme/payments-api" }))
		expect(inferServiceName(dir)).toBe("payments-api")
	})

	// reads pyproject.toml, Cargo.toml, and go.mod
	withTempDir((dir) => {
		writeFileSync(path.join(dir, "pyproject.toml"), '[project]\nname = "billing-worker"\n')
		expect(inferServiceName(dir)).toBe("billing-worker")
	})
	withTempDir((dir) => {
		writeFileSync(path.join(dir, "Cargo.toml"), '[package]\nname = "ingest-gateway"\n')
		expect(inferServiceName(dir)).toBe("ingest-gateway")
	})
	withTempDir((dir) => {
		writeFileSync(path.join(dir, "go.mod"), "module github.com/acme/orders-svc\n")
		expect(inferServiceName(dir)).toBe("orders-svc")
	})

	// falls back to directory basename
	withTempDir((dir) => {
		expect(inferServiceName(dir)).toBe(path.basename(dir))
	})
})

describe("buildTestTracePayload", () => {
	test("emits a valid 2-span parent/child OTLP trace payload", () => {
		const { traceId, payload } = buildTestTracePayload("checkout-api")
		expect(traceId).toMatch(/^[0-9a-f]{32}$/)
		expect(payload.resourceSpans).toHaveLength(1)
		const resource = payload.resourceSpans[0]?.resource
		expect(resource?.attributes).toEqual([
			{ key: "service.name", value: { stringValue: "checkout-api" } },
		])
		const spans = payload.resourceSpans[0]?.scopeSpans[0]?.spans ?? []
		expect(spans).toHaveLength(2)
		expect(spans[0]?.traceId).toBe(traceId)
		expect(spans[1]?.traceId).toBe(traceId)
		expect(spans[1]?.parentSpanId).toBe(spans[0]?.spanId)
	})
})

describe("buildRunChildEnv", () => {
	test("clears per-signal OTLP overrides and sets both OTLP header and MAPLE_INGEST_KEY", () => {
		const env = buildRunChildEnv(
			{
				endpoint: "http://127.0.0.1:4318",
				serviceName: "checkout-api",
				key: "maple_sk_test",
			},
			{
				PATH: "/usr/bin",
				MAPLE_ENDPOINT: "https://ingest.maple.dev",
				OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://staging.example.com/v1/traces",
				OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "grpc",
				OTEL_EXPORTER_OTLP_TRACES_HEADERS: "Authorization=Bearer old",
			},
		)
		expect(env.MAPLE_ENDPOINT).toBe("http://127.0.0.1:4318")
		expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe("http://127.0.0.1:4318")
		expect(env.OTEL_EXPORTER_OTLP_PROTOCOL).toBe("http/protobuf")
		expect(env.OTEL_SERVICE_NAME).toBe("checkout-api")
		expect(env.MAPLE_INGEST_KEY).toBe("maple_sk_test")
		expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBe("x-maple-ingest-key=maple_sk_test")
		expect(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_LOGS_PROTOCOL).toBeUndefined()
		expect(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS).toBeUndefined()

		const localEnv = buildRunChildEnv(
			{
				endpoint: "http://127.0.0.1:4318",
				serviceName: "checkout-api",
				key: undefined,
			},
			{
				MAPLE_ENDPOINT: "https://ingest.maple.dev",
				MAPLE_INGEST_KEY: "maple_sk_stale",
				OTEL_EXPORTER_OTLP_HEADERS: "x-maple-ingest-key=stale",
				OTEL_EXPORTER_OTLP_TRACES_HEADERS: "x-maple-ingest-key=stale-traces",
			},
		)
		expect(localEnv.MAPLE_ENDPOINT).toBe("http://127.0.0.1:4318")
		expect(localEnv.MAPLE_INGEST_KEY).toBeUndefined()
		expect(localEnv.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined()
		expect(localEnv.OTEL_EXPORTER_OTLP_TRACES_HEADERS).toBeUndefined()

		const commaKeyEnv = buildRunChildEnv(
			{
				endpoint: "http://127.0.0.1:4318",
				serviceName: "checkout-api",
				key: "local,secret-123456789",
			},
			{},
		)
		expect(commaKeyEnv.MAPLE_INGEST_KEY).toBe("local,secret-123456789")
		expect(commaKeyEnv.OTEL_EXPORTER_OTLP_HEADERS).toBe("x-maple-ingest-key=local%2Csecret-123456789")
	})
})

test("resolveIngestTarget", () => {
	// uses MAPLE_LOCAL_INGEST_KEY for local targets without switching to cloud
	expect(
		resolveIngestTarget({
			flagEndpoint: undefined,
			flagKey: undefined,
			envIngestKey: undefined,
			envLocalIngestKey: "local-secret",
			localUrl: "http://127.0.0.1:4318",
			cloudUrl: "https://ingest.maple.dev",
		}),
	).toEqual({ endpoint: "http://127.0.0.1:4318", key: "local-secret" })

	// prefers explicit --key over MAPLE_LOCAL_INGEST_KEY and never sends local key to remote endpoint
	expect(
		resolveIngestTarget({
			flagEndpoint: "http://127.0.0.1:4318",
			flagKey: "explicit-key",
			envIngestKey: undefined,
			envLocalIngestKey: "local-secret",
			localUrl: "http://127.0.0.1:4318",
			cloudUrl: "https://ingest.maple.dev",
		}),
	).toEqual({ endpoint: "http://127.0.0.1:4318", key: "explicit-key" })

	expect(
		resolveIngestTarget({
			flagEndpoint: "https://ingest.eu.maple.dev",
			flagKey: undefined,
			envIngestKey: undefined,
			envLocalIngestKey: "local-secret",
			localUrl: "http://127.0.0.1:4318",
			cloudUrl: "https://ingest.maple.dev",
		}),
	).toEqual({ endpoint: "https://ingest.eu.maple.dev", key: undefined })
})

describe("resolveEnvToken", () => {
	test("ignores whitespace-only env credentials before falling back or using stored credentials", () => {
		expect(resolveEnvToken(undefined, Redacted.make("   "))).toBeUndefined()
		expect(resolveEnvToken(Redacted.make("  "), Redacted.make("maple_sk_ok"))).toBe("maple_sk_ok")
		expect(resolveEnvToken(Redacted.make("maple_tok_ok"), Redacted.make("maple_sk_ok"))).toBe(
			"maple_tok_ok",
		)
	})
})

describe("sendTest", () => {
	const stubConfig = (
		localUrl = "http://127.0.0.1:4318",
		apiUrl = Option.none<string>(),
	): MapleConfigValues => ({
		apiUrl,
		token: Option.none(),
		orgId: Option.none(),
		userId: Option.none(),
		credentialStore: Option.none(),
		credentialManaged: false,
		storedCredential: Effect.succeedNone,
		tokenSource: "none",
		envTokenOverride: false,
		localUrl,
		defaultMode: Option.none(),
		defaultApiUrl: "https://api.maple.dev",
		lastUpdateCheck: Option.none(),
		latestKnownVersion: Option.none(),
		lastSeenVersion: Option.none(),
		write: () => Effect.void,
		saveRemoteCredential: () => Effect.succeed("file"),
		clearRemoteCredential: Effect.void,
		setDefaultMode: () => Effect.void,
		clearDefaultMode: Effect.void,
		recordUpdateCheck: () => Effect.void,
	})

	const runSendTest = (
		args: ReadonlyArray<string>,
		opts: { readonly apiUrl?: string; readonly env?: Readonly<Record<string, string>> } = {},
	) => {
		const failingHttp = HttpClient.make((request) =>
			Effect.fail(
				new HttpClientError.HttpClientError({
					reason: new HttpClientError.TransportError({
						request,
						description: "connection refused",
					}),
				}),
			),
		)
		const emptyFs = FileSystem.layerNoop({
			readDirectory: () => Effect.succeed([]),
		})
		const layer = Layer.mergeAll(
			BunServices.layer,
			emptyFs,
			Layer.succeed(MapleConfig, stubConfig(undefined, Option.fromUndefinedOr(opts.apiUrl))),
			Layer.succeed(HttpClient.HttpClient, failingHttp),
			ConfigProvider.layer(ConfigProvider.fromUnknown(opts.env ?? {})),
		)
		return Effect.runPromise(
			Effect.flip(Command.runWith(sendTest, { version: "0" })(args).pipe(Effect.provide(layer))),
		)
	}

	test("maps local transport errors to LocalServerUnreachableError with maple start hint", async () => {
		const error = await runSendTest([])
		expect(Schema.is(LocalServerUnreachableError)(error)).toBe(true)
		if (Schema.is(LocalServerUnreachableError)(error)) {
			expect(error.url).toBe("http://127.0.0.1:4318")
			expect(error.message).toContain("could not reach the local Maple server")
			expect(error.hint).toContain("maple start")
		}

		const explicitLocalError = await runSendTest(["--endpoint", "http://127.0.0.1:4399"])
		expect(Schema.is(LocalServerUnreachableError)(explicitLocalError)).toBe(true)
		if (Schema.is(LocalServerUnreachableError)(explicitLocalError)) {
			expect(explicitLocalError.url).toBe("http://127.0.0.1:4399")
		}
	})

	test("leaves remote transport errors as HttpClientError", async () => {
		const error = await runSendTest(["--endpoint", "https://ingest.eu.maple.dev"])
		expect(Schema.is(LocalServerUnreachableError)(error)).toBe(false)
		expect(HttpClientError.isHttpClientError(error)).toBe(true)
	})

	test("sends a key to the region it belongs to", async () => {
		const sentTo = async (...run: Parameters<typeof runSendTest>) => {
			const error = await runSendTest(...run)
			return HttpClientError.isHttpClientError(error) ? error.request.url : error
		}
		const key = ["--key", "maple_pk_test"]
		expect(await sentTo(key)).toBe("https://ingest.maple.dev/v1/traces")
		expect(await sentTo(key, { apiUrl: "https://api.eu.maple.dev" })).toBe(
			"https://ingest.eu.maple.dev/v1/traces",
		)
		expect(await sentTo(key, { env: { MAPLE_REGION: "eu" } })).toBe(
			"https://ingest.eu.maple.dev/v1/traces",
		)
		// The variable wins over the sign-in, for a key from the other region.
		expect(await sentTo(key, { apiUrl: "https://api.eu.maple.dev", env: { MAPLE_REGION: "us" } })).toBe(
			"https://ingest.maple.dev/v1/traces",
		)
	})
})

test("doctor names the command for a store that maple start would refuse", () => {
	const scope = { dataDir: "/tmp/other" }
	expect(storeCheck(undefined, scope).status).toBe("ok")
	const dirty = storeCheck({ kind: "dirty" }, scope)
	expect(dirty.status).toBe("warn")
	expect(dirty.hint).toContain("maple restore --yes --data-dir /tmp/other")
	expect(storeCheck({ kind: "schema-stale" }, scope).hint).toContain("maple schema migrate --yes")
})
