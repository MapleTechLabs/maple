import { lstat, mkdir } from "node:fs/promises"
import { existsSync, lstatSync, type Stats } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { randomUUID } from "node:crypto"
import { Effect, Option, String as Str, Array as Arr } from "effect"
import { describeError, errnoCode } from "../store-errors"
import { ArchiveError } from "./errors"

// Archive path model and path-safety primitives.
//
// The archive root is operator-configured (an external volume in deployment).
// It never lives inside the live Maple data directory. Every component below it
// is constructed from validated IDs and a validated signal/range, then resolved
// and proven to stay inside the configured root before any mutation — mirroring
// the checkpoint module's path discipline. Symlinks are rejected at every level
// a path is used as state, operation, manifest, shard, quarantine, or building
// input, because a symlinked descendant can escape the configured root and
// mutate unrelated filesystem content.

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** A UTC date in `YYYY-MM-DD` form, naming a sealed archive range's start. */
const RANGE_DATE = /^\d{4}-\d{2}-\d{2}$/

const refuse = (message: string): Effect.Effect<never, ArchiveError> =>
	Effect.fail(new ArchiveError({ message }))

/** A filesystem failure, surfaced with the syscall's own message; `cause` is its errno code. */
const fsFailure = (cause: unknown): ArchiveError => {
	const code = errnoCode(cause)
	if (code === undefined) return new ArchiveError({ message: describeError(cause) })
	return new ArchiveError({ message: describeError(cause), cause: code })
}

const missingAsNone = (
	stat: Effect.Effect<Stats, ArchiveError>,
): Effect.Effect<Option.Option<Stats>, ArchiveError> =>
	stat.pipe(
		Effect.asSome,
		Effect.catchIf(
			(error) => error.cause === "ENOENT",
			() => Effect.succeedNone,
		),
	)

/** `lstat`, with a missing entry as `None`. */
const lstatOption = (path: string): Effect.Effect<Option.Option<Stats>, ArchiveError> =>
	missingAsNone(Effect.tryPromise({ try: () => lstat(path), catch: fsFailure }))

const lstatOptionSync = (path: string): Effect.Effect<Option.Option<Stats>, ArchiveError> =>
	missingAsNone(Effect.try({ try: () => lstatSync(path), catch: fsFailure }))

export const validateArchiveId = (value: string, kind: string): Effect.Effect<string, ArchiveError> =>
	ID.test(value) ? Effect.succeed(Str.toLowerCase(value)) : refuse(`invalid ${kind} ID: ${value}`)

const RANGE_DATE_PARTS = /^(\d{4})-(\d{2})-(\d{2})$/

export const validateRangeDate = (value: string): Effect.Effect<string, ArchiveError> => {
	const parts = RANGE_DATE.test(value) ? RANGE_DATE_PARTS.exec(value) : null
	if (parts === null) return refuse(`invalid archive range date: ${value}`)
	// Reject impossible calendar dates (e.g. 2026-02-31). JavaScript's Date
	// constructor normalizes impossible dates (rolls Feb 31 to Mar 3) rather
	// than returning NaN, so we must verify the date round-trips: construct the
	// date, then check its UTC year/month/day match the input exactly.
	const year = Number(parts[1])
	const month = Number(parts[2]) - 1 // JS months are 0-based
	const day = Number(parts[3])
	const date = new Date(Date.UTC(year, month, day))
	if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month || date.getUTCDate() !== day) {
		return refuse(`invalid archive range date (impossible calendar date): ${value}`)
	}
	return Effect.succeed(value)
}

// Path builders run in synchronous code and take IDs and dates their callers
// already validated, so a bad one here is a broken invariant, raised as such.
const validIdOrDie = (value: string, kind: string): string => Effect.runSync(validateArchiveId(value, kind))
const validDateOrDie = (value: string): string => Effect.runSync(validateRangeDate(value))

/**
 * Compute the exclusive end of a UTC day as the next day's midnight in ISO form
 * (e.g. `2026-06-01` -> `2026-06-02T00:00:00.000Z`), for the manifest's
 * `rangeEndExclusive` field.
 */
export const nextMidnightUtc = (rangeDate: string): string => {
	const validated = validDateOrDie(rangeDate)
	const date = new Date(Date.parse(`${validated}T00:00:00.000Z`))
	date.setUTCDate(date.getUTCDate() + 1)
	return date.toISOString()
}

