# Coo — an AI chat agent in an Internet Computer canister

<div align="center">
  <img src="overview.png" alt="Coo ICP" width="100%" />
  <p>
    <strong>A chat agent whose backend is one Rust canister on the Internet Computer. Replies come from Llama 3.1 8B through the Internet Computer's LLM canister; you sign in with Internet Identity.</strong>
  </p>
</div>

**Frontend:** https://4res3-liaaa-aaaas-qdqcq-cai.icp0.io/
**Backend (Candid UI):** https://a4gq6-oaaaa-aaaab-qaa4q-cai.raw.icp0.io/?id=4wfup-gqaaa-aaaas-qdqca-cai

| Canister | Mainnet ID |
|----------|------------|
| Backend  | `4wfup-gqaaa-aaaas-qdqca-cai` |
| Frontend | `4res3-liaaa-aaaas-qdqcq-cai` |

This README describes version **0.7.0** of the canister, and the frontend as it is in this repository. What changed since
0.6.0 is at the end.

## What it is, and what it is not

- **The canister** (`src/eliza_backend`, Rust) keeps one conversation per signed-in caller, builds each model
  request, and guarantees that a message is saved at most once however often it is re-sent.
- **The model** is not in this canister. Each message is an inter-canister call to DFINITY's LLM canister
  (`w36hm-eqaaa-aaaal-qr76a-cai`, Llama 3.1 8B). How and where that canister runs inference is outside this
  repository, so "on-chain" here means: your messages go from your browser to canisters on the Internet Computer
  and nowhere else that this code controls.
