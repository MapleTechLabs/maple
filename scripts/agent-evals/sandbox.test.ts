import { afterAll, expect, test } from "bun:test"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sandbox, settings } from "./sandbox.ts"

const parent = mkdtempSync(join(tmpdir(), "agent-evals-test-"))
afterAll(() => rmSync(parent, { recursive: true, force: true }))
const outside = join(parent, "outside")
mkdirSync(outside)
writeFileSync(join(outside, "theirs.txt"), "theirs")

const fresh = (name: string) => {
	const box = sandbox(join(parent, name))
	mkdirSync(join(box.root, "repo/node_modules"), { recursive: true })
	return box
}

test("links that stay inside pass", () => {
	const box = fresh("inside")
	box.save(join(box.root, "repo/CLAUDE.md"), "x")
	symlinkSync("CLAUDE.md", join(box.root, "repo/AGENTS.md"))
	expect(() => box.assertContained(join(box.root, "repo"))).not.toThrow()
})

test("a planted link out is refused, for the run, for writes and for deletes", () => {
	const box = fresh("planted")
	const link = join(box.root, "repo/node_modules/pkg")
	symlinkSync(outside, link)
	expect(() => box.assertContained(join(box.root, "repo"))).toThrow("outside")
	expect(() => box.save(join(link, "theirs.txt"), "mine")).toThrow("outside")
	expect(() => box.discard(join(link, "theirs.txt"))).toThrow("outside")
	expect(existsSync(join(outside, "theirs.txt"))).toBe(true)
})

test("a dangling link and a path outside are refused", () => {
	const box = fresh("dangling")
	symlinkSync(join(outside, "new.txt"), join(box.root, "repo/new.txt"))
	expect(() => box.assertContained(join(box.root, "repo"))).toThrow("link to nothing")
	expect(() => box.save(join(box.root, "repo/new.txt"), "mine")).toThrow("link to nothing")
	expect(() => box.discard(outside)).toThrow("outside")
	expect(() => box.save(join(box.root, "../planted-sibling"), "mine")).toThrow("outside")
})

test("a results folder in a forbidden place is refused, through a link too, and nothing is created", () => {
	const forbidden = join(realpathSync(parent), "forbidden")
	mkdirSync(forbidden)
	const link = join(parent, "link-to-forbidden")
	symlinkSync(forbidden, link)
	for (const folder of [forbidden, join(forbidden, "new/results"), join(link, "new/results")])
		expect(() => sandbox(folder, [forbidden])).toThrow("must be outside")
	expect(readdirSync(forbidden)).toEqual([])
	expect(sandbox(join(parent, "forbidden-sibling"), [forbidden]).root).toEndWith("forbidden-sibling")
})

test("a run's shell gets no network, no home folder and writes only in its own folder", () => {
	expect(JSON.parse(settings("/runs/one", "/Users/someone"))).toMatchObject({
		sandbox: {
			enabled: true,
			allowUnsandboxedCommands: false,
			network: { allowedDomains: [] },
			filesystem: {
				allowWrite: ["/runs/one"],
				denyRead: ["/Users/someone"],
			},
		},
	})
})
