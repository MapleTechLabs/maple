import { expect, test } from "vitest"
import { isSidebarOpenIn } from "./storage"

test("the sidebar opens by width until its toggle is used, then as it was left", () => {
	expect.soft(isSidebarOpenIn("", false)).toBe(true)
	expect.soft(isSidebarOpenIn("", true)).toBe(false)
	expect.soft(isSidebarOpenIn("a=1; sidebar_state=true", true)).toBe(true)
	expect.soft(isSidebarOpenIn("sidebar_state=false; a=1", false)).toBe(false)
})
