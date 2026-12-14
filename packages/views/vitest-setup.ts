import { beforeEach, expect } from "vitest"
import { observeStyles } from "../../scripts/ui-runtime.mjs"

// Fail outside Effect UI's render boundary, including the last mutation before teardown.
beforeEach(() => {
	const violations = new Set<string>()
	const stop = observeStyles(document.body, (message) => violations.add(message))
	return () => {
		stop()
		expect([...violations]).toEqual([])
	}
})
