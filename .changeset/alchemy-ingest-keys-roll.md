---
"@maple-dev/alchemy": patch
---

`Maple.IngestKeys` picks up a key rolled in Maple on the next deploy and updates the resources that use it. Before, the deploy reported no changes and Workers kept sending with the old key.
