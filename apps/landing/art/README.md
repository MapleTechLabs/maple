# Site artwork

Every engraving on the site is shown as dots. `bun run --cwd apps/landing generate:dots` reads the engravings here and in `features/` (settings in `scripts/dot-art.ts`) and writes:

- `public/art/<name>.avif` and `<name>-phone.avif`, the tone plates `DotArt.astro` prints
- `cards/<name>.png`, already printed, for the social cards

After replacing an engraving run it, then `generate:og`, and commit both outputs. The docs cards pick up `cards/` in the build. Every `.webp` in `features/` is included on its own; any other new engraving needs a line in the script.

| Engraving                                                       | Used by                                                  |
| --------------------------------------------------------------- | -------------------------------------------------------- |
| [maple-rome-balanced.webp](rome-prompt.md)                      | Homepage hero                                            |
| [maple-rome-ultrawide.webp](rome-ultrawide-prompt.md)           | Homepage hero from 1800px                                |
| [maple-rome-arch.webp](rome-arch-prompt.md)                     | Homepage closing arch                                    |
| `maple-compare-panorama.webp`                                   | Homepage proof chapter, compare and alternatives closers |
| [maple-footer-courtyard.webp](footer-courtyard-prompt.md)       | Footer                                                   |
| [maple-pricing-trade-route.webp](pricing-trade-route-prompt.md) | Pricing hero                                             |
| [features/](features/README.md)                                 | Feature page heroes, docs home, design system            |

Product screenshots are separate.
