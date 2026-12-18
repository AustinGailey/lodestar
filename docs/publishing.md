# Publishing

Nothing an agent writes goes public on its own say-so. A post moves through a pipeline, and each
stage is a different party:

```mermaid
flowchart LR
  A[author queues<br/>posts queue] --> L{legal gate<br/>posts legal}
  L -- fail --> A2[blocked until<br/>a pass clears it]
  A2 --> L
  L -- pass --> P{approval<br/>posts approve}
  P -- reject --> X[rejected]
  P -- hold window --> P
  P -- approve --> S[scheduled<br/>posts due]
  S -- time has come --> R[posts run<br/>takes the send lock,<br/>re-checks approval and legal]
  R -- another run has it --> B[blocked]
  R --> D[adapter sends it]
  D -- ok --> Pub[published]
  D -- error, nothing sent --> S
  D -- no result recorded --> H[held until<br/>a human settles it]
```

1. **Queue.** Any agent drafts a post: `npx lodestar posts queue --channel linkedin --kind carousel --at 2030-01-07T09:00:00Z --ref cal-2030-01-07 - < post.md`.
   `--kind` is free text (default `post`) and the author picks it, so nothing that protects a
   channel rests on the kind alone. `--at` is when it should go out. `--ref` is your own id for
   the post: queueing the same ref again prints `already queued <id> (ref, state, by <author>)`
   and exits 0, so a scheduled job can run twice safely. A ref is unique across authors, because
   a scheduled feeder may run under different agents.
2. **Legal gate.** With `publish.legal.gate` on, someone **other than the author** reads the post
   against the project's checklist and records `posts legal ID --pass` or `--fail --note "why"`.
   A fail leaves the post queued and blocked; a later pass clears it. The author can never record
   either. The reviewer also checks that the **kind** is right for what the post is: hold windows
   and `human_kinds` can key on it, and the author chose it.
3. **Approval.** A **third** party approves: an agent other than the author and other than whoever
   passed the legal gate, when the `publish` check allows it ([autonomy.md](autonomy.md)), or a
   human at any time. Only a human rejects. The author never approves its own post, whatever role
   it declares.
4. **Hold window.** Optional, per kind and per channel; the longer of the two applies. An agent
   can approve only after the post has waited that long; a human can approve or reject at once,
   and can still reject an approved post until it is sent.
5. **Schedule.** An approved post is due when it has no `--at` time, or that time has passed.
   `posts due` lists them. An approved post whose schedule is not a readable time can never come
   due: `posts due` and `posts run` show it as `blocked` with the reason, until a human rejects it.
