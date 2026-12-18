# Sharing playlists in 55GMS Music

Design for the first release · December 17, 2026

A friend sends Night Drive to a group chat. You start song three, save the playlist, and go back to your game. When the creator adds a song, it appears in your saved playlist. The song you are listening to keeps playing.

## Share a playlist

Playlists start private. Only the owner can edit the title, songs and order, delete the playlist, or manage sharing. Use **⋯ → Share** or right-click the playlist and choose **Share**, following [TIDAL's web player](https://support.tidal.com/hc/en-us/articles/115005865685-Web-Player-Social-Sharing).

- **Copy link** puts a full URL on the clipboard.
- **Send in chat** opens a searchable picker for multiple friends and groups. Add an optional message and send without leaving Music or interrupting playback. Report failed destinations individually and retry only those.
- **Stop sharing** asks for confirmation, explaining that old links and cards will stop working and saved entries will disappear.

Opening the menu alone leaves the playlist private. Before the first copy or send, show “Anyone with the link can see your @handle and the full playlist.” The first share creates an unlisted link. Reuse it until sharing stops. Recipients can forward it. Keep shared playlists out of public search and profile listings.

## Open a link on any 55GMS domain

Use `/music/s/<token>` on the current site. Paste a full shared URL from another 55GMS domain into Music search to open it locally. Recognize the link before sending a search query. Parse the URL locally, validate its format, and resolve only the token through the current site's API. Never fetch the pasted host or redirect there. Chat cards use the same local path.

Anyone with the link can see the cover, title, creator's @handle, length and full tracklist. Signed-out visitors who try to play, queue or save go through sign-in with the local playlist path as `next`. Check access again when they return. Keep audio behind the existing account check.

## Listen from chat

A pasted link becomes a card only when it occupies the entire trimmed message. Keep mixed text and links as plain text. **Send in chat** attaches a playlist explicitly, with the optional note stored separately from the link. Keep the note visible if the playlist becomes unavailable.

Use a compact card tinted by the cover art, with a four-cover mosaic, title, creator's @handle, song count and duration. Show the first three playable songs with artwork, artist and duration. Expand to the full tracklist in a scrollable area inside the card. Keep unavailable tracks visible but disabled there. Collapse back without moving the conversation away from the card.

- **Play/Pause**, **Add to queue** and **Save/Saved** work in chat. The cover and title open the playlist in Music.
- Choosing a song starts there in the full playlist, even when the card is collapsed. Show which song is playing and keep controls in sync with the existing site-wide player.
- Load previews for visible cards and fetch the full list on demand. Keep empty playlists viewable with playback disabled.

## Save privately

A save points to the owner's current playlist. Show it alongside owned playlists in the sidebar and Collection, labeled with the creator's @handle. Rename, cover, track and order changes carry through. Saving twice creates one entry. Removing a save affects only that listener. Never show saver names, counts or notifications, including to the owner.

## Playback during edits

[Spotify's queue guide](https://community.spotify.com/forum/en/kb/articles/807-how-does-the-play-queue-work) and [TIDAL's queue guide](https://support.tidal.com/hc/en-us/articles/360004182777-Play-Queue) distinguish manual selections from upcoming playlist songs. Neither specifies every case involving edits by another account. The following behavior is proposed for 55GMS.

- When playing from a shared playlist, refresh upcoming playlist songs as the owner adds, removes or reorders them. Keep the current song and playback position even if the owner removes it. Preserve listening history and the listener's manual queue choices.
- With shuffle on, keep the order of surviving shuffled entries and mix new ones into the remaining songs. Avoid replaying completed entries. Treat duplicate occurrences of a song independently.
- **Add to queue** is a manual selection of the songs at that moment. Later playlist edits leave those selections alone.
- On revocation or deletion, let the current song finish and clear upcoming entries supplied by that share. Keep manually queued songs. Disable the card and remove its playlist metadata.

For example, the playlist contains A, B and C. While A plays, the listener picks X to play next. The owner removes B and adds D. The listener hears A, X, C, D.

## Implementation and verification

1. Extend the Music library schema with one active, opaque random token per shared playlist and a unique save per account and share. Remove the share and its saves atomically on revocation or deletion. A later share gets a fresh token and starts without saves. Test concurrent saves and revocation.
2. Keep owner checks on every playlist mutation. Expose a separate, rate-limited preview with only display metadata. Keep share responses out of browser and CDN caches. Unknown and revoked tokens return the same unavailable state. Check the current share before new playback, queue or save actions.
3. Give track entries stable IDs that survive reordering. The existing positions change and track IDs can repeat. Use playlist revisions to refresh active views and playback across page swaps. Recheck on reconnect and guard against stale responses restoring a revoked share.
4. Reuse chat membership, blocking and delivery checks for every recipient. Test a pasted URL alone, mixed text, an explicit share with a note, partial delivery failure and a revoked card in chat history.
5. Cover access, cross-domain parsing and queue behavior with the native Node test runner. Include signed-out preview, return after sign-in, duplicate songs, shuffle, manual queue entries, and re-sharing after revocation. Verify an old link never grants access again.