/** Require a UTC day to have ended, optionally with an additional lateness lag. */
export const validateSealedRangeDate = (
	value: string,
	sealingLagHours = 0,
	now = Date.now(),
): Effect.Effect<string, ArchiveError> =>
	validateRangeDate(value).pipe(
		Effect.flatMap((rangeDate) => {
			if (!Number.isSafeInteger(sealingLagHours) || sealingLagHours < 0)
				return refuse(`sealing lag hours must be a non-negative integer: ${sealingLagHours}`)
			const eligibleAt = Date.parse(nextMidnightUtc(rangeDate)) + sealingLagHours * 60 * 60 * 1000
			if (now < eligibleAt)
				return refuse(
					`UTC day ${rangeDate} is not sealed until ${new Date(eligibleAt).toISOString()}`,
				)
			return Effect.succeed(rangeDate)
		}),
	)

export const newArchiveGenerationId = (): string => validIdOrDie(randomUUID(), "archive generation")

export const archiveRoot = (archiveDir: string): string => resolve(archiveDir)

export const signalRoot = (archiveDir: string, signal: string): string =>
	join(archiveRoot(archiveDir), signal)

export const rangeRoot = (archiveDir: string, signal: string, rangeDate: string): string =>
	join(signalRoot(archiveDir, signal), validDateOrDie(rangeDate))

export const generationsRoot = (archiveDir: string, signal: string, rangeDate: string): string =>
	join(rangeRoot(archiveDir, signal, rangeDate), "generations")

export const generationRoot = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
	generationId: string,
): string => join(generationsRoot(archiveDir, signal, rangeDate), validIdOrDie(generationId, "generation"))

export const generationManifestPath = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
	generationId: string,
): string => join(generationRoot(archiveDir, signal, rangeDate, generationId), "manifest.json")

export const shardsRoot = (
	archiveDir: string,
	signal: string,
	rangeDate: string,
	generationId: string,
): string => join(generationRoot(archiveDir, signal, rangeDate, generationId), "shards")

export const activePointerPath = (archiveDir: string, signal: string, rangeDate: string): string =>
	join(rangeRoot(archiveDir, signal, rangeDate), "active.json")

export const catalogPath = (archiveDir: string, signal: string): string =>
	join(signalRoot(archiveDir, signal), "catalog.jsonl")

export const buildingRoot = (archiveDir: string): string => join(archiveRoot(archiveDir), "building")

export const buildingGenerationRoot = (archiveDir: string, generationId: string): string =>
	join(buildingRoot(archiveDir), validIdOrDie(generationId, "generation"))

/**
 * Resolve `candidate` and prove it stays inside `root`. Returns the absolute
 * candidate. Anything that resolves outside the root, or to the root itself via
 * `..`, is rejected. This is the same containment check the checkpoint module
 * uses; path string-prefix checks alone are insufficient.
 */
export const assertContained = (
	root: string,
	candidate: string,
	label: string,
): Effect.Effect<string, ArchiveError> => {
	const absoluteRoot = resolve(root)
	const absoluteCandidate = resolve(candidate)
	const rel = relative(absoluteRoot, absoluteCandidate)
	if (rel === "" || rel === ".." || Str.startsWith(`..${sep}`)(rel) || isAbsolute(rel)) {
		return refuse(`${label} escapes configured archive root`)
	}
	return Effect.succeed(absoluteCandidate)
}

/** Walks `root` then each component toward `candidate`; stops at the first missing one. */
const refuseSymlinkPath = (
	root: string,
	candidate: string,
	label: string,
	lstatAt: (path: string) => Effect.Effect<Option.Option<Stats>, ArchiveError>,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const absoluteRoot = resolve(root)
		const absoluteCandidate = yield* assertContained(absoluteRoot, candidate, label)
		const rootInfo = yield* lstatAt(absoluteRoot)
		if (Option.isSome(rootInfo) && rootInfo.value.isSymbolicLink()) {
			return yield* refuse(`refusing symlink archive root: ${absoluteRoot}`)
		}
		const parts = Str.split(sep)(relative(absoluteRoot, absoluteCandidate))
		const components = Arr.scan(parts, absoluteRoot, (current, part) => join(current, part)).slice(1)
		const walk = (index: number): Effect.Effect<void, ArchiveError> => {
			const current = components[index]
			if (current === undefined) return Effect.void
			return lstatAt(current).pipe(
				Effect.flatMap((info) => {
					if (Option.isNone(info)) return Effect.void
					if (info.value.isSymbolicLink()) return refuse(`refusing symlink in ${label}: ${current}`)
					return walk(index + 1)
				}),
			)
		}
		yield* walk(0)
	})

