import { OPUS_SAMPLE_RATE } from './ogg-opus'
import { StemDownloader, type StemDownload } from './stem-downloader'

export type StemTrack = {
  id: string
  name: string
  instrumentName: string
  volume: number
  muted: boolean
}

export type LoadedStems = {
  duration: number
  tracks: StemTrack[]
}

type StemSource = {
  id: string
  name: string
  instrumentName: string
  fullStemUrl: string
  /** 0 when unknown. */
  sizeBytes: number
}

export type StemLoadEvents = {
  /** The first downloads are on their way and no longer need the main thread. */
  onRequestsSent?: () => void
  /** Fraction of the score that can be played without waiting. */
  onProgress?: (progress: number) => void
  /** Playback paused itself to wait for the network, or resumed. */
  onBufferingChange?: (buffering: boolean) => void
  /** The exact duration became known after loading returned. */
  onDurationChange?: (duration: number) => void
  /** Downloading failed after loading returned. */
  onError?: (error: unknown) => void
}

type AudioSegment = {
  startFrame: number
  buffer: AudioBuffer
}

type InternalTrack = {
  meta: StemSource
  download: StemDownload
  /** Consecutive pieces of decoded audio, in order. */
  segments: AudioSegment[]
  decodedFrames: number
  /** Every byte was downloaded and decoded. */
  complete: boolean
  decoding: boolean
  gain: GainNode
  analyser: AnalyserNode
  analyserData: Uint8Array<ArrayBuffer>
  // Created fresh on every play(); empty when paused/stopped.
  // AudioBufferSourceNode cannot be reused after stop().
  sourceNodes: AudioBufferSourceNode[]
  volume: number
  muted: boolean
}

export class StemMixerPlayer {
  // Small lookahead so all source nodes are scheduled before the start time
  // arrives.  50 ms is imperceptible but gives the browser enough runway.
  private static readonly START_LOOKAHEAD_SECONDS = 0.05
  /** Decoded audio required ahead of the playhead before (re)starting. */
  private static readonly MIN_BUFFER_SECONDS = 4
  /** Playback pauses itself when less than this is left. */
  private static readonly STALL_THRESHOLD_SECONDS = 0.3
  private static readonly BUFFER_CHECK_INTERVAL_MS = 100
  private static readonly MIN_SEGMENT_SECONDS = 2
  private static readonly MAX_SEGMENT_SECONDS = 20
  private static readonly MAX_PARALLEL_DECODES = 8

  private context: AudioContext | null = null
  private tracks = new Map<string, InternalTrack>()
  private _duration = 0
  private _levelMultiplier = 15
  private _isPlaying = false
  private _playbackOffset = 0
  private _isReadyToPlay = false
  // The AudioContext.currentTime value at which playback was scheduled to
  // begin (i.e. START_LOOKAHEAD_SECONDS in the future from the moment play()
  // ran).  Used as the single authoritative clock; no per-track clocks exist.
  private _contextTimeAtStart = 0
  private countInNodes: OscillatorNode[] = []
  private downloader: StemDownloader | null = null
  private events: StemLoadEvents = {}
  private activeDecodes = 0
  private notifyLoadStep: (() => void) | null = null
  private failure: { error: unknown } | null = null
  private isBuffering = false
  private bufferTimer: number | null = null

