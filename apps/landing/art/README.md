# Homepage artwork

The homepage and the footer print their art as dots. `bun run --cwd apps/landing generate:dots` reads the plates listed in `scripts/dot-art.ts` and writes two files each to `public/art/`: `*-dots.png`, the still picture at one pixel per dot, and `*-tone.webp`, the same picture before dithering, for the live version. Commit both after replacing a plate.

- Hero: [maple-rome-dots.webp](rome-dots-prompt.md)
- Proof chapter: [maple-aqueduct.webp](aqueduct-prompt.md)
- Closing arch: [maple-rome-arch.webp](rome-arch-prompt.md)
- Footer: [maple-footer-colonnade.webp](footer-colonnade-prompt.md)

[`maple-rome-balanced.webp`](rome-prompt.md) is the earlier engraved hero. It stays as the style reference for the feature illustrations and on the social cards. The [pricing illustration](pricing-trade-route-prompt.md) and the other pictures in `public/art/` are already optimized. Product screenshots are separate.
