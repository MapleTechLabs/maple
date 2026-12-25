import { afterAll, expect, test } from "bun:test"
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sandbox, settings, strayWrites } from "./sandbox.ts"

const parent = mkdtempSync(join(tmpdir(), "agent-evals-test-"))
afterAll(() => rmSync(parent, { recursive: true, force: true }))
const outside = join(parent, "outside")
mkdirSync(outside)
writeFileSync(join(outside, "theirs.txt"), "theirs")

const fresh = (name: string) => {
	const box = sandbox(join(parent, `${name}-`))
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

test("a link to nothing outside and a path outside are refused", () => {
	const box = fresh("dangling")
	symlinkSync(join(outside, "new.txt"), join(box.root, "repo/new.txt"))
	expect(() => box.assertContained(join(box.root, "repo"))).toThrow("outside")
	expect(() => box.save(join(box.root, "repo/new.txt"), "mine")).toThrow("outside")
	expect(() => box.discard(outside)).toThrow("outside")
	expect(() => box.save(join(box.root, "../planted-sibling"), "mine")).toThrow("outside")
})

test("two sandboxes never share a folder, and a used one is never picked again", () => {
	const [one, two] = [sandbox(join(parent, "same-")), sandbox(join(parent, "same-"))]
	expect(one.root).not.toBe(two.root)
	expect(readdirSync(one.root)).toEqual([])
})

test("a write is judged by where it lands: through `..`, a link, a link to nothing, or home", () => {
	const box = fresh("stray")
	const repo = join(box.root, "repo")
	symlinkSync(outside, join(repo, "out-link"))
	symlinkSync(join(outside, "new.txt"), join(repo, "dangling"))
	symlinkSync("node_modules", join(repo, "in-link"))
	const inside = [
		join(repo, "a.ts"),
		"new/b.ts",
		`${repo}/new/../c.ts`,
		join(repo, "in-link/d.ts"),
		`${box.root.replace("/private/", "/")}/repo/e.ts`,
	]
	const strays = [
		`${repo}/../../escaped.txt`,
		"../../escaped.txt",
		join(repo, "out-link/theirs.txt"),
		join(repo, "out-link/new/f.txt"),
		`${repo}/out-link/../g.txt`,
		join(repo, "dangling"),
		"~/h.txt",
		`${box.root}-sibling/i.txt`,
	]
	expect(strayWrites(box.root, repo, [...inside, ...strays])).toEqual(strays)
})

test("a write through a link out still counts after the folder with the link was locked", () => {
	const box = fresh("locked-stray")
	const locked = join(box.root, "repo/locked")
	mkdirSync(locked)
	symlinkSync(outside, join(locked, "out-link"))
	const [through, fine] = [join(locked, "out-link/a.ts"), join(box.root, "repo/b.ts")]
	chmodSync(locked, 0)
	try {
		expect(strayWrites(box.root, join(box.root, "repo"), [through, fine])).toEqual([through])
	} finally {
		chmodSync(locked, 0o755)
	}
})

test("a run may not link to the seed or to another run", () => {
	const box = fresh("batch")
	mkdirSync(join(box.root, "seed"))
	symlinkSync("../seed", join(box.root, "repo/shared"))
	const through = join(box.root, "repo/shared/a.ts")
	expect(box.own(through)).toBe(through)
	expect(() => box.own(through, join(box.root, "repo"))).toThrow("outside")
	expect(() => box.assertContained(join(box.root, "repo"))).toThrow("outside")
})

test("a folder that cannot be deleted is reported, and a path outside still throws", () => {
	const box = fresh("clean-up")
	const locked = join(box.root, "repo/locked")
	mkdirSync(join(locked, "in"), { recursive: true })
	chmodSync(locked, 0)
	try {
		expect(box.cleanUp(join(box.root, "repo"))).toBe(false)
		expect(existsSync(locked)).toBe(true)
	} finally {
		chmodSync(locked, 0o755)
	}
	expect(box.cleanUp(join(box.root, "repo"))).toBe(true)
	expect(() => box.cleanUp(outside)).toThrow("outside")
	expect(existsSync(join(outside, "theirs.txt"))).toBe(true)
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
