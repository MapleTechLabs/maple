import * as Gen from "@maple/oracle/gen"
import semver from "semver"
import { describe, expect, it } from "vitest"
import { compareCargoVersions, compareGoVersions, compareNpmVersions, compareVersions } from "./index.ts"
import { Number as Num, Array as Arr, String as Str } from "effect"

const numeric = Gen.map(Gen.oneOf(Gen.int(0, 3), Gen.int(0, 2 ** 40)), String)
const alnumId = Gen.filter(Gen.matching(/^[0-9a-zA-Z-]{1,6}$/), (s) => !/^\d+$/.test(s))
const preId = Gen.oneOf(numeric, alnumId, Gen.pick(["alpha", "beta", "rc", "0", "1"]))
const build = Gen.array(Gen.matching(/^[0-9a-zA-Z-]{1,4}$/), { minLength: 1, maxLength: 2 })

/** Valid SemVer 2.0 strings, small parts weighted so equal cores and prerelease ties are common. */
const semverString = Gen.map(
	Gen.all({
		core: Gen.all([numeric, numeric, numeric]),
		pre: Gen.optional(Gen.array(preId, { minLength: 1, maxLength: 3 })),
		build: Gen.optional(build),
	}),
	({ core, pre, build }) =>
		`${Arr.join(core, ".")}${pre === undefined ? "" : `-${Arr.join(pre, ".")}`}${build === undefined ? "" : `+${Arr.join(build, ".")}`}`,
)

describe("compareNpmVersions", () => {
	it("agrees in sign with node-semver", () => {
		Gen.assert(
			Gen.all([semverString, semverString]),
			([a, b]) => {
				expect(compareNpmVersions(a, b)).toBe(Num.sign(semver.compare(a, b)))
			},
			{ runs: 5000 },
		)
	})

	it("is antisymmetric and ignores build metadata", () => {
		Gen.assert(Gen.all([semverString, semverString]), ([a, b]) => {
			expect(compareNpmVersions(a, b)).toBe(0 - compareNpmVersions(b, a))
			expect(compareNpmVersions(`${Str.split("+")(a)[0]}+zzz`, a)).toBe(0)
		})
	})

	it("orders npm releases and prereleases", () => {
		for (const [a, b, expected] of [
			["v1.2.3", "1.2.3", 0],
			["=1.2.3", "1.2.3", 0],
			["1.0.0-alpha", "1.0.0-alpha.1", -1],
			["1.0.0-alpha.beta", "1.0.0-beta", -1],
			["1.0.0-beta.11", "1.0.0-rc.1", -1],
			["1.0.0-beta.2", "1.0.0-beta.11", -1],
			["1.0.0-rc.1", "1.0.0", -1],
			["10.0.0", "9.99.99", 1],
			["not-a-version", "0.0.0", -1],
		] as const) {
			expect(compareNpmVersions(a, b), a + " vs " + b).toBe(expected)
			expect(compareVersions("npm", a, b), a + " vs " + b).toBe(expected)
		}
	})
})

describe("compareCargoVersions", () => {
	it("orders Cargo releases and prereleases", () => {
		for (const [a, b, expected] of [
			["0.3.16", "0.3.17", -1],
			["1.0.0-alpha.1", "1.0.0-alpha", 1],
			["1.0.0+build.5", "1.0.0", 0],
			["0.1.43", "0.1.5", 1],
			["1.0.0-0.3.7", "1.0.0-x.7.z.92", -1],
		] as const) {
			expect(compareCargoVersions(a, b), a + " vs " + b).toBe(expected)
			expect(compareVersions("crates.io", a, b), a + " vs " + b).toBe(expected)
		}
	})
})

/** golang.org/x/mod/semver semver_test.go: ascending order, "" marks invalid, equal canonical forms tie. */
const GO_TESTS: ReadonlyArray<readonly [string, string]> = [
	["bad", ""],
	["v1-alpha.beta.gamma", ""],
	["v1-pre", ""],
	["v1+meta", ""],
	["v1-pre+meta", ""],
	["v1.2-pre", ""],
	["v1.2-pre+meta", ""],
	["v1.0.0-alpha", "v1.0.0-alpha"],
	["v1.0.0-alpha.1", "v1.0.0-alpha.1"],
	["v1.0.0-alpha.beta", "v1.0.0-alpha.beta"],
	["v1.0.0-beta", "v1.0.0-beta"],
	["v1.0.0-beta.2", "v1.0.0-beta.2"],
	["v1.0.0-beta.11", "v1.0.0-beta.11"],
	["v1.0.0-rc.1", "v1.0.0-rc.1"],
	["v1", "v1.0.0"],
	["v1.0", "v1.0.0"],
	["v1.0.0", "v1.0.0"],
	["v1.2", "v1.2.0"],
	["v1.2.0", "v1.2.0"],
	["v1.2.3-456", "v1.2.3-456"],
	["v1.2.3-456.789", "v1.2.3-456.789"],
	["v1.2.3-456-789", "v1.2.3-456-789"],
	["v1.2.3-456a", "v1.2.3-456a"],
	["v1.2.3-pre", "v1.2.3-pre"],
	["v1.2.3-pre+meta", "v1.2.3-pre"],
	["v1.2.3-pre.1", "v1.2.3-pre.1"],
	["v1.2.3-zzz", "v1.2.3-zzz"],
	["v1.2.3", "v1.2.3"],
	["v1.2.3+meta", "v1.2.3"],
	["v1.2.3+meta-pre", "v1.2.3"],
	["v1.2.3+meta-pre.sha.256a", "v1.2.3"],
]

describe("compareGoVersions", () => {
	it("orders Go's own semver test table", () => {
		Arr.forEach(GO_TESTS, ([a, canonA], i) =>
			Arr.forEach(GO_TESTS, ([b, canonB], j) => {
				const expected = canonA === canonB ? 0 : i < j ? -1 : 1
				expect({ a, b, cmp: compareGoVersions(a, b) }).toEqual({ a, b, cmp: expected })
			}),
		)
	})

	it("orders Go versions", () => {
		for (const [a, b, expected] of [
			["v0.0.0-20191109021931-daa7c04131f5", "v0.0.1", -1],
			["v0.0.0-20191109021931-daa7c04131f5", "v0.0.0-20200101000000-aaaaaaaaaaaa", -1],
			["v1.2.3", "v1.2.4-0.20191109021931-daa7c04131f5", -1],
			["v1.2.4-0.20191109021931-daa7c04131f5", "v1.2.4", -1],
			["v1.2.4-pre", "v1.2.4-pre.0.20191109021931-daa7c04131f5", -1],
			["v1.2.4-pre.0.20191109021931-daa7c04131f5", "v1.2.4-pre.1", -1],
			["v2.0.0+incompatible", "v2.0.0", 0],
			["v2.0.1+incompatible", "v2.0.0", 1],
			["1.2.3", "v1.2.3", 0],
			["v1.02.3", "v0.0.1", -1],
			["v1.2.3-01", "v0.0.1", -1],
		] as const) {
			expect(compareGoVersions(a, b), a + " vs " + b).toBe(expected)
			expect(compareVersions("Go", a, b), a + " vs " + b).toBe(expected)
		}
	})
})