  /**
   * Resolves as soon as playback can start without being interrupted, given the
   * measured download speed.  The remaining audio keeps loading in background.
   */
  async loadStems(stems: StemSource[], events: StemLoadEvents = {}): Promise<LoadedStems> {
    await this.dispose()

    // Segments are cut on 48 kHz sample boundaries.  Running the context at the
    // same rate avoids resampling them one by one, which would be audible.
    const context = new AudioContext({ sampleRate: OPUS_SAMPLE_RATE })
    this.context = context
    this.events = events

    const downloader = new StemDownloader(
      stems.map((stem) => ({
        name: stem.name,
        url: stem.fullStemUrl,
        sizeBytes: stem.sizeBytes,
      })),
      () => {
        if (this.downloader === downloader) this._onLoadStep()
      },
    )
    this.downloader = downloader

    stems.forEach((stem, index) => {
      const gain = context.createGain()
      gain.gain.value = 1
      const analyser = context.createAnalyser()
      analyser.fftSize = 1024
      analyser.smoothingTimeConstant = 0.6

      // gain -> analyser -> destination stays wired for the lifetime of the
      // AudioContext.  The transient source nodes plug into gain on each play().
      gain.connect(analyser)
      analyser.connect(context.destination)

      this.tracks.set(stem.id, {
        meta: stem,
        download: downloader.downloads[index],
        segments: [],
        decodedFrames: 0,
        complete: false,
        decoding: false,
        gain,
        analyser,
        analyserData: new Uint8Array(analyser.fftSize) as Uint8Array<ArrayBuffer>,
        sourceNodes: [],
        volume: 1,
        muted: false,
      })
    })

    downloader.run(events.onRequestsSent).catch((error: unknown) => {
      if (this.downloader === downloader) this._fail(error)
    })

    while (!this._canPlayFrom(0)) {
      await new Promise<void>((resolve) => { this.notifyLoadStep = resolve })
      if (this.downloader !== downloader) throw new Error('Stem loading was cancelled')
      // Read through a method: the field changes while this function waits.
      this._throwIfFailed()
    }
    this._isReadyToPlay = true

    return {
      duration: this._duration,
      tracks: stems.map((stem) => ({
        id: stem.id,
        name: stem.name,
        instrumentName: stem.instrumentName,
        volume: 1,
        muted: false,
      })),
    }
  }

  async play(options?: { startDelaySeconds?: number; countInBeats?: number; beatSeconds?: number; beatsPerBar?: number }): Promise<void> {
    if (!this.context) return
    if (this.context.state === 'suspended') {
      await this.context.resume()
    }

    this._clearCountInNodes()

    const startDelaySeconds = Math.max(0, options?.startDelaySeconds ?? 0)
    const countInBeats = Math.max(0, Math.floor(options?.countInBeats ?? 0))
    const beatSeconds = Math.max(0, options?.beatSeconds ?? 0)
    const beatsPerBar = Math.max(1, Math.floor(options?.beatsPerBar ?? 1))
    const musicStartAt = this.context.currentTime + StemMixerPlayer.START_LOOKAHEAD_SECONDS + startDelaySeconds
    if (startDelaySeconds > 0 && countInBeats > 0 && beatSeconds > 0) {
      this._scheduleCountIn(
        musicStartAt - startDelaySeconds,
        countInBeats,
        beatSeconds,
        beatsPerBar,
      )
    }

    // Schedule every track against exactly the same AudioContext time.
    // AudioBufferSourceNode.start(when, offset) is sample-accurate: all tracks
    // begin on the same audio-engine clock tick regardless of JS event-loop
    // timing, eliminating any inter-track drift at the source.  Rounding to
    // whole samples keeps consecutive segments of a track seamless.
    const startAt = this._toFrames(musicStartAt) / this.context.sampleRate
    this._playbackOffset = this._toFrames(
      Math.max(0, Math.min(this._playbackOffset, this._duration)),
    ) / this.context.sampleRate

    this._contextTimeAtStart = startAt
    this._isPlaying = true

    for (const track of this.tracks.values()) {
      this._releaseSourceNodes(track)
      // Silence flows naturally through the persistent gain/analyser chain once
      // a track that is shorter than the others runs out of segments.
      for (const segment of track.segments) this._scheduleSegment(track, segment)
    }

    this._watchBuffer()
  }

  pause(): void {
    if (!this._isPlaying) return
    this._playbackOffset = this.getCurrentTime()
    this._isPlaying = false
    this._stopWatchingBuffer()
    this._contextTimeAtStart = 0
    this._clearCountInNodes()
    for (const track of this.tracks.values()) {
      this._releaseSourceNodes(track)
    }
  }

  stop(): void {
    this._isPlaying = false
    this._stopWatchingBuffer()
    this._playbackOffset = 0
    this._contextTimeAtStart = 0
    this._clearCountInNodes()
    for (const track of this.tracks.values()) {
      this._releaseSourceNodes(track)
    }
  }

  seek(seconds: number): void {
    // The new offset is picked up by the next play() call, which waits for the
    // download when the target is not available yet.
    this._playbackOffset = Math.max(0, Math.min(seconds, this._duration))
    this._contextTimeAtStart = 0
  }

