'use strict'

/**
 * Package entry point.
 *
 * Re-exports only. Importing this must not open a socket, read a cache or
 * start a DHT — it used to be the demo, so `import SwarmScout from
 * 'swarmproof'` ran a three-candidate ranking and started streaming Sintel
 * as a side effect of the import. The demo now lives in `tools/demo.mjs`
 * (`npm run demo`), which is where a thing with side effects belongs.
 *
 * Nothing here constructs anything. `SwarmScout.create()` is the entry to
 * the engine and is deliberately async; see its constructor for why.
 *
 *   import SwarmScout, { parseInput, PeerTable } from 'swarmproof'
 *
 *   const scout = await SwarmScout.create()
 *   const [best] = await scout.assess([parseInput(magnet)])
 *   scout.destroy()
 */

import SwarmScout from './swarmScout.js'

export default SwarmScout
export { SwarmScout }

/** Streaming is a separate object: ranking decides, this plays bytes. */
export { default as StreamServer } from './streamServer.js'

/** Candidate construction from a magnet link or a bare 40-char infohash. */
export { parseInput, makeCandidate, PRESETS, TRACKERS } from './catalog.js'

/** Address liveness, reusable across calls — pass as `opts.table`. */
export { PeerTable } from './peerTable.js'

/** Verify one candidate directly: SHA1(info) is checked against the hash. */
export { fetchFromAny } from './metainfo.js'

/** The ranking weights, shared by the probed and shared-health paths. */
export {
  scoreHealth,
  establishesNothing,
  SEEDER_WEIGHT,
  LEECHER_WEIGHT,
  PEER_WEIGHT
} from './score.js'

/** Gates what may be persisted by the crawler. Ported from bitmagnet (MIT). */
export { ContentFilter, compileKeyword, compileKeywords } from './contentFilter.js'
