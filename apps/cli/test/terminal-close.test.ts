// Closing the terminal sends SIGHUP: the server must close its store, not die with it open.
import { expect, test } from "bun:test"
import { join } from "node:path"

const hangUp = async (stdout: "terminal" | "redirected") => {
	const child = Bun.spawn(["bun", join(import.meta.dir, "probes/terminal-close.ts"), stdout], {
		stdout: "pipe",
		stderr: "ignore",
	})
	let output = ""
	const decoder = new TextDecoder()
	for await (const chunk of child.stdout) {
		output += decoder.decode(chunk, { stream: true })
		if (output === "ready\n") child.kill("SIGHUP")
	}
	await child.exited
	return output
}

test("a closed terminal shuts the server down through its finalizers", async () => {
	expect(await hangUp("terminal")).toBe("ready\nstore closed\n")
}, 20_000)

test("without a terminal SIGHUP keeps its default, so nohup still works", async () => {
	expect(await hangUp("redirected")).toBe("ready\n")
}, 20_000)
