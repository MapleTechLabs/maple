import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { consistencyRules } from "./consistency-rules.mjs"
import { designRules } from "./design-rules.mjs"
import { systomicRules } from "./systomic-rules.mjs"
import { uiKitRules } from "./ui-kit-rules.mjs"

// The kit and design rules have no escape hatch: a view that breaks one gets a kit piece, not a
// disable comment. Files that predate a rule live in ui-kit-baseline.json instead.
const ROOT = resolve(import.meta.dir, "../..")
const RULES = [uiKitRules, designRules, systomicRules, consistencyRules]
	.flatMap(Object.keys)
	.map((rule) => `maple/${rule}`)

const NAMES_A_RULE = new RegExp(`oxlint-disable[a-z-]*.*(${RULES.join("|")})([^a-z-]|$)`)
// A directive with no rule names silences every rule, kit rules included.
const NAMES_NO_RULE = /^[^:]+\.tsx?:\d+:.*oxlint-disable(-next-line|-line)?\s*(\*\/.*|--.*)?$/

test("no oxlint-disable comment names a kit or design rule, or no rule at all", () => {
	// A fixed-string grep is fast; the rule-name alternation runs on its few hits.
	const grep = spawnSync("git", ["grep", "-nF", "oxlint-disable", "--", "apps", "packages"], {
		cwd: ROOT,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	})
	const hits = grep.stdout.split("\n").filter((line) => NAMES_A_RULE.test(line) || NAMES_NO_RULE.test(line))
	expect(hits).toEqual([])
})
