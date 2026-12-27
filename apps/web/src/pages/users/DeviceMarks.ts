import type { Html } from "effect/ui/html"
import { Separator } from "@maple/views/kit/Display"
import { Icon, type IconName } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import { browserIconFor, osIconFor } from "../../kit/SessionMarks"

// A browser and the OS it ran on as their marks, for the user page's rail and sessions table.

export type Device = Readonly<{ browser: string; os: string }>

/** The browser's mark, or none for a browser without one (the globe fallback says nothing). */
const browserIconOf = (browser: string): IconName | undefined => {
	const name = browserIconFor(browser)
	return name === "GlobeIcon" ? undefined : name
}

const VERSION = /\s+v?(\d+)[\d.]*$/

/**
 * A browser or OS as its mark and major version ("Chrome 130" is the Chrome mark and 130); the name when
 * it has no mark. The OS is named beside a versionless mark: Apple's covers both macOS and iOS.
 */
const platformMark = <M>(
	h: Html.H<M>,
	mark: IconName | undefined,
	name: string,
	isNamedWithoutVersion: boolean,
) => {
	if (mark === undefined)
		return Typography(h, { size: "xs", tone: "soft", truncate: true, as: "span" }).children(name)
	const version = VERSION.exec(name)?.[1]
	const detail = version ?? (isNamedWithoutVersion ? name : undefined)
	return HStack(h, { gap: "1", as: "span", inline: true }).children(
		Icon(h, mark, { className: "size-3.5" }).attr("aria-hidden", "true"),
		detail === undefined
			? []
			: [Typography(h, { size: "2xs", tone: "muted", numeric: true, as: "span" }).children(detail)],
	)
}

/** "Chrome on macOS", or the half that is known. */
export const deviceName = (device: Device): string =>
	Arr.join(
		Arr.filter([device.browser, device.os], (part) => part !== ""),
		" on ",
	)

/** The two marks with a rule between them; a device with only one half known draws that half alone. */
export const deviceMarks = <M>(h: Html.H<M>, device: Device) => {
	const browser =
		device.browser === "" ? [] : [platformMark(h, browserIconOf(device.browser), device.browser, false)]
	const os = device.os === "" ? [] : [platformMark(h, osIconFor(device.os), device.os, true)]
	return Arr.isReadonlyArrayEmpty(browser) || Arr.isReadonlyArrayEmpty(os)
		? [...browser, ...os]
		: [...browser, Separator(h, "vertical", "h-3"), ...os]
}
