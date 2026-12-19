import { describe, expect, it } from "vitest"
import { Schema } from "effect"
import {
	derivePlatformAttributes,
	getAutoPlatformAttributes,
	platformAttributesFrom,
	readRuntimeVersion,
	type PlatformInputs,
} from "./platform.js"
import { detectRuntime, envFromRecord, readProcessEnv, type RuntimeGlobals } from "./runtime-detect.js"

const baseInputs = (overrides: Partial<PlatformInputs> = {}): PlatformInputs => ({
	runtime: "",
	provider: "",
	platform: "",
	arch: "",
	env: {},
	...overrides,
})

describe("derivePlatformAttributes", () => {
	it("maps node runtime to OTel process.runtime.name=nodejs", () => {
		{
			const attrs = derivePlatformAttributes(baseInputs({ runtime: "node" }))
			expect.soft(attrs["process.runtime.name"]).toBe("nodejs")
			expect.soft(attrs["maple.runtime"]).toBe("node")
		}

		// passes bun and deno runtimes through verbatim
		expect
			.soft(derivePlatformAttributes(baseInputs({ runtime: "bun" }))["process.runtime.name"])
			.toBe("bun")
		expect
			.soft(derivePlatformAttributes(baseInputs({ runtime: "deno" }))["process.runtime.name"])
			.toBe("deno")

		// maps Node platform values to OTel os.type
		expect.soft(derivePlatformAttributes(baseInputs({ platform: "darwin" }))["os.type"]).toBe("darwin")
		expect.soft(derivePlatformAttributes(baseInputs({ platform: "win32" }))["os.type"]).toBe("windows")
		expect.soft(derivePlatformAttributes(baseInputs({ platform: "linux" }))["os.type"]).toBe("linux")

		// normalizes arch names (x64 → amd64, ia32 → x86)
		expect.soft(derivePlatformAttributes(baseInputs({ arch: "x64" }))["host.arch"]).toBe("amd64")
		expect.soft(derivePlatformAttributes(baseInputs({ arch: "arm64" }))["host.arch"]).toBe("arm64")
		expect.soft(derivePlatformAttributes(baseInputs({ arch: "ia32" }))["host.arch"]).toBe("x86")

		{
			// detects AWS Lambda from AWS_LAMBDA_FUNCTION_NAME
			const attrs = derivePlatformAttributes(
				baseInputs({
					runtime: "node",
					env: {
						AWS_LAMBDA_FUNCTION_NAME: "checkout-handler",
						AWS_LAMBDA_FUNCTION_VERSION: "42",
						AWS_LAMBDA_LOG_STREAM_NAME: "2026/05/02/[$LATEST]abc",
						AWS_REGION: "eu-west-1",
					},
				}),
			)
			expect.soft(attrs["cloud.provider"]).toBe("aws")
			expect.soft(attrs["cloud.platform"]).toBe("aws_lambda")
			expect.soft(attrs["faas.name"]).toBe("checkout-handler")
			expect.soft(attrs["faas.version"]).toBe("42")
			expect.soft(attrs["faas.instance"]).toBe("2026/05/02/[$LATEST]abc")
			expect.soft(attrs["cloud.region"]).toBe("eu-west-1")
		}
		{
			// AWS Lambda detection wins over the detected provider
			// e.g. someone running Lambda inside a CI provider — Lambda is the
			// runtime that matters for the dashboard.
			const attrs = derivePlatformAttributes(
				baseInputs({
					provider: "vercel",
					env: { AWS_LAMBDA_FUNCTION_NAME: "fn" },
				}),
			)
			expect.soft(attrs["cloud.platform"]).toBe("aws_lambda")
			expect.soft(attrs["cloud.provider"]).toBe("aws")
		}
		{
			// maps cloudflare_workers provider to OTel cloudflare.workers
			const attrs = derivePlatformAttributes(
				baseInputs({ provider: "cloudflare_workers", runtime: "workerd" }),
			)
			expect.soft(attrs["cloud.provider"]).toBe("cloudflare")
			expect.soft(attrs["cloud.platform"]).toBe("cloudflare.workers")
		}
	})

	it("maps cloudflare_pages provider", () => {
		{
			const attrs = derivePlatformAttributes(baseInputs({ provider: "cloudflare_pages" }))
			expect.soft(attrs["cloud.platform"]).toBe("cloudflare.pages")
		}
		{
			// workerd runtime alone (no provider) is still treated as Cloudflare Workers
			const attrs = derivePlatformAttributes(baseInputs({ runtime: "workerd" }))
			expect.soft(attrs["cloud.provider"]).toBe("cloudflare")
			expect.soft(attrs["cloud.platform"]).toBe("cloudflare.workers")
		}
		{
			// maps Vercel provider with region and deployment id
			const attrs = derivePlatformAttributes(
				baseInputs({
					provider: "vercel",
					env: { VERCEL_REGION: "iad1", VERCEL_DEPLOYMENT_ID: "dpl_abc" },
				}),
			)
			expect.soft(attrs["cloud.provider"]).toBe("vercel")
			expect.soft(attrs["cloud.region"]).toBe("iad1")
			expect.soft(attrs["faas.instance"]).toBe("dpl_abc")
		}
		{
			// edge-light + VERCEL env falls back to Vercel platform
			const attrs = derivePlatformAttributes(
				baseInputs({ runtime: "edge-light", env: { VERCEL: "1" } }),
			)
			expect.soft(attrs["cloud.provider"]).toBe("vercel")
		}
		{
			// maps google_cloudrun provider with K_SERVICE / K_REVISION
			const attrs = derivePlatformAttributes(
				baseInputs({
					provider: "google_cloudrun",
					env: { K_SERVICE: "billing", K_REVISION: "billing-00042-abc" },
				}),
			)
			expect.soft(attrs["cloud.provider"]).toBe("gcp")
			expect.soft(attrs["cloud.platform"]).toBe("gcp_cloud_run")
			expect.soft(attrs["faas.name"]).toBe("billing")
			expect.soft(attrs["faas.version"]).toBe("billing-00042-abc")
		}
		{
			// maps deno-deploy provider
			const attrs = derivePlatformAttributes(
				baseInputs({
					provider: "deno-deploy",
					runtime: "deno",
					env: { DENO_REGION: "us-east1", DENO_DEPLOYMENT_ID: "abc123" },
				}),
			)
			expect.soft(attrs["cloud.provider"]).toBe("deno")
			expect.soft(attrs["cloud.platform"]).toBe("deno_deploy")
			expect.soft(attrs["cloud.region"]).toBe("us-east1")
			expect.soft(attrs["faas.instance"]).toBe("abc123")
		}

		// maps render and railway providers
		expect
			.soft(derivePlatformAttributes(baseInputs({ provider: "render" }))["cloud.platform"])
			.toBe("render")
		expect
			.soft(derivePlatformAttributes(baseInputs({ provider: "railway" }))["cloud.platform"])
			.toBe("railway")
	})

	it("returns no cloud.* when provider is unknown and not a known runtime", () => {
		const attrs = derivePlatformAttributes(baseInputs({ runtime: "node", provider: "" }))
		expect(attrs["cloud.provider"]).toBeUndefined()
		expect(attrs["cloud.platform"]).toBeUndefined()
	})

	it("does not leak unrelated env vars", () => {
		// Sanity check: derivePlatformAttributes only inspects the subset passed
		// in via inputs.env. We never reach for process.env inside the pure path.
		const attrs = derivePlatformAttributes(
			baseInputs({
				runtime: "node",
				env: { SECRET_TOKEN: "leak-me", DATABASE_URL: "postgres://..." },
			}),
		)
		expect(JSON.stringify(attrs)).not.toContain("leak-me")
		expect(JSON.stringify(attrs)).not.toContain("postgres")
	})
})

