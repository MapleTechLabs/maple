import { describe, expect, it } from "@effect/vitest"
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Core from "@alchemy.run/test/Core"
import * as Provider from "alchemy/Provider"
import * as State from "alchemy/State"
import { Array as Arr, Effect, Layer, Option, Record as Rec, String as Str } from "effect"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MapleApi, type MapleApiContract } from "../src/MapleApi"
import { Providers } from "../src/Providers"
import { SourceMaps, SourceMapsProvider } from "../src/SourceMaps"

interface Upload {
	readonly path: string
	readonly query: Readonly<Record<string, string>>
	readonly body: string
	readonly contentType: string
}

const makeHarness = () => {
	const uploads: Array<Upload> = []
	const unexpected = (method: string) => (path: string) => Effect.die(`unexpected ${method} ${path}`)
	const api: MapleApiContract = {
		get: unexpected("GET"),
		post: unexpected("POST"),
		patch: unexpected("PATCH"),
		put: unexpected("PUT"),
		delete: unexpected("DELETE"),
		upload: (path, body, contentType) =>
			Effect.sync(() => {
				const url = new URL(path, "https://maple.test")
				uploads.push({
					path: url.pathname,
					query: Rec.fromEntries(Arr.fromIterable(url.searchParams)),
					body: new TextDecoder().decode(body),
					contentType,
				})
				return { object: "source_map", id: `smap_${uploads.length}` }
			}),
	}
	const providers = Layer.effect(Providers, Provider.collection([SourceMaps])).pipe(
		Layer.provide(SourceMapsProvider()),
		Layer.provide(Layer.succeed(MapleApi, api)),
		Layer.provide(NodeServices.layer),
	)
	const options = { providers, state: State.inMemoryState(), stage: "test", adopt: false, dev: false }
	return {
		uploads,
		stack: (name: string) => Core.scratchStack(options, name),
		run: <A>(effect: Core.TestEffect<A>) => Core.toEffect(effect, options),
	}
}

const map = (source: string) =>
	JSON.stringify({ version: 3, sources: [source], names: [], mappings: "AAAA;AACA" })

describe("Maple.SourceMaps", () => {
	it.live("reads maps beside their JS without a manifest, skipping ones it cannot match", () => {
		const h = makeHarness()
		const stack = h.stack("plain-dir")
		const root = mkdtempSync(join(tmpdir(), "maple-maps-"))
		writeFileSync(join(root, "main.js"), "m()\n")
		writeFileSync(join(root, "main.js.map"), map("src/main.ts"))
		mkdirSync(join(root, "big"))
		writeFileSync(join(root, "big/huge.js"), "h()\n")
		writeFileSync(
			join(root, "big/huge.js.map"),
			`${Str.slice(0, -1)(map("src/huge.ts"))},"pad":"${Str.repeat(10 * 1024 * 1024)("x")}"}`,
		)
		// A prebuilt worker's map that lists no sources: the server refuses it, so it stays behind.
		writeFileSync(join(root, "worker.js"), "w()\n")
		writeFileSync(
			join(root, "worker.js.map"),
			JSON.stringify({ version: 3, sources: [], names: [], mappings: "" }),
		)
		return h.run(
			Effect.gen(function* () {
				// No release and no debug id: nothing can match the map, so nothing goes up.
				const without = yield* stack.deploy(SourceMaps("maps", { dir: root, service: "api" }))
				expect([without.uploaded, h.uploads.length]).toEqual([0, 0])
				const withRelease = yield* stack.deploy(
					SourceMaps("maps", { dir: root, service: "api", release: "v2" }),
				)
				expect(withRelease.uploaded).toBe(1)
				expect(Arr.map(h.uploads, (u) => u.query)).toEqual([
					{ minified_path: "main.js", service: "api", version: "v2" },
				])
				expect(Option.isNone(Option.fromNullishOr(h.uploads[0]?.query["debug_id"]))).toBe(true)
			}),
		)
	})

	it.live("uploads nothing and keeps its record when the directory is gone", () => {
		const h = makeHarness()
		const stack = h.stack("missing-dir")
		const root = mkdtempSync(join(tmpdir(), "maple-maps-"))
		return h.run(
			Effect.gen(function* () {
				const result = yield* stack.deploy(
					SourceMaps("maps", { dir: join(root, "never-built"), service: "web", release: "1" }),
				)
				expect([result.uploaded, h.uploads.length]).toEqual([0, 0])
			}),
		)
	})
})