  getCurrentTime(): number {
    if (!this._isPlaying || !this.context || this._contextTimeAtStart === 0) {
      return this._playbackOffset
    }
    // All source nodes share the same AudioContext clock so this formula is
    // exact -- no re-anchoring, no polling of individual element positions.
    const elapsed = this.context.currentTime - this._contextTimeAtStart
    return Math.min(this._playbackOffset + elapsed, this._duration)
  }

  getDuration(): number {
    return this._duration
  }

  isPlaying(): boolean {
    return this._isPlaying
  }

  isReadyToPlay(): boolean {
    return this._isReadyToPlay
  }

  synchronizePlayback(): void {
    // AudioBufferSourceNode is sample-accurate -- all tracks share one clock.
    // No drift correction is necessary or possible.  Kept for API compatibility.
  }

  getLevel(trackId: string): number {
    const track = this.tracks.get(trackId)
    if (!track) return 0
    track.analyser.getByteTimeDomainData(track.analyserData)

    let sumSquares = 0
    const data = track.analyserData
    for (let index = 0; index < data.length; index += 1) {
      const centered = (data[index] - 128) / 128
      sumSquares += centered * centered
    }

    const rms = Math.sqrt(sumSquares / data.length)
    return Math.min(1, rms * this._levelMultiplier)
  }

  setTrackVolume(trackId: string, volume: number): void {
    const track = this.tracks.get(trackId)
    if (!track) return
    track.volume = Math.max(0, Math.min(volume, 2))
    this._applyTrackGain(track)
  }

  setTrackMuted(trackId: string, muted: boolean): void {
    const track = this.tracks.get(trackId)
    if (!track) return
    track.muted = muted
    this._applyTrackGain(track)
  }

  setLevelMultiplier(multiplier: number): void {
    this._levelMultiplier = Math.max(1, multiplier)
  }

  async dispose(): Promise<void> {
    this.downloader?.abort()
    this.downloader = null
    this.events = {}
    this.failure = null
    this.activeDecodes = 0
    this.notifyLoadStep?.()
    this.notifyLoadStep = null

    this._isPlaying = false
    this._stopWatchingBuffer()
    this._playbackOffset = 0
    this._isReadyToPlay = false
    this._contextTimeAtStart = 0
    this._clearCountInNodes()

    for (const track of this.tracks.values()) {
      this._releaseSourceNodes(track)
      track.gain.disconnect()
      track.analyser.disconnect()
    }

    this.tracks.clear()
    this._duration = 0

    const context = this.context
    this.context = null
    await context?.close()
  }

  private _onLoadStep(): void {
    this._decodeAvailable()
    this._updateDuration()

    const buffered = this._bufferedSeconds()
    if (this._duration > 0 && buffered > 0) {
      this.events.onProgress?.(Math.min(1, buffered / this._duration))
    } else if (this.downloader && this.downloader.totalBytes > 0) {
      this.events.onProgress?.(this.downloader.receivedBytes / this.downloader.totalBytes)
    }

    this._checkBuffer()
    this.notifyLoadStep?.()
    this.notifyLoadStep = null
  }

  private _throwIfFailed(): void {
    if (this.failure) throw this.failure.error
  }

  private _fail(error: unknown): void {
    if (this.failure) return
    this.failure = { error }
    this.downloader?.abort()
    if (this._isReadyToPlay) this.events.onError?.(error)
    this.notifyLoadStep?.()
    this.notifyLoadStep = null
  }

  /** Starts decoding whatever arrived, least advanced track first. */
  private _decodeAvailable(): void {
    const waiting = [...this.tracks.values()]
      .filter((track) => !track.complete && !track.decoding)
      .sort((a, b) => a.decodedFrames - b.decodedFrames)

    for (const track of waiting) {
      if (this.activeDecodes >= StemMixerPlayer.MAX_PARALLEL_DECODES) return
      const work = this._nextDecode(track)
      if (!work) continue

      const context = this.context
      track.decoding = true
      this.activeDecodes += 1
      work.then(
        (segment) => {
          if (this.context !== context) return
          this.activeDecodes -= 1
          track.decoding = false
          if (segment.buffer) this._addSegment(track, segment.startFrame, segment.buffer)
          this._onLoadStep()
        },
        (error: unknown) => {
          if (this.context === context) this._fail(error)
        },
      )
    }
  }

