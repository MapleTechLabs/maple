import { renderUpdateBody } from "@maple/status-page"
import { effectUiHtml } from "@maple/views/testing/render"
import { expect, it } from "vitest"
import { UpdateBody } from "./UpdateBody"

it("the editor shows an update as the public page renders it, line breaks included", async () => {
	const body =
		"**We *found* it** & fixed `a < b`\nNext line: https://example.com/a?b=1.\n\n- one\n- [two](https://example.com)\n\n1. first"
	expect(await effectUiHtml((h) => UpdateBody(h, body))).toContain(
		`data-slot="update-body">${renderUpdateBody(body)}</div>`,
	)
})
