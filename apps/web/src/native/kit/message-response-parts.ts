/** Streamdown's framework-free pieces: its action glyph paths, line class, root class and plain paragraphs. */
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, String as Str } from "effect"

export const DOWNLOAD_PATH =
	"M8.75 1V1.75V8.68934L10.7197 6.71967L11.25 6.18934L12.3107 7.25L11.7803 7.78033L8.70711 10.8536C8.31658 11.2441 7.68342 11.2441 7.29289 10.8536L4.21967 7.78033L3.68934 7.25L4.75 6.18934L5.28033 6.71967L7.25 8.68934V1.75V1H8.75ZM13.5 9.25V13.5H2.5V9.25V8.5H1V9.25V14C1 14.5523 1.44771 15 2 15H14C14.5523 15 15 14.5523 15 14V9.25V8.5H13.5V9.25Z"

export const CHECK_PATH =
	"M15.5607 3.99999L15.0303 4.53032L6.23744 13.3232C5.55403 14.0066 4.44599 14.0066 3.76257 13.3232L4.2929 12.7929L3.76257 13.3232L0.969676 10.5303L0.439346 9.99999L1.50001 8.93933L2.03034 9.46966L4.82323 12.2626C4.92086 12.3602 5.07915 12.3602 5.17678 12.2626L13.9697 3.46966L14.5 2.93933L15.5607 3.99999Z"

export const COPY_PATH =
	"M2.75 0.5C1.7835 0.5 1 1.2835 1 2.25V9.75C1 10.7165 1.7835 11.5 2.75 11.5H3.75H4.5V10H3.75H2.75C2.61193 10 2.5 9.88807 2.5 9.75V2.25C2.5 2.11193 2.61193 2 2.75 2H8.25C8.38807 2 8.5 2.11193 8.5 2.25V3H10V2.25C10 1.2835 9.2165 0.5 8.25 0.5H2.75ZM7.75 4.5C6.7835 4.5 6 5.2835 6 6.25V13.75C6 14.7165 6.7835 15.5 7.75 15.5H13.25C14.2165 15.5 15 14.7165 15 13.75V6.25C15 5.2835 14.2165 4.5 13.25 4.5H7.75ZM7.5 6.25C7.5 6.11193 7.61193 6 7.75 6H13.25C13.3881 6 13.5 6.11193 13.5 6.25V13.75C13.5 13.8881 13.3881 14 13.25 14H7.75C7.61193 14 7.5 13.8881 7.5 13.75V6.25Z"

export const LINE_CLASS =
	"block before:content-[counter(line)] before:inline-block before:[counter-increment:line] before:w-6 before:mr-4 before:text-ui before:text-right before:text-foreground-faint before:font-mono before:select-none"

/** The Streamdown root: its spacing, then the panel's heading scale, then the caller's prose classes. */
/** The message body's root class, shared with the Effect UI plain-text body. */
export const ROOT_CLASS = cn(
	"space-y-4 whitespace-normal",
	"size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
	"[&_h1]:text-sm [&_h2]:text-sm [&_h3]:text-sm [&_h4]:text-sm",
	"[&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_h4]:font-semibold",
	"[&_h1]:mt-4 [&_h2]:mt-4 [&_h3]:mt-4 [&_h4]:mt-4 [&_h1]:mb-1 [&_h2]:mb-1 [&_h3]:mb-1 [&_h4]:mb-1",
)

/** Paragraphs are separated by a blank line; single newlines fold into the paragraph. */
/** A plain message's paragraphs, the way it reads before its Markdown parses. */
export const paragraphs = (text: string): ReadonlyArray<string> =>
	Arr.filter(
		Arr.map(Str.split(/\n\s*\n/u)(text), (paragraph) =>
			Str.trim(Str.replace(/\s*\n\s*/gu, " ")(paragraph)),
		),
		(paragraph) => paragraph.length > 0,
	)
