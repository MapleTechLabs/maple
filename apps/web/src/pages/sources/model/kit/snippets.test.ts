import { Array as Arr } from "effect"
import { expect, it } from "vitest"
import { ingestUrl } from "../../../../platform/ingest-url"
import { sourceSnippets } from "./snippets"

const idsOf = (platform: Parameters<typeof sourceSnippets>[0]) =>
	Arr.map(sourceSnippets(platform, "maple_pk_test", "Billing API"), (snippet) => snippet.id)

it.each(["nodejs", "python", "go", "java", "dotnet", "ruby", "rust"] as const)(
	"a %s source shows how to install and run its SDK, not only the environment",
	(platform) => expect(idsOf(platform)).toEqual(["env", "install", "sdk"]),
)

it("an AI Gateway source gives the URL and header its settings ask for", () => {
	expect(
		Arr.map(sourceSnippets("cloudflare_ai_gateway", "maple_pk_test", "Gateway"), (s) => s.code),
	).toEqual([`${ingestUrl}/v1/traces`, "Authorization: Bearer maple_pk_test"])
})
