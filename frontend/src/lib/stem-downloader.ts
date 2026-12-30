import { concat, findLastGranule, OggOpusReader, UnsupportedStreamError } from './ogg-opus'
import { readCachedStem, trimStemCache, writeCachedStem } from './stem-cache'

/** Enough for a few seconds of audio at every quality profile. */
const FIRST_SLICE_BYTES = 48 * 1024
const MIN_TAIL_BYTES = 4 * 1024
const MAX_TAIL_BYTES = 20 * 1024
const MIN_SLICE_BYTES = 64 * 1024
const MAX_SLICE_BYTES = 2 * 1024 * 1024
/** Bytes kept in flight, expressed as seconds of measured throughput. */
const IN_FLIGHT_SECONDS = 2
const MIN_PARALLEL_SLICES = 4
const MAX_PARALLEL_SLICES = 24
/** The first round only consists of small requests, so more may overlap. */
const MAX_PARALLEL_FIRST_REQUESTS = 64
const MAX_ATTEMPTS = 4
const RETRY_DELAY_MS = 500

export type StemDownloadSource = {
  name: string
  url: string
  /** 0 when unknown, which disables ranged downloads for the stem. */
  sizeBytes: number
}

/** A range request failed in a way that suggests the server refuses them. */
class RangeUnavailableError extends Error {}

export class StemDownload {
  readonly source: StemDownloadSource
  /** Null once the stem turned out not to be Ogg Opus. */
  reader: OggOpusReader | null = new OggOpusReader()
  complete = false
  totalBytes: number
  /** Bytes received contiguously from the start of the file. */
  offset = 0
  /** End of the file, fetched early because it holds the duration. */
  tail: Uint8Array | null = null
  /** Where the tail starts, set as soon as it is requested. */
  tailStart: number | null = null
  tailBusy = false
  bodyBusy = false
  private lastGranule: number | null = null
  private chunks: Uint8Array[] = []

  constructor(source: StemDownloadSource) {
    this.source = source
    this.totalBytes = source.sizeBytes
  }

  get receivedBytes(): number {
    return this.offset + (this.complete ? 0 : (this.tail?.length ?? 0))
  }

  /** First byte that no longer has to be requested as part of the body. */
  get bodyEnd(): number {
    return this.tailStart ?? this.totalBytes
  }

  /** Total duration, usually known long before the download completes. */
  get durationSeconds(): number | null {
    if (this.lastGranule === null) return null
    return this.reader?.granuleToSeconds(this.lastGranule) ?? null
  }

  get needsTail(): boolean {
    return this.reader !== null && this.lastGranule === null && this.offset < this.bodyEnd
  }

  append(bytes: Uint8Array): void {
    this.chunks.push(bytes)
    this.offset += bytes.length
    this.feedReader((reader) => reader.push(bytes))
  }

  /** Prepends to the tail received so far. */
  extendTail(bytes: Uint8Array): void {
    this.tail = this.tail ? concat([bytes, this.tail]) : bytes
    this.lastGranule = findLastGranule(this.tail)
  }

  finishIfDone(): void {
    if (this.offset < this.bodyEnd || this.tailBusy) return
    if (this.tail) {
      const tail = this.tail
      this.tail = null
      this.append(tail)
    }
    this.finish()
  }

  finish(): void {
    this.totalBytes = this.offset
    this.feedReader((reader) => reader.end())
    this.complete = true
  }

  /** The whole file; only meaningful once complete. */
  wholeFile(): Uint8Array<ArrayBuffer> {
    const file = concat(this.chunks)
    this.chunks = [file]
    return file
  }

  private feedReader(feed: (reader: OggOpusReader) => void): void {
    if (!this.reader) return
    try {
      feed(this.reader)
    } catch (error) {
      if (!(error instanceof UnsupportedStreamError)) throw error
      this.reader = null
    }
  }
}

/**
 * Downloads all stems of a score side by side, a slice at a time, always
 * continuing with the stem that has the least audio.  All stems therefore become
 * playable from the start together instead of one after the other.
 */
export class StemDownloader {
  readonly downloads: StemDownload[]
  private readonly onData: (download: StemDownload) => void
  private readonly controller = new AbortController()
  private rangesWork = false
  private useRanges = true
  private startedAt = 0
  private networkBytes = 0