const nodeProc = { versions: { node: "22.11.0" }, platform: "linux", arch: "x64" }
const nodeBase = {
	"maple.runtime": "node",
	"process.runtime.name": "nodejs",
	"process.runtime.version": "22.11.0",
	"os.type": "linux",
	"host.arch": "amd64",
}
const workerd = { navigator: { userAgent: "Cloudflare-Workers" }, process: { versions: { node: "22.0.0" } } }

type DetectCase = readonly [string, RuntimeGlobals, Record<string, string>, Record<string, string>]

// [name, globals, env, every resource attribute expected]
const cases: ReadonlyArray<DetectCase> = [
	["plain node", { process: nodeProc }, {}, nodeBase],
	["no globals at all (browser-like)", {}, {}, {}],
	[
		"bun on macOS reports its own version",
		{
			Bun: {},
			process: { versions: { node: "24.3.0", bun: "1.3.2" }, platform: "darwin", arch: "arm64" },
		},
		{},
		{
			"maple.runtime": "bun",
			"process.runtime.name": "bun",
			"process.runtime.version": "1.3.2",
			"os.type": "darwin",
			"host.arch": "arm64",
		},
	],
	[
		"deno deploy",
		{ Deno: { version: { deno: "2.1.4" } } },
		{ DENO_DEPLOYMENT_ID: "dpl1", DENO_REGION: "us-east1" },
		{
			"maple.runtime": "deno",
			"maple.provider": "deno-deploy",
			"process.runtime.name": "deno",
			"process.runtime.version": "2.1.4",
			"cloud.provider": "deno",
			"cloud.platform": "deno_deploy",
			"cloud.region": "us-east1",
			"faas.instance": "dpl1",
		},
	],
	[
		"workerd without a provider variable, node compat version ignored",
		workerd,
		{},
		{
			"maple.runtime": "workerd",
			"process.runtime.name": "workerd",
			"cloud.provider": "cloudflare",
			"cloud.platform": "cloudflare.workers",
		},
	],
	[
		"workerd with WORKERS_CI",
		workerd,
		{ WORKERS_CI: "1" },
		{
			"maple.runtime": "workerd",
			"maple.provider": "cloudflare_workers",
			"process.runtime.name": "workerd",
			"cloud.provider": "cloudflare",
			"cloud.platform": "cloudflare.workers",
		},
	],
	[
		"cloudflare pages build",
		{ process: nodeProc },
		{ CF_PAGES: "1" },
		{
			...nodeBase,
			"maple.provider": "cloudflare_pages",
			"cloud.provider": "cloudflare",
			"cloud.platform": "cloudflare.pages",
		},
	],
	[
		"vercel edge runtime",
		{ EdgeRuntime: "edge-runtime", process: { env: {} } },
		{ VERCEL: "1", VERCEL_REGION: "iad1", VERCEL_DEPLOYMENT_ID: "dpl_abc" },
		{
			"maple.runtime": "edge-light",
			"maple.provider": "vercel",
			"process.runtime.name": "edge-light",
			"cloud.provider": "vercel",
			"cloud.platform": "vercel",
			"cloud.region": "iad1",
			"faas.instance": "dpl_abc",
		},
	],
	[
		"vercel node function detected from VERCEL_ENV",
		{ process: nodeProc },
		{ VERCEL_ENV: "production" },
		{ ...nodeBase, "maple.provider": "vercel", "cloud.provider": "vercel", "cloud.platform": "vercel" },
	],
	[
		"netlify runtime and provider",
		{ Netlify: {} },
		{ NETLIFY: "true" },
		{
			"maple.runtime": "netlify",
			"maple.provider": "netlify",
			"cloud.provider": "netlify",
			"cloud.platform": "netlify",
		},
	],
	["fastly compute", { fastly: {} }, {}, { "maple.runtime": "fastly", "process.runtime.name": "fastly" }],
	[
		"cloud run service",
		{ process: nodeProc },
		{ K_SERVICE: "billing", K_REVISION: "billing-00042", CLOUD_RUN_REGION: "europe-west1" },
		{
			...nodeBase,
			"maple.provider": "google_cloudrun",
			"cloud.provider": "gcp",
			"cloud.platform": "gcp_cloud_run",
			"faas.name": "billing",
			"faas.version": "billing-00042",
			"cloud.region": "europe-west1",
		},
	],
	[
		"cloud run job",
		{ process: nodeProc },
		{ CLOUD_RUN_JOB: "nightly" },
		{
			...nodeBase,
			"maple.provider": "google_cloudrun_job",
			"cloud.provider": "gcp",
			"cloud.platform": "gcp_cloud_run",
		},
	],
	[
		"firebase app hosting",
		{ process: nodeProc },
		{ FIREBASE_APP_HOSTING: "1" },
		{
			...nodeBase,
			"maple.provider": "firebase_app_hosting",
			"cloud.provider": "gcp",
			"cloud.platform": "gcp_firebase_app_hosting",
		},
	],
	[
		"aws amplify",
		{ process: nodeProc },
		{ AWS_APP_ID: "d123" },
		{
			...nodeBase,
			"maple.provider": "aws_amplify",
			"cloud.provider": "aws",
			"cloud.platform": "aws_amplify",
		},
	],
	[
		"aws lambda wins over a detected provider",
		{ process: nodeProc },
		{ AWS_APP_ID: "d123", AWS_LAMBDA_FUNCTION_NAME: "checkout", AWS_DEFAULT_REGION: "eu-west-1" },
		{
			...nodeBase,
			"maple.provider": "aws_amplify",
			"cloud.provider": "aws",
			"cloud.platform": "aws_lambda",
			"faas.name": "checkout",
			"cloud.region": "eu-west-1",
		},
	],
	[
		"render",
		{ process: nodeProc },
		{ RENDER: "true", RENDER_INSTANCE_ID: "srv-1" },
		{
			...nodeBase,
			"maple.provider": "render",
			"cloud.provider": "render",
			"cloud.platform": "render",
			"faas.instance": "srv-1",
		},
	],
	[
		"railway",
		{ process: nodeProc },
		{ RAILWAY_SERVICE_ID: "svc", RAILWAY_REPLICA_ID: "rep-1" },
		{
			...nodeBase,
			"maple.provider": "railway",
			"cloud.provider": "railway",
			"cloud.platform": "railway",
			"faas.instance": "rep-1",
		},
	],
	[
		"edgeone pages",
		{ process: nodeProc },
		{ EO_PAGES_CI: "1" },
		{
			...nodeBase,
			"maple.provider": "edgeone_pages",
			"cloud.provider": "tencent_cloud",
			"cloud.platform": "tencent_edgeone_pages",
		},
	],
	[
		"a CI provider listed earlier shadows a host",
		{ process: nodeProc },
		{ GITHUB_ACTIONS: "true", VERCEL: "1" },
		{ ...nodeBase, "maple.provider": "github_actions" },
	],
	["an empty variable does not count as set", { process: nodeProc }, { VERCEL: "" }, nodeBase],
	[
		"stackblitz webcontainer",
		{ process: { ...nodeProc, versions: { node: "22.11.0", webcontainer: "1" } } },
		{ SHELL: "/bin/jsh" },
		{ ...nodeBase, "maple.provider": "stackblitz" },
	],
]

