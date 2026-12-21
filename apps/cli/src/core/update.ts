// Self-update for the `maple` binary. Two entry points:
//   • `maybeNotifyUpdate` — a throttled, non-blocking startup check (run from
//     bin.ts) that prints a one-line "update available" notice on stderr.
//   • `performUpdate` — downloads the latest (or pinned) GitHub release bundle,
//     verifies its signed sha256 manifest (release-signature.ts), and atomically
//     swaps the running binary in place (driven by `maple update`, see commands/update.ts).
//
// We mirror scripts/install.sh's conventions (target triples, release URLs,
// 2-file bundle, checksum, macOS quarantine clear) rather than shelling out to
// it: the installer uses `cp`, which fails with ETXTBSY when overwriting the
// *running* executable on Linux. Self-update instead downloads into a temp dir
// on the same filesystem as the install dir and `rename()`s over the targets —
// rename swaps the directory entry, so the running process keeps its old inode
// while new invocations pick up the new binary. Keep the triple/URL logic here
// in sync with install.sh.
import {
	Number as Num,
	Clock,
	DateTime,
	Duration,
	Effect,
	Option,
	Schema,
	Stream,
	Array as Arr,
	String as Str,
} from "effect"
import { FileSystem } from "effect/FileSystem"
import { PlatformError } from "effect/PlatformError"
import { HttpClient, HttpClientRequest } from "effect/http"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { randomUUID } from "node:crypto"
import { realpathSync } from "node:fs"
import { dirname, join } from "node:path"
import { amber, bold, dim, green } from "../lib/style"
import { MAPLE_VERSION } from "@maple/local-server/version"
import { MapleConfig } from "./config"
import { releaseChecksum, releaseVerificationFailure, type ReleaseSignatureStatus } from "./release-signature"

/** A `maple update` / version-check failure. The message is shown to the user
 *  and the process exits non-zero (handled by the CLI runtime, like ServerError). */
export class UpdateError extends Schema.TaggedError<UpdateError>()("@maple/cli/UpdateError", {
	message: Schema.String,
}) {}

const REPO = "MapleTechLabs/maple"
// Not `/releases/latest`: the npm packages cut GitHub releases too (`@maple-dev/alchemy@0.2.0`),
// so "latest" is often not a CLI release. The list is newest first; take the first `v*` tag,
// paging on while a page is all package releases.
const RELEASES_PER_PAGE = 100
const MAX_RELEASE_PAGES = 5
const releasesPageUrl = (page: number) =>
	`https://api.github.com/repos/${REPO}/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`
const CLI_RELEASE_TAG = /^v\d+\.\d+\.\d+$/
export const CHECK_TTL_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)
const CHECKSUM_TIMEOUT = Duration.seconds(30)
const DOWNLOAD_TIMEOUT = Duration.minutes(2)

const ReleasesResponse = Schema.Array(
	Schema.Struct({
		tag_name: Schema.String,
		draft: Schema.optionalKey(Schema.Boolean),
		prerelease: Schema.optionalKey(Schema.Boolean),
		assets: Schema.optionalKey(
			Schema.Array(Schema.Struct({ name: Schema.String, state: Schema.optionalKey(Schema.String) })),
		),
	}),
)
type Release = (typeof ReleasesResponse.Type)[number]

// Each platform uploads its own bundle, so a release can be published without one
// (a build that never got a runner). Skip it until this platform's bundle and checksum land.
const hasBundleFor = (release: Release, target: string | null): boolean => {
	if (target === null || release.assets === undefined) return true
	const uploaded = Arr.map(
		Arr.filter(release.assets, (asset) => asset.state === undefined || asset.state === "uploaded"),
		(asset) => asset.name,
	)
	const bundle = `maple-${release.tag_name}-${target}.tar.gz`
	return Arr.contains(uploaded, bundle) && Arr.contains(uploaded, `${bundle}.sha256`)
}

/** Drop a leading "v" so release tags ("v0.6.0") compare against MAPLE_VERSION
 *  ("0.6.0", already stripped in version.ts). */
export const stripV = (v: string): string => Str.replace(/^v/, "")(v)

/** Map a Node platform/arch pair to a release target triple, or null when no
 *  bundle is published for it. Mirrors scripts/install.sh's case statement. */
