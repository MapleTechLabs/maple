import { expect, it } from "vitest"
import { cleanLine } from "./clean-line"

it.each([
	["two\nlines\t here", "two lines here"],
	["Sentry \u200b dashboard", "Sentry dashboard"],
	["pay\u200bload \u202egnp.exe", "payload gnp.exe"],
	["\u0007\n", null],
	[undefined, null],
])("%j becomes %j", (text, line) => {
	expect(cleanLine(text)).toBe(line)
})
