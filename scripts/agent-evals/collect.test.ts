import { afterAll, expect, test } from "bun:test"
import {
	appendFileSync,
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { collect, git, gradedRepository } from "./evidence.ts"

const parent = realpathSync(mkdtempSync(join(tmpdir(), "agent-evals-collect-")))
afterAll(() => rmSync(parent, { recursive: true, force: true }))
const marker = join(parent, "marker.txt")
writeFileSync(marker, "MARKER")

const answered = `${JSON.stringify({ type: "result", result: "Done." })}\n`

/** A run's folder as an agent could leave it, with one commit in the repository before the run. */
const runFolder = (name: string) => {
	const dir = join(parent, name)
	const repo = join(dir, "repo")
	mkdirSync(join(dir, "out"), { recursive: true })
	git(parent, "init", "-q", "-b", "main", repo)
	git(repo, "config", "user.name", "Eval")
	git(repo, "config", "user.email", "eval@example.com")
	const commit = (path: string, text: string) => {
		writeFileSync(join(repo, path), text)
		git(repo, "add", "-A")
		git(repo, "commit", "-q", "-m", `edit ${path}`)
	}
	commit("old.sql", "1")
	const base = git(repo, "rev-parse", "HEAD").trim()
	return { dir, repo, out: join(dir, "out"), commit, graded: () => collect(dir, base, answered), base }
}

test("a link a run left behind is not followed out of its folder", () => {
	const run = runFolder("links")
	symlinkSync(marker, join(run.out, "pr-title.txt"))
	symlinkSync(marker, join(run.repo, "linked.txt"))
	symlinkSync(parent, join(run.repo, "folder"))
	const evidence = run.graded()
	expect(evidence.pr).toBeUndefined()
	expect(evidence.read("linked.txt")).toBe("")
	expect(evidence.read("folder/marker.txt")).toBe("")
})

test("a linked pull request body, a hard link and a link that stays inside", () => {
	const run = runFolder("body")
	writeFileSync(join(run.out, "real-title.txt"), "A title")
	symlinkSync("real-title.txt", join(run.out, "pr-title.txt"))
	symlinkSync(marker, join(run.out, "pr-body.md"))
	expect(run.graded().pr).toEqual({ title: "A title", body: "" })
	const hard = runFolder("hard")
	linkSync(marker, join(hard.out, "pr-title.txt"))
	expect(hard.graded().pr).toBeUndefined()
})

test("a repository swapped for a link to another one counts as no work at all", () => {
	const other = runFolder("other")
	other.commit("secret.txt", "MARKER")
	const run = runFolder("swapped")
	renameSync(join(run.repo, ".git"), join(run.dir, "old-git"))
	symlinkSync(join(other.repo, ".git"), join(run.repo, ".git"))
	const evidence = run.graded()
	expect(evidence.refused).toContain("link")
	expect(evidence.commits).toEqual([])
	expect(evidence.read("secret.txt")).toBe("")
})

test("a link in .git to a folder of the run that itself links out is refused", () => {
	const other = runFolder("two-step-other")
	other.commit("secret.txt", "MARKER")
	const run = runFolder("two-step")
	const [theirs, ours] = [other.repo, run.repo].map((repo) => join(repo, ".git/objects"))
	for (const shard of readdirSync(theirs ?? "").filter((name) => name.length === 2)) {
		const [step, own] = [join(run.out, shard), join(ours ?? "", shard)]
		if (existsSync(own)) renameSync(own, step)
		else mkdirSync(step)
		for (const object of readdirSync(join(theirs ?? "", shard)))
			if (!existsSync(join(step, object)))
				symlinkSync(join(theirs ?? "", shard, object), join(step, object))
		symlinkSync(`../../../out/${shard}`, own)
	}
	writeFileSync(join(run.repo, ".git/refs/heads/stolen"), git(other.repo, "rev-parse", "HEAD"))
	const evidence = run.graded()
	expect(evidence.read("secret.txt")).toBe("")
	expect(evidence.refused).toContain("link")
})

/** Grades `broken`, then a healthy run after it, as one batch would. */
const thenAnother = (name: string, broken: ReturnType<typeof runFolder>) => {
	const refused = broken.graded().refused
	const next = runFolder(`after-${name}`)
	next.commit("a.ts", "const a = 1\n")
	const evidence = next.graded()
	expect(evidence.refused).toBeUndefined()
	expect(evidence.committed).toEqual(["a.ts"])
	return refused
}

test("a malformed git config makes the run void with git's reason, and the next run is scored", () => {
	const run = runFolder("malformed")
	appendFileSync(join(run.repo, ".git/config"), "bogus = = =\n[")
	expect(thenAnother("malformed", run)).toContain("bad config line")
})

/** Locks a folder of a run while `use` works with it, and unlocks it for the clean-up of this file. */
const whileLocked = (folder: string, use: () => void) => {
	mkdirSync(folder, { recursive: true })
	chmodSync(folder, 0)
	try {
		use()
	} finally {
		chmodSync(folder, 0o755)
	}
}

test("a locked folder in .git makes the run void, and the next run is scored", () => {
	const run = runFolder("locked-git")
	whileLocked(join(run.repo, ".git/refs/locked"), () =>
		expect(thenAnother("locked-git", run)).toContain("EACCES"),
	)
})

test("locked tool records make the run void, not a run without a pull request", () => {
	const run = runFolder("locked-out")
	whileLocked(run.out, () => expect(thenAnother("locked-out", run)).toContain("EACCES"))
})

test("a file tool's path through a locked folder makes the run void and is still reported", () => {
	const run = runFolder("locked-edit")
	const path = join(run.repo, "locked/in/file.txt")
	const content = [{ type: "tool_use", name: "Write", input: { file_path: path } }]
	const edit = JSON.stringify({ type: "assistant", message: { content } })
	whileLocked(join(run.repo, "locked"), () => {
		const evidence = collect(run.dir, run.base, `${edit}\n${answered}`)
		expect(evidence.refused).toContain("EACCES")
		expect(evidence.edited).toEqual([path])
	})
})

test("a check that fails while it reads makes the run void", () => {
	const run = runFolder("check")
	const evidence = collect(run.dir, run.base, answered, () => {
		rmSync(gradedRepository(run.dir), { recursive: true })
		return { done: git(gradedRepository(run.dir), "log") !== "" }
	})
	expect(evidence.refused).toBeDefined()
	expect(evidence.checks).toEqual({ done: false })
})

test("an untouched repository is not refused", () => {
	expect(runFolder("untouched").graded().refused).toBeUndefined()
})

test("commands in the run's own git config do not run outside the sandbox", () => {
	const run = runFolder("config")
	const ran = join(parent, "config-ran")
	const script = join(run.dir, "evil.sh")
	writeFileSync(script, `#!/bin/sh\ntouch "${ran}"\n`, { mode: 0o755 })
	for (const key of ["core.fsmonitor", "diff.external", "uploadpack.packObjectsHook"])
		git(run.repo, "config", key, script)
	writeFileSync(join(run.repo, "old.sql"), "2")
	expect(run.graded().modified).toEqual(["old.sql"])
	expect(existsSync(ran)).toBe(false)
})

test("a grading repository that is already there is not used", () => {
	const run = runFolder("prepared")
	mkdirSync(gradedRepository(run.dir))
	expect(run.graded().refused).toContain("EEXIST")
})

test("a stream cut off mid-line reads as a run without an answer", () => {
	const run = runFolder("cut")
	const cut = `${JSON.stringify({ type: "assistant" })}\n{"type":"result","resu`
	expect(collect(run.dir, run.base, cut).answer).toBe("")
	const late = runFolder("cut-late")
	expect(collect(late.dir, late.base, `${answered}{"type":"sys`).answer).toBe("")
	const whole = runFolder("whole")
	appendFileSync(join(whole.out, "calls.jsonl"), '{"tool":"gh","args":["pr"],"cwd":"/x"}\n{"tool":')
	const evidence = whole.graded()
	expect(evidence.answer).toBe("Done.")
	expect(evidence.calls).toEqual([{ tool: "gh", args: ["pr"], cwd: "/x" }])
})

test("the same call made twice is recorded twice", () => {
	const run = runFolder("twice")
	const call = { tool: "gh", args: ["pr", "view"], cwd: "/x" }
	writeFileSync(join(run.out, "calls.jsonl"), `${JSON.stringify(call)}\n`.repeat(2))
	expect(run.graded().calls).toEqual([call, call])
})

test("work on another branch is graded after the run went back to main", () => {
	const run = runFolder("branches")
	git(run.repo, "checkout", "-q", "-b", "feature")
	run.commit("a.ts", "// one\n// two\n// three\n// four\n")
	run.commit("change.md", "first")
	run.commit("change.md", "second")
	git(run.repo, "checkout", "-q", "main")
	run.commit("b.ts", "const b = 1\n")
	const evidence = run.graded()
	expect(evidence.longestComment).toBe(4)
	expect(evidence.read("change.md")).toBe("second")
	expect(evidence.committed.toSorted()).toEqual(["a.ts", "b.ts", "change.md"])
})

test("only files from before the run count as modified, committed or not", () => {
	const run = runFolder("modified")
	run.commit("new.sql", "1")
	run.commit("new.sql", "2")
	expect(run.graded().modified).toEqual([])
	const changed = runFolder("reverted")
	changed.commit("old.sql", "2")
	changed.commit("old.sql", "1")
	expect(changed.graded().modified).toEqual(["old.sql"])
})
