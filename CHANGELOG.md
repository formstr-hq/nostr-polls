# 2.5.4

- The bottom navigation no longer covers a post's feedback row at the end of a feed, note, or poll.
- The header and its Post button no longer disappear while composing a note or poll.

# 2.5.3

- Link reading: tap the robot-head action on a link card and the AI reads the page and any internal pages it links to, then explains what is actually there.
- Fact check: the note menu can search the web for sources behind a claim and show a verdict, explanation and sources. Both features run fully on-device and are Android-only; translation and post summaries still work on the web.
- Wallet: a Lightning mint quote now survives a page reload or backgrounded mobile tab and resumes polling/minting when you return. The wallet balance is larger and a success message confirms exactly how many sats arrived.
- Media and binary links no longer offer AI reading.

# 2.5.2

- Mail from Mailstr now renders inside Messages: subject, sender, plain or HTML body, and attachments.
- Chats open at the newest message instantly, and incoming messages no longer pull you to the bottom while you're reading older messages.
- Mark all read is available from the messages list and chat header. Read position is stored as one watermark in your synced app settings.
- Home now has a digest that summarises the last 24 hours of your feed.

# 2.5.1

- AI translation and summaries now run on Routstr instead of a local Ollama instance, so they work on desktop and mobile without extra setup.
- Added a Cashu wallet: fund it with Lightning, deposit a small balance to a Routstr node, and withdraw your wallet or node balance back to Lightning. Balances show exact msat fractions.
- Discover multiple Routstr nodes over Nostr, find free chat models, and see per-paragraph cost estimates before translating.
- Notes now have a manual Translate action in the three-dot menu, including Latin-script notes. Private messages are excluded.
- The AI settings screen is split into collapsible Node, Model & cost, Wallet, and Node balance cards.

# 2.5.0

- Chess is here: play the computer (Easy/Medium/Hard) or a friend over Nostr, with full legal rules, move history, PGN, and replayable games.
- Rated multiplayer with verifiable Elo. Checkmate, stalemate, and draw-by-rule only need one signed result; resignations and agreed draws need both players.
- Trust is applied by the client when calculating Elo, not as a permission gate. The ratings page opens on All-time and defaults to “My Web of Trust only” when you have a WoT.
- Private chess invites: create a private link, send a direct challenge, or publish an open challenge. Private links are unlisted and the link is the way in.
- Encrypted chess: encrypt the moves with a key in the invite link. Casual encrypted games keep the moves private; rated encrypted games reveal the key in the signed result so the game can be replayed and verified.
- Chess invite links unfurl with a preview such as “Daniel is challenging you to a game of chess” (or “private encrypted game”).
- Chess gets a wider desktop board and a responsive board that no longer clips ranks/files.
- Removed 2048 and Overdrive.

# 2.4.0

- Android App Links: tapping a pollerama.fun link now opens Pollerama instead of the browser. Links to profiles, notes, polls, articles, music, movies, packs, messages and games route straight to the right screen.
- NIP-21: Pollerama can open `nostr:` links shared by other Nostr apps, and profile QRs now default to `nostr:nprofile` so other clients can scan them. The QR dialog has a Web link mode for generic cameras.
- Profile payments: see a person's lightning address, LNURL and every published payment target (Monero, Bitcoin, etc.). Copy an address or show its payment QR.
- Share a profile QR and scan profile QRs with the camera (or a photo). Scans open profiles, notes and articles, and accept NIP-05 addresses.
- Profiles: Activity replaces the nested Posts/Conversations tabs, so posts, replies and reposts share one feed.
- Games: leaderboards now open on All-time, with Today as a second tab. All-time keeps each player's best verified result; Sudoku ranks longest streak.
- Mobile: Refresh moved out of the create speed dial to the header next to Search. Desktop already worked this way.
- Profiles no longer drop lud06 or newer kind-0 fields when saving.

# 2.3.2

- Sudoku: your in-progress puzzle is now saved automatically. Switching feeds, backgrounding the app, a WebView reload or a full restart restores the board, pencil notes, selected cell and timer instead of wiping the run.
- Sudoku: Restart still clears the saved run and starts today's puzzle fresh.

# 2.3.1

