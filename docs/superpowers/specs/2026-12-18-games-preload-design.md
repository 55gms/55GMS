# Games page preload

**Why:** most visitors go from the homepage to Games, so it should appear at once, covers included. Today the game list (57 KB compressed, about 0.4s) is only requested after the click, the covers wait for the list, and the loading bar adds about a second of its own.

## Design

- When the homepage has loaded and is idle, fetch the Games page with its scripts and styles and the game list, then the first 24 covers (about 480 KB) at low priority.
- Hovering, focusing or touching a link to `/g` on the homepage starts this at once.
- The list stays in memory across page swaps for 10 minutes. After that it is fetched again.
- If the list is in memory when Games opens, the grid is built straight away with no loading bar or entrance animation. Otherwise the page behaves as it does now.
- With data saver on, or a `slow-2g` or `2g` connection, nothing preloads when idle. A hover or touch fetches the page and list, but no covers.
- A failed preload is silent, and Games then loads normally.

## Not included

All 528 covers (about 10 MB), the games' own files, and a service worker cache.

## Approaches

1. **Idle preload kept in memory (picked).** Small, and bounded at about half a megabyte per visitor.
2. **Preload only on hover.** Costs nothing for visitors who do not click, but there are too few milliseconds to fetch the covers, and touch screens have no hover.
3. **Service worker cache.** Also helps repeat visits, but is more complex and can show an old list.

## Builder's calls

- The existing build step already renames the catalogue URL in every script directly in `assets/js/`, so the build needs no change.
- Because the list stays in memory, going back to Games from a game is also instant.
