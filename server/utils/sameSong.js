/**
 * 跨平台同曲判定（服务端）：统一实现见 shared/songIdentity.js
 * 与前端 src/utils/trackMatch.js 共用同一口径。
 */
export {
  VERSION_TAG_RE,
  canonicalizeTitle,
  normalizeSongTitle,
  normalizeSongArtist,
  songDupKey,
  parseTrackDurationSec,
  isSameSongIdentity,
  isSameSongForLibraryMatch,
  findSameSongIndex,
  mergeSameSongSnapshots,
  dedupeSameSongs,
  mergeRecentPlaysLists,
} from '../shared/songIdentity.js'