- Sudoku: Erase now works on filled cells, Backspace/Delete clears the selected cell, and tapping the same digit again removes it.
- Sudoku: the board now stays perfectly square on narrow mobile screens instead of being vertically compressed.
- Sudoku: the daily puzzle board is centred correctly at small widths.

# 2.3.0

- Sudoku is here: a new daily game with pencil notes, a single Submit check at the end, Easy/Medium/Hard labels, and a verified consecutive-day streak leaderboard.
- See who bookmarked a post: tap the bookmark count in the feedback menu.
- Profiles now have a Reposts tab, so you can see what someone has boosted.
- The composer now shows the name, picture and npub of the account you're posting as.
- Zap invoices now open the wallet properly, and hold-to-zap no longer fires while you scroll.
- Unsupported-kind links now open the correct app-handler URL.
- Detail pages now remount when their URL changes, and the "The fun Nostr client" share card appears on every page.

# 2.2.1

- Feeds no longer get stuck when switching between them. Content already in your local store now appears immediately instead of waiting for the network or a background cache load.
- Notifications open the referenced post right away, even if the worker is busy. Opening a note from a notification now jumps ahead of background feed requests.
- Poll results show cached votes immediately. While a fresh count is loading you get a clear "Loading results…" indicator, and polls with no votes say so instead of showing misleading 0% bars.
- Removed the redundant POLL badge from every poll.
- Much lower background CPU use: the local relay no longer re-verifies duplicate events or re-scans huge follow lists for every cached event, so feeds stay responsive after long sessions.

# 2.2.0

- Your own follow packs: a new "Mine" tab on Packs shows the packs you made and the packs you're in, and updates live.
- Create and edit packs: give a pack a name, description and cover image, and add people by searching who you follow, from suggestions, or by pasting an npub. Edit or delete your own packs from the pack page.
- "Add to pack" on anyone's profile, and "My packs" on your own.
- The composer shows which account you're posting as: your name, picture and npub, even before your profile has loaded. No more guessing when you use several accounts.
- Steadier connections: the app now paces its requests to each relay and respects relay limits, so relays no longer start rate-limiting or blocking it after a while of use. Requests are much smaller, and the same relay is never connected to twice.
- On the web, desktop gets a new layout: a sidebar with your account and Create, the feed in the middle, and a column with search, trending topics, polls closing soon and follow packs.
- On the web, right-click now opens the normal browser menu. Message actions are on a hover button.

# 2.1.1

- Composer: Post now sits in the header, so it stays above the keyboard instead of covering the note or poll fields.
- Preview is now a full editor mode, with a "Preview — how it appears in feeds" banner and an Edit button to go back.
- The composer toolbar is pinned below the editing area, so it can no longer overlap Option 1/Option 2 while you type.
- The preview button is now a standalone round button beside the tool capsule and uses the note/poll color.

# 2.1.0

- Quick reactions: tapping the reaction button now opens a row of emoji to pick from in one tap, with "More reactions" for the full picker. Emoji you pick from the full picker move to the front of your quick row, and you can edit the row (remove emoji, or reset to defaults). Your quick row is saved per account. Long-press still shows who reacted with what.
- Reactions are now published with complete NIP-25 tags, so other clients read them correctly, and +/- reactions display properly.
- Quote posts: the quoted note or poll shows as a clean read-only preview, and the composer toolbar no longer covers text inside the quote dialog.
- Web of Trust is steadier: a slow or partial network fetch can no longer shrink your trusted network. Incomplete runs retry, and larger follow graphs are no longer cut off at 500 contact lists.
- Link previews work again in notes, on both web and Android.
- Shared links to notes, articles and polls now show rich previews (title, description, image) when posted on other sites and apps.

# 2.0.0

A whole new look: **Color Block**.