  constructor(sources: StemDownloadSource[], onData: (download: StemDownload) => void) {
    this.downloads = sources.map((source) => new StemDownload(source))
    this.onData = onData
  }

  get receivedBytes(): number {
    return this.downloads.reduce((total, download) => total + download.receivedBytes, 0)
  }

  get totalBytes(): number {
    return this.downloads.reduce((total, download) => total + download.totalBytes, 0)
  }

  get complete(): boolean {
    return this.downloads.every((download) => download.complete)
  }

  /** Time the rest of the download should take at the speed seen so far. */
  get remainingSeconds(): number {
    if (this.complete) return 0
    if (this.downloads.some((download) => download.totalBytes === 0)) return Infinity
    return (this.totalBytes - this.receivedBytes) / this.bytesPerSecond
  }

  abort(): void {
    this.controller.abort()
  }

  /**
   * Resolves when every stem is complete.  `onStarted` runs once the first
   * requests are on their way, or when none are needed.
   */
  async run(onStarted: () => void = () => {}): Promise<void> {
    const missing: StemDownload[] = []
    await Promise.all(this.downloads.map(async (download) => {
      const cached = await readCachedStem(download.source.url)
      this.controller.signal.throwIfAborted()
      if (!cached) {
        missing.push(download)
        return
      }
      download.append(cached)
      download.finish()
      this.onData(download)
    }))
    if (missing.length === 0) {
      onStarted()
      return
    }

    this.startedAt = performance.now()
    this.useRanges = missing.every((download) => download.totalBytes > 0)
    try {
      if (this.useRanges) await this.downloadInSlices(missing, onStarted)
    } catch (error) {
      if (!(error instanceof RangeUnavailableError)) throw error
      this.useRanges = false
    }
    if (!this.useRanges) {
      const whole = missing.map((download) => this.downloadWhole(download))
      onStarted()
      await Promise.all(whole)
    }

    for (const download of missing) {
      await writeCachedStem(download.source.url, download.wholeFile())
      this.controller.signal.throwIfAborted()
    }
    await trimStemCache()
  }

  private get bytesPerSecond(): number {
    const seconds = (performance.now() - this.startedAt) / 1000
    return seconds > 0 ? this.networkBytes / seconds : 0
  }

  private async downloadInSlices(downloads: StemDownload[], onStarted: () => void): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let active = 0
      let failure: { error: unknown } | null = null

