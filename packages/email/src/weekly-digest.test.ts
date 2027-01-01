import { expect, it } from "vitest"
import { Array as Arr, Option, String as Str } from "effect"
import { multiEnvDigestProps } from "./samples"
import { renderWeeklyDigest } from "./weekly-digest"
import type { Delta } from "./weekly-digest-core"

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

it("names the services that stopped sending requests, a few at most", () => {
	const html = (silentServices: ReadonlyArray<string>) =>
		renderWeeklyDigest({ ...multiEnvDigestProps, silentServices })
	expect(html([])).not.toContain("No requests this week")
	expect(html(["checkout", "billing"])).toContain("No requests this week from checkout, billing<")
	expect(html(Arr.makeBy(7, (index) => `job-${index}`))).toContain("job-3, job-4 and 2 more<")
})

it("a service link opens the week the email covers", () => {
	const [link] = serviceLinks(renderWeeklyDigest(multiEnvDigestProps))
	expect(link?.searchParams.get("startTime")).toBe(multiEnvDigestProps.window.startTime)
	expect(link?.searchParams.get("endTime")).toBe(multiEnvDigestProps.window.endTime)
	expect(link?.searchParams.has("timePreset")).toBe(false)
})

it("a week without requests shows no change beside its empty P95", () => {
	const render = (delta: Delta) =>
		renderWeeklyDigest({
			...multiEnvDigestProps,
			summary: {
				...multiEnvDigestProps.summary,
				requests: { value: 0, delta: { kind: "gone" } },
				p95Latency: { valueMs: 0, delta },
			},
		})
	expect(render({ kind: "gone" })).toBe(render({ kind: "none" }))
})

it("View all errors opens on the one environment the digest covers", () => {
	const errorsHref = (environments: ReadonlyArray<string>) =>
		Option.getOrUndefined(
			Str.match(/href="[^"]*(\/errors(?:\?[^"]*)?)"/)(
				renderWeeklyDigest({ ...multiEnvDigestProps, scope: { environments, namespaces: [] } }),
			),
		)?.[1]
	expect(errorsHref(["production"])).toBe("/errors?env=production")
	expect(errorsHref([""])).toBe("/errors?env=unknown")
	expect(errorsHref(["production", "staging"])).toBe("/errors")
	expect(errorsHref([])).toBe("/errors")
})
