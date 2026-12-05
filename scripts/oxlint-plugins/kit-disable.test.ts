import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { designRules } from "./design-rules.mjs"
import { uiKitRules } from "./ui-kit-rules.mjs"

// The kit and design rules have no escape hatch: a view that breaks one gets a kit piece, not a
// disable comment. Files that predate a rule live in ui-kit-baseline.json instead.
const ROOT = resolve(import.meta.dir, "../..")
const RULES = [...Object.keys(uiKitRules), ...Object.keys(designRules)].map((rule) => `maple/${rule}`)

test("no oxlint-disable comment names a kit or design rule", () => {
	const grep = spawnSync(
		"git",
		["grep", "-nE", `oxlint-disable[a-z-]*.*(${RULES.join("|")})([^a-z-]|$)`, "--", "apps", "packages"],
		{ cwd: ROOT, encoding: "utf8" },
	)
	const hits = grep.stdout.split("\n").filter((line) => line.length > 0)
	expect(hits).toEqual([])
})
