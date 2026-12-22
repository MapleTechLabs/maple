import { expect, test } from "bun:test"
import { join } from "node:path"
import { programsOf, workspaceOf } from "./lib/check-changed.ts"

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
	expect(programsOf(["scripts/ci/plan-tests.ts"])).toEqual(["scripts/tsconfig.json"])
	for (const path of ["alchemy.run.ts", "apps/api/alchemy.run.ts", "test/alchemy/harness.ts"])
		expect(programsOf([path])).toEqual(["tsconfig.alchemy.json"])
	expect(programsOf(["apps/web/src/main.ts", "scripts/README.md"])).toEqual([])
})
