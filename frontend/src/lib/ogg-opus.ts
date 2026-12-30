/**
 * Incremental Ogg Opus reader.
 *
 * `decodeAudioData` only accepts complete files, so a stem normally has to be
 * downloaded in full before any of it can be heard.  This reader splits the
 * bytes received so far into Opus packets and re-wraps runs of packets as small
 * standalone Ogg files that `decodeAudioData` can handle on their own.
 */

/** Opus always decodes at 48 kHz, and Ogg granule positions use that rate. */
export const OPUS_SAMPLE_RATE = 48_000

/**
 * Packets decoded and thrown away before each segment.  Opus carries decoder
 * state between packets; RFC 7845 asks for at least 80 ms of pre-roll, and half a
 * second makes the result practically identical to decoding the whole file.
 */
const PRE_ROLL_FRAMES = OPUS_SAMPLE_RATE / 2

const HEADER_BYTES = 27
const MAX_LACING_VALUES = 255

export class UnsupportedStreamError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsupportedStreamError'
  }
}

export type OpusSegment = {
  /** Standalone Ogg Opus file. */
  file: ArrayBuffer
  /** Exact number of frames the file decodes to. */
  decodedFrames: number
  /** Leading decoded frames to discard (codec delay or pre-roll). */
  skipFrames: number
  /** Frames to keep after `skipFrames`. */
  frames: number
  /** Position of the first kept frame on the stem's timeline. */
  startFrame: number
}

type Packet = { data: Uint8Array; frames: number }

export class OggOpusReader {
  private pending: Uint8Array = new Uint8Array(0)
  private partialPacket: Uint8Array[] = []
  private head: Uint8Array | null = null
  private tagsSeen = false
  private preSkip = 0

  /** Pre-roll packets followed by packets that were not handed out yet. */
  private packets: Packet[] = []
  private preRollCount = 0
  /** Raw decoder position (codec delay included) of the first new packet. */
  private position = 0
  private availableFrames = 0
  private finalGranule: number | null = null
  private largestPage = 0
  private ended = false

  get maxPageBytes(): number {
    return this.largestPage
  }

  /** Audio received so far, in seconds. */
  get receivedSeconds(): number {
    return Math.max(0, this.position + this.availableFrames - this.preSkip) / OPUS_SAMPLE_RATE
  }

  /** Null until the stream header was read. */
  granuleToSeconds(granule: number): number | null {
    if (!this.head) return null
    return Math.max(0, granule - this.preSkip) / OPUS_SAMPLE_RATE
  }

  push(chunk: Uint8Array): void {
    const data = this.pending.length > 0 ? concat([this.pending, chunk]) : chunk
    let offset = 0

    while (true) {
      const page = parsePage(data, offset)
      if (!page) break
      this.largestPage = Math.max(this.largestPage, page.end - offset)
      this.readPage(data, page)
      offset = page.end
    }

    this.pending = data.slice(offset)
  }

  /** Signals that no more bytes will be pushed. */
  end(): void {
    if (!this.head) {
      throw new UnsupportedStreamError('Not an Ogg Opus stream')
    }
    this.ended = true
  }

  /**
   * Returns the next decodable run of packets, or null while fewer than
   * `minFrames` are available (the remainder is returned once ended).
   */
  takeSegment(minFrames: number, maxFrames: number): OpusSegment | null {
    if (!this.head || this.availableFrames === 0) return null
    if (!this.ended && this.availableFrames < minFrames) return null

    let count = this.preRollCount
    let newFrames = 0
    while (count < this.packets.length && newFrames < maxFrames) {
      newFrames += this.packets[count].frames
      count += 1
    }

    const used = this.packets.slice(0, count)
    const preRollFrames = sumFrames(used.slice(0, this.preRollCount))
    const codecDelay = Math.max(0, Math.min(newFrames, this.preSkip - this.position))
    const startFrame = Math.max(0, this.position - this.preSkip)
    let frames = newFrames - codecDelay

    this.position += newFrames
    this.availableFrames -= newFrames

    // The last page's granule position trims the encoder's end padding.
    if (this.finalGranule !== null && this.availableFrames === 0) {
      const total = this.finalGranule - this.preSkip
      frames = Math.max(0, Math.min(frames, total - startFrame))
    }

    // Keep the tail of this run as pre-roll for the next one.
    let keepFrom = count
    let kept = 0
    while (keepFrom > 0 && kept < PRE_ROLL_FRAMES) {
      keepFrom -= 1
      kept += this.packets[keepFrom].frames
    }
    this.packets = this.packets.slice(keepFrom)
    this.preRollCount = count - keepFrom

    return {
      file: writeOggOpus(this.head, used),
      decodedFrames: preRollFrames + newFrames,
      skipFrames: preRollFrames + codecDelay,
      frames,
      startFrame,
    }
  }

  private readPage(data: Uint8Array, page: Page): void {
    if (!page.continued) this.partialPacket = []

    let cursor = page.bodyStart
    let length = 0
    for (let index = 0; index < page.lacing.length; index += 1) {
      length += page.lacing[index]
      const complete = page.lacing[index] < 255
      if (!complete && index < page.lacing.length - 1) continue

      const part = data.slice(cursor, cursor + length)
      cursor += length
      length = 0
      this.partialPacket.push(part)
      if (complete) {
        const packet = this.partialPacket.length === 1 ? part : concat(this.partialPacket)
        this.partialPacket = []
        this.readPacket(packet)
      }
    }

    if (page.last) this.finalGranule = page.granule
  }

