// The palette half of `appearance.ts`, without three, so DOM chrome can read it.

/** WebGL colors in sRGB. The map is isometric line art: unlit paper faces in
 * three fixed tones, outlined in ink. Health is a small signal on each machine. */
export type MachineKind = "processor" | "tank" | "loader" | "gateway" | "shed"

export interface InkPalette {
	/** Dark theme: windows and lamps read as lit against a night scene. */
	night: boolean
	paper: string
	dots: string
	face: string
	plinth: string
	/** The slab each machine stands on. */
	pad: string
	ink: string
	belt: string
	kraft: string
	tape: string
	selected: string
	/** Body paint per machine kind. */
	tint: Record<MachineKind, string>
	/** Autumn accent colours, kept off the health and selection hues so status reads first. */
	gifts: readonly string[]
	foliage: readonly string[]
	/** Evergreens that stay green through the Maple autumn. */
	evergreen: string
	/** Material accents shared by props and scenery. */
	stone: string
	iron: string
	soil: string
	birch: string
	water: string
	/** Warm light: lantern panes, lit windows at night. */
	glow: string
	trunk: string
	cloud: string
	/** HTML sign plate and its lettering, picked for contrast in each theme. */
	sign: string
	signInk: string
}

/** Resolved colours for one machine, already faded when the machine is dimmed. */
export interface MachineFinish {
	face: string
	ink: string
	signal: string
	kraft: string
	tape: string
	glass: string
	hazard: string
	gifts: readonly string[]
	/** Decorative motion (smoke, pinwheels) follows the traffic toggle. */
	running: boolean
}

/** An autumn sugar-bush: timber cabins on moss, maple reds and Maple's own amber,
 * bark ink. Night swaps parchment for a blue-green forest lit by warm windows. */
const MAPLE = {
	light: {
		night: false,
		paper: "#a8e0de",
		dots: "#49302b1c",
		face: "#fbf5e8",
		plinth: "#a9cd72",
		pad: "#f7d79d",
		ink: "#49302b",
		belt: "#e2c899",
		kraft: "#c99a62",
		tape: "#f6ead0",
		selected: "#e86f00",
		tint: {
			processor: "#f0d4a8",
			tank: "#d9a774",
			loader: "#e8cfa0",
			gateway: "#ddd2bd",
			shed: "#c99466",
		},
		gifts: ["#b8432f", "#c46a2c", "#c99a4a", "#a8532a", "#b8702f"],
		foliage: ["#e95535", "#f68b32", "#fabe39", "#b63f35", "#de6823"],
		trunk: "#6e4a32",
		evergreen: "#35815c",
		cloud: "#fbf5e8",
		stone: "#cbc4b6",
		iron: "#5a5048",
		soil: "#b08560",
		birch: "#f3efe6",
		water: "#41bbc7",
		glow: "#ffc56b",
		sign: "#f6ead0",
		signInk: "#49302b",
	},
	dark: {
		night: true,
		paper: "#102b49",
		dots: "#cfe3d816",
		face: "#718397",
		plinth: "#407361",
		pad: "#88725d",
		ink: "#19192e",
		belt: "#86705c",
		kraft: "#c57e4a",
		tape: "#ffe4ae",
		selected: "#ff8a1f",
		tint: {
			processor: "#cd8c5c",
			tank: "#c77b50",
			loader: "#e4a655",
			gateway: "#7e9aaa",
			shed: "#a67262",
		},
		gifts: ["#a8402e", "#b25e1f", "#a88440", "#8f4d2b", "#a5652a"],
		foliage: ["#e24b47", "#ed7d37", "#ffba44", "#a44053", "#d45626"],
		trunk: "#694052",
		evergreen: "#24615d",
		cloud: "#7a90a8",
		stone: "#7e89a2",
		iron: "#292844",
		soil: "#64404b",
		birch: "#c6c9bf",
		water: "#358aa9",
		glow: "#ffd06a",
		sign: "#252035",
		signInk: "#fff1cd",
	},
} satisfies Record<"light" | "dark", InkPalette>

export function mapPalette(dark: boolean): InkPalette {
	return MAPLE[dark ? "dark" : "light"]
}

/** Face tones for a camera on the (+x, +y, +z) diagonal: roofs stay lit, the
 * two visible walls step down. Matches hand-drawn isometric shading. */
export const FACE_TONE = { top: 1, front: 0.85, side: 0.57, hidden: 0.45 } as const

/** Paper with a faint dot grid, theme-aware like the rest of the chrome. */
export function paperBackground(palette: InkPalette) {
	return {
		backgroundColor: palette.paper,
		backgroundImage: `radial-gradient(${palette.dots} 1px, transparent 1.2px)`,
		backgroundSize: "18px 18px",
	} as const
}
