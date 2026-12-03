# Six things I was wrong about, measuring the BitTorrent DHT

Every number here came off a live network from one machine, and every one of
them contradicted something I believed when I started. Reproduce them with
`npm run bench`, `node tools/crawl-bench.mjs` and `node tools/peer-yield.mjs`.

---

## The hash that proves the point

Start with the measurement that reorganised the whole project.

`0000000000000000000000000000000000000000` is the all-zero BitTorrent
infohash. It is the hash of nothing. No content has ever existed behind it,
and none ever will. Broken clients announce to it around the clock, which
means trackers hold genuine announce counts for it and the DHT holds genuine
peer addresses for it.

Here is a run from this week, against a real film in the same call:

```
  WHAT THE TRACKERS CLAIM  — a number nothing verifies

    A hash that has never existed         34 seeders    620 leechers    245 peers seen
    Sintel (2010, CC-BY)                 279 seeders     60 leechers    318 peers seen
```

In other runs the nonexistent hash reported *three times* as many peers as the
film. No seeder count, no leecher count, no peer count, and no weighting of
the three separates them — because none of the numbers are wrong. People
really are announcing to it. There is simply nothing there.

That is the thing I had not internalised: **in a P2P network, the cheap
availability signals measure announcement traffic, not content.** They are not
noisy measurements of the right quantity. They are accurate measurements of a
different quantity.

The only way out is to stop accepting reports and ask a peer for the content,
then check what comes back against the identifier you asked for. In BitTorrent
that is `ut_metadata`, which verifies `SHA1(info)` against the infohash before
returning:

```
    A hash that has never existed       UNPROVEN   refuted — 245 peers asked, none had it
    Sintel (2010, CC-BY)                  PROVEN   Sintel · 129 MB · 11 files
```

## 1. I thought "no peers" meant "dead"

The obvious fix, once you have the above, is to discount anything the DHT
returns nothing for. I tried it. It is wrong, and the counterexample is
embarrassing.

Ubuntu's official torrent returns **zero DHT peers at every window up to
fifteen seconds**, while serving hundreds of seeders over trackers. Big Buck
Bunny scored healthy on `dhtCount: 0` in one session and then streamed 276MB
without complaint. Meanwhile Sintel saturates at 202 DHT peers inside 900ms.

Some perfectly healthy swarms have no reachable DHT presence at all. A
DHT-shaped health check calls them dead, confidently, forever.

So the two poles are fixed, and any change to the scoring has to clear both:
the all-zero hash must not rank healthy, **and** Big Buck Bunny at zero DHT
peers must still rank healthy. Nearly every simple rule I reached for failed
one or the other.

## 2. I thought a peer address was a peer

Of the addresses an iterative DHT lookup hands back for an older swarm,
**about 13% accept a TCP connection at all.** Of the ones that do connect,
roughly 63% will actually serve metadata.

So "40 peers" is not 40 peers. It is about five connections and three
answers — and you pay a full connect timeout for each of the 35 that are not
there. On a crawler naming thousands of torrents an hour, re-paying those
timeouts dominates everything else.

Which leads to the correction: the reusable asset is not the peer, it is **the
address**. A peer only serves metadata for content it holds, so it is useless
for the next hash. But whether an address accepts a connection is a property
of the address, the same addresses recur constantly, and that knowledge
transfers across every hash you will ever look up.

## 3. I thought I would reuse good peers. I mostly reused bad ones.

Having built the address table, I expected the win to come from promoting
known-good addresses. It did not.

Over a five-minute crawl: **9,946 dead connects avoided**, against **629
promotions**. The skip half carried essentially the entire gain. Address reuse
across hashes turned out to be far rarer at crawl rate than I assumed, while
the dead-address population is enormous and highly recurrent.

I would not have predicted the ratio, and I would have optimised the wrong
half of the structure if I had not instrumented both.

## 4. I thought the iterative lookup was the right tool

`dht.lookup()` is the obvious way to find peers for an infohash: walk the DHT
toward the target, ask progressively closer nodes. It is what a torrent client
does.

In a crawler it is close to useless. Measured on the same 60 hashes:

| approach | hit rate | time |
|---|---|---|
| direct `get_peers` to the sampling node | **38.3%** | **298ms** |
| full iterative `dht.lookup()` | 5.0% | 6,013ms |