/**
 * Refuse a symlink at any depth of `candidate` beneath `root`. Walks each path
 * component with `lstat` immediately before use; a symlink anywhere on the path
 * fails closed. Missing components are allowed (the path may not exist yet).
 */
export const assertNoSymlink = (
	root: string,
	candidate: string,
	label: string,
): Effect.Effect<void, ArchiveError> => refuseSymlinkPath(root, candidate, label, lstatOption)

/**
 * Synchronous-syscall variant of {@link assertNoSymlink} for read-side code
 * (listing, catalog rebuild). Walks each existing component with `lstatSync`;
 * a symlink anywhere on the path from `root` to `candidate` fails closed.
 */
export const assertNoSymlinkSync = (
	root: string,
	candidate: string,
	label: string,
): Effect.Effect<void, ArchiveError> => refuseSymlinkPath(root, candidate, label, lstatOptionSync)

export type ArchivePathTopology = "absent" | "real-directory" | "real-file"

/**
 * Classify a path beneath a trusted root without following symlinks.
 *
 * A final-path `lstatSync` alone is insufficient: an absent leaf beneath an
 * existing symlinked ancestor also reports ENOENT. Walk and validate every
 * existing component first, then classify the final entry. Only a genuinely
 * missing component on a symlink-free path is reported as absent.
 */
export const classifyArchivePathSync = (
	root: string,
	candidate: string,
	label: string,
): Effect.Effect<ArchivePathTopology, ArchiveError> =>
	Effect.gen(function* () {
		const absoluteCandidate = yield* assertContained(root, candidate, label)
		yield* assertNoSymlinkSync(root, absoluteCandidate, label)
		const info = yield* lstatOptionSync(absoluteCandidate)
		if (Option.isNone(info)) return "absent"
		if (info.value.isDirectory()) return "real-directory"
		if (info.value.isFile()) return "real-file"
		// assertNoSymlinkSync already rejects a symlink. Keep the explicit branch
		// as a fail-closed guard against a same-user race between checks.
		if (info.value.isSymbolicLink())
			return yield* refuse(`refusing symlink in ${label}: ${absoluteCandidate}`)
		return yield* refuse(`unexpected entry type for ${label}: ${absoluteCandidate}`)
	})

export const assertRealDirectory = (path: string, label: string): Effect.Effect<void, ArchiveError> =>
	Effect.tryPromise({ try: () => lstat(path), catch: fsFailure }).pipe(
		Effect.flatMap((info) =>
			info.isSymbolicLink() || !info.isDirectory()
				? refuse(`${label} must be a real directory: ${path}`)
				: Effect.void,
		),
	)

export const assertRealFile = (path: string, label: string): Effect.Effect<void, ArchiveError> =>
	Effect.tryPromise({ try: () => lstat(path), catch: fsFailure }).pipe(
		Effect.flatMap((info) =>
			info.isSymbolicLink() || !info.isFile()
				? refuse(`${label} must be a real file: ${path}`)
				: Effect.void,
		),
	)

const makePrivateDirectory = (path: string, recursive: boolean): Effect.Effect<void, ArchiveError> =>
	Effect.tryPromise({ try: () => mkdir(path, { recursive, mode: 0o700 }), catch: fsFailure }).pipe(
		Effect.asVoid,
	)

/** An existing root must be a real directory; a missing one is created private. */
const ensureArchiveRoot = (absoluteRoot: string): Effect.Effect<void, ArchiveError> =>
	lstatOption(absoluteRoot).pipe(
		Effect.flatMap((info) => {
			if (Option.isNone(info)) return makePrivateDirectory(absoluteRoot, true)
			if (info.value.isSymbolicLink()) return refuse(`refusing symlink archive root: ${absoluteRoot}`)
			if (!info.value.isDirectory()) return refuse(`archive root must be a directory: ${absoluteRoot}`)
			return Effect.void
		}),
	)

/**
 * Ensure `path` exists with restrictive permissions, refusing a pre-existing
 * symlink or non-directory at ANY ancestor. `mkdir -p` followed by a single
 * `lstat` of the final entry is unsafe: a symlinked ancestor (e.g.
 * `<archive>/traces -> /outside`) is followed by recursive mkdir, silently
 * creating the tree under the symlink target outside the configured root.
 *
 * This walks each existing ancestor with `lstat` first, creates missing
 * components one at a time (refusing to cross a symlink), then verifies the
 * final entry. `root` must be an ancestor of `path`; every component from `root`
 * to `path` is checked.
 */