export const targetTripleFor = (platform: string, arch: string): string | null => {
	if (platform === "darwin") {
		if (arch === "arm64") return "aarch64-apple-darwin"
		if (arch === "x64") return "x86_64-apple-darwin"
		return null
	}
	if (platform === "linux") {
		if (arch === "x64") return "x86_64-unknown-linux-gnu"
		if (arch === "arm64") return "aarch64-unknown-linux-gnu"
		return null
	}
	return null
}

/** Numeric semver-ish compare: is `latest` newer than `current`? Compares
 *  major.minor.patch only (pre-release/build suffixes ignored). Returns false
 *  for dev builds or unparseable versions so we never nag spuriously. */
export const isNewer = (current: string, latest: string): boolean => {
	if (current === "dev") return false
	const parse = (v: string): number[] =>
		Arr.map(Str.split(/[.\-+]/)(stripV(v)).slice(0, 3), (n) => Number.parseInt(n, 10))
	const c = parse(current)
	const l = parse(latest)
	if (Arr.some(c, Number.isNaN) || Arr.some(l, Number.isNaN)) return false
	for (let i = 0; i < 3; i = Num.increment(i)) {
		const cv = c[i] ?? 0
		const lv = l[i] ?? 0
		if (lv > cv) return true
		if (lv < cv) return false
	}
	return false
}

/** Throttle decision: should we hit the network this run? True when we've never
 *  checked, the stored timestamp is unparseable, or it's older than `ttlMs`. */
export const shouldCheck = (
	lastCheckIso: string | undefined,
	nowMs: number,
	ttlMs: number = CHECK_TTL_MS,
): boolean => {
	if (!lastCheckIso) return true
	const last = DateTime.make(lastCheckIso)
	if (Option.isNone(last)) return true
	return Num.subtract(nowMs, last.value.epochMilliseconds) >= ttlMs
}

const resolveTarget: Effect.Effect<string, UpdateError> = Effect.suspend(() => {
	const t = targetTripleFor(process.platform, process.arch)
	return t
		? Effect.succeed(t)
		: Effect.fail(
				new UpdateError({
					message: `unsupported platform ${process.platform}/${process.arch} — Maple ships macOS and Linux (x64/arm64) builds`,
				}),
			)
})

const toUpdateError = (prefix: string, error: unknown): UpdateError =>
	new UpdateError({
		message: `${prefix}: ${error instanceof Error ? error.message : String(error)}`,
	})

const fetchReleasesPage = (page: number) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		const request = HttpClientRequest.get(releasesPageUrl(page), {
			headers: { "User-Agent": "maple-cli", Accept: "application/vnd.github+json" },
		})
		const response = yield* client
			.execute(request)
			.pipe(Effect.mapError((error) => toUpdateError("could not check for updates", error)))
		if (response.status < 200 || response.status >= 300) {
			return yield* new UpdateError({
				message: `could not check for updates: GitHub API returned ${response.status}`,
			})
		}
		const text = yield* response.text.pipe(
			Effect.mapError((error) => toUpdateError("could not read GitHub release response", error)),
		)
		return yield* Schema.decodeEffect(Schema.fromJsonString(ReleasesResponse))(text).pipe(
			Effect.mapError((error) => toUpdateError("could not decode GitHub release response", error)),
		)
	})

const findCliRelease = (
	page: number,
	target: string | null,
): Effect.Effect<string, UpdateError, HttpClient.HttpClient> =>
	Effect.flatMap(fetchReleasesPage(page), (releases) => {
		const latest = Arr.findFirst(
			releases,
			(r) =>
				r.draft !== true &&
				r.prerelease !== true &&
				CLI_RELEASE_TAG.test(r.tag_name) &&
				hasBundleFor(r, target),
		)
		if (Option.isSome(latest)) return Effect.succeed(latest.value.tag_name)
		if (releases.length < RELEASES_PER_PAGE || page >= MAX_RELEASE_PAGES) {
			return Effect.fail(
				new UpdateError({ message: "could not check for updates: no published release found" }),
			)
		}
		return findCliRelease(Num.increment(page), target)
	})