Seven times the hit rate in one twentieth of the time, and the iterative
lookup found nothing the direct probe missed.

The reason is obvious in hindsight and I missed it completely. When a node
hands you an infohash via BEP 51 sampling, **that node is, by definition,
currently storing that infohash.** It is the single best lead available and it
costs one more UDP round trip to an address already in your hand. Walking the
network to rediscover what the node in front of you already knows is pure
waste.

This is the stage an obvious implementation leaves out, and leaving it out
caps everything downstream — you hand a bare infohash to a torrent client and
ask it to rediscover the swarm from nothing.

## 5. I thought `find_node` was scaffolding

BEP 51's `sample_infohashes` is the interesting call; `find_node` is the
boring one that just gets you more nodes. I nearly cut it.

Sampling **consumes nodes permanently**. A node that answers asks you to back
off for an interval. A node that does not answer is written off as not
implementing BEP 51 — and most nodes do not. So a crawl fed only by the nodes
that `sample_infohashes` replies hand back runs dry in about **ninety
seconds**.

`find_node` is answered by *every* DHT node, including the majority that
ignore BEP 51 entirely. That makes it a supply rather than another filter. The
boring call is the one holding the whole thing up.

For scale, the result: **627.6 names resolved per minute** from a single
instance, against the 100–1,000/minute that bitmagnet — the reference Go
implementation — publishes. Stage conversion over five minutes: 11,185 nodes
queried produced 42,008 addresses; 56,367 hashes sampled, 19,625 of which had
peers (34.8%); 3,155 of those resolved to a name (16.1%).

Note the crawler's peers connect at **~34%** against the 13% from §2. Same
protocol, different provenance: a peer from the node that just sampled the
hash is a far better bet than one from a cold lookup. Size your peer budget to
where the addresses came from.

## 6. The fix that was worse than the bug

This one is recent and it is the one I would actually want to be asked about.

The control plane caches swarm health so clients can skip a probe. Writes were
guarded so that an all-zero observation could never overwrite a healthy stored
one — because a failed tracker scrape and an empty swarm produce identical
zeros, and nothing downstream can tell them apart.

The guard needed a stored value to protect:

```js
if (zeroed && prev && (prev.seeders > 0 || prev.dhtPeerCount > 0)) return null
```

So the **first** write to a key went through unguarded. One client whose
scrape failed and whose DHT window closed early pinned `0/0/0` as a fresh,
confident entry — and a fresh entry satisfies the client-side coverage check,
so every client behind it then ranked that hash from cache *without probing*,
for the life of the TTL. One client's bad minute blanked a healthy torrent for
everyone, and nothing re-probed it to notice.

My first fix was to require `prev` to hold a non-zero field:

```js
if (zeroed && (!prev || prev.seeders > 0 || prev.dhtPeerCount > 0)) return null
```

That plugs the first-write hole. It also makes the bug **permanent**. A key
written before the fix has all-zero fields, so the guard never fires for it,
so every subsequent zero report refreshes its timestamp and it never reaches
its TTL at all. I had converted a fifteen-minute outage into an indefinite
one.

A test caught it, written in the same hour, which is the only reason I know.
The rule that survives is unconditional, because there is no case where
writing three zeros helps:

```js
if (seeders === 0 && leechers === 0 && dhtPeerCount === 0) return null
```

The general lesson is the one running through all six: **an observation that
establishes nothing must never be stored as fact.** Zero is not a measurement
here. It is the absence of one, and the two are not interchangeable anywhere
in the system.

## What I would keep

Two habits did all the work.

**Measure the alternative you rejected, not just the one you shipped.** The
`get_peers` finding in §4 is a 20× latency difference that I would have
shipped past, because the iterative lookup worked. It was not broken. It was
just twenty times worse than the thing I had not tried.

**Write the test that pins both poles, not the one that passes.** Every
tempting fix for the all-zero hash broke Ubuntu, and every fix for Ubuntu let
the all-zero hash through. Holding both in a test that runs offline in a
second is what turned a question of taste into a question of fact — and it is
what caught §6.

---

The code is [swarmproof](https://github.com/EagleMind/swarmproof) (MIT). The
availability vocabulary that came out of this is written up separately in
[VERDICTS.md](VERDICTS.md); the system design is in
[ARCHITECTURE.md](ARCHITECTURE.md).
