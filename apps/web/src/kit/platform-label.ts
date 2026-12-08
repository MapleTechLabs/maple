import { type IconName } from "@maple/views/kit/icon.helpers"
import { String as Str } from "effect"

// `platformLabel`: an OS, CPU architecture or cloud name with its mark, as hosts and devices list it.

export type PlatformKind = "os" | "arch" | "cloud"

type Known = Readonly<{ icon?: IconName; label: string; color?: string }>

// Keys as OpenTelemetry's `os.type` and device management tools spell them.
const OS = new Map<string, Known>([
	["linux", { icon: "LinuxIcon", label: "Linux" }],
	["darwin", { icon: "AppleIcon", label: "macOS" }],
	["windows", { icon: "MicrosoftIcon", label: "Windows", color: "var(--color-brand-microsoft)" }],
	["ios", { icon: "AppleIcon", label: "iOS" }],
	["ipados", { icon: "AppleIcon", label: "iPadOS" }],
	["android", { icon: "AndroidIcon", label: "Android" }],
	["chrome", { icon: "ChromeIcon", label: "ChromeOS" }],
])

const CLOUD = new Map<string, Known>([
	["aws", { icon: "AwsIcon", label: "AWS" }],
	["gcp", { icon: "GoogleCloudIcon", label: "GCP" }],
	["azure", { icon: "AzureIcon", label: "Azure" }],
])

/** A platform value's mark and label, shared with the Effect UI `PlatformLabel`. */
export const platformMark = (kind: PlatformKind, value: string): Known => {
	const key = Str.toLowerCase(value)
	if (kind === "arch") return { icon: "MicrochipIcon", label: key }
	return (kind === "os" ? OS : CLOUD).get(key) ?? { label: value }
}

/** An operating system's name ("macOS" for `darwin`), or undefined for one with no mark. */
export const osName = (value: string): string | undefined => OS.get(Str.toLowerCase(value))?.label