export const ensurePrivateDirectory = (path: string, root: string): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const absolute = resolve(path)
		const absoluteRoot = resolve(root)
		// A fresh archive root does not exist yet: create it with restrictive
		// permissions before walking, or lstat on its first child fails ENOENT.
		const rel = relative(absoluteRoot, absolute)
		if (rel === "") return yield* ensureArchiveRoot(absoluteRoot)
		if (Str.startsWith("..")(rel)) return yield* refuse(`archive path escapes root: ${path}`)
		yield* ensureArchiveRoot(absoluteRoot)
		const parts = Arr.filter(Str.split(sep)(rel), (part) => part !== "")
		const components = Arr.scan(parts, absoluteRoot, (current, part) => join(current, part)).slice(1)
		yield* Effect.forEach(
			components,
			(current) =>
				lstatOption(current).pipe(
					Effect.flatMap((info) => {
						if (Option.isNone(info)) return makePrivateDirectory(current, false)
						if (info.value.isSymbolicLink())
							return refuse(`refusing symlink in archive path: ${current}`)
						if (!info.value.isDirectory())
							return refuse(`archive path component is not a directory: ${current}`)
						return Effect.void
					}),
				),
			{ discard: true },
		)
	})

/**
 * Verify a path is a real (non-symlink) regular file before reading it. Use at
 * every read site so a symlinked or non-file entry cannot feed
 * attacker-controlled or undefined content to a parser.
 */
export const assertRealFileSync = (path: string, label: string): Effect.Effect<void, ArchiveError> =>
	Effect.try({ try: () => lstatSync(path), catch: fsFailure }).pipe(
		Effect.flatMap((info) =>
			info.isSymbolicLink() || !info.isFile()
				? refuse(`${label} must be a real file: ${path}`)
				: Effect.void,
		),
	)

/** Reject an archive root that is, or sits inside, the live Maple data dir. */
export const assertArchiveRootSeparate = (
	archiveDir: string,
	dataDir: string,
): Effect.Effect<void, ArchiveError> =>
	Effect.gen(function* () {
		const archive = resolve(archiveDir)
		const data = resolve(dataDir)
		const rel = relative(data, archive)
		if (archive === data || rel === "" || (rel !== ".." && !Str.startsWith(`..${sep}`)(rel))) {
			return yield* refuse(
				`archive root must not be the live data directory or one of its descendants: ${archiveDir}`,
			)
		}
		const isSymlink = yield* Effect.try({
			try: () => existsSync(archive) && lstatSync(archive).isSymbolicLink(),
			catch: fsFailure,
		})
		if (isSymlink) return yield* refuse(`archive root must not be a symlink: ${archive}`)
	})

// Edge for archive modules not yet on Effect (journal, gc, retention,
// legacy calibration, generation); removed as each one moves over.
export const validateArchiveIdOrThrow = (value: string, kind: string): string =>
	Effect.runSync(validateArchiveId(value, kind))
export const validateRangeDateOrThrow = (value: string): string => Effect.runSync(validateRangeDate(value))
export const validateSealedRangeDateOrThrow = (
	value: string,
	sealingLagHours?: number,
	now?: number,
): string => Effect.runSync(validateSealedRangeDate(value, sealingLagHours, now))
export const assertContainedOrThrow = (root: string, candidate: string, label: string): string =>
	Effect.runSync(assertContained(root, candidate, label))
export const assertNoSymlinkSyncOrThrow = (root: string, candidate: string, label: string): void =>
	Effect.runSync(assertNoSymlinkSync(root, candidate, label))
export const classifyArchivePathSyncOrThrow = (
	root: string,
	candidate: string,
	label: string,
): ArchivePathTopology => Effect.runSync(classifyArchivePathSync(root, candidate, label))
export const assertRealFileSyncOrThrow = (path: string, label: string): void =>
	Effect.runSync(assertRealFileSync(path, label))
export const assertArchiveRootSeparateOrThrow = (archiveDir: string, dataDir: string): void =>
	Effect.runSync(assertArchiveRootSeparate(archiveDir, dataDir))
export const assertNoSymlinkPromise = (root: string, candidate: string, label: string): Promise<void> =>
	Effect.runPromise(assertNoSymlink(root, candidate, label))
export const assertRealDirectoryPromise = (path: string, label: string): Promise<void> =>
	Effect.runPromise(assertRealDirectory(path, label))
export const assertRealFilePromise = (path: string, label: string): Promise<void> =>
	Effect.runPromise(assertRealFile(path, label))
export const ensurePrivateDirectoryPromise = (path: string, root: string): Promise<void> =>
	Effect.runPromise(ensurePrivateDirectory(path, root))
