# The four-verdict model

**A vocabulary for reporting content availability in a peer-to-peer network,
where every cheap signal is self-reported and nothing verifies it.**

Version 1. Protocol-agnostic. [`swarmScout.js`](swarmScout.js) is the
reference implementation; nothing here depends on it.

---

## The problem this exists to fix

Ask any peer-to-peer network whether a piece of content is still available and
you get numbers back. A BitTorrent tracker returns seeder and leecher counts.
A DHT returns peer addresses. A storage network returns provider claims.

None of it is checked. A tracker reports what clients told it, and a client
announcing to a hash is not evidence that anything exists behind that hash.

This is not a theoretical gap. The all-zero BitTorrent infohash —
`0000000000000000000000000000000000000000`, a hash of nothing that broken
clients announce to continuously — regularly reports **more seeders and more
peers than real content** measured in the same call. Nothing retrievable has
ever existed behind it. Every count is real; every count is about announcement
traffic rather than about content.

So the only signal that means anything is one you obtained yourself: ask a
peer for the content and check what it hands back against the identifier you
asked for.

## The two-state mistake

Most systems report availability as a boolean — alive or dead, green or red.
That collapsing is where the damage happens, because **two of the four real
outcomes look like failure and are not**, and they fail in opposite
directions:

- Report *unknown* as *dead* and you hide working content. Measured: Ubuntu's
  official torrent returns zero DHT peers at every window up to fifteen
  seconds while serving hundreds of seeders over trackers. A DHT-shaped health
  check calls it dead. It is not.
- Report *unverified* as *alive* and you promote content that does not exist,
  because the fabricated signal is frequently the stronger one.

A boolean cannot carry the difference between *"we looked and found nothing"*
and *"we were unable to look"*. Those are different claims about the world and
callers act on them differently.

## The four verdicts

| verdict | what was established | may a caller treat it as gone? |
|---|---|---|
| `verified` | a peer served the content, and it hashed to the identifier requested | it is present |
| `reachable` | peer addresses were obtained, none served the content in time | **no** — unknown |
| `claimed` | a third party reports availability, no peer address was obtained | **no** — unchecked |
| `none` | no signal from any source | only after repeated independent checks |

1. **`verified` MUST mean a cryptographic check passed.** An implementation
   MUST NOT report `verified` on the strength of a transfer that began, a
   handshake that completed, or a peer that claimed to hold the content. The
   content, or a self-describing part of it, MUST have been received and MUST
   hash to the requested identifier. This is the only verdict that cannot be
   fabricated by a third party, and the only one worth the word.

2. **`reachable` MUST NOT be reported as absence** on its own. Peers refuse
   for reasons that say nothing about the content: mid-handshake, choking,
   holding a partial copy, or declining the extension used to ask.

3. **`claimed` MUST NOT be collapsed into `none`.** Some healthy content has
   no reachable presence in the peer-discovery layer at all, permanently. A
   third-party report with no obtainable address is unchecked, not absent.

4. **`none` is the absence of signal, not evidence of absence.** A failed
   query and an empty result are indistinguishable at this layer, so a single
   `none` MUST NOT be treated as a terminal state.

## The `refuted` qualifier

`reachable` covers two situations that deserve to be told apart, so it carries
one boolean:

> **`refuted`** — peers were obtained **and asked**, enough of them to be a
> sample rather than luck, and none of them had the content.

This is the only negative result in the model that carries weight. It is
evidence *against* a claim rather than an absence of evidence for it, and it
is the only state on which a caller may act destructively.

An implementation MUST NOT set `refuted` unless all of the following hold:

1. Verification was actually attempted. A caller that disabled verification
   has refuted nothing.
2. A minimum sample of peers was asked. One address refusing proves nothing —
   in BitTorrent, roughly 87% of DHT-supplied addresses do not complete a TCP
   connection at all, and of those that do, only about 63% serve metadata. The
   reference implementation requires five.
3. The attempt ran to completion rather than hitting a deadline. A caller's
   own impatience is not a property of the swarm.
4. The attempt was not skipped for a batch-level budget. **This guard looks
   redundant and is not.** A candidate dropped by a budget arrives at the
   decision point with no content, no timeout flag and a full peer list,
   satisfying every other condition — so without it, the cheapest way to
   discredit healthy content is to ask with a budget too small to reach it.

## Ordering

Implementations that rank MUST order by verdict tier first and by any
numeric score only within a tier. A score derived from self-reported counts
MUST NOT be able to lift unverified content above verified content, which is
precisely the failure the model exists to prevent.

```
0  verified
1  reachable, not refuted
2  claimed
3  reachable, refuted
4  none
```

The ordering of tiers 2 and 3 is deliberate and is the subtle one. On its
face it inverts the verdicts — `reachable` obtained addresses and `claimed`
did not. But the tiers rank **evidence, not activity**. `claimed` means we
could not check. `refuted` means we did check, asked a real sample, and found
nothing. Having looked and found nothing is a worse sign than not having
looked.

## Obligations on implementations

1. **Report why a check did not happen.** "Never asked", "asked and ran out of
   time", and "asked and none had it" MUST be distinguishable by a caller.
   Collapsing them is how unasked content gets rendered as dead.
2. **Never let a zero stand for two things.** A failed query and an empty
   result both produce zero. An observation consisting entirely of zeros
   establishes nothing and MUST NOT be stored, cached, or served as fact.
3. **Keep self-reported counts visible next to the verdict**, not instead of
   it. They are useful and they are hearsay; a caller is entitled to both
   facts.
4. **Do not move content to a terminal state on one observation.** A single
   miss is frequently a closed discovery window.

## What this model does not do

It says nothing about *how much* content is available, how fast it will
transfer, or how many independent copies exist. It is a statement about
retrievability at one moment, obtained by one observer, from one vantage
point. An observer behind a restrictive firewall or CGNAT will see a
materially worse picture than one that is not, and the model carries no way
to express that difference.

---

MIT. Adopt it, extend it, or argue with it — the point is that the distinction
exists, not that this is the only way to name it.
