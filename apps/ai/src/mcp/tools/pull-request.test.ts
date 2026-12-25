/**
 * The diff the reviewer reads. The line numbers it prints are the ones a finding cites and GitHub
 * anchors a comment on, so they have to be the new side's, hunk by hunk.
 */
import { assert, describe, it } from "vitest"
import { UNTRUSTED_TELEMETRY_NOTICE } from "../lib/tool-doc"
import {
	annotatePatch,
	classifyChangedFile,
	perRun,
	renderChangedFiles,
	renderFileDiffs,
	renderPullRequestContext,
} from "./pull-request"
import { Effect, Schema, Array as Arr, String as Str } from "effect"

import type { TenantContext } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { OrgId, UserId } from "@maple/primitives"

describe("annotatePatch", () => {
	it("numbers additions and context on the new side and leaves deletions unnumbered", () => {
		const patch = Arr.join(
			[
				"@@ -10,3 +10,4 @@ export const handler",
				" const a = 1",
				"-const b = 2",
				"+const b = 3",
				"+const c = 4",
				" return a",
			],
			"\n",
		)
		const { lines, truncated } = annotatePatch(patch)
		assert.isFalse(truncated)
		assert.deepEqual(lines, [
			"      @@ -10,3 +10,4 @@ export const handler",
			"   10   const a = 1",
			"      - const b = 2",
			"   11 + const b = 3",
			"   12 + const c = 4",
			"   13   return a",
		])
	})

	it("restarts numbering at every hunk header", () => {
		{
			const patch = Arr.join(
				["@@ -1,1 +1,1 @@", "+first", "@@ -40,1 +50,2 @@", "+second", " ctx"],
				"\n",
			)
			const { lines } = annotatePatch(patch)
			assert.include(lines, "    1 + first")
			assert.include(lines, "   50 + second")
			assert.include(lines, "   51   ctx")
		}
		{
			// handles a hunk header without a count
			const { lines } = annotatePatch("@@ -0,0 +1 @@\n+only")
			assert.include(lines, "    1 + only")
		}
		{
			// cuts a diff past the line bound and says so
			const patch = Arr.join(
				["@@ -1,0 +1,2000 @@", ...Array.from({ length: 2_000 }, (_, i) => `+line ${i}`)],
				"\n",
			)
			const { lines, truncated } = annotatePatch(patch)
			assert.isTrue(truncated)
			assert.isAtMost(lines.length, 1_500)
		}
	})
})

it("separates reviewable source from generated files, tooling and metadata", () => {
	const examples = {
		test: ["apps/api/src/routes/orders.test.ts", "packages/domain/src/__tests__/x.ts"],
		generated: [
			"apps/web/src/routeTree.gen.ts",
			"packages/query-engine/src/__sql_baseline__/catalog.sql",
			"apps/web/src/__snapshots__/chart.test.tsx.snap",
			"apps/api/worker-configuration.d.ts",
			"apps/api/drizzle/meta/0002_snapshot.json",
			"apps/api/drizzle/meta/_journal.json",
			"packages/db/drizzle/20261111_cost/snapshot.json",
			"apps/web/.open-next/worker.js",
			"public/embed/outer-60c368c1e1eddba7bd149e4b4f5408df.js",
		],
		lockfile: [
			"bun.lock",
			"packages/artifact-sdk/vendor.lock.json",
			"skills-lock.json",
			"charts/api/Chart.lock",
			"infra/.terraform.lock.hcl",
			"apps/api/pnpm-lock.yaml",
			"go.sum",
		],
		docs: ["docs/api-v2.md", "README.md"],
		source: [
			"src/lock.ts",
			"src/file-lock.ts",
			"packages/db/drizzle/20261111_cost/migration.sql",
			"apps/api/src/env.d.ts",
			"public/embed/outer.js",
			"ios/Localizable.xcstrings",
			"apps/ai/src/mcp/tools/pull-request.ts",
			"apps/ai/src/chat/prompts.ts",
			"apps/api/src/routes/orders.ts",
			"apps/ingest/src/main.rs",
		],
		tooling: [
			"apps/ai/scripts/pr-review-local.ts",
			"scripts/oxlint-plugins/maple.mjs",
			"apps/web/vite.config.ts",
			"tools/release.ts",
			"apps/landing/tools/build-og.ts",
		],
		infra: [".github/workflows/deploy.yml", "apps/api/alchemy.run.ts"],
		config: ["apps/api/package.json"],
	}
	for (const [kind, paths] of Object.entries(examples)) {
		for (const path of paths) assert.equal(classifyChangedFile(path), kind, path)
	}
})