  private _nextDecode(
    track: InternalTrack,
  ): Promise<{ startFrame: number; buffer: AudioBuffer | null }> | null {
    const { download } = track
    const context = this.context
    if (!context) return null

    if (!download.reader) {
      // Not Opus: nothing can be decoded before the whole file is there.
      if (!download.complete) return null
      if (track.segments.length > 0) {
        track.complete = true
        return null
      }
      // decodeAudioData takes ownership of its input, so give it a copy.
      return context.decodeAudioData(download.wholeFile().slice().buffer)
        .then((buffer) => ({ startFrame: 0, buffer }))
    }

    const segment = download.reader.takeSegment(
      StemMixerPlayer.MIN_SEGMENT_SECONDS * OPUS_SAMPLE_RATE,
      // Get every track started quickly before decoding long runs.
      (track.segments.length === 0
        ? StemMixerPlayer.MIN_BUFFER_SECONDS + 1
        : StemMixerPlayer.MAX_SEGMENT_SECONDS) * OPUS_SAMPLE_RATE,
    )
    if (!segment) {
      track.complete = download.complete
      return null
    }

    return context.decodeAudioData(segment.file).then((decoded) => {
      if (decoded.length !== segment.decodedFrames) {
        // This browser trims or pads short files; decode the stem in one go.
        download.reader = null
        track.segments = []
        track.decodedFrames = 0
        this._releaseSourceNodes(track)
        return { startFrame: 0, buffer: null }
      }
      if (segment.frames === 0) return { startFrame: segment.startFrame, buffer: null }
      const buffer = new AudioBuffer({
        length: segment.frames,
        numberOfChannels: decoded.numberOfChannels,
        sampleRate: decoded.sampleRate,
      })
      for (let channel = 0; channel < decoded.numberOfChannels; channel += 1) {
        buffer.copyToChannel(
          decoded.getChannelData(channel)
            .subarray(segment.skipFrames, segment.skipFrames + segment.frames),
          channel,
        )
      }
      return { startFrame: segment.startFrame, buffer }
    })
  }

  private _addSegment(track: InternalTrack, startFrame: number, buffer: AudioBuffer): void {
    const segment = { startFrame, buffer }
    track.segments.push(segment)
    track.decodedFrames = startFrame + buffer.length
    if (this._isPlaying) this._scheduleSegment(track, segment)
  }

  private _scheduleSegment(track: InternalTrack, segment: AudioSegment): void {
    if (!this.context) return
    const { sampleRate } = this.context
    const { startFrame, buffer } = segment

    let when = this._toFrames(this._contextTimeAtStart)
      + startFrame - this._toFrames(this._playbackOffset)
    // Audio that arrives late joins at the current position, staying in sync.
    const earliest = Math.max(
      this._toFrames(this._contextTimeAtStart),
      Math.ceil((this.context.currentTime + 0.01) * sampleRate),
    )
    const skip = Math.max(0, earliest - when)
    if (skip >= buffer.length) return
    when += skip

    const sourceNode = this.context.createBufferSource()
    sourceNode.buffer = buffer
    sourceNode.connect(track.gain)
    sourceNode.start(when / sampleRate, skip / sampleRate)
    track.sourceNodes.push(sourceNode)
  }

  private _toFrames(seconds: number): number {
    return Math.round(seconds * (this.context?.sampleRate ?? OPUS_SAMPLE_RATE))
  }

  private _updateDuration(): void {
    let duration = 0
    for (const track of this.tracks.values()) {
      const known = track.complete
        ? track.decodedFrames / OPUS_SAMPLE_RATE
        : track.download.durationSeconds
      duration = Math.max(duration, known ?? 0, track.decodedFrames / OPUS_SAMPLE_RATE)
    }
    if (duration === this._duration) return
    this._duration = duration
    if (this._isReadyToPlay) this.events.onDurationChange?.(duration)
  }

  private _isFullyLoaded(): boolean {
    return [...this.tracks.values()].every((track) => track.complete)
  }

  /** Position up to which every track can be heard. */
  private _bufferedSeconds(): number {
    let buffered = this._duration
    for (const track of this.tracks.values()) {
      if (!track.complete) buffered = Math.min(buffered, track.decodedFrames / OPUS_SAMPLE_RATE)
    }
    return buffered
  }