- **The frontend** (`src/eliza_frontend`, React) is served by an asset canister.
- **Character format** — a name, a system prompt, bio lines and style lines — is inspired by
  [elizaOS](https://github.com/elizaOS/eliza). Coo is an independent Rust implementation; it contains no elizaOS
  code and does not run the elizaOS runtime.
- **Administration is centralised.** Whoever controls the canisters can replace their code, change the character
  and read the stored conversations. Conversations are not encrypted.

Earlier versions also contained multi-chain wallets, social posting, an OpenAI provider and more. All of that was
removed (most of it never worked); what is described here is what the code does.

## Limits

Every limit is enforced by the canister (`src/eliza_backend/src/limits.rs`).

| What | Limit | When it is reached |
|------|-------|--------------------|
| Message | 4 000 bytes (UTF-8) | refused (`Invalid`) |
| Saved reply | 16 000 bytes | cut |
| Conversation | 50 turns (25 exchanges) | oldest turns are dropped |
| Model request | 10 messages, 9 000 bytes; system message always first | older turns are left out or shortened |
| Stored conversations | 32 MiB counted, 100 000 entries | the conversations changed least recently are removed (reading one does not count) |
| Chats in progress, all callers | 20 | `Busy` |
| Model calls per minute, all callers | 60 | `Busy` |
| One model call | 300 s | `Failed`; nothing is saved |
| Character | name 64 B, system prompt 2 000 B, 8 bio lines × 200 B, 8 style lines × 100 B, 3 000 B combined | refused |

### Known gaps — read before relying on it

- **No admission control.** Anyone can create identities for free, so the limits above are over all callers, not
  per person. Someone who wants to can keep the 20 slots or the 60 calls per minute busy, so that everyone else
  sees "Coo is busy", and can push other people's idle conversations out of storage by filling it. What they
  cannot do: grow the canister's state without bound, make upgrades fail, or get a message saved twice. A captcha,
  an allow-list or payment would be needed to stop the rest; none is implemented.
- **The limits bound model calls and storage, not cycles.** The canister pays for every update call it accepts.
  `canister_inspect_message` refuses anonymous callers, oversized arguments, non-controller administration and
  queries sent as updates before they are paid for — except `get_conversation` and `get_message_status` from a
  signed-in caller, which may be sent as updates to get an answer certified by the subnet (the frontend reads its
  conversation that way when a query's answer is older than what it has seen). A signed-in caller's well-formed
  calls are paid for even when they end in `Busy`.
- **History is best effort.** When storage is full, cleared conversations go first, then the conversation that has
  not changed for the longest time (reading it does not count). Its owner then finds it empty.
- **`Clear` empties the conversation in the canister's working state, nothing else.** The copy of the state that
  `pre_upgrade` wrote to stable memory at the last upgrade stays there until the next upgrade writes over it (and
  where the next saved state is shorter, the end of the old copy remains after it); snapshots keep theirs. A
  controller can read all of these.
- **After a snapshot is loaded (a rollback), a tab that was waiting for an answer at that moment** can, in a rare
  order of events (that answer, from before the rollback, arriving after another tab has noticed the rollback),
  believe the conversation is further along than it is. It then skips its quick re-syncs after a reply, and reads
  through consensus when it loads, until it is reloaded or signs in again, when it is put right.
- **What the browser keeps after sign-out.** In localStorage: the revision floors, keyed by canister and principal
  (`coo:floor:<canister>:<principal>`, and `coo:revision:<principal>` from versions before 0.7.0). They show which
  principals used this browser; they are kept on purpose, so that a conversation older than one this browser has
  seen is never shown, and are not removed by signing out. Also a random marker that changes on every sign-out
  (`coo:signed-out`). The session's key and delegation (IndexedDB, `auth-client-db`) are deleted; a
  list of up to 50 names of earlier sign-out marks, which contain the time, can remain there. When the deletion fails,
  the session and its `coo:session-ended:…` mark stay until the next page load (see "Signing out ends the session"
  below).
- **A clear whose answer never arrives can let the conversation from just before it show for a few seconds.** What
  holds: a tab that receives the clear's answer shows the cleared conversation and never an older one, and any
  answer below this device's floor is refused in every tab. But the floor a clear raises before it is sent is a
  lower bound — one past the revision the sending tab knew — not the clear's own revision. If the tab that sent the
  clear is closed before the answer arrives (or in the instant after sending, before the raised floor has been
  stored), this device may not know that revision. For the few seconds a replica can lag, another tab or a reload
  can then show the conversation as it was just before the clear: when another tab of the same user saved a message
  between the clear being sent and running (that conversation sits exactly at the raised floor), or finished a load
  in that moment (its read through consensus found the old revision and put the floor back). It is put right once a
  read reaches a replica that has caught up — normally within seconds — or by any read through consensus. A message
  sent meanwhile meets a `Conflict` and the thread is read again, but if that read too comes from a replica still
  behind, it can show the same conversation once more. Closing this completely would need the clear to carry a
  request id and a status, as `send_message` does — a change to the canister's interface.
- **Signing out ends the session in this browser only.** The delegation Internet Identity issued stays valid until it
  expires (8 hours are asked for); it is deleted here, together with the key it is for, which cannot be exported. From
  the moment of signing out it is also marked (localStorage, `coo:session-ended:…`), so it is not restored even if the
  deletion fails or the page is closed before it. `@icp-sdk/auth` 12 can revoke a session at Internet Identity, but its 5-minute delegations are judged by the
  device's clock while the replica allows no difference, so a clock that is a little slow has calls refused every few
  minutes. That is why the app uses `@icp-sdk/signer` directly (`src/lib/iiAuth.ts`, `src/lib/iiWindow.ts`).
- **Not tested automatically: Internet Identity itself.** The browser tests sign in at a stand-in that speaks the same
  protocol. The delegations it issues are real, and the
  local replica checks them. The browser's pop-up blocker is not exercised. Before a release that touches signing in, check with a real
  account that the principal is unchanged, and sign in on an iPhone and an Android phone (slowly, too: the app's page is
  suspended while Internet Identity is in front).
- **Operator risk.** The canister's controller is a single key. Keep it in an encrypted dfx identity or a hardware
  wallet; `dfx` warns when a plaintext identity is used on mainnet, and that warning should not be silenced.

## Run it locally

Needs [dfx](https://internetcomputer.org/docs/building-apps/getting-started/install) 0.30.2, Rust (the toolchain in
`rust-toolchain.toml` is installed by rustup on first use) and Node 22.12 or a later 22, 24, or 26 and newer — what
the test runner (vitest) supports; 23 and 25 are not (`.nvmrc` says 24).

```bash
make setup           # wasm target, npm ci
make deploy-local    # local replica, Internet Identity, backend (fallback provider), frontend
```

The LLM canister exists only on mainnet. A local deployment uses the **fallback provider**, which echoes the start
of your message and says so.

Signing in with Internet Identity does not work locally: `dfx deps` deploys its backend canister, and the pages are in
a separate frontend canister that is not part of this setup. Use `?dev-identity` (below) instead.

Just the UI, without a replica: `cd src/eliza_frontend && npm run dev`, then open
`http://localhost:5173/?mock=chat` (other states: `signedout`, `empty`, `rich`, `slow`, `error`, `busy`, `offline`,
`lostreply`, `inprogress`, `historyerror`, `expiring`, …; see `src/dev/mockBackend.ts`). The real client against a
local canister, without Internet Identity: `http://localhost:5173/?dev-identity`. The mock exists in the dev server
only. `?dev-identity` works on a local host only, in the dev server and in the bundle that `make e2e-local` builds for
its own test (and deploys to the local replica only); `make build`, `make build-ic` and CI fail if a bundle contains
either.

### Tests

| Command | What it runs |
|---------|--------------|
| `make test` | canister unit tests, frontend type check and unit tests |
| `make test-canister` | the above for the canister plus PocketIC integration tests, including the upgrade from the version deployed on mainnet and from 0.6.0 (each built from its commit) and an upgrade at the full storage budget |
| `make e2e` | browser tests against the mock (Chromium and WebKit) and the accessibility check; needs `npm run dev` running |
| `make e2e-local` | the real client, served by the local asset canister under the security headers it sends in production: signing in at a stand-in for Internet Identity (Chromium and WebKit), queries, update calls and the certified read, failing on any Content-Security-Policy violation or console error; and the headers themselves. `scripts/e2e-local.sh` puts the normal bundle back afterwards, also when it is interrupted |
| `make check` | formatting, clippy, and that the Candid file and the generated bindings match the code |

First time: `cd src/eliza_frontend && npx playwright install chromium webkit`.

## Deploying to mainnet

### First installation

```bash
make install-ic      # refuses if the canisters already have code; asks; builds; `dfx deploy --network ic --mode install`
dfx canister update-settings eliza_backend --wasm-memory-limit 512MiB --network ic
```

`make install-ic` first asks mainnet (read only) whether the canisters in `canister_ids.json` already have code, and
stops if they do: a first installation would replace them without a snapshot. The deploy itself is in install mode,
which the Internet Computer refuses for a canister that has code (`canister is not empty`), so code installed after
that check is not replaced either. A canister that runs is upgraded with
`make upgrade-ic`. The ids in this repository's `canister_ids.json` are this project's own; a fork removes them before
its first installation (`docs/BUILD_YOUR_OWN_AGENT.md`).

A fresh canister uses the on-chain model and the default character. The Wasm memory limit keeps a runaway heap
from reaching the point where the canister can no longer be upgraded. It applies to update calls and to
`post_upgrade`, not to `pre_upgrade`. 512 MiB is about four times the most the tests measure — 117 MiB, while a
store at its full budget is being saved (`make test-canister` prints the numbers for several shapes of state).

### Upgrading a canister that holds conversations

Conversations live in the heap and cross an upgrade through `pre_upgrade` → stable memory → `post_upgrade`.

```bash
make test-canister   # includes the upgrade from the deployed version
make upgrade-ic      # scripts/upgrade.sh ic — the steps below, stopping at the first problem
```

What the script does, and what to check:

1. Builds the backend and shows `health` of the running canister and the hash of its module. If the canister
   already runs this build, it stops here: there is nothing to upgrade (and dfx would skip the install). (`get_metrics`
   comes after the upgrade: 0.6.0 has none with these fields.)
2. **Stops** the canister. A version before 0.7.0 can take minutes to stop while a model call is outstanding.
3. Takes a **snapshot** (a canister holds a limited number — 10 on a local replica; delete an old one first if it is
   refused). It reads the snapshot's id from dfx's output and goes no further without it.
4. Notes the newest line of the canister log, then installs the new code in upgrade mode. dfx warns that the Candid
   interface changed incompatibly when methods were removed; that is expected for 0.6.0 → 0.7.0.
5. Checks the result, with the canister still stopped:
   - the module now installed is the Wasm it built (both hashes are printed);
   - the log has, after the line noted in step 4, exactly one `pre_upgrade: N bytes serialized to stable memory…`
     and one `State restored from stable memory successfully (N bytes; …)`, with the same `N`. So the hooks of this
     upgrade ran, `post_upgrade` decoded what `pre_upgrade` wrote without trapping (it traps, and the upgrade is
     undone, when it cannot), and what it read back has the length that was written. Equal lengths are a length
     check, not proof that the contents are identical.

   From 0.7.0 on, both lines end with the Wasm memory and the instructions the hook used — the only place where the
   memory needed by `pre_upgrade` can be seen. In the first upgrade from 0.6.0 only `post_upgrade`'s line has them
   (0.6.0's `pre_upgrade` logs the byte count only).
6. Starts the canister and shows `health` and `get_metrics`.

If any step fails, the script says which one, whether the canister is stopped or running as far as it knows, and
the command that loads the snapshot (or starts it, when nothing was installed). A failure in step 1 (the build,
reading the running version) leaves the canister running and unchanged. If the stop in step 2 itself fails, the
canister may be running, stopping or stopped (the script says so and how to look). Once the stop has succeeded, a
failure up to step 5 leaves it stopped — before the install also when the snapshot's id or the log's line numbers
cannot be read. A failure of the checks after the start in step 6 leaves it running.

Before the **first upgrade from 0.6.0**, look at the size of what it holds: `health` (conversations) and
`dfx canister status eliza_backend --network ic` (memory). 0.7.0 reads the whole saved state before cutting it to
its limits, which takes about twice the state's size in memory for ordinary conversations and several times that
for a state made of very many tiny entries (close to 1 GiB near 0.6.0's 100 MB maximum). So do not set the Wasm
memory limit before this upgrade; set it afterwards, and only if `get_metrics` shows `wasm_memory_bytes` well
below it (memory a canister has grown into is not given back until the next upgrade).

Then, by hand:

- **Send one real message** through the frontend. The model call is a bounded-wait call since 0.7.0; this first
  message is the test that the LLM canister answers it. If it does not, roll back.
- `make upgrade-frontend-ic` deploys the frontend (it asks first), and
  `cd src/eliza_frontend && node e2e/headers.mjs https://4res3-liaaa-aaaas-qdqcq-cai.icp0.io/` checks its headers.
- `dfx canister update-settings eliza_backend --wasm-memory-limit 512MiB --network ic` if not set yet (see above).

Deploy the backend first. A browser tab still running the 0.6.0 frontend keeps working against 0.7.0 (the four
methods it calls kept their types; a test checks this).

**Rolling back.** 0.6.0 cannot read the state 0.7.0 writes, so the only way back is the snapshot:
`dfx canister stop eliza_backend --network ic && dfx canister snapshot load eliza_backend <id> --network ic && dfx canister start eliza_backend --network ic`.
Loading a snapshot restores the code as well as the state; nothing has to be installed afterwards. Everything saved
after the snapshot is lost, and revisions go back; browsers that saw a newer revision detect that and reload the
conversation from the canister (see "Known gaps" for a tab that was waiting for an answer at that moment).

**If a hook traps.** A trap in `pre_upgrade` or `post_upgrade` aborts the upgrade: the old version stays installed
with its data (stopped, under the script — start it again). Fix the cause and upgrade again. Never use `--skip-pre-upgrade`: it restores the state of the
previous upgrade, or none.

**What the 0.6.0 → 0.7.0 upgrade changes in the state.** The system message and the character copy stored in every
conversation are dropped. A stored OpenAI API key is dropped. The default character is replaced by the new default
if it was never customised. Conversations larger than the new limits are cut from the oldest turn; if the total is
over the storage budget, the conversations changed least recently are removed. On this upgrade `post_upgrade` logs
`Brought the state of schema version 2 within this version's limits: N turns and M entries dropped` — with 0 and 0
on a canister whose conversations are ordinary chat messages.

### Operating it

```bash
make status NETWORK=ic                                  # health, config, metrics
make logs NETWORK=ic
make set-provider PROVIDER=Fallback                     # local; add NETWORK=ic for mainnet (it asks first)
make set-character FILE=character.did NETWORK=ic        # a Candid record in a file (asks first on mainnet)
```

`get_metrics` reports `stored_bytes` (against the 32 MiB budget), `entries`, `revision_floor` (it rises when
conversations are removed to make room), `chats_in_flight`, and the sizes of stable and Wasm memory. `health` only
says that the canister answers and has its state; it does not test the model.

Anonymous update calls are refused before they reach a method, so the Candid UI can call queries only (or use
`dfx canister call` with an identity).

## Interface (0.7.0)

The Candid file is `src/eliza_backend/eliza_backend.did`; a test fails when it does not match the code.

### Chat

```candid
send_message : (request_id : text, base_revision : nat64, content : text)
    -> (variant { Ok : record { reply : text; revision : nat64 }; Err : ChatError });
get_conversation : () -> (record { messages : vec Message; revision : nat64 }) query;
get_message_status : (request_id : text) -> (variant { Unknown; Pending; Done : record { reply : text; revision : nat64 } }) query;
clear_conversation : () -> (nat64);   // the new revision
```

The client picks a request id (1–64 printable ASCII characters, no spaces — e.g. a UUID) and names the revision of
the conversation it continues, as it got it from `get_conversation`. Every saved exchange and every clear moves the
revision on, and a caller's revision never goes back — also when its conversation is removed to make room.

- Repeating a request id returns the saved reply; the model is not asked again. So after a lost response the same
  request can simply be sent again.
- A request whose revision the conversation has moved past is a `Conflict` and never runs. This is what makes one
  (request id, revision) pair saved **at most once**, and why nothing sent before a clear can be saved after it.
  (The guarantee is about revisions the canister handed out. It also ends where the state itself is rolled back
  to a snapshot.)

`ChatError`:

| Variant | Meaning | The client may |
|---------|---------|----------------|
| `Invalid(text)` | wrong whenever it is sent: anonymous caller, malformed id, id already used for another message, empty or too long | not retry this request |
| `Busy` | nothing saved; another message of this caller is being answered, or the canister is at a limit | send the same request again later |
| `InProgress` | this request id is being answered | poll `get_message_status` |
| `Conflict` | the conversation is not at `base_revision` | reload the conversation |
| `Cleared` | the conversation was cleared while the reply was generated | reload |
| `Failed(text)` | the model did not answer, or not within five minutes; nothing saved | send the same request again |

### Character and configuration

```candid
get_character : () -> (Character) query;
update_character : (Character) -> (variant { Ok; Err : text });      // controllers only
get_config : () -> (record { llm_provider : LlmProvider }) query;
set_llm_provider : (LlmProvider) -> (variant { Ok; Err : text });    // controllers only; OnChain | Fallback
```

The whole character — name, system prompt, bio and style — is the system message of every model request, and a
new character applies to existing conversations from their next message. Both settings survive upgrades.

### Status

`health`, `version`, `get_metrics`, `get_conversation_count` are public queries.

## Project structure

```
├── dfx.json, canister_ids.json, Cargo.toml, rust-toolchain.toml, Makefile
├── scripts/upgrade.sh                 # the upgrade runbook
├── scripts/require-no-code.sh         # install-ic: refuses canisters that already have code
├── scripts/check-bundle.sh            # no development-only code in a production bundle
├── scripts/e2e-local.sh               # make e2e-local: test bundle on the local replica, then the normal one back
├── src/
│   ├── eliza_backend/                 # the canister
│   │   ├── eliza_backend.did          # Candid interface (generated: make candid)
│   │   ├── src/
│   │   │   ├── lib.rs                 # entry points, upgrade hooks, ingress filter
│   │   │   ├── api.rs                 # public types
│   │   │   ├── limits.rs              # every limit, input validation
│   │   │   ├── store.rs               # conversations, byte budget, eviction, revision floor
│   │   │   ├── flight.rs              # chats in progress, concurrency and rate limits
│   │   │   ├── llm.rs                 # model request, call to the LLM canister, local fallback
│   │   │   ├── chat.rs                # send / status / clear
│   │   │   ├── stable.rs              # state across upgrades, migration from 0.6.0
│   │   │   └── state.rs
│   │   └── tests/pocketic.rs          # integration tests
│   ├── mock_llm/                      # test double for the LLM canister (never deployed)
│   └── eliza_frontend/
│       ├── public/.ic-assets.json5    # security headers of the asset canister
│       ├── e2e/                       # smoke.mjs (mock), local.mjs (real canister), headers.mjs, a11y.mjs
│       └── src/
│           ├── backend.ts             # Internet Identity + canister calls
│           ├── network.ts             # local replica or mainnet
│           ├── useCoo.ts              # session and chat state
│           ├── lib/                   # delivery (send/re-send), floors, markdown, thread, sessionSync, limits
│           ├── components/
│           ├── declarations/          # Candid bindings (generated: make declarations)
│           └── dev/                   # development-only mock backend and identity
└── docs/BUILD_YOUR_OWN_AGENT.md
```

## Security notes

- **Callers.** Chat methods require a non-anonymous caller; each caller sees only its own conversation.
  `update_character` and `set_llm_provider` require a controller of the canister.
- **Model output is untrusted.** The frontend renders replies with its own Markdown subset as React elements —
  no HTML is interpreted, images are not loaded (an image becomes a link), and links are `http(s)` only, never with a
  user name or password in them. Every link shows where it really goes: its text is followed, inside the link, by
  the destination's host as the browser will use it (with the port when it is not the default, an international
  domain name in its `xn--` form, and `http://` in front when the link is not https). The one exception is a link
  whose text is exactly its own URL (a bare URL, or a label identical to it) with the host typed as the browser will
  use it, compared without regard to case: that text already is the destination. No label is read for what it seems
  to say, so a link cannot show one site while pointing to another without the other one being shown too. The asset
  canister sends a Content-Security-Policy without inline script or style (`public/.ic-assets.json5`).
- **Sessions.** The Internet Identity delegation is checked before every call. Ten minutes without activity in any
  tab signs every tab out, as does signing out in one of them — also a tab that is still restoring the session when
  that happens, a page shown again by Back or Forward, and a session found idle when a tab opens. A tab in the middle
  of signing in is left to finish: that is a new, explicit sign-in, and a session is not ended by the news of
  sign-outs from before it began, however late or out of order that news arrives (each notification is checked
  against the sign-out last recorded, not against what it says). All of this goes through the browser's localStorage;
  where it cannot be used, each tab still ends its own session when it is idle or its delegation expires.
- **Stored data.** Conversations are stored in the canister unencrypted; node providers of the subnet and the
  canister's controllers can read them.

## Tech stack

Rust, ic-cdk 0.20, candid · React 18, TypeScript, Vite 6 · `@icp-sdk/core` 6 and `@icp-sdk/signer` 7 ·
Internet Identity · PocketIC, vitest, Playwright.

## Changes since 0.7.0 (frontend only)

The frontend uses `@icp-sdk/core` and `@icp-sdk/signer` in place of `@dfinity/agent` and `@dfinity/auth-client`, and signs
in at `https://id.ai`. Principals and existing sessions stay as they are.

## Changes in 0.7.0

Breaking: `chat`, `get_conversation_history`, `set_admin`, `store_encrypted_api_key` and
`transform_openai_response` are removed, together with the OpenAI provider (it could not reach consensus on
mainnet, and its key was stored in plaintext). `get_character` and `get_config` return records instead of `opt`,
and `Config` only holds the provider. Administration is for controllers.

New: all the limits above; eviction with a revision floor; the ingress filter; bounded-wait model calls; the whole
character in the system message, which is no longer dropped after five exchanges; the provider setting survives
upgrades; security headers and a Content-Security-Policy for the frontend; sign-out and idle sign-out across tabs.

## License

MIT · Repository: https://github.com/dwebxr/coo-icp
