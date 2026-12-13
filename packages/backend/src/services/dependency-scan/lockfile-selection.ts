import type { DependencyScanLockfile } from "@maple/domain/dependency-scan"
import { isIgnoredLockfilePath, type LockfileKind, lockfileKindOf } from "@maple/lockfiles"
import type { VcsTreeFile } from "@maple/backend/services/integrations/vcs/VcsProviderClient"
import { Number as Num, Array as Arr, Option, String as Str } from "effect"

// Which files of a repository tree a scan reads. Pure, so the rules are testable without GitHub.

/** Lockfiles read per scan; the rest are left out, deepest paths first. */
export const MAX_LOCKFILES = 50
/** Lockfiles past the read cap recorded by path; the rest are only counted, so a tree sets no row size. */
export const MAX_SKIPPED_LOCKFILES = 200
/** Manifests read for one yarn lockfile, which says nothing about direct and dev dependencies. */
export const MAX_MANIFESTS = 20
/** A package.json is a few KB; a larger one is skipped rather than read. */
export const MAX_MANIFEST_BYTES = Num.multiply(1024, 1024)
/** All the manifests read for one lockfile together. */
export const MAX_MANIFEST_TOTAL_BYTES = Num.multiply(Num.multiply(4, 1024), 1024)

export interface SelectedLockfile {
	readonly file: VcsTreeFile
	readonly kind: LockfileKind
}

export const directoryOf = (path: string): string => {
	return Option.match(Str.lastIndexOf("/")(path), {
		onNone: () => "",
		onSome: (slash) => Str.slice(0, Num.increment(slash))(path),
	})
}

const depth = (path: string): number => Str.split("/")(path).length

/**
 * The tree's lockfiles, shallowest first, capped. A go.sum next to a go.mod is skipped: go.sum
 * also lists versions the build never selects, which would only add false positives.
 */
export function selectLockfiles(files: ReadonlyArray<VcsTreeFile>): {
	readonly selected: ReadonlyArray<SelectedLockfile>
	/** Past the cap: recorded as skipped so their findings are kept, not read as deleted. */
	readonly skipped: ReadonlyArray<SelectedLockfile>
	/** Past both caps: neither read nor recorded, so the scan must not reconcile. */
	readonly omitted: number
} {
	const candidates = Arr.flatMap(files, (file): ReadonlyArray<SelectedLockfile> => {
		const kind = lockfileKindOf(file.path)
		return kind === undefined || isIgnoredLockfilePath(file.path) ? [] : [{ file, kind }]
	})
	const goModDirs = new Set(
		Arr.map(
			Arr.filter(candidates, (c) => c.kind === "go-mod"),
			(c) => directoryOf(c.file.path),
		),
	)
	const kept = Arr.filter(
		candidates,
		(c) => c.kind !== "go-sum" || !goModDirs.has(directoryOf(c.file.path)),
	).sort((a, b) => {
		const byDepth = Num.subtract(depth(a.file.path), depth(b.file.path))
		return byDepth !== 0 ? byDepth : Str.localeCompare(b.file.path)(a.file.path)
	})
	const recorded = Num.sum(MAX_LOCKFILES, MAX_SKIPPED_LOCKFILES)
	return {
		selected: kept.slice(0, MAX_LOCKFILES),
		skipped: kept.slice(MAX_LOCKFILES, recorded),
		omitted: Num.ReducerMax.combine(0, Num.subtract(kept.length, recorded)),
	}
}

/**
 * The package.json files under a yarn lockfile's directory, keyed relative to it, shallowest first.
 * Skips a manifest that is oversized or would pass the total byte budget, up to `MAX_MANIFESTS`.
 */
export function manifestsFor(
	lockfile: SelectedLockfile,
	files: ReadonlyArray<VcsTreeFile>,
): ReadonlyArray<{ readonly relativePath: string; readonly file: VcsTreeFile }> {
	if (lockfile.kind !== "yarn-v1" && lockfile.kind !== "yarn-berry") return []
	const dir = directoryOf(lockfile.file.path)
	const candidates = Arr.filter(
		files,
		(file) =>
			Str.startsWith(dir)(file.path) &&
			(file.path === `${dir}package.json` || Str.endsWith("/package.json")(file.path)) &&
			!isIgnoredLockfilePath(file.path) &&
			file.size <= MAX_MANIFEST_BYTES,
	).sort((a, b) => {
		const byDepth = Num.subtract(depth(a.path), depth(b.path))
		return byDepth !== 0 ? byDepth : Str.localeCompare(b.path)(a.path)
	})
	const { kept } = Arr.reduce(candidates, { bytes: 0, kept: Arr.empty<VcsTreeFile>() }, (read, file) =>
		read.kept.length < MAX_MANIFESTS && Num.sum(read.bytes, file.size) <= MAX_MANIFEST_TOTAL_BYTES
			? { bytes: Num.sum(read.bytes, file.size), kept: [...read.kept, file] }
			: read,
	)
	return Arr.map(kept, (file) => ({ relativePath: Str.slice(dir.length)(file.path), file }))
}

/** Whether a scan would read exactly the lockfile contents an earlier scan read. */
export const sameLockfiles = (
	previous: ReadonlyArray<DependencyScanLockfile>,
	selected: ReadonlyArray<SelectedLockfile>,
): boolean =>
	previous.length === selected.length &&
	Arr.every(selected, ({ file }) =>
		Arr.some(previous, (lockfile) => lockfile.path === file.path && lockfile.blobSha === file.sha),
	)