  private _canPlayFrom(seconds: number): boolean {
    if (this._isFullyLoaded()) return true
    if (!this.downloader) return false

    // Without every duration the end of the score is still a guess.
    for (const { complete, download } of this.tracks.values()) {
      if (!complete && !download.complete && download.durationSeconds === null) return false
    }

    const remaining = this._duration - seconds
    const ahead = this._bufferedSeconds() - seconds
    if (ahead < Math.min(StemMixerPlayer.MIN_BUFFER_SECONDS, remaining)) return false
    // On a connection slower than the music, wait until the rest of the download
    // fits in the rest of the playback rather than stopping over and over.
    return this.downloader.remainingSeconds * 1.1 <= remaining
  }

  private _watchBuffer(): void {
    this._stopWatchingBuffer()
    if (this._isFullyLoaded()) return
    this.bufferTimer = window.setInterval(
      () => this._checkBuffer(),
      StemMixerPlayer.BUFFER_CHECK_INTERVAL_MS,
    )
    this._checkBuffer()
  }

  private _stopWatchingBuffer(): void {
    if (this.bufferTimer !== null) {
      clearInterval(this.bufferTimer)
      this.bufferTimer = null
    }
    this._setBuffering(false)
  }

  private _checkBuffer(): void {
    if (!this._isPlaying || !this.context || this.bufferTimer === null) return

    const position = Math.max(this._playbackOffset, this.getCurrentTime())
    if (this.isBuffering) {
      if (this._canPlayFrom(position)) {
        this._setBuffering(false)
        void this.context.resume()
      }
    } else if (this._isFullyLoaded()) {
      this._stopWatchingBuffer()
    } else if (
      this._bufferedSeconds() - position < StemMixerPlayer.STALL_THRESHOLD_SECONDS
    ) {
      // Suspending freezes the shared clock, so nothing needs rescheduling and
      // the tracks cannot drift apart.
      this._setBuffering(true)
      void this.context.suspend()
    }
  }

  private _setBuffering(buffering: boolean): void {
    if (this.isBuffering === buffering) return
    this.isBuffering = buffering
    this.events.onBufferingChange?.(buffering)
  }

  private _releaseSourceNodes(track: InternalTrack): void {
    for (const node of track.sourceNodes) {
      try { node.stop() } catch { /* already stopped or never started */ }
      node.disconnect()
    }
    track.sourceNodes = []
  }

  private _scheduleCountIn(startAt: number, beats: number, beatSeconds: number, beatsPerBar: number): void {
    if (!this.context) return
    const duration = Math.max(0.05, Math.min(beatSeconds * 0.18, 0.12))
    const accentDuration = Math.max(0.06, Math.min(duration * 1.1, beatSeconds * 0.22))
    const maxBeats = Math.max(0, Math.floor(beats))
    const barLength = Math.max(1, Math.floor(beatsPerBar))

    for (let beat = 0; beat < maxBeats; beat += 1) {
      const oscillator = this.context.createOscillator()
      const gain = this.context.createGain()
      const beatStart = startAt + beat * beatSeconds
      const isAccentBeat = beat % barLength === 0
      const beatEnd = beatStart + (isAccentBeat ? accentDuration : duration)

      oscillator.type = "sine"
      oscillator.frequency.value = isAccentBeat ? 988 : 660
      gain.gain.setValueAtTime(0.0001, beatStart)
      gain.gain.linearRampToValueAtTime(0.18, beatStart + 0.005)
      gain.gain.exponentialRampToValueAtTime(0.0001, beatEnd)
      oscillator.connect(gain)
      gain.connect(this.context.destination)
      oscillator.start(beatStart)
      oscillator.stop(beatEnd + 0.02)
      this.countInNodes.push(oscillator)
    }
  }

  private _clearCountInNodes(): void {
    for (const node of this.countInNodes) {
      try { node.stop() } catch { /* already stopped or never started */ }
      try { node.disconnect() } catch { /* ignore */ }
    }
    this.countInNodes = []
  }

  private _applyTrackGain(track: InternalTrack): void {
    track.gain.gain.value = track.muted ? 0 : track.volume
  }
}