describe("renderChangedFiles", () => {
	const file = (path: string) => ({
		path,
		previousPath: null,
		status: "modified" as const,
		additions: 3,
		deletions: 1,
		patch: "@@ -1 +1 @@\n+x",
	})

	it("counts the files that are actually reviewed, with no call budget to pace against", () => {
		const result = renderChangedFiles("octo/shop", 7, [
			file("src/orders.ts"),
			file("src/orders.test.ts"),
			file("docs/orders.md"),
			file("infra/alchemy.run.ts"),
		])
		const text = result.content[0]?.text ?? ""
		assert.include(text, UNTRUSTED_TELEMETRY_NOTICE)
		assert.include(text, "Files to review: 3.")
		assert.notInclude(text, "tool calls")
	})
})

describe("renderFileDiffs", () => {
	const file = (path: string, size = 10) => ({
		path,
		previousPath: null,
		status: "modified" as const,
		additions: size,
		deletions: 0,
		patch: Arr.join(
			["@@ -1,0 +1," + size + " @@", ...Array.from({ length: size }, (_, i) => `+line ${i}`)],
			"\n",
		),
	})

	it("returns several files in one answer", () => {
		const text =
			renderFileDiffs("octo/shop", 7, [file("a.ts"), file("b.ts")], ["a.ts", "b.ts"]).content[0]
				?.text ?? ""
		assert.include(text, UNTRUSTED_TELEMETRY_NOTICE)
		assert.include(text, "```telemetry\n")
		assert.include(text, "## a.ts")
		assert.include(text, "## b.ts")
		assert.notInclude(text, "Not included")
	})
})

describe("renderPullRequestContext", () => {
	it("lists failing checks first and clips long comments", () => {
		const result = renderPullRequestContext("octo/shop", 7, {
			commits: [{ sha: "abcdef1234567890", message: "feat: add orders\n\nbody" }],
			comments: [{ author: "octo", path: "src/a.ts", line: 3, body: Str.repeat(1_000)("x") }],
			checks: [
				{ name: "lint", status: "completed", conclusion: "success", title: null },
				{ name: "typecheck", status: "completed", conclusion: "failure", title: "2 errors" },
			],
		})
		const text = result.content[0]?.text ?? ""
		assert.include(text, UNTRUSTED_TELEMETRY_NOTICE)
		assert.include(text, "```telemetry\n")
		assert.include(text, "- abcdef1 feat: add orders")
		assert.include(text, "- @octo on src/a.ts:3: ")
		assert.notInclude(text, Str.repeat(500)("x"))
		assert.isBelow(text.indexOf("typecheck: failure · 2 errors"), text.indexOf("lint: success"))
	})

	it("says how many comments are left out", () => {
		const comment = { author: "octo", path: null, line: null, body: "nit" }
		const textOf = (count: number) =>
			renderPullRequestContext("octo/shop", 7, {
				commits: [],
				comments: Arr.replicate(comment, count),
				checks: [],
			}).content[0]?.text ?? ""
		assert.include(textOf(57), "Showing 40 of 57 comments.")
		assert.notInclude(textOf(40), "Showing 40")
	})
})

const tenantOfRun = (): TenantContext => ({
	orgId: Schema.decodeSync(OrgId)("org_test"),
	userId: Schema.decodeSync(UserId)("user_test"),
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
})

describe("perRun", () => {
	const counted = (reads: { count: number }, fail = false) =>
		Effect.suspend(() => {
			reads.count += 1
			return fail ? Effect.fail("upstream") : Effect.succeed(reads.count)
		})

	it("does not keep a failed read", async () => {
		const read = perRun<number, string>()
		const reads = { count: 0 }
		const run = tenantOfRun()
		const first = await Effect.runPromise(Effect.flip(read(run, "k", counted(reads, true))))
		const second = await Effect.runPromise(read(run, "k", counted(reads)))
		assert.equal(first, "upstream")
		assert.equal(second, 2)
	})
})
