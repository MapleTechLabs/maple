import { expect, test } from "bun:test"
import { join } from "node:path"
import { isTypechecked, isWholeRepo, programsOf, workspaceOf } from "./lib/check-changed.ts"

const root = join(import.meta.dir, "..")

test("a file is typechecked by the nearest workspace that has a typecheck script", () => {
	expect(workspaceOf(root, "apps/web/src/pages/alerts/hub/def.ts")).toBe("apps/web")
	expect(workspaceOf(root, "packages/domain/src/http/alerts.ts")).toBe("packages/domain")
	expect(workspaceOf(root, "scripts/ci/plan-tests.ts")).toBeNull()
	expect(workspaceOf(root, "alchemy.run.ts")).toBeNull()
	// Its typecheck is `cargo check`.
	expect(workspaceOf(root, "apps/ingest/alchemy.run.ts")).toBeNull()
})

test("root scripts and alchemy entrypoints get the root programs CI runs", () => {
	for (const path of ["scripts/ci/plan-tests.ts", "scripts/tsconfig.json"])
		expect(programsOf([path])).toEqual(["scripts/tsconfig.json"])
	for (const path of ["alchemy.run.ts", "apps/api/alchemy.run.ts", "test/alchemy/harness.ts"])
		expect(programsOf([path])).toEqual(["tsconfig.alchemy.json"])
	expect(programsOf(["tsconfig.alchemy.json"])).toEqual(["scripts/tsconfig.json", "tsconfig.alchemy.json"])
	expect(programsOf(["apps/web/src/main.ts", "scripts/README.md"])).toEqual([])
})

test("a workspace's configs are typechecked like its sources", () => {
	for (const path of ["apps/web/src/main.ts", "apps/web/tsconfig.json", "packages/ui/package.json"])
		expect(isTypechecked(path)).toBe(true)
	for (const path of ["apps/web/README.md", "apps/web/public/manifest.json", "apps/ingest/src/main.rs"])
		expect(isTypechecked(path)).toBe(false)
})

test("only the root manifests ask for the whole typecheck", () => {
	for (const path of ["package.json", "bun.lock", "turbo.json"]) expect(isWholeRepo(path)).toBe(true)
	expect(isWholeRepo("apps/web/package.json")).toBe(false)
})
