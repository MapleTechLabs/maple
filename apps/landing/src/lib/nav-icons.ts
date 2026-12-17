import {
	NetworkNodesIcon,
	FileIcon,
	ChartLineIcon,
	CircleXmarkIcon,
	PlayRotateClockwiseIcon,
	BellIcon,
	GlobeIcon,
	SparkleIcon,
	PullRequestIcon,
	BookBookmarkIcon,
	PenWritingIcon,
	CircleHalfDottedClockIcon,
	RoadmapIcon,
} from "@maple/views/kit/navigation-icons"
import type { IconNode } from "@maple/views/kit/icon-node.helpers"
import type { IconName } from "@maple/views/kit/icons.generated"
import type { PillarIcon } from "./feature-pillars"

// The landing page uses its own variants of UsersIcon and PlugIcon.
const UsersIcon: IconNode = [
	"svg",
	[
		["xmlns", "http://www.w3.org/2000/svg"],
		["viewBox", "0 0 24 24"],
		["width", "7777"],
		["height", "7777"],
		["class", "__icon_class__"],
		["fill", "none"],
		["aria-hidden", "true"],
	],
	[
		[
			"path",
			[
				["d", "M7 4H9"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M7 10H9"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M11 6L11 8"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M5 6L5 8"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M17.5 4H18.5"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M17.5 9H18.5"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M20.5 6L20.5 7"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M15.5 6L15.5 7"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M5 14H11"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M16 13H20"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M1 18V20H15V18"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M19 18H22V15"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M3 16H3.01"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M13 16H13.01"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
	],
]

const PlugIcon: IconNode = [
	"svg",
	[
		["xmlns", "http://www.w3.org/2000/svg"],
		["viewBox", "0 0 24 24"],
		["width", "7777"],
		["height", "7777"],
		["class", "__icon_class__"],
		["fill", "none"],
		["aria-hidden", "true"],
	],
	[
		[
			"path",
			[
				["d", "M16 2V7"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M8 2V7"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-miterlimit", "10"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M18 15.01V15"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M6 15.01V15"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M4 13V7H20V13"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M10 21H14"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M16 19V17"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
		[
			"path",
			[
				["d", "M8 19V17"],
				["stroke", "currentColor"],
				["stroke-width", "2"],
				["stroke-linecap", "square"],
			],
			[],
		],
	],
]

export const NAV_ICONS = {
	NetworkNodesIcon,
	FileIcon,
	ChartLineIcon,
	CircleXmarkIcon,
	PlayRotateClockwiseIcon,
	BellIcon,
	GlobeIcon,
	SparkleIcon,
	PullRequestIcon,
} as const satisfies Readonly<Record<PillarIcon, IconNode>>

/** The Resources menu's icons, one per link, from the same Nucleo Pixel Essential set. */
export const RESOURCE_ICONS = {
	BookBookmarkIcon,
	PenWritingIcon,
	CircleHalfDottedClockIcon,
	UsersIcon,
	RoadmapIcon,
	PlugIcon,
} as const satisfies Readonly<Partial<Record<IconName, IconNode>>>

export type ResourceIcon = keyof typeof RESOURCE_ICONS
