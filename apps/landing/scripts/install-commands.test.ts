import { describe, expect, it } from "vitest"
import { installCommands } from "./install-commands"

describe("installCommands", () => {
	it("joins continued lines in Markdown and in template literals", () => {
		expect(installCommands("```bash\nnpm install a@^2 \\\n  @scope/b@~1.9.1\n```")).toEqual([
			"a@^2 @scope/b@~1.9.1",
		])
		expect(installCommands("const install = `npm install a \\\\\n  b`;")).toEqual(["a b"])
	})

	it("reads indented, inline and quoted commands", () => {
		expect(installCommands("    npm install -D @maple-dev/vite")).toEqual(["-D @maple-dev/vite"])
		expect(installCommands("Install it (`npm install a`) and load it")).toEqual(["a"])
		expect(installCommands('install: "npm install express pino",')).toEqual(["express pino"])
	})

	it("stops at comments and chained commands", () => {
		expect(installCommands("npm install a # the SDK\nnpm install b && npm run dev")).toEqual(["a", "b"])
	})

	it("skips commands that do not resolve against a project", () => {
		expect(installCommands("npm install -g wrangler\nnpm install\nnpm install <package>")).toEqual([])
		expect(installCommands("npm install ${name}")).toEqual([])
		expect(installCommands("Run `npm install` again")).toEqual([])
	})
})
