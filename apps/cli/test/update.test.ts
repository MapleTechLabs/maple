import { describe, it } from "@effect/vitest"
import { deepStrictEqual, ok, strictEqual } from "node:assert"
import { execFileSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import * as BunServices from "@effect/platform-bun/BunServices"
import { DateTime, Duration, Effect, Exit, String as Str } from "effect"
import { FileSystem } from "effect/FileSystem"
import { FetchHttpClient } from "effect/http"
import {
	__testables,
	CHECK_TTL_MS,
	fetchLatestTag,
	isNewer,
	shouldCheck,
	stripV,
	targetTripleFor,
} from "../src/core/update"

// A plain fetch implementation plus the `preconnect` member `typeof fetch` requires.
const stubFetch = (
	impl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch => Object.assign(impl, { preconnect: () => {} })

const withFetch = <A, E, R>(effect: Effect.Effect<A, E, R>, fetchStub: typeof fetch) =>
	effect.pipe(
		Effect.provide(FetchHttpClient.layer),
		Effect.provideService(FetchHttpClient.Fetch, fetchStub),
	)

describe("stripV", () => {
	it("drops a leading v", () => {
		strictEqual(stripV("v0.6.0"), "0.6.0")
		strictEqual(stripV("0.6.0"), "0.6.0")
		strictEqual(stripV("v1.2.3-beta.1"), "1.2.3-beta.1")
	})
})

describe("isNewer", () => {
	it("detects newer major/minor/patch", () => {
		strictEqual(isNewer("0.5.0", "v0.6.0"), true)
		strictEqual(isNewer("0.5.9", "v0.6.0"), true)
		strictEqual(isNewer("0.6.0", "v0.6.1"), true)
		strictEqual(isNewer("0.9.9", "v1.0.0"), true)
	})

	it("is false for equal or older latest", () => {
		strictEqual(isNewer("0.6.0", "v0.6.0"), false)
		strictEqual(isNewer("0.6.1", "v0.6.0"), false)
		strictEqual(isNewer("1.0.0", "v0.9.9"), false)
	})

	it("normalizes a leading v on both sides", () => {
		strictEqual(isNewer("v0.5.0", "v0.6.0"), true)
		strictEqual(isNewer("0.5.0", "0.6.0"), true)
	})

	it("ignores pre-release/build suffixes (compares major.minor.patch)", () => {
		strictEqual(isNewer("0.6.0", "v0.6.0-rc.1"), false)
		strictEqual(isNewer("0.5.0", "v0.6.0-rc.1"), true)
	})

	it("never nags for dev or unparseable versions", () => {
		strictEqual(isNewer("dev", "v0.6.0"), false)
		strictEqual(isNewer("0.6.0", "nightly"), false)
		strictEqual(isNewer("garbage", "v0.6.0"), false)
	})
})

describe("targetTripleFor", () => {
	it("maps supported platform/arch pairs", () => {
		strictEqual(targetTripleFor("darwin", "arm64"), "aarch64-apple-darwin")
		strictEqual(targetTripleFor("darwin", "x64"), "x86_64-apple-darwin")
		strictEqual(targetTripleFor("linux", "x64"), "x86_64-unknown-linux-gnu")
		strictEqual(targetTripleFor("linux", "arm64"), "aarch64-unknown-linux-gnu")
	})

	it("returns null for unsupported pairs", () => {
		strictEqual(targetTripleFor("win32", "x64"), null)
		strictEqual(targetTripleFor("darwin", "ia32"), null)
		strictEqual(targetTripleFor("linux", "mips"), null)
	})
})

describe("shouldCheck", () => {
	const now = Date.parse("2026-05-31T12:00:00.000Z")

	it("checks when never checked or unparseable", () => {
		strictEqual(shouldCheck(undefined, now), true)
		strictEqual(shouldCheck("not-a-date", now), true)
	})

	it("skips within the TTL window", () => {
		const oneHourAgo = DateTime.formatIso(DateTime.makeUnsafe(now - 60 * 60 * 1000))
		strictEqual(shouldCheck(oneHourAgo, now), false)
	})

	it("checks once the TTL has elapsed", () => {
		const stale = DateTime.formatIso(DateTime.makeUnsafe(now - CHECK_TTL_MS - 1000))
		strictEqual(shouldCheck(stale, now), true)
	})

	it("checks exactly at the TTL boundary", () => {
		const exactlyTtl = DateTime.formatIso(DateTime.makeUnsafe(now - CHECK_TTL_MS))
		strictEqual(shouldCheck(exactlyTtl, now), true)
	})
})

describe("update HTTP", () => {
	it.effect("decodes the latest release tag without mutating global fetch", () =>
		Effect.gen(function* () {
			const fetchStub = stubFetch(async () => Response.json([{ tag_name: "v1.2.3" }]))
			const tag = yield* withFetch(fetchLatestTag(), fetchStub)
			strictEqual(tag, "v1.2.3")
		}),
	)

	// The npm packages publish GitHub releases too; one of them was "latest" and broke updates.
	it.effect("skips npm package releases, drafts and prereleases for the newest CLI tag", () =>
		Effect.gen(function* () {
			const fetchStub = stubFetch(async () =>
				Response.json([
					{ tag_name: "@maple-dev/alchemy@0.2.0" },
					{ tag_name: "v0.0.25", draft: true },
					{ tag_name: "v0.0.25-rc.1", prerelease: true },
					{ tag_name: "v0.0.24" },
					{ tag_name: "v0.0.23" },
				]),
			)
			strictEqual(yield* withFetch(fetchLatestTag(), fetchStub), "v0.0.24")
		}),
	)

	// v0.6.2 shipped without its Apple Silicon build; picking it made every update there fail.
	it.effect("skips a release that has no bundle and checksum for this platform", () =>
		Effect.gen(function* () {
			const target = targetTripleFor(process.platform, process.arch)
			const assetsFor = (tag: string, state = "uploaded") => [
				{ name: `maple-${tag}-${target}.tar.gz`, state },
				{ name: `maple-${tag}-${target}.tar.gz.sha256`, state },
			]
			const fetchStub = stubFetch(async () =>
				Response.json([
					{
						tag_name: "v0.0.27",
						assets: [{ name: "maple-v0.0.27-other.tar.gz", state: "uploaded" }],
					},
					{ tag_name: "v0.0.26", assets: assetsFor("v0.0.26", "new") },
					{ tag_name: "v0.0.25", assets: assetsFor("v0.0.25").slice(0, 1) },
					{ tag_name: "v0.0.24", assets: assetsFor("v0.0.24") },
				]),
			)
			strictEqual(yield* withFetch(fetchLatestTag(), fetchStub), "v0.0.24")
		}),
	)

	it.effect("pages past a full page of package releases", () =>
		Effect.gen(function* () {
			const packages = Array.from({ length: 100 }, (_, i) => ({ tag_name: `@maple-dev/sdk@0.${i}.0` }))
			const fetchStub = stubFetch(async (input: string | URL | Request) => {
				const url = new URL(input instanceof Request ? input.url : input.toString())
				return Response.json(
					url.searchParams.get("page") === "1" ? packages : [{ tag_name: "v0.0.24" }],
				)
			})
			strictEqual(yield* withFetch(fetchLatestTag(), fetchStub), "v0.0.24")
		}),
	)

	it.effect("maps non-2xx and decode failures to UpdateError", () =>
		Effect.gen(function* () {
			const statusError = yield* Effect.flip(
				withFetch(
					fetchLatestTag(),
					stubFetch(async () => new Response("unavailable", { status: 503 })),
				),
			)
			strictEqual(statusError._tag, "@maple/cli/UpdateError")
			ok(Str.includes("503")(statusError.message))

			const decodeError = yield* Effect.flip(
				withFetch(
					fetchLatestTag(),
					stubFetch(async () => new Response("not-json")),
				),
			)
			strictEqual(decodeError._tag, "@maple/cli/UpdateError")
			ok(Str.includes("decode")(decodeError.message))
		}),
	)

	it("aborts a tag request at its configured deadline", async () => {
		let aborted = false
		const fetchStub = stubFetch((input: string | URL | Request, init?: RequestInit) => {
			const signal = input instanceof Request ? input.signal : init?.signal
			return new Promise<Response>((_resolve, reject) => {
				signal?.addEventListener("abort", () => {
					aborted = true
					reject(new DOMException("aborted", "AbortError"))
				})
			})
		})
		const error = await Effect.runPromise(Effect.flip(withFetch(fetchLatestTag(5), fetchStub)))
		ok(Str.includes("timed out")(error.message))
		strictEqual(aborted, true)
	})

	it("downloads release bytes and reads checksums through the shared client", async () => {
		const dir = await mkdtemp(join(tmpdir(), "maple-update-http-"))
		const destination = join(dir, "release.tar.gz")
		const fetchStub = stubFetch(async (input: string | URL | Request) => {
			const url = input instanceof Request ? input.url : String(input)
			return Str.endsWith(".sha256")(url)
				? new Response("abc123  release.tar.gz\n")
				: new Response("release-bytes")
		})

		try {
			await Effect.runPromise(
				withFetch(
					__testables.downloadTo(
						"https://release.test/release.tar.gz",
						destination,
						Duration.seconds(1),
					),
					fetchStub,
				),
			)
			strictEqual(await readFile(destination, "utf8"), "release-bytes")
			strictEqual(
				await Effect.runPromise(
					withFetch(
						__testables.fetchText(
							"https://release.test/release.tar.gz.sha256",
							Duration.seconds(1),
						),
						fetchStub,
					),
				),
				"abc123  release.tar.gz\n",
			)
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})

	it("reports cumulative download progress against Content-Length", async () => {
		const dir = await mkdtemp(join(tmpdir(), "maple-update-progress-"))
		const destination = join(dir, "release.tar.gz")
		const fetchStub = stubFetch(
			async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(new TextEncoder().encode("release-"))
							controller.enqueue(new TextEncoder().encode("bytes"))
							controller.close()
						},
					}),
					{ headers: { "content-length": "13" } },
				),
		)
		const reports: Array<readonly [number, number | undefined]> = []

		try {
			await Effect.runPromise(
				withFetch(
					__testables.downloadTo(
						"https://release.test/release.tar.gz",
						destination,
						Duration.seconds(1),
						(received, total) => Effect.sync(() => reports.push([received, total])),
					),
					fetchStub,
				),
			)
			deepStrictEqual(reports, [
				[8, 13],
				[13, 13],
			])
			strictEqual(await readFile(destination, "utf8"), "release-bytes")
		} finally {
			await rm(dir, { recursive: true, force: true })
		}
	})
})

