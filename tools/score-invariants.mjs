'use strict'

/**
 * The scoring invariants, checked offline.
 *
 * Every other harness in here talks to the live BitTorrent network, which
 * makes them slow, non-deterministic, and useless as a regression gate: the
 * two defects this file guards were both found by reading, not by a failing
 * test, because no test could fail reliably. These are pure functions, so
 * they can simply be asserted.
 *
 * Two poles govern every change to the score, and a fix that satisfies only
 * one of them is the usual wrong answer:
 *
 *   the all-zero infohash   the junk drawer of the DHT. Trackers hold real
 *                           announce counts for it and the DHT holds real
 *                           addresses. It must not be scored as healthy.
 *   Big Buck Bunny          measured at `dhtCount: 0` while streaming 276MB
 *                           fine. Some healthy swarms have no reachable DHT
 *                           presence at all, so "no peers" must not be
 *                           treated as "dead".
 *
 * Run: node tools/score-invariants.mjs
 */

import { scoreHealth, establishesNothing, SEEDER_WEIGHT } from '../score.js'
import { mergeHealth } from '../worker/src/index.js'
import SwarmScout from '../swarmScout.js'

const results = []
function check (name, pass, detail) {
  results.push({ name, pass, detail })
  console.log(`  ${pass ? 'PASS' : 'FAIL'}  ${name}${detail ? ` - ${detail}` : ''}`)
}

const NOW = 1_700_000_000_000

console.log('\n[1] An all-zero report is not an observation')

// The defect. The old guard was `zeroed && prev && ...`, so it needed a
// stored value to protect and the *first* write to a key went through. One
// client whose scrape failed and whose DHT window closed early pinned
// 0/0/0 as `confidence: fresh`, and every client behind it then ranked that
// hash from shared state without probing until the 900s TTL ran out.
check('all-zero cannot create an entry',
  mergeHealth(null, { seeders: 0, leechers: 0, dhtPeerCount: 0 }, NOW) === null,
  'first write to an empty key is discarded')

check('all-zero cannot overwrite a healthy entry',
  mergeHealth({ seeders: 100, leechers: 5, dhtPeerCount: 40, reports: 3, ts: NOW - 1000 },
    { seeders: 0, leechers: 0, dhtPeerCount: 0 }, NOW) === null,
  'the original guard still holds')

check('all-zero cannot refresh a zeroed entry',
  mergeHealth({ seeders: 0, leechers: 0, dhtPeerCount: 0, reports: 1, ts: NOW - 1000 },
    { seeders: 0, leechers: 0, dhtPeerCount: 0 }, NOW) === null,
  'a legacy zero key expires rather than being kept alive')

console.log('\n[2] A real observation still writes')

const fresh = mergeHealth(null, { seeders: 114, leechers: 76, dhtPeerCount: 202 }, NOW)
check('a real first observation is stored',
  fresh?.seeders === 114 && fresh?.dhtPeerCount === 202,
  `seeders=${fresh?.seeders} dht=${fresh?.dhtPeerCount} reports=${fresh?.reports}`)

// The Big Buck Bunny pole, at the storage layer. Healthy claims with an
// empty DHT window must survive — damping or discarding this is the fix
// that breaks the other half.
const trackerOnly = mergeHealth(null, { seeders: 255, leechers: 32, dhtPeerCount: 0 }, NOW)
check('tracker-only health is stored, not discarded',
  trackerOnly?.seeders === 255,
  `255 seeders / 0 DHT peers -> ${trackerOnly ? 'stored' : 'DISCARDED'}`)

// The inverse: a client that answered from shared health never ran a
// lookup, so its dhtPeerCount is 0 for reasons that say nothing about the
// swarm. It still has real scrape numbers worth recording.
const dhtOnly = mergeHealth(null, { seeders: 0, leechers: 0, dhtPeerCount: 12 }, NOW)
check('DHT-only health is stored, not discarded',
  dhtOnly?.dhtPeerCount === 12,
  `0 claimed / 12 DHT peers -> ${dhtOnly ? 'stored' : 'DISCARDED'}`)

console.log('\n[3] Zero never overwrites a field that has a value')

const merged = mergeHealth(
  { seeders: 100, leechers: 50, dhtPeerCount: 30, reports: 2, ts: NOW - 1000 },
  { seeders: 0, leechers: 0, dhtPeerCount: 7 },
  NOW
)
check('a failed scrape keeps the stored claims',
  merged?.seeders === 100 && merged?.leechers === 50,
  `seeders ${merged?.seeders}, leechers ${merged?.leechers} survived a 0/0 scrape`)
