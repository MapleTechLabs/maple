// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Browser, OS and device marks for session rows and rails, and a live session's pill. */
import type { Html } from "@effect/ui/html"
import { Badge } from "@maple/views/kit/Display"
import { StatusDot } from "@maple/views/kit/StatusDot"
import type { IconName } from "@maple/views/ui/icon.helpers"
import { String as Str } from "effect"

/** The icon for a browser name. */
export const browserIconFor = (name: string): IconName => {
	const n = Str.toLowerCase(name)
	if (Str.includes("edg")(n)) return "EdgeIcon"
	if (Str.includes("opera")(n) || Str.includes("opr")(n)) return "OperaIcon"
	if (Str.includes("chrome")(n)) return "ChromeIcon"
	if (Str.includes("firefox")(n)) return "FirefoxIcon"
	if (Str.includes("safari")(n)) return "SafariIcon"
	return "GlobeIcon"
}

/** The icon for an OS name, or undefined when there is no mark for it. */
export const osIconFor = (name: string): IconName | undefined => {
	const n = Str.toLowerCase(name)
	if (/\b(?:mac|macos|ios|ipados|darwin)\b/.test(n)) return "AppleIcon"
	if (Str.includes("windows")(n)) return "MicrosoftIcon"
	if (Str.includes("android")(n)) return "AndroidIcon"
	if (/linux|ubuntu|debian|fedora/.test(n)) return "LinuxIcon"
	return undefined
}

/** The icon for a device type. */
export const deviceIconFor = (type: string): IconName => {
	const t = Str.toLowerCase(type)
	if (t === "mobile" || t === "phone") return "MobileIcon"
	if (t === "tablet") return "TabletIcon"
	return "MonitorIcon"
}

/** A live session's pill: compact in a row, spelled out in the detail header. */
export const LivePill = <M>(h: Html.H<M>, isCompact: boolean) =>
	Badge(h, {
		variant: "ok",
		pill: true,
		size: isCompact ? "xs" : "default",
		caps: isCompact,
		className: isCompact ? undefined : "gap-1.5",
	}).children(StatusDot(h, { tone: "ok" }), isCompact ? "LIVE" : "Live")
