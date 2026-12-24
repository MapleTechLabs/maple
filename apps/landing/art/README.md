# Homepage artwork

The homepage uses [the Roman hero](rome-prompt.md) and its [ultrawide version](rome-ultrawide-prompt.md), [the closing arch](rome-arch-prompt.md) and [the footer courtyard](footer-courtyard-prompt.md). The [pricing illustration](pricing-trade-route-prompt.md) uses the same palette.

The `maple-rome-*.webp` files here are the full-quality masters. After replacing one, run `bun run --cwd apps/landing generate:art` to write the AVIF and WebP copies the site serves to `public/art/`, and commit them. The other illustrations in `public/art/` are already optimized. Product screenshots are separate.