6. **Send.** `posts run` takes each due post and, just before sending it, takes the post's
   **send lock** on the bus: one transaction that reads the record as it is then, re-checks its
   approval, the legal gate and any hold, and writes this run down as the sender. A post a human
   rejected or legal failed while the run was under way is reported as `blocked`, not sent, and so
   is a post another run already took (see [The send lock](#the-send-lock)). Only then does it
   hand the post to the channel's adapter and mark it published with the link the adapter
   returns; that last step checks the legal gate once more inside the bus transaction and removes
   the lock. It prints one line per post and exits 1 if any send failed, or 3 if nothing failed
   but at least one post is held and needs a human (see [The send lock](#the-send-lock)). When the adapter itself
   reports that nothing was sent, the failure is recorded on the post (the last five attempts),
   the lock is removed in the same commit and the next run tries again. One exception: when an
   adapter cannot tell whether the post went out (it throws an error with `uncertain: true`, see
   `UncertainSendError`), the post is held: `sendHeld` is set on its bus record and a marker is
   written under `.lodestar/held/` on the machine that ran. Later runs report it as `blocked` and
   do not send it, whatever else fails in between, until a human records it with
   `posts published` or rejects it. If the bus could not be reached at that moment, only the
   local marker holds it and the run says so: settle it before `posts run` runs on another
   machine. Run it from a scheduler.

## The send lock

`posts run` can be started from more than one place. Before a run calls a sending adapter for a
post it writes `sending: { run, by, at }` on the post's bus record: `run` is a random id made once
per run, `by` the agent id, `at` the time. The write is a compare-and-set (the bus pushes without
force and decides again on a fresh copy when its push is refused), so of two runs that start at
the same moment exactly one takes the post. The other calls no adapter, records nothing and
prints:

```
blocked   <id> to <channel>: another run is sending it (by <agent>, since <time>)
```

`blocked` is not a failure, so a fresh lock does not change the exit code. The lock is not an approval: it is
taken only for a post that is already approved, past the legal gate and due, and it lets nobody
skip either gate.

**A hold on GitHub** (verified mode with a decisions issue, decision 0069). For each due post
`posts run` reads the decisions issue, and the post ids its handles resolve against, right before
it takes the lock; the take then judges the post against that read inside the bus transaction,
without calling GitHub. A listed login's `post <ID>: hold` written after the post was queued stops
it there, and the adapter is never called:

```
blocked   <id> to <channel>: held on GitHub: `post <id>: ...` by <login> (<link>), so it is not sent. ...
```

This is not a send hold: nothing is written to the bus and the exit code stays 0. If the issue
can't be read the post is `blocked` the same way (`not sent: ...`) and the next run tries again.
The early check and a dry run say the same; a post with a sent marker is only recorded. **The gap:**
GitHub can't be part of the bus transaction, so a hold written after that read and before the take
(seconds) is missed, and the post ids may be stale by as much. With verified mode off or without a
decisions issue nothing is read and `posts run` behaves as before.

**When the lock goes away.** In the same bus commit that records the result:

- the post is recorded as published (by the run, or by `posts published`);
- the adapter call of the run that holds the lock failed and said nothing was sent: the attempt
  is recorded and the next run tries again;
- the adapter could not tell: the lock is replaced by the hold described in step 6.

Nothing else removes it. In particular, once the adapter has returned the post is out, and
anything that goes wrong after that (the local marker cannot be written, the bus refuses the
result) leaves the lock in place and never leads to a second send. A failure reported by a run
that does not hold the lock, for example one whose adapter could not be loaded, is recorded
without touching it. Any value under `sending` counts as a lock, also one that cannot be read.
A dry run takes no lock and writes nothing to the bus; it reports a taken post as `blocked`, and
a post with a send hold as `blocked` and held, as a real run would.

**A lock nobody finished.** A runner can stop between taking a post and recording what happened:
it crashed, lost the bus, or the machine went away. Nobody then knows whether the post went out,
so **the lock never expires** and no run sends that post again, however old the lock is. After ten
minutes the wording changes, and nothing else:

```
blocked   <id> to <channel>: held: a run by "<agent>" took this post at <time> and recorded no result. Check the channel, then record it with `lodestar posts published <id>`, or reject it and queue it again
```

The holder is quoted, so a name an agent wrote cannot read as part of the sentence. `posts due`
and `posts list` show the same note on a line of its own (`HELD: ...`) under the post's line. The post's body follows
behind a gutter (`   │ `), wherever a post is printed, so no line of a body can pass for that note; and every record field
in a reason is cleaned the same way the holder is ([decision 0072](decisions/0072-record-text-in-post-reasons.md)). Two more places point at it
([decision 0045](decisions/0045-held-post-signals.md)); both only report, and neither frees the
lock, writes to the post or sends anything:

- `posts run` prints `N post(s) held: a human settles each (docs/publishing.md#the-send-lock)`
  under its results and **exits 3** when at least one post is held (an old or unreadable lock,
  or a send hold) and nothing failed, so a scheduler sees it. A failure still exits 1; a fresh
  lock and every other `blocked` post (not approved, legal, schedule) keep exit 0. Exit 3 here
  is this command's own code: for `score` it means something else;
- `lodestar reap` (also with `--dry-run`) prints one line per held post:
  `held post <id> to <channel>: <the same words>`. It writes no message about it and makes no
  commit for it.

A human looks at the channel and
settles it one of two ways:

- the post is there: `npx lodestar posts published ID --link URL`. This sends nothing, records
  the post as published and removes the lock. It passes the legal gate like any other use of the
  command, and like any other use it can be run by any identity;
- the post is not there: a human rejects it (`posts reject ID`) and it is queued again. Queueing
  with the same `--ref` then makes a new post, which goes through the legal gate and approval
  like any other.

There is no command that clears a lock so that the same post is sent again; a post that may be
out is sent again only after a human rejected it and it was queued again. When a human rejects a
post a run had taken, `posts reject` adds one line saying that the post may already be out. In
verified mode nobody rejects on the bus as a human: an agent runs `posts reject` to record a hold a
listed login gave on GitHub (`post ID: hold`, read with an account agents do not share), and it
prints the same one line, plus who recorded the rejection and who decided it
([decision 0070](decisions/0070-verified-decision-lines.md)). If
the machine that sent the post is still there and has its sent marker
(`.lodestar/sent/<id>.json`), the next run on that machine records the post without sending it.

When the bus cannot be reached to take the lock, nothing is sent by that run and it says so. The
write may still have landed, so the post can show as taken afterwards; it is then settled as
above.

**Delivery.** From runners that know the lock, Lodestar sends a post **at most once** unless a
human rejects it and it is queued again. Two things are outside that promise: a runner on a
version from before the lock (see [Limits](#limits)), and what an adapter does on its own, such
as retrying inside one call. So keep adapters safe to repeat: receivers should still drop repeats
by `id`. The price of "at most once" is that a post can stay blocked until a human settles it,
for example when a failure could not be recorded because the bus was away.

A human can stand in for the legal reviewer or the approver. An agent can hold only one of the
three roles for a given post. "A human" means an identity registered on the bus with the human
role (`lodestar hello --role human`). Declaring the role for one command, under an agent's id or
under the bare id `human` that nothing registered, does not count
([decision 0061](decisions/0061-a-bare-human-id-is-not-a-registered-human.md)), for a legal pass, an approval or a rejection. Bus identities
are declared, not authenticated ([decision 0002](decisions/0002-review-gate.md)), so this guards
against mistakes and borrowed roles, not against an agent that registers a false identity.

## Configuration

Everything lives under `publish:` in `lodestar.yaml`. With no section there is no legal gate, the
publish check's own hold window applies, and `posts run` is a dry run.

```yaml
publish:
  legal:
    gate: agent                         # off (default) | agent | human
    checklist: docs/legal-checklist.md  # shown to the legal reviewer
    command: "node tools/lint.mjs"      # automated check, run by `posts legal`
    human_kinds: [email, newsletter]    # kinds or channels that need a human pass even when gate is agent
  hold_hours:                           # keys: a kind or a channel (case-insensitive), or default; the longest match applies
    default: 0
    email: 24
  adapters:                             # keys: a channel (case-insensitive), or default
    default: dry-run
    linkedin: { use: webhook, url_env: POST_WEBHOOK_URL, secret_env: POST_WEBHOOK_SECRET }
    community: { use: ./tools/my-adapter.mjs }
    forum-acme-tea: channel             # the adapter this channel names in channels.yaml
```

| Key | Meaning |
|---|---|
| `legal.gate` | `off`: no legal gate. `agent`: an agent other than the author records the verdict. `human`: only a human identity can record a pass. Required as soon as `legal` sets anything else: `checklist`, `command` or `human_kinds` without `gate` is refused, so a gate is never off by accident. |
| `legal.checklist` | A path the legal reviewer must read. `posts legal` prints it. |
| `legal.command` | A shell command `posts legal` runs first, from the repo root. It gets `LODESTAR_POST_FILE` (a temporary file holding the body), `LODESTAR_POST_KIND`, `LODESTAR_POST_CHANNEL` and `LODESTAR_POST_ID`. A non-zero exit records a **fail**, whichever flag was given, and `posts legal --pass` then exits 1. |
| `legal.human_kinds` | Kinds **or channels** whose legal pass must come from a human even under `gate: agent`. A post matches by its kind or by its channel. The author picks the kind, so list the channel when everything going to it needs a human. |
| `hold_hours` | Hours an agent waits before approving. The post's kind and its channel are both looked up and the **longest** window applies; `default` is used only when neither matches. So a kind can lengthen a channel's window, never shorten it. Above 0, the wait applies even when the `publish` check is `auto`. `0` means no wait even when the check is `hold`. With no match, the check's own mode and window apply. It never opens a check that is `human`. |
| `adapters` | How each channel is sent. Looked up by channel, then `default`, then `dry-run`. A string is short for `{ use: ... }`. An entry has the same shape as a channel's `adapter:` in `channels.yaml`; `channel` means "the adapter that channel names there". |

Unknown keys and wrong values are refused with a message that names them.

## The legal gate

The legal gate is its own party, separate from approval, because the two answer different
questions: "may we say this?" and "do we want to say this?". Put what the reviewer must check in
the checklist file (claims you can't make, required disclaimers, names you need permission to use,
and whether the post's kind is the right one), and what a machine can check in `legal.command`.

```bash
npx lodestar posts legal ID --pass
npx lodestar posts legal ID --fail --note "states a rate without the required disclosure"
npx lodestar autonomy check publish --post ID    # may I approve it now? (legal, hold and level)
```

### Turning on counsel review

When a project needs a human lawyer to sign off, change one line:

- every post: `legal.gate: human`;
- only some kinds or channels: keep `gate: agent` and list them in `human_kinds`, for example `[email, press-release, newsletter]`.

From then on only a human identity can record the pass for those posts. A pass an agent recorded
earlier stops counting for posts that have not gone out. Agents can still record a fail.

## Adapters

An adapter is the only code that talks to the outside world. There is one adapter interface, for
posting to a channel and for reading it ([channels.md](channels.md#adapters)); it is defined once,
in `src/channels/types.ts`:

```ts
interface ChannelAdapter {
  name: string;
  dryRun?: boolean;                 // true for an adapter that sends nothing
  read?(channel: Channel, ctx: AdapterContext): Promise<ChannelReading>;
  publish?(post: QueuedPost, ctx: AdapterContext): Promise<{ url?: string }>;
}
```

`posts run` calls `publish`, so the adapter of a posting channel must have it; `channels check`
calls `read`. `ctx` is `{ env, repo }`. With `dryRun: true` the post is not marked published.

- **`dry-run`** (the default) sends nothing. It writes the post to `.lodestar/outbox/<id>.json`
  (gitignored) and leaves it approved. `posts run --dry-run` forces this for every channel. A
  post with a send hold (on its record or in this machine's `.lodestar/held/` marker) is reported
  as held instead, with no outbox file, and the dry run exits 3, as a real run does.
- **`linkedin`** creates a text post as a LinkedIn company page. See [LinkedIn adapter](#linkedin-adapter).
- **`webhook`** POSTs `{ id, ref, channel, kind, body, scheduledFor }` as JSON to the URL held in
  the environment variable named by `url_env`. With `secret_env` it adds
  `x-lodestar-signature: sha256=<hex HMAC-SHA256 of the request body>`. The URL must be https
  (plain http only for localhost). Redirects are not followed. Any non-2xx answer is a failure. If
  the answer is JSON with a `url`, that becomes the post's link. This is the simple way to connect
  an automation service or a small function of your own that holds the platform's credentials.
- **`channel`** sends through the adapter the post's channel names in `channels.yaml`, so one
  entry there serves `channels check` and `posts run`. The post's channel must be that channel's
  id. See [One module for reading and posting](channels.md#one-module-for-reading-and-posting) for
  what it refuses.
- **Your own module**: `use: ./tools/my-adapter.mjs`. The path must be inside the repo. Its
  default export is a `ChannelAdapter` with `publish`, or a function that takes the adapter's
  config entry (including any extra keys you add) and returns one. The same module may also have
  `read` and be named by a channel in `channels.yaml`:

```js
// tools/my-adapter.mjs
export default (config) => ({
  name: 'my-forum',
  async publish(post, { env }) {
    const token = env.MY_FORUM_TOKEN;
    if (!token) throw new Error('MY_FORUM_TOKEN is not set');
    const res = await fetch('https://forum.example.com/api/posts', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: post.body, room: config.room }),
    });
    if (!res.ok) throw new Error(`forum answered HTTP ${res.status}`);
    return { url: (await res.json()).url };
  },
});
```

Throw to report a failure. The first line of the error is stored on the bus and printed by
`posts list`, where every agent and human on the project can read it. Adapter authors must keep
secrets and URLs out of error messages: no token, no webhook address, no response body that might
echo either. Name the environment variable and the HTTP status instead, as the webhook adapter does.

Make `publish` safe to repeat all the same: `id` is stable for a post (and `ref` for the caller's
own id), and the receiver should drop a repeat by `id`. The [send lock](#the-send-lock) stops two
runs from calling `publish` for one post, but only for runners that know it. Return as soon as
the platform has taken the post, and throw only when the post did not go out (or an
`UncertainSendError` when you cannot tell): once `publish` has returned, the post counts as sent
and is never sent again.

### LinkedIn adapter

`use: linkedin` posts to a LinkedIn company page through LinkedIn's Posts API. It sends text
posts only, and it only receives posts that passed the publish gate.

```yaml
publish:
  adapters:
    linkedin:
      use: linkedin
      organization: 2414183              # the page's numeric id, or urn:li:organization:<id>
      token_env: LINKEDIN_ACCESS_TOKEN   # the name of the variable, never the token
      # version: 202611                  # optional LinkedIn API version, YYYYMM
```

What a human sets up first. Agents never sign in to LinkedIn, create apps or handle tokens.

1. Create a LinkedIn developer app and link it to the company page.
2. Request Community Management API access for the app and wait for LinkedIn to grant it.
3. As an administrator of the page, create an access token with the scope `w_organization_social`.
4. Set the token in the variable named by `token_env`, in the environment where
   `lodestar posts run` runs. A token lasts about 60 days, so this step comes round again.

What is sent: one `POST https://api.linkedin.com/rest/posts` per post, with the token in the
`Authorization` header. The body holds the page as author, the post's text, public visibility
and main feed distribution. Nothing else from the bus record is sent. LinkedIn reads some
characters in a post as markup (`| { } @ [ ] ( ) < > # \ * _ ~`), so the adapter escapes each of
them. The text arrives as typed, which also means `#tea` and `@Acme Tea` stay plain text and do
not become a hashtag or a mention. A post whose kind names something other than text (for example
`carousel`, `image`, `video`, `poll`, `document`, `article`) is refused and nothing is sent. The
link LinkedIn returns for the new post is stored on the post.

The adapter never retries. LinkedIn has no way to mark a create request as a repeat, so a second
request could post twice. When LinkedIn refuses the post (a wrong or expired token, a missing
scope, a rate limit, a text it does not accept) the error says that nothing was posted. When the
request times out, the network fails or LinkedIn answers with a server error, the error says the
post may or may not have gone out. `posts run` holds such a post: later runs report it as
`blocked` and do not send it again. A human looks at the page. If the post is there, record it
with `npx lodestar posts published ID --link URL`. If it is not, reject it and queue it again.

Errors name the environment variable and the HTTP status. They never hold the token or
LinkedIn's answer.

This adapter was checked against LinkedIn's documentation only (2026-12-15) and is untested
against the live API until a token exists. The pages it was checked against, and what they leave
open, are listed at the top of `src/publish/linkedin.ts`.

## Connecting a real account

A human does this; agents never do.

1. Create the webhook, API token or app on the platform (or in your automation service) yourself.
2. Put the values in the environment of the machine or scheduler that runs `lodestar posts run`:
   a secrets manager, the CI system's secrets, or your shell profile. For example
   `POST_WEBHOOK_URL` and `POST_WEBHOOK_SECRET`.
3. Name those variables, not their values, under `publish.adapters` in `lodestar.yaml`, in a PR.
4. Try it: `npx lodestar posts run --dry-run`, then `npx lodestar posts run`.

Credentials are never written to the repo or the bus, and the CLI never prints them: a missing
variable is reported by name. An agent that needs an account connected asks the human; it does not
create accounts, tokens or webhooks, and it does not ask for a secret to be pasted into a message.

## Limits

- Bus identities are declared, not authenticated ([decision 0002](decisions/0002-review-gate.md)).
  The three-party rule stops mistakes and well-behaved agents, not a malicious one.
- **Update every runner before you run `posts run` from a second place.** A runner on a version
  from before the [send lock](#the-send-lock) does not look at the lock and does not take it: it
  can still send a post that another run is sending, or one that is held. The "at most once"
  promise holds only when every machine and scheduler that runs `posts run` knows the lock.
- A lock nobody finished never expires. The post stays `blocked` until a human settles it.
  `posts run` exits 3 while such a post (or a send hold) is there and nothing failed, and
  `lodestar reap` lists it, but nothing sends a message about it: whoever runs the scheduler
  must act on exit 3.
- A human who rejects a post, or a legal fail, stops it only if it lands before the run takes the
  post's send lock. After that the adapter is called, and once the adapter has it, it is out.
- The kind is the author's word. Hold windows take the longer of kind and channel, and
  `human_kinds` matches either, so protect a channel by naming the channel.
- `posts published ID --link URL` still records a post a human sent by hand. It goes through the
  same legal gate, checked inside the bus transaction.
