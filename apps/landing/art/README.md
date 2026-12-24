# Homepage artwork

The homepage and the footer print these engravings as dots. `bun run --cwd apps/landing generate:dots` reads the engravings listed in `scripts/dot-art.ts` and writes a tone plate for each to `public/art/*-tone.avif`. Commit the plates after replacing an engraving.

- Hero: [maple-rome-balanced.webp](rome-prompt.md), and [maple-rome-ultrawide.webp](rome-ultrawide-prompt.md) from 1800px
- Proof chapter: `public/art/maple-compare-panorama.webp`, which the compare pages show as it is
- Closing arch: [maple-rome-arch.webp](rome-arch-prompt.md)
- Footer: [maple-footer-courtyard.webp](footer-courtyard-prompt.md)

The [pricing illustration](pricing-trade-route-prompt.md) and the other pictures in `public/art/` are already optimized. Product screenshots are separate.
