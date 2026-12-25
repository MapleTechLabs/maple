import { expect, it } from "vitest"
import { parseAnnotations } from "./chat-annotations"

const CARD = '<<maple:service:{"name":"checkout"}>>'

it("an opener without a payload stays in the reply as text", () => {
	const reply = "See <<maple:trace:abc123>> for details"
	expect(parseAnnotations(reply)).toEqual([{ type: "text", content: reply }])
	expect(parseAnnotations(`${reply} ${CARD}`)).toEqual([
		{ type: "text", content: `${reply} ` },
		{ type: "service", data: { name: "checkout" } },
	])
})

it("a card that is still streaming is held back", () => {
	const upToPayload = parseAnnotations("Slow: <<maple:service:")
	expect(upToPayload).toEqual([{ type: "text", content: "Slow: " }])
	expect(parseAnnotations('Slow: <<maple:service:{"name":"che')).toEqual(upToPayload)
})
