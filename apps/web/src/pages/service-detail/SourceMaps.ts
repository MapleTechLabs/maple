// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { shortId } from "@maple/ui/lib/ids"
import type { V2SourceMap } from "@maple/domain/http/v2"
import { Array as Arr, Option, Record as Rec, String as Str } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { isResolvableSha } from "../../kit/commit-card"
import type { Commit } from "../../kit/service-metrics/points"
import { latestRelease } from "../../kit/source-maps"
import type { ServiceDetailMessage as Message } from "./messages"
import type { Detail } from "./state"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { RelativeTime } from "../../kit/RelativeTime"
import { docsUrl } from "../../kit/docs"
import { CodeBlock } from "../../kit/CodeBlock"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Panel, PanelBody, PanelHeader, type PanelHeaderOptions } from "@maple/views/kit/Panel"
import { VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// The Overview's Source maps card: the newest release Maple can map stack traces for, and the
// GitHub repository its code lives in.

type H = Html.H<Message>
type Clock = Readonly<{ nowMs: number; timeZone: string }>

const EXTERNAL = { target: "_blank", rel: "noopener noreferrer" }

/** The release's own commit when it resolved, else any deploy commit the page resolved. */
export const repositoryCommit = (model: Detail, version: string | null): Commit | null => {
	const own = version === null ? undefined : model.commits[version]
	if (own !== undefined && AsyncData.isSuccess(own)) return own.data
	return Option.getOrNull(
		Arr.findFirst(Rec.values(model.commits), (data) =>
			AsyncData.isSuccess(data) ? Option.some(data.data) : Option.none(),
		),
	)
}

const NO_USE: string | null = null

/** The newest `last_used_at` of the maps read, or null when none has mapped a stack yet. */
const lastUsedOf = (maps: ReadonlyArray<V2SourceMap>): string | null =>
	Arr.reduce(maps, NO_USE, (latest: string | null, map) =>
		map.last_used_at !== null && (latest === null || map.last_used_at > latest)
			? map.last_used_at
			: latest,
	)

const releaseValue = (
	h: H,
	version: string | null,
	commit: Commit | null,
): View.Content<Message> | string => {
	if (version === null) return "None"
	const label = isResolvableSha(version) ? shortId(version, "sha") : version
	return commit !== null && commit.sha === version
		? TextLink(h, { href: commit.htmlUrl, tone: "inherit", isMono: true }).attrs(EXTERNAL).children(label)
		: label
}

/** The repository on GitHub, opened in a new tab. */
const repositoryLink = (h: H, repoFullName: string) =>
	Typography(h, { size: "xs" }).children(
		TextLink(h, { href: `https://github.com/${repoFullName}`, tone: "muted" })
			.attrs(EXTERNAL)
			.children(Icon(h, "GithubIcon", { size: 14 }), repoFullName),
	)

const SAFE_SHELL_TOKEN = /^[a-zA-Z0-9._:@/+-]+$/

const shellQuote = (value: string): string =>
	SAFE_SHELL_TOKEN.test(value) ? value : `'${Str.replace(/'/g, "'\\''")(value)}'`

/** Source maps status card, or a setup guide when none have been uploaded yet. */
export const SourceMapsPanel = (h: H, model: Detail, clock: Clock) => {
	const data = AsyncData.getData(model.sourceMaps)
	if (Option.isNone(data)) return null
	const page = data.value
	const maps = page.maps
	const release = latestRelease(maps)
	const newest = release?.maps[0]
	if (release === null || newest === undefined) {
		const cmd = `maple sourcemaps upload ./dist --service ${shellQuote(model.serviceName)}`
		return Panel(h).children(
			PanelHeader(h, {
				title: "Source maps",
				scope: Typography(h, { size: "2xs", tone: "subtle" }).children(
					"unminify browser and JS stack traces",
				),
				action: DocsLink(h, docsUrl("sourceMaps"), "Setup guide"),
			}),
			PanelBody(h, "px-4 py-3").children(
				VStack(h, { gap: "3" }).children(
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"No source maps uploaded for ",
						InlineCode(h).children(model.serviceName),
						" yet. Upload maps from CI or add ",
						InlineCode(h).children("@maple-dev/vite"),
						" so minified error frames map back to your source files.",
					),
					CodeBlock(h, {
						code: cmd,
						language: "bash",
						copyKey: `sourcemaps-setup-${model.serviceName}`,
					}),
				),
			),
		)
	}
	const commit = repositoryCommit(model, release.version)
	// Any of the service's maps, not only the newest release's: older builds still serve clients.
	const lastUsed = lastUsedOf(maps)
	// More pages may hold more of the release: a re-upload interleaves it with older builds.
	const fileCount = `${release.maps.length}${page.hasMore ? "+" : ""}`
	const header: PanelHeaderOptions<Message> = {
		title: "Source maps",
		scope: Typography(h, { size: "2xs", tone: "subtle" }).children("stack traces map to your code"),
	}
	const repoLink = commit === null ? null : repositoryLink(h, commit.repoFullName)
	return Panel(h).children(
		PanelHeader(h, repoLink === null ? header : { ...header, action: repoLink }),
		PanelBody(h, "px-4 py-3").children(
			VStack(h, { gap: "3" }).children(
				KeyValueList(h).children(
					KeyValue(h, { label: "Release", mono: true }, [releaseValue(h, release.version, commit)]),
					release.version === null
						? []
						: [
								KeyValue(h, { label: "Files" }, [
									Typography(h, { numeric: true }).children(fileCount),
								]),
							],
					KeyValue(h, { label: "Uploaded" }, [
						RelativeTime(h, { value: newest.created_at, ...clock, variant: "orDate" }),
					]),
					KeyValue(h, { label: "Last mapped a stack" }, [
						lastUsed === null
							? Typography(h, { tone: "muted" }).children("Not yet")
							: RelativeTime(h, { value: lastUsed, ...clock, variant: "orDate" }),
					]),
				),
				Arr.every(release.maps, (map) => map.has_sources_content)
					? []
					: [
							Typography(h, { size: "xs", tone: "muted" }).children(
								"Some maps carry no sources, so their frames show a file and line without code.",
							),
						],
			),
		),
	)
}
