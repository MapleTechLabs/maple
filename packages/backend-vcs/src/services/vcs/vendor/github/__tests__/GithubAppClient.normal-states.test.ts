import { assert, describe, it } from "@effect/vitest"
import { generateKeyPairSync } from "node:crypto"
import { ConfigProvider, Effect, Layer, Option, Stream, Array as Arr, String as Str } from "effect"

import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { GithubAppClient } from "@maple/backend-vcs/vendor/github/GithubAppClient"
import { fakeGithubHttp } from "@maple/backend-vcs/__tests__/harness"

const privateKey = generateKeyPairSync("rsa", {
	modulusLength: 2048,
	publicKeyEncoding: { type: "spki", format: "pem" },
	privateKeyEncoding: { type: "pkcs8", format: "pem" },
}).privateKey

const env = EnvTestLive.pipe(
	Layer.provideMerge(
		ConfigProvider.layer(
			ConfigProvider.fromUnknown({
				PORT: "3473",
				TINYBIRD_HOST: "https://api.tinybird.co",
				TINYBIRD_TOKEN: "test-token",
				MAPLE_AUTH_MODE: "self_hosted",
				MAPLE_ROOT_PASSWORD: "test-root-password",
				MAPLE_DEFAULT_ORG_ID: "default",
				MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
				MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
				GITHUB_APP_ID: "123456",
				GITHUB_APP_PRIVATE_KEY: privateKey,
			}),
		),
	),
)

const jsonResponse = (body: unknown) =>
	new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })

const tokenResponse = () => jsonResponse({ token: "installation-token", expires_at: "2099-01-01T00:00:00Z" })

// Replays `responses` in call order and records every requested URL.
const clientLayer = (responses: ReadonlyArray<Response>, requests: Array<string>) => {
	const http = fakeGithubHttp(({ url }) => {
		const response = responses[requests.length]
		requests.push(url)
		return response ?? new Response("unexpected request", { status: 500 })
	})
	return Layer.effect(GithubAppClient, GithubAppClient.make).pipe(Layer.provide(http), Layer.provide(env))
}

const SHA = Str.repeat(40)("a")

const logRedirect = () =>
	new Response(null, { status: 302, headers: { location: "https://logs.example/job-7.txt" } })

const storeError = (status: number, code: string) =>
	new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status })

describe("GithubAppClient responses that are normal states", () => {
	it.effect("decodes commits whose author is the empty object GitHub sends for an unlinked email", () =>
		Effect.gen(function* () {
			{
				const layer = clientLayer(
					[
						tokenResponse(),
						jsonResponse([
							{
								sha: SHA,
								html_url: "https://github.com/octo/shop/commit/a",
								commit: { message: "fix", author: { name: "Ann", email: "ann@example.com" } },
								author: {},
							},
						]),
					],
					[],
				)
				yield* Effect.gen(function* () {
					const client = yield* GithubAppClient
					const result = yield* client.listCommits("42", "octo", "shop", {})
					assert.deepStrictEqual(
						Arr.map(result.commits, (commit) => [commit.sha, commit.author?.login]),
						[[SHA, undefined]],
					)
				}).pipe(Effect.provide(layer))
			}
			{
				// keeps the 404 of a tree in a repository the installation lost
				const layer = clientLayer(
					[
						tokenResponse(),
						new Response('{"message":"Not Found"}', { status: 404 }),
						new Response('{"message":"Not Found"}', { status: 404 }),
					],
					[],
				)
				yield* Effect.gen(function* () {
					const client = yield* GithubAppClient
					const error = yield* Effect.flip(client.getRecursiveTree("42", "octo", "shop", SHA))
					assert.deepStrictEqual([error.status, error.scope], [404, "repository"])
				}).pipe(Effect.provide(layer))
			}
		}),
	)

	describe("a tree too large for one recursive read", () => {
		const blob = (path: string, sha: string) => ({ path, type: "blob", sha, size: 10 })
		const tree = (path: string, sha: string) => ({ path, type: "tree", sha })
		// root/ { README.md, apps/ { web/ { bun.lock } }, packages/ { db/ { package.json } } }
		// The root and `apps` are truncated recursively; `apps/web` and `packages` are not.
		type Listings = Record<string, { truncated: boolean; tree: ReadonlyArray<unknown> }>
		const listings: Listings = {
			"root?recursive=1": { truncated: true, tree: [blob("README.md", "r1")] },
			root: {
				truncated: false,
				tree: [blob("README.md", "r1"), tree("apps", "apps"), tree("packages", "pkgs")],
			},
			"apps?recursive=1": { truncated: true, tree: [] },
			apps: { truncated: false, tree: [tree("web", "web")] },
			"web?recursive=1": { truncated: false, tree: [blob("bun.lock", "l1")] },
			"pkgs?recursive=1": {
				truncated: false,
				tree: [tree("db", "db"), blob("db/package.json", "p1")],
			},
		}
		const routedLayer = (served: Listings, treeReads: Array<string> = []) => {
			const http = fakeGithubHttp(({ url }) => {
				if (Str.endsWith("/access_tokens")(url)) return tokenResponse()
				treeReads.push(url)
				const key = Option.getOrUndefined(
					Option.map(Arr.get(Str.split("/git/trees/")(url), 1), Str.replace(SHA, "root")),
				)
				const listing = Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(key), (key) => served[key]),
				)
				return listing === undefined
					? new Response("unexpected request", { status: 500 })
					: jsonResponse({
							sha: key !== undefined && Str.startsWith("root")(key) ? "root" : key,
							...listing,
						})
			})
			return Layer.effect(GithubAppClient, GithubAppClient.make).pipe(
				Layer.provide(http),
				Layer.provide(env),
			)
		}

		it.effect("lists every file by reading its subtrees", () => {
			return Effect.gen(function* () {
				const client = yield* GithubAppClient
				const listing = yield* client.getRecursiveTree("42", "octo", "shop", SHA)
				const blobs = Arr.map(
					Arr.filter(listing.tree, (entry) => entry.type === "blob"),
					(entry) => entry.path,
				)
				assert.isFalse(listing.truncated)
				assert.deepStrictEqual(blobs.sort(), [
					"README.md",
					"apps/web/bun.lock",
					"packages/db/package.json",
				])
			}).pipe(Effect.provide(routedLayer(listings)))
		})
	})

	it.effect("reads an expired job log as empty", () => {
		const layer = clientLayer([tokenResponse(), logRedirect(), storeError(404, "BlobNotFound")], [])
		return Effect.gen(function* () {
			const client = yield* GithubAppClient
			const lines = yield* Stream.runCollect(client.streamJobLog("42", "octo", "shop", "7"))
			assert.deepStrictEqual(lines, [])
		}).pipe(Effect.provide(layer))
	})
})