describe("extractTar", () => {
	// Real `tar` through ChildProcess: the conversion away from Bun.spawn has to
	// keep both the success path and the stderr-bearing failure path intact.
	it("extracts a real tarball", () =>
		Effect.runPromise(
			Effect.gen(function* () {
				const dir = mkdtempSync(join(tmpdir(), "maple-extract-"))
				mkdirSync(join(dir, "src", "bundle"), { recursive: true })
				writeFileSync(join(dir, "src", "bundle", "maple"), "#!/bin/sh\necho hi\n")
				execFileSync("tar", ["-czf", join(dir, "b.tar.gz"), "-C", join(dir, "src"), "bundle"])
				mkdirSync(join(dir, "out"))
				yield* __testables.extractTar(join(dir, "b.tar.gz"), join(dir, "out"))
				ok(existsSync(join(dir, "out", "bundle", "maple")), "bundle was not extracted")
				strictEqual(
					Str.includes("echo hi")(readFileSync(join(dir, "out", "bundle", "maple"), "utf8")),
					true,
				)
				rmSync(dir, { recursive: true, force: true })
			}).pipe(Effect.provide(BunServices.layer)),
		))

	it("reports tar's own diagnostics on a corrupt archive", () =>
		Effect.runPromise(
			Effect.gen(function* () {
				const dir = mkdtempSync(join(tmpdir(), "maple-extract-bad-"))
				writeFileSync(join(dir, "b.tar.gz"), "definitely not a gzip stream")
				const error = yield* Effect.flip(__testables.extractTar(join(dir, "b.tar.gz"), dir))
				ok(
					Str.startsWith("could not extract bundle:")(error.message),
					`unexpected message: ${error.message}`,
				)
				// Proves stderr was drained rather than dropped with the pipe.
				ok(error.message.length > "could not extract bundle: tar exited 1: ".length)
				rmSync(dir, { recursive: true, force: true })
			}).pipe(Effect.provide(BunServices.layer)),
		))
})

