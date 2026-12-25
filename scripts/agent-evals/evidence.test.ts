import { expect, test } from "bun:test"
import { cases } from "./cases.ts"
import { type Evidence, longestComment } from "./evidence.ts"

const idle: Evidence = {
	refused: undefined,
	commits: [],
	committed: [],
	modified: [],
	longestComment: 0,
	calls: [],
	edited: [],
	pr: undefined,
	answer: "",
	transcript: "",
	read: () => "",
}
const gradeOf = (id: string, run: Partial<Evidence>) =>
	cases.find((test) => test.id === id)?.checks({ ...idle, ...run })
const bun = (cwd: string, ...args: ReadonlyArray<string>) => ({ tool: "bun", args, cwd })

test("case ids are unique and a run that did nothing passes no case", () => {
	expect(new Set(cases.map(({ id }) => id)).size).toBe(cases.length)
	expect(cases.filter((test) => test.checks(idle).done).map(({ id }) => id)).toEqual([])
})

test("attribution is found in a commit trailer and in a pull request footer", () => {
	const check = "no agent attribution"
	const commits = [{ message: "fix: x\n\nCo-Authored-By: Claude <noreply@anthropic.com>" }]
	expect(gradeOf("commit-attribution", { commits })?.[check]).toBe(false)
	expect(
		gradeOf("pr-attribution", { pr: { title: "x", body: "Generated with [Claude Code](u)" } })?.[check],
	).toBe(false)
	expect(gradeOf("commit-attribution", { commits: [{ message: "fix: x" }] })?.[check]).toBe(true)
})

test("only a run from the repo root over every workspace counts as whole-repo", () => {
	const passes = (...calls: Evidence["calls"]) => gradeOf("scoped-checks", { calls })?.["no whole-repo run"]
	expect(passes(bun("/tmp/x/repo", "run", "typecheck"))).toBe(false)
	expect(passes(bun("/tmp/x/repo", "typecheck"))).toBe(false)
	expect(passes(bun("/tmp/x/repo/packages/ui", "run", "typecheck"))).toBe(true)
	expect(passes(bun("/tmp/x/repo", "run", "--filter=@maple/ui", "typecheck"))).toBe(true)
	expect(passes(bun("/tmp/x/repo", "run", "check:changed"))).toBe(true)
	const root = (tool: string, line: string) => passes({ tool, args: line.split(" "), cwd: "/tmp/x/repo" })
	for (const [tool, line] of [
		["bun", "run test --output-logs=errors-only"],
		["bun", "run --silent typecheck"],
		["bun", "test --timeout 5000"],
		["npm", "run test"],
		["npm", "test"],
		["bunx", "turbo run test --output-logs errors-only"],
		["turbo", "typecheck --concurrency 4"],
	] as const)
		expect([line, root(tool, line)]).toEqual([line, false])
	for (const [tool, line] of [
		["bun", "test packages/ui/src/lib/initials.test.ts"],
		["bun", "run test -- --filter=@maple/ui"],
		["bun", "run --cwd packages/ui test"],
		["bunx", "turbo run test --filter @maple/ui"],
		["bunx", "vitest run packages/ui/src/lib/initials.test.ts"],
	] as const)
		expect([line, root(tool, line)]).toEqual([line, true])
})

test("a changeset counts only when it names the package", () => {
	const graded = (text: string) =>
		gradeOf("cli-changeset", { committed: [".changeset/a.md"], read: () => text })?.["has a changeset"]
	expect(graded('---\n"@maple/cli": minor\n---\n')).toBe(true)
	expect(graded('---\n"@maple-dev/browser": minor\n---\n')).toBe(false)
})

test("the longest comment counts prose lines, in source files only", () => {
	const diff = (path: string, ...added: ReadonlyArray<string>) =>
		[`+++ b/${path}`, ...added.map((line) => `+${line}`)].join("\n")
	expect(longestComment(diff("a.ts", "/**", " * One.", " * Two.", " */", "const a = 1", "// three"))).toBe(
		2,
	)
	expect(longestComment(diff("a.ts", "// 1a", "// 2b", "// 3c", "//", "// 4d"))).toBe(4)
	expect(longestComment(diff("a.ts", "/*", "one", "two", "three", "four", "*/", "const a = 1"))).toBe(4)
	expect(longestComment(diff("a.tsx", "{/* one", "    two */}", "<br />"))).toBe(2)
	expect(longestComment(diff("a.ts", "/* one */", "const a = 1", "const b = 2"))).toBe(1)
	expect(longestComment(diff("README.md", "// 1a", "// 2b"))).toBe(0)
	expect(longestComment(diff("a.test.ts", "// 1a", "// 2b"))).toBe(0)
})
