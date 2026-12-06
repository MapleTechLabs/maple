import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"

// An oracle and its model are the review for the code they own: a silenced lint there hides a weakened check.
test("no oracle or oracle model file disables a lint rule", () => {
	const grep = spawnSync(
		"git",
		["grep", "-nF", "oxlint-disable", "--", "*.oracle*.ts", "*oracle-model*.ts", "*effect-oracle*.ts"],
		{
			cwd: resolve(import.meta.dir, ".."),
			encoding: "utf8",
		},
	)
	expect(grep.stdout.split("\n").filter(Boolean)).toEqual([])
	// git grep exits 1 for "no match"; anything else (a git error) must not read as a pass.
	expect(grep.status).toBe(1)
})
