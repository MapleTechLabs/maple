import { afterAll, expect, test } from "bun:test"
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { git } from "./evidence.ts"
import { overlay, uncommitted } from "./overlay.ts"
import { sandbox } from "./sandbox.ts"

const parent = realpathSync(mkdtempSync(join(tmpdir(), "agent-evals-overlay-")))
afterAll(() => rmSync(parent, { recursive: true, force: true }))

/** A checkout with some committed files, and a function that repeats its later edits in a clone. */
const checkout = (name: string) => {
	const source = join(parent, name)
	git(parent, "init", "-q", "-b", "main", source)
	const write = (path: string, text: string) => writeFileSync(join(source, path), text)
	mkdirSync(join(source, "folder"))
	mkdirSync(join(source, "evals"))
	write(".gitignore", ".env\n")
	for (const path of ["config", "old.txt", "gone.txt", "folder/a.txt", "evals/case.txt"]) write(path, path)
	git(source, "add", "-A")
	git(source, "-c", "user.name=Eval", "-c", "user.email=eval@example.com", "commit", "-q", "-m", "first")
	const copy = () => {
		const box = sandbox(join(parent, `${name}-box-`))
		const repo = join(box.root, "repo")
		git(parent, "clone", "-q", `file://${source}`, repo)
		const edits = uncommitted(source, "evals")
		overlay(box, source, repo, edits)
		return { repo, edits }
	}
	return { source, write, copy }
}

test("a tracked file replaced by a folder brings no ignored file along", () => {
	const { source, write, copy } = checkout("replaced")
	rmSync(join(source, "config"))
	mkdirSync(join(source, "config"))
	write("config/.env", "SECRET")
	write("config/plain.txt", "plain")
	const { repo, edits } = copy()
	expect(existsSync(join(repo, "config/.env"))).toBe(false)
	expect(readFileSync(join(repo, "config/plain.txt"), "utf8")).toBe("plain")
	expect(edits.present).toEqual(["config/plain.txt"])
})

test("a file taken out of git and ignored since is not copied", () => {
	const { source, write, copy } = checkout("untracked")
	write(".gitignore", ".env\nconfig\n")
	git(source, "rm", "-q", "--cached", "config")
	write("config", "SECRET")
	const { repo } = copy()
	expect(existsSync(join(repo, "config"))).toBe(false)
})

test("a tracked folder replaced by an ignored link brings nothing along from behind the link", () => {
	const { source, write, copy } = checkout("behind")
	write(".gitignore", ".env\nfolder\nelsewhere\n")
	mkdirSync(join(source, "elsewhere"))
	write("elsewhere/a.txt", "SECRET")
	rmSync(join(source, "folder"), { recursive: true })
	symlinkSync("elsewhere", join(source, "folder"))
	const { repo } = copy()
	expect(existsSync(join(repo, "folder/a.txt"))).toBe(false)
})

test("edits, deletions, staged renames, links and new files arrive, the evals do not", () => {
	const { source, write, copy } = checkout("ordinary")
	write("config", "edited")
	rmSync(join(source, "gone.txt"))
	renameSync(join(source, "old.txt"), join(source, "new.txt"))
	git(source, "add", "old.txt", "new.txt")
	symlinkSync("config", join(source, "link"))
	mkdirSync(join(source, "deep/er"), { recursive: true })
	write("deep/er/b.txt", "b")
	write("evals/case.txt", "edited")
	const { repo } = copy()
	expect(readFileSync(join(repo, "config"), "utf8")).toBe("edited")
	expect(existsSync(join(repo, "gone.txt"))).toBe(false)
	expect(existsSync(join(repo, "old.txt"))).toBe(false)
	expect(readFileSync(join(repo, "new.txt"), "utf8")).toBe("old.txt")
	expect(readlinkSync(join(repo, "link"))).toBe("config")
	expect(readFileSync(join(repo, "deep/er/b.txt"), "utf8")).toBe("b")
	expect(readFileSync(join(repo, "evals/case.txt"), "utf8")).toBe("evals/case.txt")
})
