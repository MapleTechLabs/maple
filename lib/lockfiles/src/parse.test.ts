import { Effect, Option, Tracer, Array as Arr, Record as Rec, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { isIgnoredLockfilePath, lockfileKindOf, parseLockfile, type ParsedLockfile } from "./index.ts"

const parse = (path: string, content: string, manifests?: Record<string, string>): Promise<ParsedLockfile> =>
	Effect.runPromise(
		parseLockfile({
			path,
			content,
			...(manifests === undefined ? undefined : { manifests: new Map(Rec.toEntries(manifests)) }),
		}),
	)

const failure = (path: string, content: string) =>
	Effect.runPromise(Effect.flip(parseLockfile({ path, content })))

const summary = (parsed: ParsedLockfile): ReadonlyArray<string> =>
	Arr.map(parsed.packages, (p) => `${p.name}@${p.version}:${p.relation}`)

describe("lockfileKindOf / isIgnoredLockfilePath", () => {
	it("identifies lockfile formats by path", () => {
		for (const [path, kind] of [
			["package-lock.json", "package-lock"],
			["apps/web/npm-shrinkwrap.json", "package-lock"],
			["pnpm-lock.yaml", "pnpm-lock"],
			["a/yarn.lock", "yarn-v1"],
			["bun.lock", "bun-lock"],
			["bun.lockb", "bun-lockb"],
			["svc/go.mod", "go-mod"],
			["go.sum", "go-sum"],
			["crates/x/Cargo.lock", "cargo-lock"],
			["package.json", undefined],
			["cargo.lock", undefined],
			["yarn.lock.bak", undefined],
		] as const) {
			expect(lockfileKindOf(path), path).toBe(kind)
		}
	})

	it("ignores vendored lockfiles", () => {
		for (const [path, ignored] of [
			["node_modules/x/package-lock.json", true],
			["a/vendor/go.mod", true],
			["pkg/testdata/go.sum", true],
			["test/fixtures/yarn.lock", true],
			["src/__fixtures__/bun.lock", true],
			[".git/x/Cargo.lock", true],
			["apps/web/package-lock.json", false],
			["vendored/go.mod", false],
		] as const) {
			expect(isIgnoredLockfilePath(path), path).toBe(ignored)
		}
	})
})

describe("unsupported and malformed input", () => {
	it("rejects bun.lockb with the text-lockfile instruction", async () => {
		const error = await failure("bun.lockb", "\u0000binary")
		expect(error._tag).toBe("@maple/lockfiles/LockfileUnsupportedError")
		expect(error.message).toContain("bun install --save-text-lockfile")
	})

	it("rejects files that are not lockfiles", async () => {
		expect((await failure("requirements.txt", "flask==1.0"))._tag).toBe(
			"@maple/lockfiles/LockfileUnsupportedError",
		)
	})

	it("reports invalid files as parse failures", async () => {
		for (const [path, content] of [
			["package-lock.json", "{ not json"],
			["package-lock.json", '{"packages": {"node_modules/a": {"version": 1}}}'],
			["pnpm-lock.yaml", "packages: [unclosed"],
			["pnpm-lock.yaml", "just: a map"],
			["yarn.lock", '__metadata:\n  version: 8\n"a@npm:1": [\n'],
			["yarn.lock", 'lodash@^4:\n  resolved "x"\n'],
			["bun.lock", '{"lockfileVersion": 1, "packages": {'],
			["go.mod", "module x\nrequire (\n\tgithub.com/a/b\n)\n"],
			["go.mod", "this is not go.mod\n"],
			["go.mod", "module x\nrequire (\n"],
			["go.sum", "github.com/a/b v1.0.0\n"],
			["Cargo.lock", '[[package]]\nname = "a"\nversion = '],
			["Cargo.lock", '[[package]]\nversion = "1.0.0"\n'],
		] as const) {
			const error = await failure(path, content)
			expect(error._tag, path).toBe("@maple/lockfiles/LockfileParseError")
			expect(error.path, path).toBe(path)
		}
	})

	it("names the yarn.lock entry the parser could not read, without echoing its range", async () => {
		const missingVersion = await failure(
			"yarn.lock",
			'lodash@https://user:secret@host/lodash.tgz:\n  resolved "x"\n',
		)
		const notAnEntry = await failure("yarn.lock", 'a@^1:\n  version "1.0.0"\n<<<<<<< HEAD\n')
		expect([missingVersion.message, notAnEntry.message]).toEqual([
			"yarn.lock entry for lodash at line 1 has no version line",
			"yarn.lock line 3 is neither an entry nor a field: <<<<<<< HEAD",
		])
	})
})

describe("npm lockfile details", () => {
	it("package-lock v3: scoped and nested names, link entries skipped, aliases use the real name", async () => {
		const lock = {
			lockfileVersion: 3,
			packages: {
				"": { dependencies: { "@types/node": "^20", alias: "npm:left-pad@1.3.0" } },
				"node_modules/@types/node": { version: "20.1.0" },
				"node_modules/@types/node/node_modules/undici-types": { version: "5.26.5" },
				"node_modules/alias": { name: "left-pad", version: "1.3.0" },
				"node_modules/local": { resolved: "packages/local", link: true },
			},
		}
		expect(summary(await parse("package-lock.json", JSON.stringify(lock)))).toEqual([
			"@types/node@20.1.0:direct",
			"left-pad@1.3.0:direct",
			"undici-types@5.26.5:transitive",
		])
	})

	it("pnpm: v5 and v6 keys with peer suffixes and scopes", async () => {
		const v5 = Arr.join(
			[
				"lockfileVersion: 5.4",
				"dependencies:",
				"  '@emotion/react': 11.0.0_react@18.2.0",
				"packages:",
				"  /@emotion/react/11.0.0_react@18.2.0:",
				"    dev: false",
				"  /string_decoder/1.1.1:",
				"    dev: true",
				"  /react/18.2.0: {}",
			],
			"\n",
		)
		expect(summary(await parse("pnpm-lock.yaml", v5))).toEqual([
			"@emotion/react@11.0.0:direct",
			"react@18.2.0:transitive",
			"string_decoder@1.1.1:dev",
		])
		const v6 = Arr.join(
			[
				"lockfileVersion: '6.0'",
				"devDependencies:",
				"  '@testing-library/react':",
				"    specifier: ^14",
				"    version: 14.0.0(react-dom@18.2.0)(react@18.2.0)",
				"packages:",
				"  /@testing-library/react@14.0.0(react-dom@18.2.0)(react@18.2.0):",
				"    dev: true",
			],
			"\n",
		)
		expect(summary(await parse("pnpm-lock.yaml", v6))).toEqual(["@testing-library/react@14.0.0:dev"])
	})

	it("pnpm v9: snapshots peer suffixes collapse onto the package", async () => {
		const v9 = Arr.join(
			[
				"lockfileVersion: '9.0'",
				"importers:",
				"  .:",
				"    dependencies:",
				"      '@tanstack/react-query':",
				"        specifier: ^5",
				"        version: 5.0.0(react@18.2.0)",
				"      local:",
				"        specifier: link:../local",
				"        version: link:../local",
				"packages:",
				"  '@tanstack/react-query@5.0.0':",
				"    resolution: {integrity: sha512-x}",
				"  react@18.2.0:",
				"    resolution: {integrity: sha512-y}",
				"snapshots:",
				"  '@tanstack/react-query@5.0.0(react@18.2.0)':",
				"    dependencies:",
				"      react: 18.2.0",
				"  react@18.2.0: {}",
			],
			"\n",
		)
		expect(summary(await parse("pnpm-lock.yaml", v9))).toEqual([
			"@tanstack/react-query@5.0.0:direct",
			"react@18.2.0:transitive",
		])
	})

	it("yarn v1: scoped multi-specifier headers, aliases and git entries", async () => {
		const lock = Arr.join(
			[
				"# yarn lockfile v1",
				"",
				'"@babel/code-frame@^7.0.0", "@babel/code-frame@^7.10.4":',
				'  version "7.12.13"',
				'  resolved "https://registry.yarnpkg.com/@babel/code-frame/-/code-frame-7.12.13.tgz"',
				"",
				'"pad@npm:left-pad@1.3.0":',
				'  version "1.3.0"',
				"",
				'"mylib@github:me/mylib#abc":',
				'  version "0.1.0"',
			],
			"\n",
		)
		const parsed = await parse("yarn.lock", lock, {
			"package.json": JSON.stringify({
				devDependencies: { "@babel/code-frame": "^7.10.4" },
				dependencies: { pad: "npm:left-pad@1.3.0" },
			}),
		})
		expect(summary(parsed)).toEqual(["@babel/code-frame@7.12.13:dev", "left-pad@1.3.0:direct"])
		expect(parsed.warnings).toEqual(["skipped 1 non-registry packages (git, tarball or local)"])
	})

	it("yarn v1 rewritten by npm: quoted field names", async () => {
		const lock = Arr.join(
			[
				"# yarn lockfile v1",
				"",
				'"@babel/code-frame@^7.0.0", "@babel/code-frame@^7.8.3":',
				'  "integrity" "sha512-a9gx=="',
				'  "resolved" "https://registry.npmjs.org/@babel/code-frame/-/code-frame-7.8.3.tgz"',
				'  "version" "7.8.3"',
				"  dependencies:",
				'    "@babel/highlight" "^7.8.3"',
			],
			"\n",
		)
		expect(summary(await parse("yarn.lock", lock))).toEqual(["@babel/code-frame@7.8.3:unknown"])
	})

	it("yarn berry: an entry left twice by a merge is read, not rejected", async () => {
		const entry = ['"ms@npm:^2.1.3":', "  version: 2.1.3", '  resolution: "ms@npm:2.1.3"']
		const lock = Arr.join(["__metadata:", "  version: 8", ...entry, ...entry], "\n")
		expect(summary(await parse("yarn.lock", lock))).toEqual(["ms@2.1.3:unknown"])
	})

	it("yarn berry: patch entries resolve to the underlying npm version, workspaces are skipped", async () => {
		const lock = Arr.join(
			[
				"__metadata:",
				"  version: 8",
				'"resolve@npm:^1.20.0":',
				"  version: 1.22.8",
				'  resolution: "resolve@npm:1.22.8"',
				'"resolve@patch:resolve@npm%3A^1.20.0#optional!builtin<compat/resolve>":',
				"  version: 1.22.8",
				'  resolution: "resolve@patch:resolve@npm%3A1.22.8#optional!builtin<compat/resolve>::version=1.22.8&hash=c3c19d"',
				'"@scope/pkg@npm:2.0.0":',
				"  version: 2.0.0",
				'  resolution: "@scope/pkg@npm:2.0.0"',
				'"app@workspace:.":',
				"  version: 0.0.0-use.local",
				'  resolution: "app@workspace:."',
			],
			"\n",
		)
		const parsed = await parse("yarn.lock", lock, {
			"package.json": JSON.stringify({ name: "app", dependencies: { resolve: "^1.20.0" } }),
		})
		expect(parsed.kind).toBe("yarn-berry")
		expect(summary(parsed)).toEqual(["@scope/pkg@2.0.0:transitive", "resolve@1.22.8:direct"])
		expect(parsed.warnings).toEqual([])
	})

	it("bun.lock: JSONC trailing commas outside strings, comma-bracket text inside strings kept", async () => {
		const lock = `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "app", "dependencies": { "@scope/a": "^1", }, }, },
  "packages": {
    "@scope/a": ["@scope/a@1.0.0", "", { "dependencies": { "b": "2" } }, "sha512-,]"],
    "@scope/a/b": ["b@2.0.0", "", {}, "sha512-y"],
    "c": ["c@github:me/c#abc", {}],
  },
}`
		const parsed = await parse("bun.lock", lock)
		expect(summary(parsed)).toEqual(["@scope/a@1.0.0:direct", "b@2.0.0:transitive"])
		expect(parsed.warnings).toEqual(["skipped 1 non-registry packages (git, tarball or local)"])
	})

	it("bun.lock: a byte order mark and comments, which Bun reads, parse; comment text inside strings is kept", async () => {
		const lock = `\uFEFF{
  // written by hand
  "lockfileVersion": 1, /* the text format */
  "workspaces": { "": { "name": "app", "dependencies": { "a": "^1" } } },
  "packages": {
    "a": ["a@1.0.0", "", {}, "sha512-//x/*y*/"], // trailing
  },
}`
		const parsed = await parse("bun.lock", lock)
		expect(summary(parsed)).toEqual(["a@1.0.0:direct"])
	})

	it("package-lock.json with a byte order mark parses", async () => {
		const lock = {
			lockfileVersion: 3,
			packages: { "": { dependencies: { a: "^1" } }, "node_modules/a": { version: "1.0.0" } },
		}
		expect(summary(await parse("package-lock.json", `\uFEFF${JSON.stringify(lock)}`))).toEqual([
			"a@1.0.0:direct",
		])
	})

	it("deduplicates by name and version, keeping the strongest relation", async () => {
		const lock = {
			lockfileVersion: 3,
			packages: {
				"": { dependencies: { ms: "2.1.3" } },
				"packages/a": { devDependencies: { ms: "2.1.3" } },
				"node_modules/ms": { version: "2.1.3" },
				"node_modules/debug/node_modules/ms": { version: "2.1.3", dev: true },
				"node_modules/x/node_modules/ms": { version: "2.0.0", dev: true },
			},
		}
		expect(summary(await parse("package-lock.json", JSON.stringify(lock)))).toEqual([
			"ms@2.0.0:dev",
			"ms@2.1.3:direct",
		])
	})
})

describe("pnpm 11 multi-document lockfiles", () => {
	it("reads every document, the package manager's env document and the project's", async () => {
		const lock = Arr.join(
			[
				"---",
				"lockfileVersion: '9.0'",
				"importers:",
				"  .:",
				"    packageManagerDependencies:",
				"      pnpm:",
				"        specifier: 11.0.0",
				"        version: 11.0.0",
				"packages:",
				"  pnpm@11.0.0:",
				"    resolution: {integrity: sha512-x}",
				"---",
				"lockfileVersion: '9.0'",
				"importers:",
				"  .:",
				"    dependencies:",
				"      lodash:",
				"        specifier: 4.17.15",
				"        version: 4.17.15",
				"packages:",
				"  lodash@4.17.15:",
				"    resolution: {integrity: sha512-y}",
				"",
			],
			"\n",
		)
		expect(summary(await parse("pnpm-lock.yaml", lock))).toEqual(
			expect.arrayContaining(["lodash@4.17.15:direct", "pnpm@11.0.0:transitive"]),
		)
	})

	it("reads snapshot keys past 1024 chars and a snapshot a merge left twice", async () => {
		const longKey = `zep@1.0.7${Str.repeat(120)("(peer@1.0.0)")}`
		const lock = Arr.join(
			[
				"lockfileVersion: '9.0'",
				"snapshots:",
				`  ${longKey}:`,
				"    dependencies: {}",
				"  vitest@5.0.3(@types/node@24.13.2):",
				"    dev: true",
				"  vitest@5.0.3(@types/node@24.13.2):",
				"    dev: true",
				"",
			],
			"\n",
		)
		expect(summary(await parse("pnpm-lock.yaml", lock))).toEqual([
			"vitest@5.0.3:dev",
			"zep@1.0.7:transitive",
		])
	})
})

describe("parse spans", () => {
	const recordSpans = (effect: Effect.Effect<unknown, unknown>) => {
		const spans: Array<Tracer.NativeSpan> = []
		const tracer = Tracer.make({
			span(options) {
				const span = new Tracer.NativeSpan(options)
				spans.push(span)
				return span
			},
		})
		return Effect.runPromise(
			effect.pipe(Effect.exit, Effect.provideService(Tracer.Tracer, tracer), Effect.as(spans)),
		)
	}

	it("ends Ok on an unreadable lockfile, naming the reason, and still fails the parse", async () => {
		const spans = await recordSpans(
			parseLockfile({ path: "bun.lock", content: '{"lockfileVersion": 1,' }),
		)
		const statuses = Arr.map(spans, (span) => [span.name, span.status._tag])
		expect(statuses).toEqual(
			expect.arrayContaining([
				["lockfiles.parseLockfile", "Ended"],
				["lockfiles.parseBunLock", "Ended"],
			]),
		)
		expect(Arr.map(spans, (span) => span.status._tag === "Ended" && span.status.exit._tag)).not.toContain(
			"Failure",
		)
		const bunSpan = Arr.findFirst(spans, (span) => span.name === "lockfiles.parseBunLock")
		expect(Option.map(bunSpan, (span) => span.attributes.get("lockfiles.unreadable"))).toEqual(
			Option.some("@maple/lockfiles/LockfileParseError"),
		)
		expect((await failure("bun.lock", '{"lockfileVersion": 1,'))._tag).toBe(
			"@maple/lockfiles/LockfileParseError",
		)
	})
})

describe("Cargo registries", () => {
	it("keeps crates.io crates from either index and skips alternate registries", async () => {
		const lock = Arr.join(
			[
				"version = 4",
				"[[package]]",
				'name = "app"',
				'version = "0.1.0"',
				"[[package]]",
				'name = "serde"',
				'version = "1.0.0"',
				'source = "sparse+https://index.crates.io/"',
				"[[package]]",
				'name = "time"',
				'version = "0.1.43"',
				'source = "registry+https://github.com/rust-lang/crates.io-index"',
				"[[package]]",
				'name = "internal"',
				'version = "2.0.0"',
				'source = "sparse+https://crates.example.com/index/"',
				"",
			],
			"\n",
		)
		const parsed = await parse("Cargo.lock", lock)
		expect(Arr.map(parsed.packages, (p) => p.name).sort()).toEqual(["serde", "time"])
		expect(parsed.warnings).toEqual(["skipped 1 git, path or alternate-registry packages"])
	})
})

describe("yarn berry aliases", () => {
	it("reports an npm: alias under the real package name", async () => {
		const lock = Arr.join(
			[
				"__metadata:",
				"  version: 8",
				"",
				'"string-width-cjs@npm:string-width@^4.2.0":',
				"  version: 4.2.3",
				'  resolution: "string-width-cjs@npm:string-width@4.2.3"',
				"",
				'"@scoped/alias@npm:@babel/core@^7.0.0":',
				"  version: 7.0.0",
				'  resolution: "@scoped/alias@npm:@babel/core@7.0.0"',
				"",
			],
			"\n",
		)
		expect(summary(await parse("yarn.lock", lock))).toEqual(
			expect.arrayContaining(["string-width@4.2.3:unknown", "@babel/core@7.0.0:unknown"]),
		)
	})
})

describe("package-lock v1 aliases", () => {
	it("reports an npm: alias under the real package name and version", async () => {
		const lock = {
			lockfileVersion: 1,
			dependencies: {
				"lodash-old": { version: "npm:lodash@4.17.15" },
				"@scope/alias": { version: "npm:@babel/core@7.0.0", dev: true },
			},
		}
		const manifest = JSON.stringify({ dependencies: { "lodash-old": "npm:lodash@4.17.15" } })
		expect(
			summary(await parse("package-lock.json", JSON.stringify(lock), { "package.json": manifest })),
		).toEqual(expect.arrayContaining(["lodash@4.17.15:direct", "@babel/core@7.0.0:dev"]))
	})
})

describe("go.mod replace precedence", () => {
	it("lets a version-specific replace win over a wildcard written before it", async () => {
		const mod = Arr.join(
			[
				"module example.com/app",
				"go 1.22",
				"require example.com/x v1.0.0",
				"replace example.com/x => example.com/y v2.0.0",
				"replace example.com/x v1.0.0 => example.com/z v3.0.0",
			],
			"\n",
		)
		expect(summary(await parse("go.mod", mod))).toEqual(["example.com/z@v3.0.0:direct"])
	})
})

describe("Go and Cargo details", () => {
	it("go.mod: single-line requires, local replacements dropped, versioned replacements scoped", async () => {
		const mod = Arr.join(
			[
				"module example.com/app",
				"",
				"go 1.22",
				"toolchain go1.22.1",
				"",
				"require github.com/a/b v1.2.3",
				"require (",
				'\t"github.com/c/d" v0.0.0-20191109021931-daa7c04131f5 // indirect',
				"\tgithub.com/e/f v2.0.0+incompatible",
				"\tgithub.com/local/x v1.0.0",
				"\tgithub.com/g/h v1.1.0 // indirect; pinned",
				")",
				"exclude github.com/a/b v1.2.2",
				"replace github.com/local/x => ../x",
				"replace (",
				"\tgithub.com/g/h v1.0.0 => github.com/g/h v1.0.1",
				"\tgithub.com/e/f => github.com/fork/f v2.1.0+incompatible",
				")",
				"retract v0.1.0",
			],
			"\n",
		)
		const parsed = await parse("go.mod", mod)
		expect(summary(parsed)).toEqual([
			"github.com/a/b@v1.2.3:direct",
			"github.com/c/d@v0.0.0-20191109021931-daa7c04131f5:transitive",
			"github.com/fork/f@v2.1.0+incompatible:direct",
			"github.com/g/h@v1.1.0:transitive",
		])
		expect(parsed.warnings).toEqual(["github.com/local/x is replaced by a local directory"])
		expect(Arr.every(parsed.packages, (p) => p.ecosystem === "Go")).toBe(true)
	})

	it("go.sum: keeps module zip lines only", async () => {
		const sum = Arr.join(
			[
				"github.com/a/b v1.2.3 h1:abc=",
				"github.com/a/b v1.2.3/go.mod h1:def=",
				"github.com/c/d v0.1.0/go.mod h1:ghi=",
			],
			"\n",
		)
		expect(summary(await parse("go.sum", sum))).toEqual(["github.com/a/b@v1.2.3:unknown"])
	})

	it("Cargo.lock: v1 style versioned member deps, git and path packages skipped", async () => {
		const lock = Arr.join(
			[
				"[[package]]",
				'name = "app"',
				'version = "0.1.0"',
				'dependencies = ["serde 1.0.100 (registry+https://github.com/rust-lang/crates.io-index)", "mine", "local"]',
				"",
				"[[package]]",
				'name = "serde"',
				'version = "1.0.100"',
				'source = "registry+https://github.com/rust-lang/crates.io-index"',
				"",
				"[[package]]",
				'name = "serde"',
				'version = "0.9.0"',
				'source = "sparse+https://index.crates.io/"',
				"",
				"[[package]]",
				'name = "mine"',
				'version = "0.2.0"',
				'source = "git+https://github.com/me/mine#abc"',
				"",
				"[[package]]",
				'name = "local"',
				'version = "0.1.0"',
			],
			"\n",
		)
		const parsed = await parse("Cargo.lock", lock)
		expect(summary(parsed)).toEqual(["serde@0.9.0:transitive", "serde@1.0.100:direct"])
		expect(parsed.warnings).toEqual(["skipped 1 git, path or alternate-registry packages"])
	})
})
