'use strict'

import { Client as TrackerClient } from 'bittorrent-tracker'
import DHT from 'bittorrent-dht'
import PeerCache from './peerCache.js'
import CloudCache from './cloudCache.js'
import { createPeerSource } from './peerSources.js'
import { weightedPeerCount, meanLocality } from './locality.js'
import { scoreHealth, establishesNothing } from './score.js'
import { fetchFromAny } from './metainfo.js'
import { PeerTable } from './peerTable.js'

/**
 * SwarmScout
 * ----------
 * Given several *candidate* sources for the same piece of content
 * (e.g. different releases/torrents an add-on found), figure out
 * which swarm is actually healthy enough to stream from, fast.
 *
 * Design goals for the MVP:
 *  - Never block on a single slow/dead tracker or a cold DHT lookup.
 *  - Score candidates on real signals (scrape counts, live DHT peer
 *    hits), not just "first to respond."
 *  - Cache good results so the second time someone plays the same
 *    content, discovery is near-instant.
 *  - Return a *ranked* list, not just a winner, so the caller can
 *    fail over without re-running discovery from scratch.
 */

const DEFAULT_BUDGET_MS = 1500 // hard ceiling per candidate probe
const SCRAPE_TIMEOUT_MS = 1200 // per-tracker ceiling (a hung tracker must not hold the probe)
const SCRAPE_GRACE_MS = 300    // after the first answer, how long to wait for a better one
const DHT_WINDOW_MS = 900      // how long to collect DHT peers once the lookup is fired

/**
 * The DHT window `assess()` uses instead.
 *
 * 900ms is the right budget for `rank()`, where the whole promise is a
 * sub-second decision and a missed peer only costs some ranking accuracy.
 * It is the wrong budget for verification, and the difference is not
 * academic: measured on the hosted engine, the first DHT peer for Big Buck
 * Bunny arrived at 3327ms, so a 900ms window returned nothing and every
 * candidate came back `claimed` — the verdict meaning "trackers say yes,
 * nothing was proven".
 *
 * That failure is self-reinforcing. No peers means nothing cached, which
 * means the next lookup starts just as cold, and the persisted routing table
 * never improves. The engine reports itself healthy throughout.
 *
 * Verification already costs seconds by construction, so spending a few of
 * them finding peers is proportionate — and it is the difference between an
 * answer and no answer at all. README records the same variance from the
 * other direction: Sintel's first peer at 430ms, Big Buck Bunny's at 3378ms.
 */
const VERIFY_DHT_WINDOW_MS = 5000
const DHT_BOOTSTRAP_TIMEOUT_MS = 15000
/**
 * Cached nodes folded into the bootstrap array.
 *
 * Was 50, and 50 was actively harmful. Measured twice on the hosted engine:
 * with a full cached table every lookup returned 0 peers and every candidate
 * came back `claimed`; deleting the cache and restarting took the same lookup
 * to 399 DHT peers and `verified`. Ordering the public domains first was not
 * sufficient on its own.
 *
 * The mechanism is a feedback loop rather than simple staleness.
 * `_persistNodes()` writes back `dht.toJSON().nodes` — the whole in-memory
 * table, including entries that were bootstrapped from the previous cache and
 * have never answered since. That refreshes their `seen` timestamp, so the
 * LRU ordering the cache uses can never age them out, and a table that has
 * gone bad stays bad across every restart.
 *
 * That loop is now fixed at the source — `_persistNodes()` writes only nodes
 * observed answering within `NODE_ANSWERED_WITHIN_MS`, so the cache can no
 * longer refresh a corpse's timestamp.
 *
 * The cap stays anyway, smaller than the original 50, because the filter
 * bounds staleness at write time and cannot bound it at read time: a node
 * that answered a minute before shutdown can still be gone by the next boot.
 * Ten is not a compromise on warm-start quality either — a raw bootstrap from
 * the two public domains alone reached 395 peers in 25 seconds, so ten known
 * responders is already generous.
 */
const MAX_CACHED_BOOTSTRAP = 10
const MAX_SHARED_BOOTSTRAP = 50 // shared nodes to fold in on a cold start
const SHARED_HEALTH_MAX_AGE_MS = 600_000 // shared health older than this is re-probed

/**
 * How recently a node must have answered to be worth persisting.
 *
 * The cache exists to skip bootstrap on the next start, so the only entries
 * worth keeping are ones likely to still answer then. Fifteen minutes is
 * deliberately shorter than a typical uptime: a node that has been silent
 * that long is not evidence of anything, and writing it back is what created
 * the loop this filter exists to break.
 */
const NODE_ANSWERED_WITHIN_MS = 15 * 60 * 1000

/**
 * Peers that must be asked before a failed verification counts as refutation.
 *
 * One address refusing proves nothing — roughly 87% of DHT-supplied addresses
 * do not complete a TCP connect at all, and of those that do only ~63% serve
 * metadata. Five is enough that "all of them refused" is a statement about the
 * swarm rather than about our luck.
 */
const REFUTATION_MIN_PEERS = 5

/**
 * What a refuted candidate's score is multiplied by.
 *
 * Not zero. Refutation is strong evidence, not proof: a swarm whose every
 * reachable peer is mid-handshake, choking, or holding a partial file can
 * refuse a metadata request and still be alive. Ranking it far below anything
 * unrefuted while leaving it above an outright dead entry is the honest
 * ordering, and it keeps the number auditable next to `rawScore`.
 */
