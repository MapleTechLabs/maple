#!/usr/bin/env bun
/**
 * `bun run generate:dots`: turns the engravings in `art/` into what the site shows of them.
 *
 * - `public/art/<name>.avif` and `<name>-phone.avif`: tone plates for `DotArt.astro`, one flat ink
 *   whose opacity is how densely the dots print there.
 * - `art/cards/<name>.png`: the engraving already printed, for the social cards.
 *
 * The output is committed; run it after replacing an engraving, then `generate:og`.
 */
import { mkdir } from "node:fs/promises"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Glob } from "bun"
import sharp from "sharp"

const root = fileURLToPath(new URL("..", import.meta.url))

const PHONE_COLS = 560
/** The art box on a 1200x630 card, and the size of a dot on it. Coarser than on the page, because
 * a card is mostly seen at half size. */
const CARD = { width: 945, height: 630, pitch: 3 }

type Rgb = readonly [number, number, number]
interface Plate {
	source: string
	cols: number
	/** The grey levels that print no dots and every dot; dark ink has `empty` above `full`. */
	empty: number
	full: number
	/** Above 1 thins out the half-tones. */
	gamma: number
	ink: Rgb
	/** Fills the card behind the dots; without it they lie on the card's own ground. */
	ground?: Rgb
	/** For a picture a phone crops closer; a plate scaled up loses its lines. */
	phoneCols?: number
	/** Set when only one of the two plates is shown. */
	only?: "phone" | "desktop"
}

const AMBER_ON_CHARCOAL = {
	empty: 36,
	full: 135,
	gamma: 0.85,
	ink: [237, 146, 53],
} as const
const CHARCOAL_ON_AMBER = { ink: [26, 23, 20], ground: [237, 146, 53] } as const

const features = [...new Glob("*.webp").scanSync(join(root, "art/features"))].sort()

const PLATES: ReadonlyArray<Plate> = [
	{ ...AMBER_ON_CHARCOAL, source: "maple-rome-balanced.webp", cols: 800, only: "phone" },
	{ ...AMBER_ON_CHARCOAL, source: "maple-rome-ultrawide.webp", cols: 1400, only: "desktop" },
	{ ...AMBER_ON_CHARCOAL, source: "maple-pricing-trade-route.webp", cols: 800 },
	{
		...AMBER_ON_CHARCOAL,
		source: "maple-footer-courtyard.webp",
		cols: 1280,
		empty: 28,
		full: 105,
		gamma: 1,
	},
	{ ...CHARCOAL_ON_AMBER, source: "maple-rome-arch.webp", cols: 720, empty: 140, full: 40, gamma: 1 },
	{
		...CHARCOAL_ON_AMBER,
		source: "maple-compare-panorama.webp",
		cols: 1280,
		empty: 128,
		full: 62,
		gamma: 1.25,
		phoneCols: 900,
	},
	...features.map((file) => ({ ...AMBER_ON_CHARCOAL, source: `features/${file}`, cols: 800 })),
]

/** How densely each dot of the grid prints, 0 to 1. */
const tones = async (plate: Plate, size: { width: number; height?: number }) => {
	const { data, info } = await sharp(join(root, "art", plate.source))
		.greyscale()
		.resize({ ...size, fit: "cover", kernel: "lanczos3" })
		.sharpen({ sigma: 1 })
		.raw()
		.toBuffer({ resolveWithObject: true })
	const { empty, full, gamma } = plate
	return {
		width: info.width,
		height: info.height,
		tone: Array.from(
			data,
			(level) => Math.min(1, Math.max(0, (level - empty) / (full - empty))) ** gamma,
		),
	}
}

const writePlate = async (plate: Plate, cols: number, file: string) => {
	const { width, height, tone } = await tones(plate, { width: cols })
	const pixels = Buffer.alloc(width * height * 4)
	tone.forEach((value, i) => pixels.set([...plate.ink, Math.round(value * 255)], i * 4))
	const { size } = await sharp(pixels, { raw: { width, height, channels: 4 } })
		.avif({ quality: 55 })
		.toFile(join(root, "public/art", file))
	return `${width}x${height} ${Math.round(size / 1024)} KB`
}

/** The 4x4 ordered matrix `lib/dot-art-live.ts` prints with. */
const base = (x: number, y: number) => (x ^ y) * 2 + y
const threshold = (x: number, y: number) =>
	(base(x & 1, y & 1) * 4 + base((x >> 1) & 1, (y >> 1) & 1) + 0.5) / 16

const writeCard = async (plate: Plate, file: string) => {
	const {
		width: cols,
		height: rows,
		tone,
	} = await tones(plate, {
		width: CARD.width / CARD.pitch,
		height: CARD.height / CARD.pitch,
	})
	const r = CARD.pitch * 0.46
	const dots = tone.flatMap((value, i) => {
		const x = i % cols
		const y = Math.floor(i / cols)
		return value > threshold(x, y)
			? [
					`M${x * CARD.pitch + CARD.pitch / 2 - r} ${(y + 0.5) * CARD.pitch}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`,
				]
			: []
	})
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${cols * CARD.pitch}" height="${rows * CARD.pitch}">${plate.ground ? `<rect width="100%" height="100%" fill="rgb(${plate.ground.join()})"/>` : ""}<path fill="rgb(${plate.ink.join()})" d="${dots.join("")}"/></svg>`
	const { size } = await sharp(Buffer.from(svg), { unlimited: true })
		.png({ palette: true, colours: 16 })
		.toFile(join(root, "art/cards", file))
	return `card ${Math.round(size / 1024)} KB`
}

await mkdir(join(root, "public/art"), { recursive: true })
await mkdir(join(root, "art/cards"), { recursive: true })
for (const plate of PLATES) {
	const name = basename(plate.source, ".webp")
	const made = await Promise.all([
		...(plate.only === "phone" ? [] : [writePlate(plate, plate.cols, `${name}.avif`)]),
		...(plate.only === "desktop"
			? []
			: [writePlate(plate, plate.phoneCols ?? PHONE_COLS, `${name}-phone.avif`)]),
		writeCard(plate, `${name}.png`),
	])
	console.log(`${name}: ${made.join(", ")}`)
}