describe("platformAttributesFrom", () => {
	it("detects the runtime and provider for each environment", () => {
		for (const [name, globals, env, expected] of cases) {
			expect(platformAttributesFrom({ globals, env: envFromRecord(env) }), name).toEqual(expected)
		}
	})
})

// A `process.env` that throws on access to denied keys, like Deno's `--deny-env`.
const denyingEnv = (values: Record<string, string>, denied: ReadonlyArray<string>) =>
	new Proxy(values, {
		get: (target, key) => {
			if (typeof key === "string" && denied.includes(key)) throw new TypeError(`denied: ${key}`)
			return typeof key === "string" ? target[key] : undefined
		},
		has: (target, key) => {
			if (typeof key === "string" && denied.includes(key)) throw new TypeError(`denied: ${key}`)
			return key in target
		},
	})

it("readProcessEnv", () => {
	{
		// reads keys from process.env on the globals
		const env = readProcessEnv({ process: { env: { RENDER: "true", RENDER_INSTANCE_ID: "srv-1" } } })
		expect.soft(env("RENDER")).toBe("true")
		expect.soft(env("RENDER_INSTANCE_ID")).toBe("srv-1")
		expect.soft(env("VERCEL")).toBeUndefined()
	}

	// treats every key as absent without process
	expect.soft(readProcessEnv({})("RENDER")).toBeUndefined()
	expect.soft(readProcessEnv({ process: {} })("RENDER")).toBeUndefined()

	{
		// keeps the other keys when one holds undefined
		const env = readProcessEnv({ process: { env: { VERCEL: "1", AWS_REGION: undefined } } })
		expect.soft(env("VERCEL")).toBe("1")
		expect.soft(env("AWS_REGION")).toBeUndefined()
	}
	{
		// treats a key whose read throws as absent
		const env = readProcessEnv({ process: { env: denyingEnv({ RENDER: "true" }, ["VERCEL"]) } })
		expect.soft(env("VERCEL")).toBeUndefined()
		expect.soft(env("RENDER")).toBe("true")
	}
	{
		// derives attributes end to end with a denying env, reading only up to the first provider match
		const read: Array<string> = []
		const values = { DENO_DEPLOYMENT_ID: "dpl1" }
		const env = new Proxy(denyingEnv(values, ["EO_PAGES_CI", "AWS_REGION"]), {
			has: (target, key) => {
				if (typeof key === "string") read.push(key)
				return Reflect.has(target, key)
			},
		})
		const globals = { Deno: { version: { deno: "2.1.4" } }, process: { env } }
		const attrs = platformAttributesFrom({ globals, env: readProcessEnv(globals) })
		expect.soft(attrs["maple.provider"]).toBe("deno-deploy")
		expect.soft(attrs["cloud.platform"]).toBe("deno_deploy")
		expect.soft(attrs["faas.instance"]).toBe("dpl1")
		expect.soft(read).not.toContain("EO_PAGES_CI")
	}
})

