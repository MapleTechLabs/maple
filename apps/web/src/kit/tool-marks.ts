import { Schema } from "effect"
import type { IconName } from "@maple/views/kit/icon.helpers"

/** The tools and places a setup step runs in. */
export const ToolId = Schema.Literals([
	"helm",
	"alchemy",
	"terraform",
	"kubernetes",
	"docker",
	"compose",
	"host",
	"linux",
	"macos",
	"windows",
	"cloudshell",
	"console",
])

export type ToolId = typeof ToolId.Type

/** Each tool's one label and mark, which every picker and tab shows. */
export const TOOL_MARKS = {
	helm: { label: "Helm", icon: "HelmIcon" },
	alchemy: { label: "Alchemy", icon: "AlchemyIcon" },
	terraform: { label: "Terraform", icon: "TerraformIcon" },
	kubernetes: { label: "Kubernetes", icon: "KubernetesIcon" },
	docker: { label: "Docker", icon: "DockerIcon" },
	compose: { label: "Docker Compose", icon: "LayersIcon" },
	host: { label: "Raw YAML", icon: "FileCodeIcon" },
	linux: { label: "Linux", icon: "LinuxIcon" },
	macos: { label: "macOS", icon: "AppleIcon" },
	windows: { label: "Windows", icon: "MonitorIcon" },
	cloudshell: { label: "CloudShell", icon: "SquareTerminalIcon" },
	console: { label: "Console", icon: "MonitorIcon" },
} as const satisfies Record<ToolId, Readonly<{ label: string; icon: IconName }>>

export const toolMark = (tool: ToolId): Readonly<{ label: string; icon: IconName }> => TOOL_MARKS[tool]