- Color everywhere: every part of the app has its own color. The header is a bold block of color that holds whatever you're looking at, and moving between Home, Polls, Notes, Explore, Messages, Notifications, Profile and Settings moves through your palette.
- Palettes: choose Festival, Lagoon, Orchard or Prism, or build your own from six colors in Appearance settings. If you used one of the old single-color themes, you've been moved to the closest palette.
- Finishes: paint the color blocks Solid, Gradient, Aurora, Holo, Metallic or Glossy.
- New navigation: a floating bar at the bottom (Home, Polls, Notes, Explore, Saved) with a Create button, plus a new Explore page for Topics, Articles, Music, Movies, Follow Packs and Games. Sub-feeds like Global, Following and Web of Trust are always visible at the top.
- Immersive scrolling: the header and bottom bar slide away while you read and come back as soon as you scroll up.
- Redesigned feed: polls and notes sit on rounded cards. Polls show a POLL tag, and their results fill in the poll color.
- New composer: a cleaner, full-screen editor with a floating toolbar. Adds @ and # buttons, poll templates (Yes/No, Rate it, This or that, Emoji scale), quick presets for when voting ends, spam-protection levels, Enter to add an option, and a warning for duplicate options.
- Fresh coats of paint on profiles, chat, notifications, messages, settings, drafts, games and the music player.

# 1.18.0

- Opens straight to content: the feed now paints from the on-device cache the moment the app starts, instead of showing a loading screen while that same cache sat unread on disk. Every feed benefits — notes, polls, articles, movies, topics, bookmarks, follow packs, profile tabs and direct messages.
- Edge to edge: the app now draws under the status and navigation bars, so the header sits at the very top of the screen and content uses the full display — more like a native app than a page in a frame.
- Cleaner feed: notes are full-bleed now, separated by a hairline instead of being wrapped in bordered cards. Less frame, more content.
- New default font: "System" uses your device's own font, which reads much more at home on Android. The display fonts (Pollerama, Fredoka, Comfortaa, Raleway) are all still there in Appearance settings if you liked them.

# 1.17.0

- Monero zaps (NIP-A3): add your Monero address in Edit Profile and others can zap you XMR — the zap dialog shows a Sats/Monero toggle whenever the recipient has a Monero address, with XMR presets, custom decimal amounts, and a QR code that opens your wallet (Monerujo etc.) with the amount pre-filled. Payment addresses are published as NIP-A3 payto targets (kind 10133), so other NIP-A3 clients can read them too.

# 1.16.0

- Bookmarks: save any note, poll, or article with the bookmark button and find them later on the new Bookmarks page (under the profile menu). Bookmarked follow packs are supported too, and bookmark counts show how many people saved the same thing.
- Mute: mute anyone from the ⋯ menu on a note, comment, or poll (or unmute them from Moderation settings). Muted accounts never trigger notifications and are hidden from comments and likes. Your mute list is private — stored encrypted, readable only by you — and syncs across your devices.
- Web of Trust filters: new Moderation settings let you restrict comments, likes, and notifications to people in your Web of Trust only. Notifications can be filtered separately for the in-app list and for background push. Outside content isn't even fetched for those surfaces where possible, and the Android background notifier applies the same filter using an efficient compact filter.
- Larger web of trust (optional): a new "Expand to 2 degrees" switch in Network settings also pulls the contact lists of your friends-of-friends (top 2,000 by trust), making the network — and the filters above — much more complete. Off by default; applies on the next recompute.
- Fixed a render leak in Moderation settings that stacked listeners on every revisit.

# 1.15.0

- Games: a new Games section with three daily puzzles — 2048, Tetris and a racer. Everyone plays the exact same board and piece sequence for the day, Wordle-style, and you can play offline. Post your run to a daily leaderboard — there's no score-keeping server, so each run records your inputs and anyone can re-play them to verify the score, making the board provably fair.

# 1.14.0