const TestProcess = Schema.Struct({
	process: Schema.Struct({
		versions: Schema.Struct({ node: Schema.String, bun: Schema.optionalKey(Schema.String) }),
	}),
})

it("process.runtime.version", () => {
	{
		// reports the running runtime's version
		const attrs = getAutoPlatformAttributes()
		// The package has no node types, so parse `process.versions` to read it.
		const { versions } = Schema.decodeUnknownSync(TestProcess)(globalThis).process
		const expected = detectRuntime(globalThis) === "bun" ? versions.bun : versions.node
		expect.soft(attrs["process.runtime.version"]).toBe(expected)
		expect.soft(attrs["process.runtime.version"]).not.toMatch(/^v/)
	}
	{
		// reads node, bun and deno versions from their own globals
		const fake = {
			process: { versions: { node: "22.11.0", bun: "1.3.2" } },
			Deno: { version: { deno: "2.1.4" } },
		}
		expect.soft(readRuntimeVersion("node", fake)).toBe("22.11.0")
		expect.soft(readRuntimeVersion("bun", fake)).toBe("1.3.2")
		expect.soft(readRuntimeVersion("deno", fake)).toBe("2.1.4")
	}
	{
		// reports no version for workerd and edge runtimes even with a node compat shim
		const fake = { process: { versions: { node: "22.11.0" } } }
		expect.soft(readRuntimeVersion("workerd", fake)).toBeUndefined()
		expect.soft(readRuntimeVersion("edge-light", fake)).toBeUndefined()
		expect.soft(readRuntimeVersion("fastly", fake)).toBeUndefined()
	}

	// tolerates missing globals
	expect.soft(readRuntimeVersion("node", {})).toBeUndefined()
	expect.soft(readRuntimeVersion("deno", { Deno: {} })).toBeUndefined()
	expect
		.soft(derivePlatformAttributes(baseInputs({ runtime: "node" }))["process.runtime.version"])
		.toBeUndefined()

	{
		// emits the version passed in
		const attrs = derivePlatformAttributes(baseInputs({ runtime: "node", runtimeVersion: "22.11.0" }))
		expect.soft(attrs["process.runtime.version"]).toBe("22.11.0")
	}
})