  private readPacket(packet: Uint8Array): void {
    if (!this.head) {
      if (!startsWith(packet, 'OpusHead') || packet.length < 19) {
        throw new UnsupportedStreamError('Not an Ogg Opus stream')
      }
      if (packet[18] !== 0) {
        throw new UnsupportedStreamError('Unsupported Opus channel mapping')
      }
      this.head = packet
      this.preSkip = packet[10] | (packet[11] << 8)
      return
    }
    if (!this.tagsSeen) {
      this.tagsSeen = true
      return
    }
    if (packet.length === 0) return

    const frames = packetFrames(packet)
    this.packets.push({ data: packet, frames })
    this.availableFrames += frames
  }
}

/** Finds the granule position of the last complete page in a file's tail. */
export function findLastGranule(tail: Uint8Array): number | null {
  for (let offset = tail.length - HEADER_BYTES; offset >= 0; offset -= 1) {
    if (tail[offset] !== 0x4f || !startsWith(tail.subarray(offset), 'OggS')) continue
    const page = parsePage(tail, offset)
    // A real last page ends exactly at the end of the file.
    if (page && page.end === tail.length) return page.granule
  }
  return null
}

type Page = {
  continued: boolean
  last: boolean
  granule: number | null
  lacing: Uint8Array
  bodyStart: number
  end: number
}

function parsePage(data: Uint8Array, offset: number): Page | null {
  if (offset + HEADER_BYTES > data.length) return null
  if (!startsWith(data.subarray(offset), 'OggS')) {
    throw new UnsupportedStreamError('Not an Ogg stream')
  }

  const segmentCount = data[offset + 26]
  const bodyStart = offset + HEADER_BYTES + segmentCount
  if (bodyStart > data.length) return null

  const lacing = data.subarray(offset + HEADER_BYTES, bodyStart)
  let end = bodyStart
  for (const value of lacing) end += value
  if (end > data.length) return null

  const view = new DataView(data.buffer, data.byteOffset + offset + 6, 8)
  const low = view.getUint32(0, true)
  const high = view.getUint32(4, true)
  return {
    continued: (data[offset + 5] & 1) !== 0,
    last: (data[offset + 5] & 4) !== 0,
    // All ones means that no packet finishes on this page.
    granule: low === 0xffffffff && high === 0xffffffff ? null : high * 2 ** 32 + low,
    lacing,
    bodyStart,
    end,
  }
}

/** Number of 48 kHz frames in an Opus packet (RFC 6716, section 3.1). */
function packetFrames(packet: Uint8Array): number {
  const config = packet[0] >> 3
  let frameSize: number
  if (config < 12) frameSize = [480, 960, 1920, 2880][config & 3]
  else if (config < 16) frameSize = [480, 960][config & 1]
  else frameSize = [120, 240, 480, 960][config & 3]

  const code = packet[0] & 3
  const count = code === 0 ? 1 : code < 3 ? 2 : (packet[1] ?? 0) & 0x3f
  return frameSize * count
}

function writeOggOpus(sourceHead: Uint8Array, packets: Packet[]): ArrayBuffer {
  const head = sourceHead.slice()
  // Report no codec delay: callers trim explicitly, which keeps the decoded
  // length identical across browsers.
  head[10] = 0
  head[11] = 0
  const tags = new Uint8Array(16)
  tags.set(ascii('OpusTags'))

  const pages = [writePage([head], 0, 0, 2), writePage([tags], 0, 1, 0)]
  let granule = 0
  let index = 0
  while (index < packets.length) {
    const body: Uint8Array[] = []
    let lacingValues = 0
    while (index < packets.length) {
      const needed = Math.floor(packets[index].data.length / 255) + 1
      if (lacingValues + needed > MAX_LACING_VALUES) break
      lacingValues += needed
      granule += packets[index].frames
      body.push(packets[index].data)
      index += 1
    }
    if (body.length === 0) {
      throw new UnsupportedStreamError('Opus packet too large')
    }
    pages.push(writePage(body, granule, pages.length, index === packets.length ? 4 : 0))
  }
  return concat(pages).buffer
}

function writePage(
  packets: Uint8Array[],
  granule: number,
  sequence: number,
  flags: number,
): Uint8Array {
  const lacing: number[] = []
  for (const packet of packets) {
    for (let rest = packet.length; ; rest -= 255) {
      lacing.push(Math.min(rest, 255))
      if (rest < 255) break
    }
  }

  const header = new Uint8Array(HEADER_BYTES + lacing.length)
  header.set(ascii('OggS'))
  header[5] = flags
  const view = new DataView(header.buffer)
  view.setUint32(6, granule % 2 ** 32, true)
  view.setUint32(10, Math.floor(granule / 2 ** 32), true)
  view.setUint32(14, 1, true)
  view.setUint32(18, sequence, true)
  header[26] = lacing.length
  header.set(lacing, HEADER_BYTES)

  const page = concat([header, ...packets])
  new DataView(page.buffer).setUint32(22, oggCrc(page), true)
  return page
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index << 24
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1
  }
  return value >>> 0
})

function oggCrc(data: Uint8Array): number {
  let crc = 0
  for (const byte of data) {
    crc = (crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]
  }
  return crc >>> 0
}

export function concat(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let offset = 0
  for (const part of parts) {
    result.set(part, offset)
    offset += part.length
  }
  return result
}

function sumFrames(packets: Packet[]): number {
  return packets.reduce((total, packet) => total + packet.frames, 0)
}

function ascii(text: string): Uint8Array {
  return Uint8Array.from(text, (character) => character.charCodeAt(0))
}

function startsWith(data: Uint8Array, text: string): boolean {
  if (data.length < text.length) return false
  for (let index = 0; index < text.length; index += 1) {
    if (data[index] !== text.charCodeAt(index)) return false
  }
  return true
}
