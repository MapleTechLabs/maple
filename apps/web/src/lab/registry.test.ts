import { describe, expect, it } from "vitest"

import { labEntryPaths } from "./boot"
import { LAB_ENTRIES, LAB_ROOT, isLabPath, isSessionlessLabPath } from "./registry"
import { Array as Arr } from "effect"

// `index` is `/lab` itself, not listed.
const UNLISTED = new Set([`${LAB_ROOT}/index`])
const entryPaths = Arr.filter(labEntryPaths(), (path) => !UNLISTED.has(path))

describe("lab registry", () => {
	it("lists exactly the lab entry modules", () => {
		const registered = Arr.map(LAB_ENTRIES, (entry) => entry.path).sort()
		expect(registered).toEqual([...entryPaths].sort())
	})

	it("has unique paths", () => {
		const paths = Arr.map(LAB_ENTRIES, (entry) => entry.path)
		expect(new Set(paths).size).toBe(paths.length)
	})

	it("classifies lab paths", () => {
		expect(isLabPath("/lab")).toBe(true)
		expect(isLabPath("/lab/nodes")).toBe(true)
		expect(isLabPath("/labs-admin")).toBe(false)
		expect(isSessionlessLabPath("/lab")).toBe(true)
		expect(isSessionlessLabPath("/lab/bench/agent-transcript")).toBe(true)
		expect(isSessionlessLabPath("/lab/nope")).toBe(false)
	})
})
