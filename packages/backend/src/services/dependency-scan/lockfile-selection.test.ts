import { floor } from "@maple/math"
import { describe, expect, it } from "vitest"
import {
	MAX_LOCKFILES,
	MAX_MANIFEST_BYTES,
	MAX_SKIPPED_LOCKFILES,
	MAX_MANIFEST_TOTAL_BYTES,
	manifestsFor,
	type SelectedLockfile,
	sameLockfiles,
	selectLockfiles,
} from "./lockfile-selection"
import { Array as Arr } from "effect"

const file = (path: string, sha = `sha-${path}`) => ({ path, sha, size: 100 })

describe("selectLockfiles", () => {
	it("keeps lockfiles shallowest first and skips vendored, fixture and go.sum-beside-go.mod paths", () => {
		const { selected, skipped } = selectLockfiles([
			file("services/api/go.sum"),
			file("services/api/go.mod"),
			file("tools/go.sum"),
			file("README.md"),
			file("web/node_modules/left-pad/package-lock.json"),
			file("crates/core/Cargo.lock"),
			file("package-lock.json"),
			file("test/fixtures/yarn.lock"),
			file("vendor/github.com/x/go.mod"),
		])
		expect(Arr.map(selected, (lockfile) => [lockfile.file.path, lockfile.kind])).toEqual([
			["package-lock.json", "package-lock"],
			["tools/go.sum", "go-sum"],
			["crates/core/Cargo.lock", "cargo-lock"],
			["services/api/go.mod", "go-mod"],
		])
		expect(skipped).toEqual([])
	})

	it("caps the lockfiles a scan reads and counts the rest", () => {
		const many = Array.from({ length: MAX_LOCKFILES + 3 }, (_, i) => file(`pkg${i}/bun.lock`))
		const { selected, skipped, omitted } = selectLockfiles(many)
		expect(selected).toHaveLength(MAX_LOCKFILES)
		expect(skipped).toHaveLength(3)
		expect(omitted).toBe(0)
		// Every lockfile is either read or recorded as skipped, never dropped.
		expect(new Set(Arr.map([...selected, ...skipped], (lockfile) => lockfile.file.path)).size).toBe(
			many.length,
		)
	})

	it("records skipped lockfiles up to a cap and only counts the rest", () => {
		const total = MAX_LOCKFILES + MAX_SKIPPED_LOCKFILES + 7
		const many = Array.from({ length: total }, (_, i) => file(`pkg${i}/bun.lock`))
		const { selected, skipped, omitted } = selectLockfiles(many)
		expect(selected).toHaveLength(MAX_LOCKFILES)
		expect(skipped).toHaveLength(MAX_SKIPPED_LOCKFILES)
		expect(omitted).toBe(7)
	})
})

describe("manifestsFor", () => {
	const tree = [
		file("web/yarn.lock"),
		file("web/package.json"),
		file("web/packages/ui/package.json"),
		file("web/node_modules/react/package.json"),
		file("api/package.json"),
	]
	const lockfile = (path: string, kind: SelectedLockfile["kind"]): SelectedLockfile => ({
		file: file(path),
		kind,
	})

	it("hands a yarn lockfile the package.json files under its directory, relative to it", () => {
		expect(
			Arr.map(manifestsFor(lockfile("web/yarn.lock", "yarn-v1"), tree), (m) => m.relativePath),
		).toEqual(["package.json", "packages/ui/package.json"])
	})

	it("skips oversized manifests and stops at the total byte budget", () => {
		const sized = (path: string, size: number) => ({ ...file(path), size })
		const nearCap = MAX_MANIFEST_BYTES - 1
		const many = Arr.makeBy(8, (i) => sized(`web/packages/p${i}/package.json`, nearCap))
		const picked = manifestsFor(lockfile("web/yarn.lock", "yarn-v1"), [
			sized("web/package.json", 100),
			sized("web/packages/huge/package.json", MAX_MANIFEST_BYTES + 1),
			...many,
		])
		const paths = Arr.map(picked, (m) => m.relativePath)
		expect(paths[0]).toBe("package.json")
		expect(paths).not.toContain("packages/huge/package.json")
		expect(Arr.reduce(picked, 0, (total, m) => total + m.file.size)).toBeLessThanOrEqual(
			MAX_MANIFEST_TOTAL_BYTES,
		)
		expect(paths.length).toBe(1 + floor((MAX_MANIFEST_TOTAL_BYTES - 100) / nearCap))
	})

	it("reads no manifests for formats that record direct and dev dependencies themselves", () => {
		expect(manifestsFor(lockfile("web/package-lock.json", "package-lock"), tree)).toEqual([])
	})
})

describe("sameLockfiles", () => {
	const previous = [
		{
			path: "a/bun.lock",
			kind: "bun-lock",
			blobSha: "1",
			packageCount: 3,
			status: "parsed",
			message: null,
		},
	] as const
	it("matches only the same paths at the same blobs", () => {
		const selected = (sha: string, path = "a/bun.lock"): ReadonlyArray<SelectedLockfile> => [
			{ file: { path, sha, size: 1 }, kind: "bun-lock" },
		]
		expect(sameLockfiles(previous, selected("1"))).toBe(true)
		expect(sameLockfiles(previous, selected("2"))).toBe(false)
		expect(sameLockfiles(previous, selected("1", "b/bun.lock"))).toBe(false)
		expect(sameLockfiles(previous, [])).toBe(false)
	})
})
