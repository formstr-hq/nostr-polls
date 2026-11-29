# Chess — single-player, multiplayer, and verifiable Elo

Chess is available at `/feeds/games/chess` and from the Games feed. It has two
independent parts:

- **Practice** — a complete legal chess game against a deterministic computer
  opponent. Unrated. The game is recorded locally; the player may publish a
  replayable training event or copy the PGN.
- **Rated multiplayer** — a two-player game whose moves and result are signed
  Nostr events. Elo is recomputed from the certificate chain by any client; no
  server holds a rating. Rule-derivable results (checkmate, stalemate, draw by
  rule) are **self-proving**: one player's certificate plus the signed move log
  is enough. Resignations and agreed draws need both players to sign the same
  result. Rated games are **not trust-gated**: private-link, direct, and casual
  games can be started with anyone. When available, the joiner records both
  kind-3 contact snapshots and the client applies a shared-follow trust weight
  when calculating Elo. The leaderboard defaults to a “My Web of Trust only”
  view.

Rules (castling, en passant, promotion, check/checkmate, stalemate, 50-move,
threefold repetition, insufficient material) come from `chess.js`. The chess
code lives in `src/games/chess/`.

## Routes

| Route | Purpose |
| --- | --- |
| `/feeds/games/chess` | Hub: practice, multiplayer, ratings |
| `/feeds/games/chess/bot` | Practice vs computer |
| `/feeds/games/chess/multiplayer` | Lobby: my games, open challenges, new game |
| `/feeds/games/chess/game/:gameId?host=<pubkey>` | One live/finished game |
| `/feeds/games/chess/ratings` | Verified leaderboard, my chain, player lookup |

`?host=<pubkey>` pins the game screen to the creator's challenge event. The
game id is derived from the creator and random bytes, but once it is public a
third party could publish a challenge with the same `d` tag and an older
`created_at`. The host parameter prevents that from hijacking a shared link:
the game screen ignores events authored by anyone else when the parameter is
present.

## Nostr kinds

| Kind | Range | Replaceable? | Description |
| --- | --- | --- | --- |
| `1077` | regular | no | One chess move. Immutable so move lists are never collapsed. |
| `33405` | addressable | yes (`d = gameId`) | Challenge. Author is the creator and plays White. |
| `33406` | addressable | yes (`d = gameId`) | Join/accept. Author is Black. |
| `33407` | addressable | yes (`d = gameId`) | Result certificate, one per player per game. |
| `33408` | addressable | yes (`d = gameId`) | Practice/training replay record (unrated). |

`d = gameId` on the addressable events gives one live challenge update, one
join, and one result certificate per author per game. Move events deliberately
use a normal kind: putting them in the 30000–39999 range would make them
replaceable and destroy the move list.

## Challenge (kind 33405)

Published by the creator. The creator is White.

```json
{
  "kind": 33405,
  "tags": [
    ["d", "<gameId>"],
    ["g", "<gameId>"],
    ["t", "chess"],
    ["game", "<gameId>"],
    ["white", "<creatorPubkey>"],
    ["black", ""],
    ["rated", "true"],
    ["status", "open"],
    ["p", "<creatorPubkey>"],
    ["rating", "1200"],
    ["rating_prev", "genesis"],
    ["rating_seq", "0"],
    ["contact_event", "<creator kind-3 event id>"],
    ["contact_created_at", "1760000000"]
  ],
  "content": "optional challenge message"
}
```

- **Private link** (default): `black` is empty, the `chess-open` topic is
  omitted, and the game is not listed publicly. Anyone with the link can accept
  (first join wins). Rated or casual.
- **Direct to a friend**: `black` is the invited pubkey and the `chess-open`
  topic is omitted. Only that pubkey can accept. Rated or casual.
- **Open challenge**: `black` is empty and the `chess-open` topic is present;
  the game appears in the public lobby and anyone can accept. Rated or casual.
- `status` becomes `cancelled` when the creator republishes the addressable
  event. Cancelling removes the open topic.
- `rating`, `rating_prev`, `rating_seq` are the creator's **rating anchor**:
  current rating, id of the previous result certificate (or `genesis`), and the
  number of completed rated games (0 for a debut). These values are frozen at
  game start and used in the result certificate.
