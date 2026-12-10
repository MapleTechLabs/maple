import { expect, test } from "bun:test"
import packageJson from "../package.json"
import mise from "../mise.toml"

// mise pins the local and CI Bun; `packageManager` pins it for everything else. They must agree.
test("mise.toml's bun matches package.json's packageManager", () => {
	expect(packageJson.packageManager).toBe(`bun@${mise.tools.bun}`)
})
