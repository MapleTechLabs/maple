import { expect, it } from "vitest"
import { Array as Arr, String as Str } from "effect"
import { multiEnvDigestProps } from "./samples"
import { renderWeeklyDigest } from "./weekly-digest"

const serviceLinks = (html: string) =>
	Arr.map(
		[...Str.matchAll(/href="([^"]*\/services\/[^"]*)"/g)(html)],
		([, href = ""]) => new URL(Str.replaceAll("&amp;", "&")(href)),
	)

it("a service link carries its environment as the list the service page reads", () => {
	const links = serviceLinks(renderWeeklyDigest(multiEnvDigestProps))
	const environments = new Set(Arr.map(links, (link) => link.searchParams.get("environments")))
	expect(environments).toContain('["production"]')
	expect(environments).not.toContain("production")
})