- `contact_event` is the creator's own kind-3 snapshot. It is optional. Trust is
  not a gate: the joiner computes the proof from both players' snapshots (or
  the game is rated with the default trust weight).

## Join (kind 33406)

Published by the accepting player. Only one join can be canonical: the earliest
valid join wins. For a direct challenge only the invited pubkey may join. A
private link and an open challenge accept the first valid join.

```json
{
  "kind": 33406,
  "tags": [
    ["d", "<gameId>"],
    ["g", "<gameId>"],
    ["t", "chess"],
    ["game", "<gameId>"],
    ["white", "<creatorPubkey>"],
    ["black", "<joinerPubkey>"],
    ["p", "<creatorPubkey>"],
    ["p", "<joinerPubkey>"],
    ["rated", "true"],
    ["rating", "1200"],
    ["rating_prev", "genesis"],
    ["rating_seq", "0"],
    ["contact_event", "<joiner's pinned kind-3 event id>"],
    ["contact_created_at", "1760000000"],
    ["peer_contact_event", "<creator kind-3 event id>"],
    ["peer_contact_created_at", "1760000000"],
    ["opponent", "<creatorPubkey>"],
    ["trust_score", "5"],
    ["mutual", "true"]
  ],
  "content": ""
}
```

The joiner's rating anchor is part of the join event. The joiner computes the
WoT proof from the creator's contact snapshot (pinned on the challenge or
fetched as the creator's latest) and their own snapshot. The proof is recorded
for client-side Elo weighting; it never blocks the join.

## Move (kind 1077)

One event per ply, signed by the player whose turn it is.

```json
{
  "kind": 1077,
  "tags": [
    ["g", "<gameId>"],
    ["ply", "0"],
    ["move", "e2e4"],
    ["fen", "<FEN before the move>"],
    ["p", "<opponentPubkey>"],
    ["t", "chess"]
  ],
  "content": ""
}
```

`move` is UCI: `from` + `to` + optional promotion piece (`e7e8q`). Ply 0 is
White's first move. A verifier replays the moves from the initial position and
requires:

1. The ply tag equals the move's zero-based index.
2. The author is White on even plies and Black on odd plies.
3. Every move is legal in the current position.
4. There are no duplicate or missing plies.

## Result certificate (kind 33407)

A rule-derivable result needs **one** certificate; the signed move log proves
the outcome. A resignation or agreed draw needs **two** certificates with
identical `content` (one from each player). The content is canonical JSON:

```json
{
  "v": 1,
  "game": "<gameId>",
  "white": "<whitePubkey>",
  "black": "<blackPubkey>",
  "result": "1-0" | "0-1" | "1/2-1/2",
  "reason": "checkmate" | "stalemate" | "insufficient" | "fifty" |
            "repetition" | "resignation" | "agreement",
  "resignedBy": "w" | "b",
  "moves": "<lastMoveEventId or empty string>",
  "moveCount": 42,
  "rated": true,
  "ratings": {
    "whiteBefore": 1200,
    "blackBefore": 1180,
    "whiteAfter": 1208,
    "blackAfter": 1172
  },
  "prev": { "white": "genesis", "black": "<previous cert id>" },
  "seq": { "white": 0, "black": 12 },
  "contact": {
    "white": "<white kind-3 event id>",
    "black": "<black kind-3 event id>",
    "whiteCreatedAt": 1760000000,
    "blackCreatedAt": 1760000000
  },
  "trust": { "sharedFollows": 5, "mutual": true }
}
```

- `resignedBy` is present only for `reason = "resignation"`.
- `moves` and `moveCount` bind the result to the exact move log. A verifier
  rejects a certificate that points at a different final move or count.
- `ratings` and `prev`/`seq` are copied from the two anchors frozen in the
  challenge and join events. They are not recomputed at result time, so two
  players can sign the same document even if one of them closes the app and
  returns later.
- `contact` pins the two kind-3 contact-list snapshots that prove the WoT
  handshake. `trust.sharedFollows` is the number of shared follows outside the
  pair, and `trust.mutual` is the mutual-follow check.
- `rated = false` games omit `contact`/`trust` and are ignored by the Elo
  chain. They still provide a public, replayable game record.

