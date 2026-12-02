import type { Html, HtmlBuilder } from "foldkit/html"
import { badge } from "@maple/views/ui/display"
import type { IconName } from "@maple/views/ui/icon"
import { statusDot } from "@maple/views/ui/status-dot"
import { String as Str } from "effect"

// Browser, OS and device marks for session rows and rails, and the replay header's live pill.

// The icon for a browser, OS or device name.
export const browserIconFor = (name: string): IconName => {
	const n = Str.toLowerCase(name)
	if (Str.includes("edg")(n)) return "EdgeIcon"
	if (Str.includes("opera")(n) || Str.includes("opr")(n)) return "OperaIcon"
	if (Str.includes("chrome")(n)) return "ChromeIcon"
	if (Str.includes("firefox")(n)) return "FirefoxIcon"
	if (Str.includes("safari")(n)) return "SafariIcon"
	return "GlobeIcon"
}

// The icon for an OS name, or undefined when there is no mark for it.
export const osIconFor = (name: string): IconName | undefined => {
	const n = Str.toLowerCase(name)
	if (/\b(?:mac|macos|ios|ipados|darwin)\b/.test(n)) return "AppleIcon"
	if (Str.includes("windows")(n)) return "MicrosoftIcon"
	if (Str.includes("android")(n)) return "AndroidIcon"
	if (/linux|ubuntu|debian|fedora/.test(n)) return "LinuxIcon"
	return undefined
}

export const deviceIconFor = (type: string): IconName => {
	const t = Str.toLowerCase(type)
	if (t === "mobile" || t === "phone") return "MobileIcon"
	if (t === "tablet") return "TabletIcon"
	return "MonitorIcon"
}

export const livePill = <M>(h: HtmlBuilder<M>, isCompact: boolean): Html =>
	badge(
		h,
		{
			variant: "ok",
			pill: true,
			size: isCompact ? "xs" : "default",
			caps: isCompact,
			className: isCompact ? undefined : "gap-1.5",
		},
		[statusDot(h, { tone: "ok" }), isCompact ? "LIVE" : "Live"],
	)
