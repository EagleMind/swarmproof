'use strict'

/**
 * The ranking score, in one place.
 *
 * There are two callers and they see different evidence. A local probe has
 * peer *addresses*, so it can weight them by locality. Shared health has
 * only a peer *count*, because the control plane deliberately stores no
 * peer lists (ARCHITECTURE §3). Both still have to produce numbers that can
 * be compared against each other — `rank()` returns a mix of the two, and
 * the benchmark's rank-inversion metric is meaningless if the two paths
 * weight a seeder differently.
 *
 * So the weights live here and the callers differ only in what they can
 * supply: a caller with no locality information passes the neutral 1.0 and
 * gets exactly the flat formula, which is what the shared path wants.
 */

/**
 * Relative weights.
 *
 * `seeder >> peer >> leecher` is the intent. A seeder has the whole file by
 * definition; a peer address is something we can open a socket to; a leecher
 * is someone else who also wants it, which is the weakest of the three and
 * is weighted accordingly.
 *
 * Read the result honestly: the seeder and leecher terms come from a tracker
 * scrape and are *claims* that nothing verifies, while the peer term is the
 * only half backed by an address that answered. A high score built entirely
 * from the claim half means a tracker said so, nothing more. `assess()`
 * exists because no weighting of these three numbers can fix that.
 */
export const SEEDER_WEIGHT = 10
export const LEECHER_WEIGHT = 1
export const PEER_WEIGHT = 4

/** No locality information: every peer counts the same. */
export const NEUTRAL_LOCALITY = 1

/**
 * @param {object} o
 * @param {number} [o.seeders]    claimed, from a tracker scrape
 * @param {number} [o.leechers]   claimed, from a tracker scrape
 * @param {number} [o.peerWeight] locality-weighted peer count, or a raw
 *                                count when locality is unknown
 * @param {number} [o.locality]   mean locality of the observed peers; 1.0
 *                                when nothing was observed, which leaves the
 *                                claim half untouched
 * @returns {number} unrounded; callers round once at the end
 */
export function scoreHealth ({
  seeders = 0,
  leechers = 0,
  peerWeight = 0,
  locality = NEUTRAL_LOCALITY
} = {}) {
  return (seeders * SEEDER_WEIGHT + leechers * LEECHER_WEIGHT) * locality +
    peerWeight * PEER_WEIGHT
}

/**
 * True when an observation establishes nothing at all.
 *
 * The asymmetry this guards is the one that runs through the whole system:
 * an unreachable tracker returns 0, an empty swarm returns 0, and a DHT
 * window that closed before peers arrived returns 0. Nothing downstream can
 * tell those apart, so an observation that is all zeros must never be
 * recorded as fact, cached, or allowed to stand in for a probe.
 *
 * Accepts either field name for the peer count, because the wire format
 * calls it `dhtPeerCount` and the client calls it `dhtCount`.
 */
export function establishesNothing (obs) {
  if (!obs) return true
  const peers = obs.dhtPeerCount ?? obs.dhtCount ?? 0
  return (obs.seeders || 0) === 0 &&
    (obs.leechers || 0) === 0 &&
    (peers || 0) === 0
}
