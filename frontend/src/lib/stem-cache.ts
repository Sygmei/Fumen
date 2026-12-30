/**
 * Keeps downloaded stems on the device so reopening a score needs no network.
 *
 * Stem URLs carry a version, so an entry never goes stale: re-processing a score
 * changes the URL and the old entry is evicted eventually.  Everything here is
 * best-effort; a missing or full cache only means downloading again.
 */

const CACHE_NAME = 'fumen-stems-v1'
const INDEX_KEY = 'fumen:stem-cache-index'
const MAX_BYTES = 300 * 1024 * 1024

type CacheIndex = Record<string, { size: number; usedAt: number }>

export async function readCachedStem(url: string): Promise<Uint8Array | null> {
  try {
    const index = readIndex()
    const entry = index[url]
    if (!entry) return null

    const cache = await caches.open(CACHE_NAME)
    const response = await cache.match(url)
    if (!response) return null

    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length !== entry.size) return null

    updateIndex((current) => {
      current[url] = { size: bytes.length, usedAt: Date.now() }
    })
    return bytes
  } catch {
    return null
  }
}

export async function writeCachedStem(url: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  try {
    const cache = await caches.open(CACHE_NAME)
    await cache.put(url, new Response(bytes, { headers: { 'content-type': 'audio/ogg' } }))
    updateIndex((index) => {
      index[url] = { size: bytes.length, usedAt: Date.now() }
    })
  } catch {
    /* Storage unavailable or full. */
  }
}

/** Evicts the least recently used stems beyond the size limit. */
export async function trimStemCache(): Promise<void> {
  try {
    const cache = await caches.open(CACHE_NAME)
    const evicted = new Set<string>()
    updateIndex((index) => {
      let total = 0
      const newestFirst = Object.entries(index).sort((a, b) => b[1].usedAt - a[1].usedAt)
      for (const [url, entry] of newestFirst) {
        total += entry.size
        if (total > MAX_BYTES) {
          evicted.add(url)
          delete index[url]
        }
      }
    })
    await Promise.all([...evicted].map((url) => cache.delete(url)))
  } catch {
    /* Nothing to trim. */
  }
}

function readIndex(): CacheIndex {
  return JSON.parse(localStorage.getItem(INDEX_KEY) ?? '{}') as CacheIndex
}

function updateIndex(update: (index: CacheIndex) => void): void {
  const index = readIndex()
  update(index)
  localStorage.setItem(INDEX_KEY, JSON.stringify(index))
}