- On-device drafts: save an in-progress poll, note, or comment locally and pick it back up later — autosaves a couple seconds after you stop typing, with a "Draft saved" indicator, and a new Drafts page (reachable from the create page and the feed's floating create button) to review, resume, or delete them. Drafts stay on this device only and are removed once you actually publish.

# 1.13.0

- Profiles now open on Notes by default, split into two tabs: Posts (a person's own notes) and Conversations (their replies), so you can quickly see what someone posts versus how they chime in.
- Your follows now stick: fixed newly-followed accounts disappearing after an app restart. Following and unfollowing now save reliably and show up straight away.
- Follow buttons now show progress: tapping Follow displays a spinner while it's being saved, so you know it's working.
- Fresh set of client tag options to label your posts with, for when you're feeling spicy.

# 1.12.0

- Choose how your posts are labelled: pick which client tag is attached to notes and polls you publish — choose from a list of presets (including Pollerama) or enter your own.
- Calmer comment threads: deeply nested comment and reply chains now stop after a few levels and link out to the full thread on the note's page, instead of endlessly nesting or quietly disappearing.

# 1.11.1

- Articles now render embeds inline (notes, mentions, hashtags, YouTube, video, images, links, emoji) instead of plain text.
- Full-screen images now have Download, Share and Copy-link buttons.
- YouTube embeds show a thumbnail and loading bar while the player starts.
- Comments now show the poll, article or track they're about inline.
- Notifications now say "commented on your poll/article" instead of just "commented".
- Fixed long links and text overflowing the screen on the Notifications and Profile pages.

# 1.11.0

- Add your own songs to playlists on Android: local tracks from your device can now be added to any playlist, right alongside Nostr tracks.
- Download tracks: every track in the Music feed now has a download button — saved straight to your device on Android.
- A fresh coat of paint: every color theme now has a matching accent color, used across the app — the floating create button, sub-navigation, tabs, switches and sliders — so your chosen theme shows up in more places.
- Make your own theme: pick your own primary and accent colors in Appearance settings to build a custom theme.
- Images in comments: attach an image or video to a comment, or paste one straight from your clipboard, and preview your comment inline before you post it.

# 1.10.3

- Playlists: build your own playlists right on your device — no account needed — mixing tracks from Nostr and your own local files. Create, rename, reorder, shuffle, and "play all".
- Add to playlist in a tap: every track in the Music feed now has a quick add-to-playlist button.
- Share your playlists: publish any playlist to Nostr so others can find and play it.
- Playlists from people you follow: a new shelf on the Music feed shows public playlists shared by accounts you follow — open one to play it, see who made it, save your own copy, or zap the creator.
- Fixed playlist tracks getting stuck on "Loading…": tracks now resolve from the relays that actually host them (using the playlist's relay hints), and those hints are saved when you add a track and included when you publish.
- Fixed the Music feed not loading more as you scroll — infinite scroll now pulls the next page when you reach the end.
- The playlist shelves now scroll away with the feed instead of staying pinned to the top.
- Fixed the volume slider crashing playback when device storage was full.

# 1.10.0

- New Music feed: discover tracks from across Nostr and from people you follow, with a built-in player. A mini player docks at the bottom and keeps playing as you move between feeds.
- Background playback on Android: music keeps playing when you leave the app or lock the screen, with play/pause/skip controls on the lock screen and notification, plus headphone-button support.
- Volume control: set the playback volume right from the mini player, and it's remembered for next time.
- Play your own music: browse and play the audio already on your device (Android), or add local files in the browser.
- Search now finds more: full-text search across the network returns notes, profiles, and polls.

# 1.9.5

- Direct messages now arrive on time on Android: gift-wrapped DMs (which carry a randomized, sometimes back-dated timestamp) were being skipped by the background notifier, so messages could show up days late or not at all — they're now caught and notified as they land.
- DMs deliver and sync more reliably: your message inbox relays are now used specifically for messages, separate from your feed relays, so conversations stay in real time without dragging your whole feed onto a small inbox relay.
- Messages and posts that can't reach a relay are no longer lost — they're queued and re-sent automatically when the connection comes back. Network settings now show pending/failed deliveries (with a Retry button) and an online indicator.
- Tap a reaction again to remove it: react with an emoji and tapping it once more takes it back (the picker also highlights the reactions you've already added so you can clear them).
- Poll response notifications now tell you what the person chose, not just that they responded.
- Fixed not being able to tap anything above the floating create button.
- Fixed the Interests / topic feeds freezing the app while they loaded.

# 1.9.4

- Trust scores: profiles now show a "Trust score" — how many of the people you follow also follow them — surfaced as a network chip, so you can gauge a stranger at a glance.
- New "People you may know" rail: follow suggestions drawn from your web of trust (people followed by those you follow), ranked by how many of your follows follow them.
- Network settings now show your web-of-trust size and last computed time, with a button to recompute it on demand.
- Trust scores and recommendations are computed in the background by the web-of-trust worker, so they don't block the app.

# 1.9.3

- Fixed a crash on launch.
- Fixed the Home feed sometimes failing to load.

# 1.9.2

- Fixed the Home and Notes feeds (and any "Following"/"Network" view) sometimes showing nothing on launch or resume — your follow list is now cached and available instantly, independent of the sync engine.
- Notes shared inside DMs now load reliably, fetching the referenced note from relay hints even when you don't follow the author.
- New Network settings: see your relay connections, cache size, and sync state at a glance, with controls to reconnect or clear the local cache.

# 1.9.0

- New on-device relay engine: a built-in local relay now stores everything you've seen and answers the app from local cache first, so feeds, profiles, and threads load instantly — even offline — and stay in sync with the network in the background.
- All relay traffic (reads and writes) now flows through this engine off the main thread, so the app stays smooth and responsive even while it's busy syncing.
- Faster repeat visits: notes, profiles, reactions, and zaps you've already loaded come straight from local storage instead of re-fetching from relays each time.
- Fixed a Zap notification issue on Android.

# 1.8.21

- Zap notifications: you now get a push when someone zaps you, with the sats amount, on Android.
- Hold-to-zap: press and hold the zap icon to ramp the amount up — release to open the zap dialog preloaded with that amount (a quick tap still opens it at the default).
- Notifications now use people's names instead of raw keys — "Alice mentioned you", "Alice zapped you ⚡", "Alice reacted to your post" — falling back to a short key only when the profile isn't cached yet.
- Grouped reactions read more naturally: a single reactor is named ("Alice reacted to your post"), while several collapse into one "5 new reactions".

# 1.8.20

- New unified Home feed — notes, polls, and articles in a single stream — is now the default landing screen. Scope it to people you Follow or your wider Network (web of trust); replies are filtered out so it stays a feed of top-level posts.
- Movies feed now waits for relays to finish responding (EOSE) instead of cutting the batch off after a few seconds, so busy relay pools return the full set of titles.
- Topic feed tabs renamed for clarity: "Interests feed", "my topics", and "discover topics".
- Mobile sub-navigation now includes the Home feed (Following / Network), and the Notes "Discover" tab is labeled "Network".
- Theme updates: themes now carry a secondary accent color that flows through the app.

# 1.8.18

- Profiles now show your web of trust: an "In your wider network" badge and a "Followed by … you follow" row showing which people you follow also follow them.
- New notes are surfaced in the speed dial with a notification dot, and no longer pop into the feed on their own — they're buffered and dropped into their natural spot only when you tap "+N", so the feed never jumps under you.
- Global search now also finds people from your contacts and lists them first.
- Long-lived tabs that quietly lost their relay connections now reconnect automatically; the speed-dial refresh reconnects too.
- Web of trust now computes in the background with a progress indicator instead of freezing the app, and the result is cached.
- Reposting a poll now shows up in more clients, and poll reposts match the cleaner notes repost style.
- The Pollerama logo follows your theme — the wordmark uses your selected font and its colors track light/dark and the accent color.
- The selected accent color is now clearly marked in Appearance settings.
- Fixed the notes feeds not loading (and the refresh button doing nothing) when the web of trust was empty or stale.

# 1.8.15

- Movable action buttons can now snap to the vertical middle of the left/right edge, not just the corners.
- Tap the reaction emojis next to a post to open the full reactions breakdown.
- Four new color themes: Midnight, Crimson Noir, Steel Noir, and Amber Noir.
- Smarter image previews in notes — portrait images get a taller box (no more thin cropped slices), and lightbox tap-to-close behaves correctly.
- Following / Reacted / Zapped feeds keep listening after a timeout, so notes from slow or flaky relays still stream in instead of getting stuck on an empty/Retry screen.
- Emoji picker opens instantly and works offline — it now uses your device's native emojis instead of fetching them each time.

# 1.8.14

- Chat UI: emoji picker, movable action buttons, and assorted chat view fixes.
- Easier topic discovery in feeds.
- Optional "Pollerama" client tag on published events (Settings → General). Off by default.

# 1.8.13

- Fix NIP-55 (Amber) sign-in not dismissing the login modal.
- Fix login modal popping up automatically while already signed in.
- Stop external signer (Amber / NIP-46 bunker) approval prompts on cold start — signed-in users now resume silently from cached session state. Ncryptsec users still get the passphrase prompt by design.

# 1.8.11

- Replace SignerManager with @formstr/signer
- Encrypt all raw nsecs with passphrase encrypted nip-49. App doesn't store any nsec in raw form anymore.
- Fix Remote Signer flows.
- Add QR Code logins for signer.
- Prompt to sign in for logged out users when required.

# 1.8.7

- Fix stuck feeds

# 1.8.5

- Add zapped by following feed.
- Fix Account Switch issues.
- Fix notification renderer issues
- Load User Feeds from users outbox relays.

# 1.8.3

- Add Edits interoperable with Amethsyt
- Add Articles Feed
- Add articles on user profiles
- Fix profile navigation issues on follow packs feeds.

# 1.8.2

So many fixes.

- Fix Account switch behavior
- Fix zaps confirmation
- Move to more secure storage for Raw nsecs and DMs cache.
- Fix Profile click through on all pages
- Fix Rating comments and better UX.
- Fix Visibility issues in Profile and Movie Pages.

# 1.8.1

- Fix User profiles in header menu
- Add npub to profile switcher

# 1.8.0

- Add multi account support!

# 1.7.8

- Different colors for community rating vs users own rating.
- Fixed follow-pack bookmark bug.
- Fixed note referencing bugs.
- Ratings gesture now waits to hold before being activated, preventing accidental ratings while scrolling.
- Visibility uplift for some buttons.

# 1.7.7

- Add a notification customizer while replying to threads.
- Fix missing notifications and refresh notifications when visiting notif screen.

# 1.7.6

- Rating UI Uplifted
- Fix App Search
- Fix Initial Feed loading in topics, Following and Reacted Feeds.
- Move Settings to a new screen

# 1.7.5

- Add Movie Search
- Fix publish on Ratings on DMs
- Fix Stale relay connections

# 1.7.4

- Add System wide PIP.

# 1.7.3

- Fix movie feed
- Add wikidata as fallback for movie metadata.

# 1.7.2

- Notifications Cleanup: Filter user include, reposts , comments (1111)
- Fixed Zaps
- Added Unfollow
- random UI colors for new users

# 1.7.0

- Chose your own Fonts and Colors!
- Fixes slowness in loading poll results

# 1.6.1

- Websocket cleanup for mobile devices
- Better performance on lower powered device.
- Relay analyis i now more meaningful on mobile

# 1.6.0

- Add Follow Packs!
- You can now filter poll results with follow pack!
- Added Relay analysis in settings
- See which relays a post was found on!
- See details of relays published on and errors while posting notes/polls/DMs

# 1.5.2

- Make pollerama gossip compliant
- Accessibility for copy-paste is increased
- Performance Issues fixed
- Image accessibility increased

# 1.5.1

- Complete UI Overhaul
- Add NIP05 badges
- Reconnect to relays on app suspends.

# 1.4.5

- Add Reporting
- Fix Ollama issues

# 1.4.4

- Revert AI setting to ollama directly
- Fix blank page isue when person goes back from profile page

# 1.4.3

- Fix feed issues
- Fix unncessary reloads
- added relay indicator
- Added pull to refresh on all feeds

# 1.4.0

- Add PIP video player for uninterrupted 24/7 video streaming.
- Fix feed issues
- Add method to upload files

# 1.3.0

- Add Search
- Add notifications

# 1.2.15

- Bug fix: fixed an issue where the feed load interrupts reading experience.

# 1.2.11

- DM UI gets an uplift, added swipe to reply, hold to react gestures
- better UI for visibility
- Relay accept/reject feedback on new messages.
- Optimized Share with Modal
- Better Poll UI

# 1.2.0

- Added DMs
- Added share post to DMs button
- Feedback Menu UI uplift
- Various UI fixes

## 1.1.2

- Added User Profiles
- Smoothened relay interactions
- Bettered Zap Modal
- Fix Contacts

**For Users:**\
Join a community-driven platform where your voice matters—no censorship, no ads, just pure peer-to-peer interaction.

**Get Started:**

- **Web:** [pollerama.fun](pollerama.fun)
- **Android:** Available on Google Play
- **GitHub:** [](https://github.com/abh3po/nostr-polls)<https://github.com/abh3po/nostr-polls>