const REFUTED_SCORE_FACTOR = 0.1

/**
 * In-flight KRPC queries allowed on the shared DHT socket.
 *
 * k-rpc's own default is 16. See the DHT construction in the constructor for
 * why that one number governs everything the crawler can do.
 */
const DHT_CONCURRENCY = 300

/**
 * Bootstrap nodes, measured live rather than copied from documentation.
 * As of the last check from this machine, only these two answer a KRPC
 * ping at all:
 *
 *   dht.libtorrent.org:25401     ALIVE 4/4  (best 59ms)
 *   dht.transmissionbt.com:6881  ALIVE 4/4  (best 49ms)
 *
 * Silent over repeated attempts, on both DNS name and hardcoded IP:
 *   router.bittorrent.com:6881   (67.215.246.10)  0/3
 *   router.utorrent.com:6881     (82.221.103.244) 0/3
 *   dht.aelitis.com:6881         (34.203.221.232) 0/4
 *   dht.bitcomet.com:6881        (no DNS record at all)
 *
 * They are kept as a trailing fallback in case they come back, but
 * nothing should depend on them: bittorrent-dht resolves and pings
 * bootstrap entries in parallel, so dead ones cost nothing beyond a few
 * wasted UDP packets.
 *
 * router.silotis.us is deliberately absent: it publishes an AAAA record
 * only (2600:1700:88b0:ab60::1) and no A record, so it is unreachable
 * from an IPv4-only DHT socket. Add it back if/when IPv6 DHT is enabled.
 */
const DEFAULT_DHT_BOOTSTRAP = [
  'dht.libtorrent.org:25401',
  'dht.transmissionbt.com:6881',
  'router.bittorrent.com:6881',
  'router.utorrent.com:6881'
]

export default class SwarmScout {
  /**
   * @param {object} opts
   * @param {string[]} [opts.dhtBootstrap] - bootstrap nodes for the shared DHT instance
   * @param {number} [opts.probeBudgetMs] - max time to spend probing one candidate
   * @param {PeerCache} [opts.cache]
   */
  /**
   * Async construction, used when a shared control plane is configured.
   *
   * On a *truly cold* client (no local nodes on disk) it is worth briefly
   * waiting for shared nodes, because they can go into the bootstrap array
   * where they actually reduce time-to-ready. On a warm client we never
   * wait: local disk (~1ms) beats an edge round trip (~20-60ms), so the
   * shared nodes are folded in asynchronously instead.
   */
  static async create (opts = {}) {
    const cache = opts.cache || new PeerCache()
    const cloud = opts.cloud || new CloudCache(opts)

    // Deliberately does NOT wait for shared nodes any more.
    //
    // That wait existed to get known-good nodes into the bootstrap array,
    // because bootstrap gated `ready` and `ready` gated the decision —
    // worth ~800ms against a 5.1s bootstrap. Now that _probePeers never
    // waits for `ready`, the decision is ~924ms end to end, and blocking
    // it on a 400-800ms network round trip to shave DHT bootstrap is a
    // straight loss: it nearly doubled the cost when the control plane
    // was unreachable. Shared nodes are folded in asynchronously instead
    // (see the constructor); they still improve DHT peer yield, they just
    // no longer sit on the critical path.
    return new SwarmScout({ ...opts, cache, cloud })
  }