check('the observed field still updates',
  merged?.dhtPeerCount === 7,
  `dhtPeerCount 30 -> ${merged?.dhtPeerCount}`)

console.log('\n[4] establishesNothing reads both wire spellings')

check('dhtPeerCount spelling (control plane)',
  establishesNothing({ seeders: 0, leechers: 0, dhtPeerCount: 0 }) === true &&
  establishesNothing({ seeders: 0, leechers: 0, dhtPeerCount: 3 }) === false)
check('dhtCount spelling (client)',
  establishesNothing({ seeders: 0, leechers: 0, dhtCount: 0 }) === true &&
  establishesNothing({ seeders: 0, leechers: 0, dhtCount: 3 }) === false)
check('a missing entry establishes nothing',
  establishesNothing(undefined) === true && establishesNothing(null) === true)

console.log('\n[5] The two ranking paths weight evidence identically')

// rank() returns a mix of locally probed and shared-health candidates and
// sorts them against each other. If a seeder is worth a different amount
// depending on which path answered, that sort is comparing two different
// instruments — which is exactly what the rank-inversion benchmark measures.
const obs = { seeders: 62, leechers: 5, dhtPeerCount: 18 }
const viaShared = scoreHealth({
  seeders: obs.seeders, leechers: obs.leechers, peerWeight: obs.dhtPeerCount
})
const viaProbe = scoreHealth({
  seeders: obs.seeders, leechers: obs.leechers, peerWeight: obs.dhtPeerCount, locality: 1
})
check('shared and probed agree when locality is unknown',
  viaShared === viaProbe,
  `${viaShared} === ${viaProbe}`)

// Locality is the one legitimate divergence: a local probe holds addresses
// and can tell a rack-local peer from a cross-region one, while shared
// health holds a bare count. Four rack-local peers must beat twenty distant
// ones — the inversion locality.js exists to fix.
const rackLocal = scoreHealth({ peerWeight: 4 * 3.0, locality: 3.0 })
const crossRegion = scoreHealth({ peerWeight: 20 * 0.3, locality: 0.3 })
check('locality still inverts raw peer count',
  rackLocal > crossRegion,
  `4 rack-local (${rackLocal}) > 20 cross-region (${crossRegion})`)

console.log('\n[6] The Big Buck Bunny pole, at the scoring layer')

// Nothing in the score may punish an empty DHT window. This is the check
// that rules out every "just damp candidates with no peers" fix.
const bbb = scoreHealth({ seeders: 255, leechers: 32, peerWeight: 0 })
check('tracker-only health still scores healthy',
  bbb >= 255 * SEEDER_WEIGHT,
  `255 seeders / 0 peers -> ${bbb}`)

console.log('\n[7] Shared health only short-circuits a probe when it knows something')

// `_coversAll` is the gate in front of the fast path: when it returns true,
// rank() answers from shared state and never probes. It takes no `this`, so
// it can be called unbound rather than standing up a DHT.
const coversAll = (shared, hashes) =>
  SwarmScout.prototype._coversAll.call(null, shared, hashes)

const H = 'a'.repeat(40)
const healthy = { seeders: 62, leechers: 5, dhtPeerCount: 18, ts: Date.now() }

check('a healthy fresh entry covers',
  coversAll({ [H]: healthy }, [H]) === true)

// The second half of the poisoning. Even with the Worker fixed, keys written
// before the fix live out their TTL, and a client cannot assume the control
// plane it is talking to has been deployed since. An entry that establishes
// nothing must send the client to probe locally instead.
check('an all-zero entry does not cover',
  coversAll({ [H]: { seeders: 0, leechers: 0, dhtPeerCount: 0, ts: Date.now() } }, [H]) === false,
  'a legacy zero key sends the client to probe locally')

check('a missing entry does not cover',
  coversAll({}, [H]) === false)
check('a stale entry does not cover',
  coversAll({ [H]: { ...healthy, confidence: 'stale' } }, [H]) === false)
check('an aged-out entry does not cover',
  coversAll({ [H]: { ...healthy, ts: Date.now() - 86_400_000 } }, [H]) === false)

// Partial coverage is useless: ranking compares candidates against each
// other, so one uncovered hash has to send the whole batch to a local probe.
const H2 = 'b'.repeat(40)
check('one uncovered candidate uncovers the batch',
  coversAll({ [H]: healthy }, [H, H2]) === false)

const summary = results.filter(x => !x.pass)
console.log(`\n${'='.repeat(64)}`)
console.log(`${results.length - summary.length}/${results.length} checks passed`)
summary.forEach(f => console.log(`  FAILED: ${f.name}${f.detail ? ` - ${f.detail}` : ''}`))
process.exit(summary.length ? 1 : 0)