/** Fetch the newest CLI release tag from the GitHub API (keeps the leading "v" for URL building). */
export const fetchLatestTag = (timeoutMs = 5000): Effect.Effect<string, UpdateError, HttpClient.HttpClient> =>
	findCliRelease(1, targetTripleFor(process.platform, process.arch)).pipe(
		Effect.timeoutOrElse({
			duration: Duration.millis(timeoutMs),
			orElse: () =>
				Effect.fail(
					new UpdateError({
						message: `could not check for updates: timed out after ${timeoutMs}ms`,
					}),
				),
		}),
	)

/** Directory holding the running `maple` binary and its sibling `libchdb.so`
 *  (the symlink on PATH resolves here). */
const resolveInstallDir = (): string => dirname(realpathSync(process.execPath))

const errnoCode = (e: unknown): string | undefined =>
	typeof e === "object" && e !== null && "code" in e ? String((e as { code?: unknown }).code) : undefined

/**
 * A permission failure on the install dir is the one fs error with actionable
 * advice, so it must survive the mapping. `FileSystem` reports it as a
 * `PlatformError` whose `reason._tag` is "PermissionDenied" and whose `cause`
 * carries the original errno error — check both, not just a bare `.code`.
 */
const isPermissionDenied = (e: unknown): boolean => {
	if (e instanceof PlatformError && e.reason._tag === "PermissionDenied") return true
	const code = errnoCode(e) ?? errnoCode((e as { cause?: unknown } | null)?.cause)
	return code === "EACCES" || code === "EPERM"
}

const mapFsError = (e: unknown, installDir: string): UpdateError => {
	if (isPermissionDenied(e)) {
		return new UpdateError({
			message: `cannot write to ${installDir} — re-run the installer (curl -fsSL https://maple.dev/cli/install | sh) or fix permissions`,
		})
	}
	return new UpdateError({ message: e instanceof Error ? e.message : String(e) })
}

const downloadTo = (
	url: string,
	dest: string,
	timeout: Duration.Input = DOWNLOAD_TIMEOUT,
	onProgress: (received: number, total: number | undefined) => Effect.Effect<void> = () => Effect.void,
): Effect.Effect<void, UpdateError, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		const response = yield* client
			.execute(HttpClientRequest.get(url, { headers: { "User-Agent": "maple-cli" } }))
			.pipe(Effect.mapError((error) => toUpdateError("release download failed", error)))
		if (response.status < 200 || response.status >= 300) {
			return yield* new UpdateError({
				message: `download failed (${response.status}) for ${url}`,
			})
		}
		// Buffer the redirect-backed release asset before Bun.write; passing the
		// response stream directly can hang indefinitely. Chunks are collected
		// here so the caller can render byte progress as they arrive.
		const lengthHeader = Number.parseInt(response.headers["content-length"] ?? "", 10)
		const total = Number.isFinite(lengthHeader) && lengthHeader > 0 ? lengthHeader : undefined
		const chunks = yield* response.stream.pipe(
			Stream.mapAccum(
				() => 0,
				(received, chunk: Uint8Array) => {
					const next = Num.sum(received, chunk.byteLength)
					return [next, [[next, chunk] as const]] as const
				},
			),
			Stream.tap(([received]) => onProgress(received, total)),
			Stream.map(([, chunk]) => chunk),
			Stream.runCollect,
			Effect.mapError((error) => toUpdateError("release download body failed", error)),
		)
		yield* Effect.tryPromise({
			try: () => Bun.write(dest, new Blob(chunks)),
			catch: (error) => toUpdateError("release download write failed", error),
		})
	}).pipe(
		Effect.timeoutOrElse({
			duration: timeout,
			orElse: () =>
				Effect.fail(new UpdateError({ message: "release download timed out after 2 minutes" })),
		}),
	)

/** GET a small release asset as text; `None` on 404 so the caller decides
 *  whether a missing asset (an unsigned release's `.sig`) is fatal. */
const fetchTextIfPresent = (
	url: string,
	timeout: Duration.Input = CHECKSUM_TIMEOUT,
): Effect.Effect<Option.Option<string>, UpdateError, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		const response = yield* client
			.execute(HttpClientRequest.get(url, { headers: { "User-Agent": "maple-cli" } }))
			.pipe(Effect.mapError((error) => toUpdateError("checksum request failed", error)))
		if (response.status === 404) return Option.none<string>()
		if (response.status < 200 || response.status >= 300) {
			return yield* new UpdateError({ message: `could not fetch ${url} (${response.status})` })
		}
		const text = yield* response.text.pipe(
			Effect.mapError((error) => toUpdateError("checksum response read failed", error)),
		)
		return Option.some(text)
	}).pipe(
		Effect.timeoutOrElse({
			duration: timeout,
			orElse: () =>
				Effect.fail(new UpdateError({ message: "checksum request timed out after 30 seconds" })),
		}),
	)