  constructor (opts = {}) {
    this.probeBudgetMs = opts.probeBudgetMs || DEFAULT_BUDGET_MS
    this.cache = opts.cache || new PeerCache()
    this.cloud = opts.cloud || new CloudCache(opts)
    this.dhtReady = null

    // Re-seed from disk and from shared state, but *behind* the public
    // bootstrap domains.
    //
    // The obvious order is the opposite, and this code used to do it: ping
    // known-good nodes first and treat the hardcoded domains as a last
    // resort, the way nodes.dat / dhtnodes.dat clients do. Measured in
    // production, that is a trap. `k-rpc` caps in-flight queries at 16 for
    // the entire socket, so 50 cached entries ahead of the public ones means
    // the public ones are not in the first wave at all — and if the cached
    // table has gone stale, every one of those 50 costs a timeout before
    // anything alive is reached. Observed directly on the hosted engine: a
    // stale 93-node table produced 0-1 peers per lookup, and clearing it took
    // the same query to 946. Nothing reported an error; the swarms simply
    // looked dead, which is the failure signature this project keeps hitting.
    //
    // Two live domains cost two slots out of sixteen and are re-verified by
    // `npm run check-bootstrap`. Cached and shared nodes still go in the
    // bootstrap array rather than a later addNode(), because bittorrent-dht
    // gates its `ready` event on the populate() pass — they just no longer
    // get to starve the one entry that is known to answer.
    const cachedNodes = this.cache.getNodes()
    const shared = (opts.sharedNodes || []).slice(0, MAX_SHARED_BOOTSTRAP)
    const bootstrap = [
      ...(opts.dhtBootstrap || DEFAULT_DHT_BOOTSTRAP),
      ...cachedNodes.slice(0, MAX_CACHED_BOOTSTRAP).map(n => `${n.host}:${n.port}`),
      ...shared.map(n => `${n.host}:${n.port}`)
    ]
    if (cachedNodes.length || shared.length) {
      console.log(`[scout] bootstrapping from ${Math.min(cachedNodes.length, MAX_CACHED_BOOTSTRAP)} cached + ${shared.length} shared + ${(opts.dhtBootstrap || DEFAULT_DHT_BOOTSTRAP).length} public nodes`)
    }

    // One shared DHT instance for all lookups — cheaper than spinning
    // up a new UDP socket + routing table per candidate.
    //
    // `concurrency` is the important argument. k-rpc defaults it to 16 —
    // in-flight queries across the *whole* socket — and anything beyond that
    // sits in a pending list until a slot frees. That ceiling is invisible
    // to callers: a query that is still queued looks identical to one that
    // was sent and ignored, so a caller's own timeout fires on a request the
    // socket never transmitted.
    //
    // It is generous for ranking a handful of candidates and nowhere near
    // enough for the crawler, which runs 160 workers over this one socket.
    // Left at the default, the crawl stalled within ninety seconds every
    // time, and stalled *sooner* the more workers were added — the signature
    // of queueing rather than of network limits.
    this.dht = new DHT({ bootstrap, concurrency: opts.dhtConcurrency || DHT_CONCURRENCY })
    this.dht.listen(0)

    // Non-fatal by design: a malformed KRPC reply from one hostile or
    // buggy node should not take the process down. These fire routinely
    // on the real DHT (observed: "Invalid data: Missing delimiter",
    // "not a number: buffer[0] = 193").
    this.dht.on('error', err => console.warn('[scout] dht error:', err.message))
    this.dht.on('warning', () => {})

    // Warm client: never block on the network for something disk already
    // provided. Fold shared nodes in asynchronously — this enriches the
    // routing table but, as established, does not change time-to-ready,
    // so there is nothing to gain by waiting.
    if (this.cloud.enabled) {
      this.cloud.getNodes().then(nodes => {
        if (!nodes?.length || this.dht.destroyed) return
        let added = 0
        for (const n of nodes) {
          try { this.dht.addNode(n); added++ } catch { /* one bad node is not fatal */ }
        }
        console.log(`[scout] folded in ${added} shared DHT nodes`)
      }).catch(() => {})
    }

    // How live peers are discovered. The DHT is right for the open
    // internet; inside a fleet the membership is already known, and asking
    // a public DHT about hosts you could simply connect to is both slower
    // and a worse liveness signal. See peerSources.js.
    this.peerSource = opts.peerSource || createPeerSource({
      dht: this.dht,
      members: opts.members,
      mode: opts.mode
    })

    this._dhtReady = new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`DHT failed to bootstrap within ${DHT_BOOTSTRAP_TIMEOUT_MS}ms`)),
        DHT_BOOTSTRAP_TIMEOUT_MS
      )
      this.dht.once('ready', () => { clearTimeout(timer); resolve() })
    })
    // Avoid an unhandled rejection if nobody awaits ready() before rank().
    this._dhtReady.catch(() => {})
  }

  /**
   * Wait for the DHT to bootstrap.
   *
   * Deliberately NOT inside the per-candidate probe budget. Bootstrap
   * measured 2.5-5s cold against live nodes, which already exceeds
   * probeBudgetMs (4s) on its own — folding it into the budget made
   * every candidate time out and score 0 on the very first run, and
   * StreamServer then threw "No candidate had a usable score". Pay the
   * bootstrap cost once, up front, then give each candidate its full
   * budget.
   */
  async ready () {
    try {
      await this._dhtReady
      return true
    } catch (err) {
      // Trackers alone are still a usable discovery path.
      console.warn(`[scout] ${err.message} — continuing with trackers only`)
      return false
    }
  }

  /**
   * @param {Array<{infoHash: string, trackers: string[], magnetURI: string, label?: string}>} candidates
   * @returns {Promise<Array<{infoHash:string, magnetURI:string, score:number, peers:Array, sources:object}>>}
   *          Ranked best-first. Empty peers/low score entries are still
   *          included so the caller can decide its own cutoff.
   */
  async rank (candidates, { sharedFirst = true, peerWindowMs = DHT_WINDOW_MS } = {}) {
    const hashes = candidates.map(c => c.infoHash)

    // Start the shared lookup before waiting on the DHT: if it covers
    // everything, we never need to pay for bootstrap before deciding.
    const sharedPromise = this.cloud.enabled
      ? this.cloud.getHealth(hashes)
      : Promise.resolve(null)

    if (sharedFirst && this.cloud.enabled) {
      const shared = await sharedPromise
      if (shared && this._coversAll(shared, hashes)) {
        const ranked = this._rankFromShared(candidates, shared)
        // Decide now, verify later: playback can start while a full local
        // probe runs in the background and refreshes both caches for the
        // next caller. This — not the ~120-800ms scrape saving — is what
        // the shared health cache is actually for.
        this._backgroundRefresh(candidates)
        return ranked
      }
    }

    // No `await this.ready()` here.
    //
    // The DHT is usable long before its `ready` event fires (see
    // _probePeers), so blocking the decision on bootstrap cost ~5s per cold
    // start for nothing. Bootstrap continues in the background; the
    // lookups fired below work against whatever the routing table already
    // holds, which measured 84 peers within 1.5s of process start.
    const shared = await sharedPromise

    const results = await Promise.allSettled(
      // The per-candidate ceiling has to clear the DHT window it is wrapping,
      // or a widened window is killed before it can collect anything and the
      // widening silently does nothing. The extra 600ms covers the tracker
      // scrape running alongside it.
      candidates.map(c => this._withTimeout(
        this._scoreCandidate(c, shared?.[c.infoHash.toLowerCase()], peerWindowMs),
        Math.max(this.probeBudgetMs, peerWindowMs + 600),
        c
      ))
    )

    const scored = results.map((r, i) => {
      if (r.status === 'fulfilled') return r.value
      // Timed out or errored: still return a zero-score placeholder so
      // the shape is uniform and the candidate can be retried later.
      return {
        infoHash: candidates[i].infoHash,
        magnetURI: candidates[i].magnetURI,
        label: candidates[i].label,
        trackers: candidates[i].trackers,
        score: 0,
        peers: [],
        sources: { error: r.reason?.message }
      }
    })

    this._persistNodes()
    this._reportHealth(scored)

    scored.sort((a, b) => b.score - a.score)
    return scored
  }

  /**
   * True only when shared health can answer for *every* candidate, freshly.
   *
   * Both conditions matter. Partial coverage is useless because ranking
   * compares candidates against each other — mixing a shared reading for one
   * against a fresh probe of another compares two different instruments, and
   * the gap between them is larger than the differences being ranked on.
   *
   * Freshness is checked twice over: the server's own `confidence` tier is
   * honoured when present, and the age is re-checked locally regardless. The
   * local check is not redundant — the server's clock, the edge cache and
   * the wire all add age after the tier was computed, and a client that
   * trusts a stale reading promotes a dead candidate and pays a stall cycle
   * to find out. When in doubt, probing locally costs ~900ms; being wrong
   * costs a playback stall.
   *
   * An all-zero entry is treated as no entry. Zero means "not observed"
   * here, never "empty" — a failed scrape and a dead swarm produce the same
   * three zeros, and the control plane cannot tell them apart either. An
   * entry carrying nothing but zeros therefore establishes nothing, and
   * short-circuiting a local probe on it is how one client's failed scrape
   * used to blank a healthy torrent for every client behind it. The Worker
   * no longer stores these (see `mergeHealth`), but keys written before that
   * fix live out their TTL, and a client cannot assume the control plane it
   * is talking to has been deployed since.
   */
  _coversAll (shared, hashes) {
    const now = Date.now()
    return hashes.every(h => {
      const e = shared[h.toLowerCase()]
      if (!e) return false
      if (e.confidence === 'stale') return false
      if (establishesNothing(e)) return false
      return now - e.ts < SHARED_HEALTH_MAX_AGE_MS
    })
  }

  /**
   * Build a ranking purely from shared health.
   *
   * The weights come from the same `scoreHealth` the local probe uses, so
   * the two paths cannot drift apart — `rank()` returns a mix of both and
   * the benchmark's rank-inversion metric is meaningless if a seeder is
   * worth a different amount depending on which path answered.
   *
   * What differs is the evidence, not the weighting. A local probe holds
   * peer addresses and weights them by locality; shared health holds a bare
   * count, because the control plane deliberately stores no peer lists, so
   * it passes the neutral locality and gets the flat formula. That is the
   * honest reading of what it knows, not an approximation of the other path.
   */
  _rankFromShared (candidates, shared) {
    const scored = candidates.map(c => {
      const e = shared[c.infoHash.toLowerCase()]
      const cached = this.cache.get(c.infoHash)
      return {
        infoHash: c.infoHash,
        magnetURI: c.magnetURI,
        label: c.label,
        trackers: c.trackers,
        score: Math.round(scoreHealth({
          seeders: e.seeders,
          leechers: e.leechers,
          peerWeight: e.dhtPeerCount
        })),
        // Peers still come from this machine's own cache, never from the
        // control plane — it deliberately stores no peer lists.
        peers: cached?.peers || [],
        source: 'shared',
        sources: {
          seeders: e.seeders,
          leechers: e.leechers,
          dhtCount: e.dhtPeerCount,
          fromShared: true,
          ageMs: Date.now() - e.ts
        }
      }
    })
    scored.sort((a, b) => b.score - a.score)
    return scored
  }

  /** Probe in the background after answering from shared health. */
  _backgroundRefresh (candidates) {
    if (this._refreshing) return
    this._refreshing = true
    this.ready()
      .then(ok => {
        this.dhtReady = ok
        return Promise.allSettled(candidates.map(c => this._scoreCandidate(c)))
      })
      .then(results => {
        const ok = results.filter(r => r.status === 'fulfilled').map(r => r.value)
        this._persistNodes()
        this._reportHealth(ok)
      })
      .catch(() => {})
      .finally(() => { this._refreshing = false })
  }

  /** Publish what we measured so the next client can skip the probe. */
  _reportHealth (scored) {
    if (!this.cloud.enabled) return
    const reports = scored
      .filter(r => r.source !== 'shared' && r.sources && !r.sources.error)
      .map(r => ({
        infoHash: r.infoHash,
        seeders: r.sources.seeders || 0,
        leechers: r.sources.leechers || 0,
        dhtPeerCount: r.sources.dhtCount || 0
      }))
      // Never report an observation that establishes nothing. Our scrape
      // failing and the swarm being empty produce identical zeros, and this
      // client cannot tell which it saw — so it has nothing to contribute.
      // The Worker discards these on arrival too; dropping them here keeps
      // a local misconfiguration (no trackers reachable, DHT firewalled)
      // from spending a request per candidate to say nothing.
      .filter(r => !establishesNothing(r))
    if (reports.length) this.cloud.reportHealth(reports)
  }

  async _scoreCandidate (candidate, sharedEntry, peerWindowMs = DHT_WINDOW_MS) {
    const cached = this.cache.get(candidate.infoHash)

    const [scrape, dhtPeers] = await Promise.all([
      this._scrapeTrackers(candidate).catch(() => null),
      this._probePeers(candidate.infoHash, peerWindowMs).catch(() => [])
    ])

    // Weighted health score. Tune these weights against real traffic;
    // the intent is: real seeders >> DHT peer hits >> leechers.
    let seeders = scrape?.complete ?? 0
    let leechers = scrape?.incomplete ?? 0
    const dhtCount = dhtPeers.length

    // If no tracker answered at all, a 0 here means "we learned nothing",
    // not "the swarm is empty" — the same asymmetry the Worker guards
    // against on write. Fall back to a recent shared observation rather
    // than scoring a healthy swarm at zero.
    let filledFromShared = false
    if ((!scrape || scrape.responded === 0) && sharedEntry &&
        Date.now() - sharedEntry.ts < SHARED_HEALTH_MAX_AGE_MS) {
      seeders = sharedEntry.seeders
      leechers = sharedEntry.leechers
      filledFromShared = true
    }

    // Weight peers by where they are, not just how many there are.
    //
    // The flat `dhtCount * 4` assumed every peer is equally far away. That
    // holds on the public internet and is badly wrong in a fleet, where it
    // ranks 20 seeders in another region above 4 in the same rack — the
    // opposite of what you want, since rack-local transfer is cheaper in
    // both latency and cross-AZ egress.
    //
    // Each peer now contributes its own locality factor, so 4 rack-local
    // peers (~3.0 each) outweigh 20 distant ones (~0.4 each).
    const peerWeight = weightedPeerCount(dhtPeers)

    // Scrape counts are swarm-wide and carry no addresses, so they cannot be
    // weighted per peer. The peers we did observe are the only evidence of
    // how far this swarm sits, so their mean locality scales that half.
    // With no observations this is exactly 1.0 and the score is untouched,
    // which keeps public-internet behaviour identical to before.
    const locality = meanLocality(dhtPeers)

    let score = scoreHealth({ seeders, leechers, peerWeight, locality })

    // A candidate we already know was healthy recently gets a small
    // boost — breaks ties in favor of "known good," and lets the
    // caller start connecting to cached peers immediately while this
    // fresh probe confirms/updates the number in the background.
    if (cached) score += Math.min(cached.score, 20)

    score = Math.round(score)

    const peers = dedupePeers([
      ...(cached?.peers || []),
      ...dhtPeers
    ])

    this.cache.set(candidate.infoHash, { peers, score })

    return {
      infoHash: candidate.infoHash,
      magnetURI: candidate.magnetURI,
      label: candidate.label,
      trackers: candidate.trackers,
      score,
      peers,
      source: 'probed',
      sources: {
        seeders,
        leechers,
        dhtCount,
        // Surfaced so a ranking that disagrees with the raw counts is
        // explainable rather than mysterious.
        peerWeight: Number(peerWeight.toFixed(2)),
        locality: Number(locality.toFixed(2)),
        via: this.peerSource.name,
        fromCache: !!cached,
        filledFromShared
      }
    }
  }

  _scrapeTrackers (candidate) {
    if (!candidate.trackers || candidate.trackers.length === 0) return Promise.resolve(null)

    // bittorrent-tracker's scrape() silently returns complete/incomplete/
    // downloaded = 0 — with NO error — when infoHash is a hex string. It
    // has to be a 20-byte Buffer. Verified against a raw BEP-15 UDP
    // scrape of the same tracker in the same second:
    //   hex string -> 0 / 0 / 0
    //   Buffer     -> 121 seeders / 1420 downloaded / 35 leechers
    // Since seeders carries the heaviest weight in the score, passing a
    // string quietly reduced ranking to DHT-only.
    const infoHash = Buffer.from(candidate.infoHash, 'hex')

    return Promise.resolve().then(() => new Promise(resolve => {
      const best = { complete: 0, incomplete: 0, responded: 0 }
      let pending = candidate.trackers.length
      let settled = false
      let graceTimer = null

      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(graceTimer)
        resolve(best)
      }
      const countDown = () => { if (--pending === 0) finish() }

      // Don't wait for every tracker once one has answered.
      //
      // Measured: the first tracker answers in 133-147ms while the rest
      // trail at 437-697ms and dead ones burn the full per-tracker
      // ceiling. Waiting for all of them turned a ~140ms signal into a
      // 2500ms one. After the first success, allow a short grace window
      // for another tracker to report a higher count, then decide.
      const onFirstSuccess = () => {
        if (!graceTimer && !settled) graceTimer = setTimeout(finish, SCRAPE_GRACE_MS)
      }

      candidate.trackers.forEach(announce => {
        let done = false
        // Per-tracker ceiling. Without it, one hung tracker keeps
        // `pending` above zero indefinitely and the whole probe rides on
        // the outer timeout instead of returning the results that did
        // land. Measured: tracker.openbittorrent.com:6969 never answers
        // and burned the full 8s window in testing.
        const timer = setTimeout(() => {
          if (!done) { done = true; countDown() }
        }, SCRAPE_TIMEOUT_MS)

        try {
          TrackerClient.scrape({ infoHash, announce }, (err, data) => {
            if (done) return
            done = true
            clearTimeout(timer)
            if (!err && data) {
              best.complete = Math.max(best.complete, data.complete || 0)
              best.incomplete = Math.max(best.incomplete, data.incomplete || 0)
              best.responded++
              onFirstSuccess()
            }
            countDown()
          })
        } catch {
          if (!done) { done = true; clearTimeout(timer); countDown() }
        }
      })
    }))
  }

  /**
   * Collect DHT peers for one infohash.
   *
   * Deliberately does NOT await the DHT's `ready` event.
   *
   * `ready` fires only after bittorrent-dht completes a full `find_node`
   * populate pass, measured at 5571ms cold - but the routing table has
   * usable nodes almost immediately (first node known at 84ms), and
   * `lookup()` works fine against a partly-populated table. Measured
   * side by side on the same infohash:
   *
   *   await ready, then look up : first peer at 5810ms
   *   look up immediately       : first peer at  844ms, 84 peers by 1.5s
   *
   * Waiting on `ready` was costing ~5s of pure latency on every cold
   * start and buying no extra information.
   */
  /**
   * Collect live peers for an infohash inside a bounded window.
   *
   * The transport behind this is pluggable — the public DHT, or a direct
   * connect-and-handshake sample against a known roster on a private
   * network. See peerSources.js. Everything downstream (scoring, caching,
   * peer injection, failover) is written against this shape alone and does
   * not know or care which one answered.
   */
  async _probePeers (infoHash, windowMs = DHT_WINDOW_MS) {
    try {
      return await this.peerSource.sample(infoHash, windowMs)
    } catch {
      // Discovery is one signal among several; a failure here must not fail
      // the candidate, which may still have healthy tracker counts.
      return []
    }
  }

  /**
   * Flush the routing table so the next cold start can skip bootstrap,
   * and contribute it to the shared pool so *other* cold clients can too.
   * The contribution lands in its own key server-side, so this never
   * contends with other clients' writes.
   */
  /**
   * The nodes that have actually answered us recently.
   *
   * `dht.toJSON()` is the obvious source and is the wrong one: it maps the
   * routing table through a projection that keeps only `{host, port}` and
   * discards `seen`. Persisting that writes back every address in the table
   * regardless of whether it has said anything since it was first added,
   * which is what let a bad routing table survive indefinitely — the write
   * refreshed each entry's cache timestamp, so the LRU could never age one
   * out, and the next boot bootstrapped from the same corpses.
   *
   * `seen` is a real signal. k-rpc sets it in `onresponse` and nowhere else:
   * a node enters the table only by replying, and its `seen` only moves
   * forward when it replies again. Verified on a live table — every entry
   * carries a numeric `seen`, and `toJSON()` drops all of them.
   *
   * Reaching past `toJSON()` into `_rpc.nodes` is reaching for a private
   * field, so it is guarded: if the shape ever changes under a dependency
   * bump, fall back to the old behaviour rather than persisting nothing. A
   * stale table is a bad day; an empty one is a cold start every time.
   */
  _responsiveNodes () {
    const table = this.dht?._rpc?.nodes?.toArray?.()

    if (!Array.isArray(table)) {
      console.warn('[scout] routing table internals unavailable; persisting unfiltered')
      return this.dht.toJSON().nodes || []
    }

    const cutoff = Date.now() - NODE_ANSWERED_WITHIN_MS
    return table
      .filter(n => n?.host && n?.port && typeof n.seen === 'number' && n.seen >= cutoff)
      // Freshest first, so the truncation below keeps the best evidence and
      // the cache's own LRU ordering agrees with reality.
      .sort((a, b) => b.seen - a.seen)
      .map(n => ({ host: n.host, port: n.port }))
  }

  _persistNodes () {
    try {
      const nodes = this._responsiveNodes()
      // Never overwrite a populated cache with nothing. A DHT that has only
      // just started legitimately has no recent responders yet, and blanking
      // the cache there would throw away a warm start to record a fact about
      // our own uptime.
      if (nodes.length) {
        this.cache.setNodes(nodes)
        this.cloud.reportNodes(nodes.slice(0, 100))
      }
    } catch (err) {
      console.warn('[scout] failed to persist DHT nodes:', err.message)
    }
  }

  _withTimeout (promise, ms, candidate) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`probe timeout after ${ms}ms for ${candidate.label || candidate.infoHash}`)), ms)
      promise.then(v => { clearTimeout(timer); resolve(v) }, e => { clearTimeout(timer); reject(e) })
    })
  }

  /**
   * Rank, then actually verify — one call.
   *
   * `rank()` answers "how healthy do the signals say this is". It cannot
   * answer "is this real", and the difference is not academic: a tracker
   * scrape returns counts with no addresses and nothing checks them, so an
   * infohash that has never existed scored 958 here on 45 claimed seeders
   * and 465 leechers, out-ranking a torrent that streams. Hundreds of
   * clients announcing to a placeholder hash produce a swarm that is real
   * in the tracker's ledger and empty everywhere else.
   *
   * So this asks a peer to prove it. `ut_metadata` verifies SHA1(info)
   * against the infohash before returning, which makes a successful fetch
   * the only signal here that cannot be faked or mistaken.
   *
   * Four outcomes, because two would lose the distinction that matters:
   *
   *   verified   a peer served the real torrent
   *   reachable  peer addresses found, none served metadata
   *   claimed    trackers report a swarm, no address was obtained
   *   none       no signal anywhere
   *
   * `claimed` is emphatically not `none`. Absence of proof is not proof of
   * absence: some healthy swarms have no reachable DHT presence at all
   * (measured — Ubuntu's returned zero peers at every window up to 15s
   * while Sintel saturated at 202 by 900ms), and scrape yields no addresses
   * to verify with. Collapsing `claimed` into dead hides working torrents.
   *
   * @param {Array} candidates - as rank(); parseInput() in catalog.js builds them
   * @param {object} [opts]
   * @param {boolean} [opts.verify=true] - false makes this rank() plus a verdict
   * @param {number} [opts.maxPeers=40] - peers to try per candidate
   * @param {number} [opts.deadlineMs=20000] - verification budget *per
   *        candidate*; 0 disables. This is not the cost of the call: with
   *        `concurrency` candidates verifying at a time, a batch of N costs
   *        up to `ceil(N / concurrency) * deadlineMs`. Use `budgetMs` to
   *        bound the call itself.
   * @param {number} [opts.budgetMs=0] - wall-clock budget for the whole
   *        verification phase; 0 disables. Once spent, the candidates that
   *        have not started verifying are returned unverified and flagged
   *        `verifyAttempted: false` rather than being reported as dead.
   * @param {number} [opts.concurrency=6] - peers tried at once per candidate
   * @param {PeerTable} [opts.table] - reuse across calls to skip known-dead addresses
   * @returns {Promise<Array>} ranked entries, each with verdict/verified/meta
   */
  async assess (candidates, {
    verify = true, maxPeers = 40, deadlineMs = 20_000, budgetMs = 0,
    concurrency = 6, table = null
  } = {}) {
    // Shared health can answer a *ranking* without touching the DHT, and for
    // rank() that is the whole point. For verification it is worse than
    // useless: the control plane deliberately never stores peer lists (a
    // routing node is infrastructure, a peer address is a record of who was
    // transferring what), so an answer from shared health arrives with
    // `peers: []` and there is nothing to ask for the torrent. Left alone,
    // every candidate the control plane covers came back `claimed` — the
    // verdict that means "trackers say yes, nothing was proven" — and the
    // failure looked exactly like a legitimately unprovable swarm.
    //
    // So verification forces a real probe. Ranking keeps its shortcut.
    const ranked = await this.rank(candidates, {
      sharedFirst: !verify,
      // Verification needs addresses more than it needs a fast ranking, and
      // the 900ms default routinely closes before the first peer arrives.
      peerWindowMs: verify ? VERIFY_DHT_WINDOW_MS : DHT_WINDOW_MS
    })
    // Shared across candidates on purpose: address liveness is a property of
    // the address, not of the hash it was found under, so what one candidate
    // learns about a dead peer saves the next one a connection.
    const shared = table || new PeerTable()

    // The budget clock starts *after* ranking, because ranking is not
    // optional and cannot be skipped: charging it to the verification
    // budget would mean a tight budget returned nothing verified while
    // reporting that it had spent its time verifying.
    //
    // Candidates are already sorted best-first, and Promise.all preserves
    // that order while starting them in order too, so a budget that runs
    // out drops the candidates least likely to be the answer.
    const verifyStartedAt = Date.now()
    const budgetLeft = () => budgetMs <= 0 || Date.now() - verifyStartedAt < budgetMs

    const assessed = await Promise.all(ranked.map(async r => {
      const peers = r.peers || []
      let meta = null
      let verifyMs = null
      let outOfBudget = false

      // Peers first, in parallel across candidates. Within one candidate
      // fetchFromAny stays sequential — peers for a single hash are highly
      // correlated, so racing them mostly multiplies connections to a dead
      // swarm.
      let timedOut = false
      if (verify && peers.length && !budgetLeft()) {
        // Not a failure, and emphatically not evidence: we never asked.
        // Reported through `verifyAttempted` below so a caller sweeping on
        // a schedule can re-queue these rather than counting them.
        outOfBudget = true
      } else if (verify && peers.length) {
        const t0 = Date.now()
        // Bounded, because the peer loop is sequential and each dead address
        // costs its connect deadline — 40 peers is a worst case of ~48s,
        // which is fine for a sweep and far too slow behind an HTTP request.
        // Whatever has not answered by the deadline is reported as
        // unverified rather than held onto; the peers keep their own
        // per-connection timeouts and wind down on their own.
        const attempt = fetchFromAny(r.infoHash, peers, { maxPeers, table: shared, concurrency })
        // Never run past the overall budget: a candidate that starts with
        // 2s left does not get the full per-candidate deadline, or the
        // budget would be advisory rather than a bound.
        const remaining = budgetMs > 0 ? budgetMs - (t0 - verifyStartedAt) : Infinity
        const cap = Math.min(deadlineMs > 0 ? deadlineMs : Infinity, remaining)
        meta = Number.isFinite(cap)
          ? await Promise.race([
            attempt,
            new Promise(resolve => setTimeout(() => { timedOut = true; resolve(null) }, Math.max(cap, 0)))
          ])
          : await attempt
        verifyMs = Date.now() - t0
      }

      const claimed = (r.sources?.seeders || 0) + (r.sources?.leechers || 0) > 0
      const verdict = meta?.ok
        ? 'verified'
        : peers.length
          ? 'reachable'
          : claimed ? 'claimed' : 'none'

      // Was the claim actively *refuted*, as opposed to merely unproven?
      //
      // This is the one condition under which the score may be damped, and
      // the narrowness is the whole point. The all-zero infohash — the junk
      // drawer broken clients announce to — is indistinguishable from a
      // healthy swarm at rank time: measured today it reported 40 seeders and
      // 559 observed peers, more peers than any real film in the same call,
      // and out-scored a torrent that streams. Nothing in a scrape or a DHT
      // lookup separates them.
      //
      // Verification does. We asked enough peers, none of them had it, and we
      // did not run out of budget while asking. That is evidence *against* the
      // tracker's number rather than an absence of evidence for it.
      //
      // Every weaker rule was rejected because it fails the other pole.
      // Damping on an empty DHT lookup would have damped Big Buck Bunny,
      // which scored 2519 on `dhtCount: 0` and streamed 276MB fine. Damping
      // on a low peer count would damp small healthy swarms. Damping on a
      // timeout would punish slow swarms for our own deadline. So all three
      // guards below are load-bearing:
      //
      //   verify         - we actually tried; `verify: false` proves nothing
      //   !outOfBudget   - this candidate's turn came; the batch budget did
      //                    not expire before we asked anyone
      //   !timedOut      - we finished asking, rather than gave up
      //   peers >= N     - we asked a real sample, not one unlucky address
      //
      // `!outOfBudget` is the one that looks redundant and is not. Without
      // it, a candidate dropped by the batch budget arrives here with
      // `meta` null, `timedOut` false and a full peer list, which satisfies
      // every other guard — so the single cheapest way to refute a healthy
      // swarm would be to pass a budget too small to reach it.
      const refuted = verify && !outOfBudget && !meta?.ok && !timedOut &&
        peers.length >= REFUTATION_MIN_PEERS

      return {
        ...r,
        verdict,
        verified: verdict === 'verified',
        // Claims are hearsay by construction, and a refuted candidate's
        // claims are hearsay that has now been contradicted. Keeping them at
        // full weight is what let a hash that has never existed rank above
        // real content. The observed half is damped too: peers announcing to
        // a hash are not evidence the content behind it exists, which is
        // precisely what those 559 addresses demonstrate.
        score: refuted ? Math.round(r.score * REFUTED_SCORE_FACTOR) : r.score,
        // Surfaced rather than applied silently, so a caller that disagrees
        // with the policy can reconstruct the original and apply its own.
        refuted,
        rawScore: r.score,
        // A `reachable` that ran out of budget is a different claim from one
        // where every peer was asked and refused. Callers re-probing on a
        // schedule should not count the first as evidence of anything.
        verifyTimedOut: timedOut,
        // Whether a peer was asked at all. False means `verify` was off or
        // the batch budget ran out before this candidate's turn — in both
        // cases the verdict is what ranking alone could establish, and
        // `refuted` is necessarily false. A caller must not read that as
        // "checked and found nothing".
        verifyAttempted: verify && peers.length > 0 && !outOfBudget,
        verifySkipped: outOfBudget ? 'budget' : null,
        verifyMs,
        meta: meta?.ok
          ? { name: meta.name, size: meta.size, files: meta.files, paths: meta.paths }
          : null
      }
    }))

    // Proof outranks claims, and score only breaks ties inside a tier.
    //
    // Sorting on score alone is what let a nonexistent hash place above a
    // torrent that streams. Sorting on proof alone would be the opposite
    // error — it would bury a healthy tracker-only swarm under anything the
    // DHT happened to answer for. Tiers keep both from happening: nothing
    // unproven can outrank something proven, and nothing loses its score.
    // Tiers, ordered by how much was actually established.
    //
    // The subtle one is refuted `reachable`, which sits *below* `claimed`.
    // On the face of it that inverts the verdicts — reachable found peer
    // addresses and claimed found none — but the tiers rank evidence, not
    // activity. `claimed` means we could not check. Refuted means we did
    // check, asked a real sample of peers, and none of them had it. Having
    // looked and found nothing is a worse sign than not having looked, and
    // ordering them the other way is what let the all-zero infohash sit
    // above healthy tracker-only torrents.
    const tierOf = r => {
      if (r.verdict === 'verified') return 0
      if (r.verdict === 'reachable') return r.refuted ? 3 : 1
      if (r.verdict === 'claimed') return 2
      return 4
    }

    assessed.sort((a, b) => tierOf(a) - tierOf(b) || b.score - a.score)
    return assessed
  }

  destroy () {
    this._persistNodes()
    this.peerSource?.destroy?.()
    this.dht.destroy()
    this.cache?.close?.()
  }
}

function dedupePeers (peers) {
  const seen = new Set()
  const out = []
  for (const p of peers) {
    const key = `${p.host}:${p.port}`
    if (!seen.has(key)) { seen.add(key); out.push(p) }
  }
  return out
}
