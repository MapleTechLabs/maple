import { Number as Num, Array as Arr, String as Str, Option } from "effect"
/** Every app `bun dev` can run. */
export const DEV_APPS = [
	"api",
	"ai",
	"alerting",
	"pollers",
	"security-audit",
	"chat-bot",
	"electric-sync",
	"status",
	"web",
	"landing",
	"ingest",
	"local-ui",
	"scraper",
] as const

export type DevApp = (typeof DEV_APPS)[number]

/** The apps that run their own `dev` script as a child process; the rest are Workers on alchemy's local runtime. */
export const DEV_PROCESS_APPS = [
	"landing",
	"ingest",
	"local-ui",
	"scraper",
] as const satisfies ReadonlyArray<DevApp>

export const isDevApp = (value: string): value is DevApp =>
	(DEV_APPS as ReadonlyArray<string>).includes(value)

/** Comma-separated subset of `DEV_APPS` this `alchemy dev` run was asked for; unset = all. */
export const DEV_APPS_ENV_KEY = "MAPLE_DEV_APPS"

/** The apps this dev run serves: all of them unless `bun dev` named a subset. */
export const selectedDevApps = (): ReadonlySet<DevApp> => {
	// @effect-diagnostics-next-line processEnv:off -- sync config code read at alchemy plan time
	const value = process.env[DEV_APPS_ENV_KEY]
	const raw = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(value), Str.trim))
	if (!raw) return new Set(DEV_APPS)
	const selected = Arr.filter(
		Arr.map(Str.split(",")(raw), (name) => Str.trim(name)),
		isDevApp,
	)
	if (selected.length === 0) return new Set(DEV_APPS)
	const apps = new Set<DevApp>(selected)
	// `api` forwards `/api/security-audit/*` writes and settings here; keep `bun dev api web` serving them.
	if (apps.has("api") || apps.has("ai")) apps.add("security-audit")
	return apps
}

/** A sibling app's URL from this app's own `PORTLESS_URL`, branch prefix included. */
export const siblingUrl = (target: string): string | undefined => {
	// @effect-diagnostics-next-line processEnv:off -- sync config code read at alchemy plan time
	const self = process.env.PORTLESS_URL
	if (!self) return undefined
	const url = new URL(self)
	const parts = Str.split(".")(url.hostname)
	const localhostIdx = parts.lastIndexOf("localhost")
	if (localhostIdx < 1) return undefined
	parts[Num.decrement(localhostIdx)] = target
	return `${url.protocol}//${Arr.join(parts, ".")}${url.port ? `:${url.port}` : ""}`
}