const fetchText = (
	url: string,
	timeout: Duration.Input = CHECKSUM_TIMEOUT,
): Effect.Effect<string, UpdateError, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const text = yield* fetchTextIfPresent(url, timeout)
		if (Option.isNone(text)) {
			return yield* new UpdateError({ message: `could not fetch ${url} (404)` })
		}
		return text.value
	})

const sha256File = (path: string): Effect.Effect<string, UpdateError> =>
	Effect.tryPromise({
		try: async () => {
			const hasher = new Bun.CryptoHasher("sha256")
			for await (const chunk of Bun.file(path).stream()) hasher.update(chunk)
			return hasher.digest("hex")
		},
		catch: (e) =>
			new UpdateError({
				message: `could not hash bundle: ${e instanceof Error ? e.message : String(e)}`,
			}),
	})

const extractTar = (
	tarball: string,
	destDir: string,
): Effect.Effect<void, UpdateError, ChildProcessSpawner> =>
	Effect.gen(function* () {
		const spawner = yield* ChildProcessSpawner
		const handle = yield* spawner.spawn(
			ChildProcess.make("tar", ["-xzf", tarball, "-C", destDir], {
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
			}),
		)
		// Drain stderr alongside the exit status: `tar` cannot exit while its
		// diagnostics are still buffered in an unread pipe.
		const [code, stderr] = yield* Effect.all(
			[handle.exitCode, Stream.mkString(Stream.decodeText(handle.stderr))],
			{ concurrency: "unbounded" },
		)
		if (code !== 0) {
			return yield* new UpdateError({
				message: `could not extract bundle: tar exited ${code}: ${Str.trim(stderr)}`,
			})
		}
	}).pipe(
		Effect.scoped,
		Effect.catchTag("PlatformError", (e) =>
			Effect.fail(new UpdateError({ message: `could not extract bundle: ${e.message}` })),
		),
	)

/** Best-effort: strip the Gatekeeper quarantine flag macOS sets on downloads. */
const clearQuarantine = (paths: ReadonlyArray<string>): Effect.Effect<void, never, ChildProcessSpawner> =>
	Effect.gen(function* () {
		const spawner = yield* ChildProcessSpawner
		yield* spawner.exitCode(
			ChildProcess.make("xattr", ["-dr", "com.apple.quarantine", ...paths], {
				stdin: "ignore",
				stdout: "ignore",
				stderr: "ignore",
			}),
		)
	}).pipe(
		// Quarantine clearing failing must never fail the update.
		Effect.tapCause((cause) => Effect.logDebug("could not clear macOS quarantine flag", cause)),
		Effect.ignore,
	)

/**
 * Swap both bundle files into place. Each rename is atomic but the PAIR is
 * not; the previous files are parked inside `tmpDir` first so a failure after
 * the first swap restores the matched old pair instead of leaving a new
 * executable beside an old native library. A hard crash mid-swap can still
 * mismatch — rerunning `maple update` replaces both.
 */
const swapBundlePair = (
	srcDir: string,
	installDir: string,
	tmpDir: string,
): Effect.Effect<void, PlatformError, FileSystem> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem
		const previousDir = join(tmpDir, "previous")
		const mapleDst = join(installDir, "maple")
		const libDst = join(installDir, "libchdb.so")
		const restorePrevious = Effect.forEach(
			[
				[join(previousDir, "maple"), mapleDst],
				[join(previousDir, "libchdb.so"), libDst],
			] as const,
			([parked, dst]) =>
				Effect.gen(function* () {
					if (yield* fs.exists(parked)) {
						yield* fs.remove(dst, { force: true }).pipe(Effect.ignore)
						yield* fs.rename(parked, dst)
					}
				}),
			{ discard: true },
		).pipe(Effect.ignore)
		yield* Effect.gen(function* () {
			yield* fs.makeDirectory(previousDir, { recursive: true })
			if (yield* fs.exists(mapleDst)) yield* fs.rename(mapleDst, join(previousDir, "maple"))
			yield* fs.rename(join(srcDir, "maple"), mapleDst)
			if (yield* fs.exists(libDst)) yield* fs.rename(libDst, join(previousDir, "libchdb.so"))
			yield* fs.rename(join(srcDir, "libchdb.so"), libDst)
			yield* fs.chmod(mapleDst, 0o755)
		}).pipe(Effect.tapError(() => restorePrevious))
	})