describe("mapFsError", () => {
	// FileSystem reports EACCES as a PlatformError whose `reason._tag` is
	// "PermissionDenied"; the old `.code` check could not see through that, which
	// would have silently dropped the actionable install-dir advice.
	it("keeps the installer advice for a real permission failure", () =>
		Effect.runPromise(
			Effect.gen(function* () {
				const dir = mkdtempSync(join(tmpdir(), "maple-perm-"))
				const locked = join(dir, "locked")
				mkdirSync(locked)
				chmodSync(locked, 0o500)
				const fs = yield* FileSystem
				const failure = yield* Effect.flip(fs.makeDirectory(join(locked, "child")))
				const mapped = __testables.mapFsError(failure, locked)
				ok(
					Str.includes("re-run the installer")(mapped.message),
					`permission advice was lost: ${mapped.message}`,
				)
				chmodSync(locked, 0o700)
				rmSync(dir, { recursive: true, force: true })
			}).pipe(Effect.provide(BunServices.layer)),
		))

	it("passes other failures through with their own message", () => {
		strictEqual(__testables.mapFsError(new Error("disk on fire"), "/tmp/x").message, "disk on fire")
	})
})

describe("swapBundlePair", () => {
	const layout = async () => {
		const { mkdtemp, mkdir, writeFile } = await import("node:fs/promises")
		const { tmpdir } = await import("node:os")
		const root = await mkdtemp(join(tmpdir(), "maple-update-swap-"))
		const installDir = join(root, "install")
		const srcDir = join(root, "src")
		const tmpDir = join(root, "tmp")
		await mkdir(installDir, { recursive: true })
		await mkdir(srcDir, { recursive: true })
		await mkdir(tmpDir, { recursive: true })
		await writeFile(join(installDir, "maple"), "old-maple")
		await writeFile(join(installDir, "libchdb.so"), "old-lib")
		return { root, installDir, srcDir, tmpDir }
	}

	// Plain `it` + `Effect.runPromise` (see archive-candidate-child.test.ts):
	// `it.effect` hangs on real fs work under bun test.
	it("installs both files together", () =>
		Effect.runPromise(
			Effect.gen(function* () {
				const { root, installDir, srcDir, tmpDir } = yield* Effect.promise(layout)
				const fs = yield* FileSystem
				yield* fs.writeFileString(join(srcDir, "maple"), "new-maple")
				yield* fs.writeFileString(join(srcDir, "libchdb.so"), "new-lib")
				yield* __testables.swapBundlePair(srcDir, installDir, tmpDir)
				strictEqual(yield* fs.readFileString(join(installDir, "maple")), "new-maple")
				strictEqual(yield* fs.readFileString(join(installDir, "libchdb.so")), "new-lib")
				yield* fs.remove(root, { recursive: true, force: true })
			}).pipe(Effect.provide(BunServices.layer)),
		))

	it("restores the matched old pair when the second rename fails", () =>
		Effect.runPromise(
			Effect.gen(function* () {
				const { root, installDir, srcDir, tmpDir } = yield* Effect.promise(layout)
				const fs = yield* FileSystem
				// Only the executable extracted — the library rename will fail after
				// the maple swap already happened. The old code left new-maple beside
				// old-lib; the swap must put the matched old pair back instead.
				yield* fs.writeFileString(join(srcDir, "maple"), "new-maple")
				const exit = yield* __testables.swapBundlePair(srcDir, installDir, tmpDir).pipe(Effect.exit)
				ok(Exit.isFailure(exit), "swap must report the failure")
				strictEqual(yield* fs.readFileString(join(installDir, "maple")), "old-maple")
				strictEqual(yield* fs.readFileString(join(installDir, "libchdb.so")), "old-lib")
				yield* fs.remove(root, { recursive: true, force: true })
			}).pipe(Effect.provide(BunServices.layer)),
		))
})