The event tags mirror the important fields (`result`, `white`, `black`,
`reason`, `rated`, `move_count`, `last_move`) for filtering/display; `content`
is authoritative. For a mutual result both players sign identical content; for
a board-proven result the verifier replays the moves and compares the single
certificate to the forced board result.

## Result verification

For a game with a challenge, join, move list, and result certificate:

1. Recompute the game from the initial position using the moves (above).
2. If the board is checkmate/stalemate/draw by the rules, the certificate's
   `result` and `reason` must match the board.
3. If the board is not over, only `resignation` or `agreement` are allowed.
   A resignation must name who resigned and the winner must be the other side;
   an agreed draw must be `1/2-1/2`.
4. `moveCount` must equal the number of move events, and `moves` must equal the
   last move event id.
5. For rated games, the certificate's `ratingsBefore`, `prev`, and `seq` must
   match the challenge/join anchors exactly.
6. If the certificate carries `contact`/`trust`, fetch the two kind-3 events,
   verify their authors, and recompute the shared-follow score. A certificate
   that lies about its proof is rejected. If the proof is unavailable or the
   game has no proof, the game is still valid and uses the default trust
   weight.
7. The certificate's Elo arithmetic must match the protocol formula using the
   verified trust weight (or the 30% default).

Checkmate, stalemate, and automatic draw results are **self-proving**: a
verifier replays the signed moves and reaches the same result, so one
certificate is enough. The client may auto-countersign when both players have
the game open (useful for both players' chains), but this is not required.
Resignation and agreed draws are never auto-signed: they need explicit action
from both players.

## Elo chain

- Starting rating: **1200**.
- K-factor: 40 for games 0–9 completed, 20 for 10–29, 10 from 30.
- Trust weight: `max(0.3, min(1, 0.3 + 0.7 × (sharedFollows / 10)))`. Games are
  not blocked; a missing proof uses the 30% floor, 3 shared follows ≈ 51%,
  and 10+ shared follows gets the full K-factor.
- Effective K: `K × trustWeight`.
- Expected score: `1 / (1 + 10^((opponent − self) / 400))`.
- New rating: `old + round(K × trustWeight × (actual − expected))`, where
  actual is 1/0.5/0.

Each player's rated history is a linear chain:

- The first certificate has `prev = "genesis"`, `seq = 0`, and
  `ratings.before = 1200`.
- The next certificate's `prev` is the previous certificate's event id, its
  `seq` is the previous `seq + 1`, and its `before` rating equals the previous
  `after` rating.
- If the opponent's certificate for the same game exists, it must have
  identical content. If it does not exist, the game is accepted only when the
  signed move log forces the claimed result (checkmate/stalemate/draw by rule)
  and the challenge/join anchors are valid. In that case the opponent's
  pre-game rating is taken from their signed join anchor; their own chain
  includes the game once they publish their certificate.
- Both sides' Elo deltas must check out.

Verification walks a player's certificates, validates the links and both
sides' arithmetic, replays single-certificate games to prove board results,
and returns the final rating plus wins/draws/losses. A fork (two certificates
with the same `prev`/`seq`), an orphan, a missing countersignature for a
resignation/agreed draw, or tampered arithmetic marks the chain **unverified**.

The client warns against starting a second rated game while one is active. This
keeps the chain linear: a game's anchors are frozen when it starts, so a
different rated game finishing in between would make the old anchors stale.
Unrated games can run in parallel with no effect.

## Practice / training record (kind 33408)

Unrated games against the computer are published as addressable training
records:

```json
{
  "kind": 33408,
  "tags": [
    ["d", "<gameId>"],
    ["g", "<gameId>"],
    ["t", "chess"],
    ["game", "<gameId>"],
    ["result", "1-0"],
    ["player_color", "w"],
    ["bot_depth", "2"],
    ["move_count", "37"],
    ["p", "<playerPubkey>"]
  ],
  "content": "{\"v\":1,\"game\":\"…\",\"seed\":\"…\",\"player_color\":\"w\",\"bot_depth\":2,\"result\":\"1-0\",\"moves\":[\"e2e4\",…],\"fen\":\"…\"}"
}
```

`moves` is the human's UCI input log. The bot is deterministic, so replaying
the log with the same seed and bot settings reconstructs the entire game. This
is a record of the practice game, not a rated result.

## Encrypted private games

The **Encrypt moves** option on a private link or direct challenge puts a random
32-byte key in the URL fragment (`#k=<hex>`). Browser URL fragments are never
sent to the server, so the link preview can still resolve the challenge and the
creator's profile without seeing the key.

- **Encrypted + casual** — move ciphertext stays private forever. The public
  result certificate still records the result metadata (players, win/loss), but
  it omits the key and the moves cannot be replayed by a third party. The
  players can read the game because they have the link.
- **Encrypted + rated** — moves are encrypted during play. When the rated result
  is signed, the result certificate includes the key so verifiers can decrypt the
  move log and replay the game. This is the privacy/verifiability tradeoff:
  private while playing, public after the result.

Encryption is `XChaCha20-Poly1305` from `@noble/ciphers` with a fresh 24-byte
nonce per move. The key is stored in `localStorage` per game so reloading or
opening the game from the lobby (without the URL fragment) still works on that
device. The invite link is the source of truth for other devices.

For encrypted games, **Post invite** is disabled: publishing the link in a
public note would publish the key. Use **Copy link** and send it privately.

The challenge/join events still reveal the players' pubkeys, the game id, the
rated/casual flag, and that a game exists. Only the move contents are encrypted.

## Invite links and link unfurls

A game is shareable at:

```
https://<site>/feeds/games/chess/game/<gameId>?host=<creatorPubkey>
```

The `host` parameter pins the creator, so a forged challenge with the same
`d` tag cannot hijack the link. The gateway (`server/index.mjs` +
`server/resolve.mjs`) resolves the kind-33405 challenge and the creator's
kind-0 profile for this route and injects Open Graph/Twitter tags:

- Private link / direct challenge: **"Daniel is challenging you to a game of chess"**
- Encrypted private/direct challenge: **"Daniel is challenging you to a private encrypted game of chess"**
- Open challenge: **"Daniel is looking for a chess opponent"**

A **private link** is the default creation mode: no opponent npub is needed,
the game is not listed publicly, and the first person with the link can accept.
A **direct challenge** additionally pins the invited npub. An **open challenge**
is listed publicly and anyone can accept. All three can be rated or casual;
trust is applied client-side.

The description includes whether the game is rated or casual, and the page
uses the normal Pollerama fallback card for the image. The same tags feed the
in-app link-preview card, so posting the invite as a kind-1 note unfurls with
the challenger's name.

The game screen shows an **Invite via link** card to the challenge creator,
with a read-only URL, a copy button, and a "Post invite" button that publishes
a kind-1 note carrying the link.

## Leaderboards

- The rated **All-time** leaderboard resolves recent/all result certificates
  (bounded by the worker's per-request limit), fetches each player's full
  certificate history, and verifies every chain and any WoT proof before
  showing a rating. A 90-day view is also available.
- The protocol does not gate play by trust. The client applies trust weights
  when calculating Elo and defaults the leaderboard to **My Web of Trust only**
  when the viewer has a WoT, so unknown clusters can be hidden.
- Per-player match history shows W/D/L, rating deltas, and the shared-follow
  trust score for each rated game.

## Limitations / deliberate scope

- **No clocks.** Games are untimed. The result format has room for a time
  control later.
- **No anti-engine.** A player can use an engine. The protocol proves the
  result is consistent with the signed moves, not that a human chose them.
- **Sybil/collusion.** Games are not blocked by trust, so a throwaway pair can
  still play and produce a chain. The client-side defense is the trust weight
  (thin/no proof moves Elo at 30%) and the default **My Web of Trust only**
  leaderboard filter, which hides accounts outside the viewer's social graph.
  This is strong social proof for the viewer's own Elo view, not an absolute
  proof of personhood.
- **One active rated game per player** is the supported model. The lobby warns
  and disables rated starts while another rated game is active, but the
  protocol cannot prevent a modified client from forking its own chain (the
  fork is detected by verifiers).
- **Open challenge joins** are first-come-first-served. Direct challenges to a
  named pubkey are restricted.
- **Move spam** can poison an open game (a third party cannot sign as either
  player, but a participant can publish a duplicate/gap ply). The game screen
  marks such a log invalid rather than guessing.