export type UpdateStage = "verify" | "download" | "checksum" | "extract" | "install"

/** Hooks for rendering `performUpdate` as it runs. `stage` wraps each phase;
 *  `downloaded` fires per received chunk of the bundle. */
export interface UpdateProgress {
	readonly stage: <A, E, R>(stage: UpdateStage, effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
	readonly downloaded: (received: number, total: number | undefined) => Effect.Effect<void>
}

const silentProgress: UpdateProgress = {
	stage: (_, effect) => effect,
	downloaded: () => Effect.void,
}

export interface UpdateResult {
	readonly tag: string
	readonly installDir: string
	readonly signature: ReleaseSignatureStatus
}

/** Download, verify, and atomically install a release bundle in place.
 *  `skipSignature` is `--insecure-skip-signature`: the checksum is still checked. */
export const performUpdate = (
	opts: { tag?: string; skipSignature?: boolean; progress?: UpdateProgress } = {},
): Effect.Effect<UpdateResult, UpdateError, HttpClient.HttpClient | ChildProcessSpawner | FileSystem> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem
		const progress = opts.progress ?? silentProgress
		const target = yield* resolveTarget
		const tagRaw = opts.tag ?? (yield* fetchLatestTag(10_000))
		const tag = Str.startsWith("v")(tagRaw) ? tagRaw : `v${tagRaw}`
		const installDir = yield* Effect.try({
			try: () => resolveInstallDir(),
			catch: (e) => new UpdateError({ message: `could not resolve install directory: ${String(e)}` }),
		})

		const name = `maple-${tag}-${target}`
		const url = `https://github.com/${REPO}/releases/download/${tag}/${name}.tar.gz`
		// Temp dir lives *inside* installDir so the final rename is same-filesystem
		// (atomic; cross-device rename would EXDEV). It is UNIQUE per invocation:
		// a shared name let one updater delete another's extracted library after
		// its executable had already been installed, pairing mismatched files.
		const tmpDir = join(installDir, `.maple-update-tmp-${randomUUID()}`)

		// Best-effort sweep of temp dirs abandoned by crashed updates (including
		// the legacy fixed ".maple-update-tmp" name). Age-gated so a concurrent
		// in-flight update is never touched.
		const sweepStaleTmpDirs = Effect.gen(function* () {
			const entries = yield* fs.readDirectory(installDir)
			const currentTimeMs = yield* Clock.currentTimeMillis
			const cutoff = Num.subtract(currentTimeMs, Num.multiply(Num.multiply(60, 60), 1000))
			yield* Effect.forEach(
				Arr.filter(entries, Str.startsWith(".maple-update-tmp")),
				(entry) =>
					Effect.gen(function* () {
						const path = join(installDir, entry)
						const info = yield* fs.stat(path)
						if (Option.exists(info.mtime, (mtime) => mtime.getTime() < cutoff)) {
							yield* fs.remove(path, { recursive: true, force: true })
						}
					}),
				{ discard: true },
			)
		}).pipe(Effect.ignore)