      const pump = () => {
        if (failure) {
          // Let running slices settle first: the caller may restart downloads.
          if (active === 0) reject(failure.error)
          return
        }
        while (true) {
          const slice = this.nextSlice(downloads, active)
          if (!slice) break
          active += 1
          slice.run().then(
            () => {
              active -= 1
              pump()
            },
            (error: unknown) => {
              active -= 1
              failure ??= { error }
              pump()
            },
          )
        }
        if (active === 0 && downloads.every((download) => download.complete)) resolve()
      }
      pump()
      onStarted()
    })
  }

  private nextSlice(
    downloads: StemDownload[],
    active: number,
  ): { run: () => Promise<void> } | null {
    if (active >= MAX_PARALLEL_FIRST_REQUESTS) return null
    const unfinished = downloads.filter((download) => !download.complete)

    // 1. The beginning and the end of every stem.
    const unstarted = unfinished.find((download) => download.offset === 0 && !download.bodyBusy)
    if (unstarted) return this.bodySlice(unstarted, FIRST_SLICE_BYTES)
    const withoutTail = unfinished.find((download) =>
      download.needsTail
      && !download.tailBusy
      // A second, larger attempt needs the page size and must not overlap.
      && (download.tailStart === null || (download.offset > 0 && !download.bodyBusy)),
    )
    if (withoutTail) return this.tailSlice(withoutTail)

    // 2. Whichever stem would run dry first.
    const inFlightBytes = this.bytesPerSecond * IN_FLIGHT_SECONDS
    const parallel = Math.min(
      MAX_PARALLEL_SLICES,
      unfinished.length,
      Math.max(MIN_PARALLEL_SLICES, Math.floor(inFlightBytes / MIN_SLICE_BYTES)),
    )
    if (active >= parallel) return null
    const idle = unfinished.filter((download) =>
      !download.bodyBusy && download.offset < download.bodyEnd,
    )
    if (idle.length === 0) return null
    const next = idle.reduce((least, download) =>
      (download.reader?.receivedSeconds ?? 0) < (least.reader?.receivedSeconds ?? 0)
        ? download
        : least,
    )
    return this.bodySlice(
      next,
      Math.min(MAX_SLICE_BYTES, Math.max(MIN_SLICE_BYTES, inFlightBytes / parallel)),
    )
  }

  private bodySlice(download: StemDownload, size: number): { run: () => Promise<void> } {
    const start = download.offset
    let end = Math.min(download.bodyEnd, Math.ceil(start + size))
    // Avoid a tiny extra request at the end.
    if (download.bodyEnd - end < size / 2) end = download.bodyEnd
    // A file this small needs no separate tail.
    if (end === download.totalBytes) download.tailStart = end
    download.bodyBusy = true

    return {
      run: async () => {
        const bytes = await this.fetchRange(download, start, end)
        download.append(bytes)
        download.bodyBusy = false
        download.finishIfDone()
        this.onData(download)
      },
    }
  }

  private tailSlice(download: StemDownload): { run: () => Promise<void> } {
    // The duration is in the last Ogg page, which usually spans one second.
    // Guess its size first; retry with the real page size if that fell short.
    const end = download.bodyEnd
    const size = download.tailStart === null
      ? Math.min(MAX_TAIL_BYTES, Math.max(MIN_TAIL_BYTES, Math.ceil(download.totalBytes / 80)))
      : Math.max(MAX_TAIL_BYTES, (download.reader?.maxPageBytes ?? 0) * 2)
    // Before the first slice arrives, `offset` does not cover it yet.
    const start = Math.min(end, Math.max(FIRST_SLICE_BYTES, download.offset, end - size))
    download.tailStart = start
    download.tailBusy = true

    return {
      run: async () => {
        const bytes = await this.fetchRange(download, start, end)
        download.extendTail(bytes)
        download.tailBusy = false
        download.finishIfDone()
        this.onData(download)
      },
    }
  }

  private async fetchRange(
    download: StemDownload,
    start: number,
    end: number,
  ): Promise<Uint8Array> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const response = await fetch(download.source.url, {
          headers: { Range: `bytes=${start}-${end - 1}` },
          signal: this.controller.signal,
        })
        if (response.status === 200 || response.status === 416) {
          // Range ignored, or the file is not the size we were told.
          await response.body?.cancel()
          throw new RangeUnavailableError()
        }
        assertOk(response, download.source.name)
        const bytes = new Uint8Array(await response.arrayBuffer())
        if (bytes.length !== end - start) throw new RangeUnavailableError()
        this.networkBytes += bytes.length
        this.rangesWork = true
        return bytes
      } catch (error) {
        // `fetch` rejects with a TypeError for network and CORS failures alike.
        if (!(error instanceof TypeError)) throw error
        if (!this.rangesWork) throw new RangeUnavailableError()
        if (attempt >= MAX_ATTEMPTS) {
          throw new Error(`Failed to fetch stem "${download.source.name}": connection lost`)
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * attempt))
      }
    }
  }

  /** Plain download, continuing after whatever ranges already delivered. */
  private async downloadWhole(download: StemDownload): Promise<void> {
    if (download.complete) return
    download.tail = null
    download.tailStart = null

    const response = await fetch(download.source.url, { signal: this.controller.signal })
    assertOk(response, download.source.name)
    const contentLength = Number(response.headers.get('Content-Length') ?? '0')
    if (contentLength > 0) download.totalBytes = contentLength

    let skip = download.offset
    const receive = (bytes: Uint8Array) => {
      this.networkBytes += bytes.length
      const fresh = bytes.subarray(Math.min(skip, bytes.length))
      skip -= bytes.length - fresh.length
      if (fresh.length === 0) return
      download.append(fresh)
      this.onData(download)
    }

    if (response.body) {
      const reader = response.body.getReader()
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        receive(value)
      }
    } else {
      receive(new Uint8Array(await response.arrayBuffer()))
    }
    download.finish()
    this.onData(download)
  }
}

function assertOk(response: Response, name: string): void {
  if (!response.ok) {
    throw new Error(`Failed to fetch stem "${name}": HTTP ${response.status}`)
  }
}
