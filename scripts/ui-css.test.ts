import { expect, test } from "bun:test"
import { checkCss } from "./ui-css"

test("motion limits apply per animation or transition, including fractional seconds", () => {
	const violations = checkCss(`
		.step {
			animation: spin 4s infinite, enter .52s ease-out;
			transition: opacity 120ms cubic-bezier(0, 0, .2, 1), transform 301ms;
		}
		.other {
			animation-duration: 0.4s;
			transition-duration: 300ms, 350ms;
		}
	`)
	expect(violations.map(({ line }) => line)).toEqual([3, 4, 7, 8])
})

test("delays and repeating loaders are independent of entrance duration", () => {
	expect(
		checkCss(`
		.step { animation: enter 300ms ease-out 800ms, spin 2s linear infinite; }
		.card { transition: transform .3s cubic-bezier(0, 0, .2, 1) 1s; }
	`),
	).toEqual([])
})

test("raw shadows, corners, tracking and off-scale weights are rejected", () => {
	const violations = checkCss(`
		.card {
			box-shadow: 0 2px var(--ink), inset 0 1px var(--paper);
			border-radius: 0 10px;
			border-top-right-radius: .5rem;
			letter-spacing: -0.02em;
			font-weight: 750;
			font: italic bold 16px/1.2 var(--font-sans);
		}
	`)
	expect(violations.map(({ line }) => line)).toEqual([3, 4, 5, 6, 7, 8])
	expect(
		checkCss(`.card {
		box-shadow: var(--shadow-popup);
		border-radius: var(--radius-lg);
		letter-spacing: var(--tracking-caption);
		font: 600 14px / 1.2 var(--font-sans);
	}`),
	).toEqual([])
})

test("colour checks skip comments, relative colours, fragment references and mask ink", () => {
	expect(
		checkCss(`
		/* red */ #abc {
			--fade: linear-gradient(black, transparent);
			mask: var(--fade);
			filter: url(#abc);
			color: oklch(from currentColor l c h);
			background: #fff;
			border: 1px solid red;
		}
	`).map(({ line }) => line),
	).toEqual([7, 8])
})

test("longhand animation counts apply per animation in either declaration order", () => {
	expect(
		checkCss(`
 .loader { animation-duration: 2s; animation-iteration-count: infinite; }
 .other { animation-iteration-count: infinite, 1; animation-duration: 2s, 200ms; }
 .mixed { animation-duration: 1s; animation-iteration-count: infinite, 1; }
 .finite { animation-duration: 2s; }
 `).map(({ line }) => line),
	).toEqual([4, 5])
})

test("percentage corners are raw but colour names inside text and URLs are not colours", () => {
	expect(
		checkCss(`
 .icon { background: url(/img/blue.svg) url("red.svg#abc") white; }
 .title { font-family: "Red Hat Text"; content: 'black'; }
 .dot { border-radius: 50%; }
 `).map(({ message }) => message),
	).toEqual(["Use a colour token for white", "Use a radius token for corners"])
})

test("animation shorthand and longhand overrides determine which durations are capped", () => {
	const violations = checkCss(`
.loader { animation: spin 2s infinite; animation-duration: 1s; }
.loop { animation: spin 2s; animation-iteration-count: infinite; }
.enter { animation: enter 2s infinite; animation-iteration-count: 1; }
.reset { animation-iteration-count: infinite; animation: enter 500ms; }
.short { animation: enter 2s; animation-duration: 100ms; }
.pair { animation: spin 1s infinite, enter 200ms; animation-duration: 500ms; }
.priority { animation-iteration-count: infinite !important; animation: spin 2s; }
.single { animation-name: spin; animation-duration: 2s; animation-iteration-count: infinite, 1; }
`)
	expect(violations.map(({ line }) => line)).toEqual([4, 5, 7])
})

test("percentage corners are checked on both axes and individual corners", () => {
	expect(
		checkCss(`
.oval { border-radius: var(--radius-full)/50%; }
.corner { border-bottom-left-radius: 0 15%; }
.circle { border-radius: var(--radius-full); }
`).map(({ line }) => line),
	).toEqual([2, 3])
})