		const signature = yield* Effect.scoped(
			Effect.gen(function* () {
				yield* Effect.addFinalizer(() =>
					fs.remove(tmpDir, { recursive: true, force: true }).pipe(Effect.ignore),
				)

				yield* sweepStaleTmpDirs
				yield* fs
					.makeDirectory(tmpDir, { recursive: true })
					.pipe(Effect.mapError((e) => mapFsError(e, installDir)))

				// Authenticate the manifest before trusting its checksum, and before
				// spending the bundle download on a release that would be rejected.
				// The manifest is ASCII, so its re-encoded text is the signed bytes.
				const checksum = yield* progress.stage(
					"verify",
					Effect.gen(function* () {
						const manifest = yield* fetchText(`${url}.sha256`)
						const sig = opts.skipSignature
							? Option.none<string>()
							: yield* fetchTextIfPresent(`${url}.sha256.sig`)
						return yield* releaseChecksum({
							manifest: new TextEncoder().encode(manifest),
							signature: Option.getOrUndefined(sig),
							bundleName: `${name}.tar.gz`,
							skipSignature: opts.skipSignature === true,
						}).pipe(
							Effect.mapError(
								(e) =>
									new UpdateError({
										message: releaseVerificationFailure(e, `${name}.tar.gz`),
									}),
							),
						)
					}),
				)

				const tarball = join(tmpDir, "bundle.tar.gz")
				yield* progress.stage(
					"download",
					downloadTo(url, tarball, DOWNLOAD_TIMEOUT, progress.downloaded),
				)
				yield* progress.stage(
					"checksum",
					Effect.gen(function* () {
						const actual = yield* sha256File(tarball)
						if (checksum.sha256 !== actual) {
							return yield* new UpdateError({
								message: `checksum mismatch for ${name} (expected ${checksum.sha256}, got ${actual})`,
							})
						}
					}),
				)

				yield* progress.stage("extract", extractTar(tarball, tmpDir))
				const srcDir = join(tmpDir, name)

				yield* progress.stage(
					"install",
					Effect.gen(function* () {
						yield* swapBundlePair(srcDir, installDir, tmpDir).pipe(
							Effect.mapError((e) => mapFsError(e, installDir)),
						)
						if (process.platform === "darwin") {
							yield* clearQuarantine([
								join(installDir, "maple"),
								join(installDir, "libchdb.so"),
							])
						}
					}),
				)
				return checksum.signature
			}),
		)

		return { tag, installDir, signature }
	})

const NOTIFY_SKIP_FLAGS = new Set(["--version", "-v", "--help", "-h"])

/** Whether the throttled startup check should run at all. Skips dev builds, the
 *  opt-out env var, non-TTY (CI/pipes), and the update/version/help paths. */
export const shouldRunNotify = (argv: ReadonlyArray<string>): boolean => {
	if (MAPLE_VERSION === "dev") return false
	if (process.env.MAPLE_NO_UPDATE_CHECK) return false
	if (process.stderr.isTTY !== true) return false
	const args = argv.slice(2)
	if (args[0] === "update") return false
	if (Arr.some(args, (a) => NOTIFY_SKIP_FLAGS.has(a))) return false
	return true
}

const printNotice = (current: string, latest: string): void => {
	process.stderr.write(
		`\n${amber("●")} ${bold("update available")} ${dim(current)} ${dim("→")} ${green(latest)}\n` +
			`  ${dim("run")} ${bold("maple update")} ${dim("to upgrade")}\n\n`,
	)
}

/**
 * Throttled startup version check. Reads the cached `lastUpdateCheck`; if it's
 * stale (>24h) it fetches the latest tag (short timeout) and records the result,
 * otherwise it decides purely from the cached `latestKnownVersion`. Prints a
 * notice to stderr when a newer release exists. Never blocks fatally and never
 * fails the command — every error path collapses to a no-op.
 */
export const maybeNotifyUpdate: Effect.Effect<void, never, MapleConfig | HttpClient.HttpClient> = Effect.gen(
	function* () {
		if (!shouldRunNotify(process.argv)) return
		const config = yield* MapleConfig
		const now = yield* Clock.currentTimeMillis
		let latest = Option.getOrUndefined(config.latestKnownVersion)

		if (shouldCheck(Option.getOrUndefined(config.lastUpdateCheck), now)) {
			const fetched = yield* fetchLatestTag(1500).pipe(
				Effect.asSome,
				Effect.orElseSucceed(() => Option.none<string>()),
			)
			if (Option.isSome(fetched)) {
				latest = fetched.value
				yield* config.recordUpdateCheck(fetched.value).pipe(Effect.ignore)
			} else {
				// Record the timestamp even on failure so an offline machine backs off
				// for the TTL instead of re-probing GitHub on every command.
				yield* config.recordUpdateCheck().pipe(Effect.ignore)
			}
		}

		if (latest && isNewer(MAPLE_VERSION, latest)) {
			yield* Effect.sync(() => printNotice(MAPLE_VERSION, stripV(latest)))
		}
	},
)

export const __testables = {
	downloadTo,
	extractTar,
	fetchText,
	fetchTextIfPresent,
	mapFsError,
	swapBundlePair,
}
