<script lang="ts">
    import { onDestroy, onMount, tick } from "svelte";
    import { page } from "$app/state";
    import type {
        PublicMusicResponse as PublicMusic,
        ScoreAnnotationResponse,
        StemInfo,
    } from "$backend/models";
    import {
        ApiError,
        authenticatedApiClient,
        hasAuth,
        publicApiClient,
    } from "$lib/auth-client";
    import { StemMixerPlayer, type StemTrack } from "$lib/stem-mixer";
    import {
        loadScoreEngine,
        ScoreViewer,
        type ScoreAnnotationAnchor,
        type ScoreAnnotationContext,
    } from "$lib/score-viewer";
    import { formatTime } from "$lib/utils";
    import Mixer from "$components/Mixer.svelte";
    import ScoreIcon from "$components/ScoreIcon.svelte";
    import { appShell } from "$lib/app-shell.svelte";
    import { showAnnotationModal } from "$components/modals";
    import { scoreShareImageVersion } from "$lib/share-card";
    import {
        Download,
        ChevronDown,
        Eye,
        EyeOff,
        MessageSquarePlus,
        Pause,
        Play,
        Square,
        X,
    } from "@lucide/svelte";

    const accessKey = $derived(page.params.accessKey);

    type AnnotationVisibilityScope = "none" | "own" | "all";

    type AnnotationMenuState = {
        barNumber: number;
        beatNumber: number;
        positionLabel: string;
        instrumentName: string | null;
        systemYRatio: number | null;
        clientX: number;
        clientY: number;
        canAnnotate: boolean;
    };

    type RenderedAnnotation = {
        annotation: ScoreAnnotationResponse;
        anchor: ScoreAnnotationAnchor;
        stackIndex: number;
        placement: "above" | "below";
    };

    type PlaybackWakeLockSentinel = {
        released: boolean;
        release: () => Promise<void>;
        addEventListener: (
            type: "release",
            listener: () => void,
        ) => void;
        removeEventListener: (
            type: "release",
            listener: () => void,
        ) => void;
    };

    type WakeLockNavigator = Navigator & {
        wakeLock?: {
            request: (type: "screen") => Promise<PlaybackWakeLockSentinel>;
        };
    };

    type MediaSessionActionName =
        | "play"
        | "pause"
        | "stop"
        | "seekbackward"
        | "seekforward"
        | "seekto"
        | "previoustrack"
        | "nexttrack";

    type MediaSessionActionDetails = {
        seekOffset?: number;
        seekTime?: number;
    };

    type MediaSessionLike = {
        metadata: unknown;
        playbackState: "none" | "paused" | "playing";
        setActionHandler: (
            action: MediaSessionActionName,
            handler: ((details?: MediaSessionActionDetails) => void) | null,
        ) => void;
        setPositionState?: (state?: {
            duration: number;
            playbackRate: number;
            position: number;
        }) => void;
    };

    type MediaSessionNavigator = Navigator & {
        mediaSession?: MediaSessionLike;
    };

    type MediaMetadataConstructor = new (init: {
        title?: string;
        artist?: string;
        album?: string;
        artwork?: Array<{ src: string; sizes?: string; type?: string }>;
    }) => MediaMetadata;

    let publicMusic = $state<PublicMusic | null>(null);
    let publicLoading = $state(false);
    let publicError = $state("");
    let downloadMenuOpen = $state(false);
    let mixerRequested = $state(false);

    let scoreViewer = $state<ScoreViewer | null>(null);
    let scoreContainer = $state<HTMLElement | null>(null);
    let scoreLoading = $state(false);
    let scoreLoaded = $state(false);
    let scoreError = $state("");

    let annotations = $state<ScoreAnnotationResponse[]>([]);
    let annotationsVisibilityScope = $state<AnnotationVisibilityScope>("none");
    let annotationsLoading = $state(false);
    let annotationsError = $state("");
    let showAnnotations = $state(false);
    let expandedAnnotationId = $state<string | null>(null);
    let annotationMenu = $state<AnnotationMenuState | null>(null);
    let annotationMenuStyle = $state("");
    let visibleSystemIndex = $state(-1);
    let visibleSystemTopPx = $state(0);
    let visibleSystemHeightPx = $state(0);
    let annotationLoadRequestId = 0;

    let stemPlayer = $state<StemMixerPlayer | null>(null);
    let stemPlaybackReady = $state(false);
    let stemsBuffering = $state(false);
    let mixerTracks = $state<StemTrack[]>([]);
    let midiLoading = $state(false);
    let midiPlayerError = $state("");
    let stemLoadProgress = $state(0);
    let playbackState = $state<
        "stopped" | "playing" | "paused" | "counting-in"
    >("stopped");
    let playbackPosition = $state(0);
    let playbackDuration = $state(0);
    let pct = $derived(
        playbackDuration > 0 ? (playbackPosition / playbackDuration) * 100 : 0,
    );
    let loadPct = $derived(stemLoadProgress * 100);
    let playbackFrame = $state<number | null>(null);
    let wakeLock = $state<PlaybackWakeLockSentinel | null>(null);
    let globalVolume = $state(1.0);
    let trackLevels = $state<Record<string, number>>({});
    let soloedTrackIds = $state<Set<string>>(new Set());
    const PLAYTIME_ACCOUNTING_INTERVAL_MS = 1000;
    const PLAYTIME_FLUSH_INTERVAL_MS = 5000;
    let playtimePending: Record<string, number> = {};
    let playtimeLastMeasuredAt = 0;
    let playtimeLastFlushAt = 0;
    let playtimeInterval: number | null = null;
    let playtimeReportingDisabled = false;
    let mediaSessionConfigured = false;
    let lastMediaSessionPositionUpdateAt = 0;
    let canAnnotate = $derived(!!appShell.refreshToken);
    let annotationToggleLabel = $derived(
        showAnnotations ? "Hide annotations" : "Show annotations",
    );
    let listenPageTitle = $derived.by(() => {
        if (!publicMusic?.title) {
            return "Listen | Fumen";
        }

        if (publicMusic.subtitle?.trim()) {
            return `${publicMusic.title} | ${publicMusic.subtitle} | Fumen`;
        }

        return `${publicMusic.title} | Fumen`;
    });
    let listenShareTitle = $derived.by(() => {
        if (!publicMusic?.title) {
            return "Listen on Fumen";
        }

        if (publicMusic.subtitle?.trim()) {
            return `${publicMusic.title} - ${publicMusic.subtitle}`;
        }

        return publicMusic.title;
    });
    let listenShareDescription = $derived.by(() => {
        if (!publicMusic) {
            return "Open an interactive score on Fumen.";
        }

        if (publicMusic.can_stream_audio && publicMusic.musicxml_url) {
            return "Open the interactive score and listen with Fumen.";
        }

        if (publicMusic.can_stream_audio) {
            return "Listen to this score on Fumen.";
        }

        return "Open this score on Fumen.";
    });
    let listenShareImageUrl = $derived.by(() => {
        const version = publicMusic
            ? `?v=${scoreShareImageVersion(publicMusic)}`
            : "";
        return `${page.url.origin}/share-card/${encodeURIComponent(accessKey)}.png${version}`;
    });
    let listenShareUrl = $derived(page.url.href);
    let renderedAnnotations = $derived.by(() => {
        const seen = new Map<string, number>();
        const result: RenderedAnnotation[] = [];

        for (const annotation of annotations) {
            const anchor = resolveAnnotationAnchor(annotation);
            if (
                !anchor ||
                anchor.xPx < 0 ||
                anchor.topPx < 0 ||
                anchor.systemIndex !== visibleSystemIndex
            ) {
                continue;
            }

            const key = `${annotation.bar_number}:${annotation.beat_number}:${anchor.xPx}:${anchor.systemIndex}`;
            const stackIndex = seen.get(key) ?? 0;
            seen.set(key, stackIndex + 1);

            result.push({
                annotation,
                anchor,
                stackIndex,
                placement: resolveAnnotationPlacement(annotation),
            });
        }

        return result;
    });

    onMount(() => {
        const handlePageHide = () => {
            capturePlaytimeSlice();
            void flushPlaytime(true);
            void releasePlaybackWakeLock();
        };
        const handleVisibilityChange = () => {
            if (
                document.visibilityState === "visible" &&
                isPlaybackActive()
            ) {
                void requestPlaybackWakeLock();
                updateMediaSessionState(true);
            } else if (document.visibilityState !== "visible") {
                void releasePlaybackWakeLock();
            }
        };
        window.addEventListener("pagehide", handlePageHide);
        document.addEventListener("visibilitychange", handleVisibilityChange);
        configureMediaSession();
        void loadPublicMusic(accessKey);

        return () => {
            window.removeEventListener("pagehide", handlePageHide);
            document.removeEventListener(
                "visibilitychange",
                handleVisibilityChange,
            );
        };
    });

    onDestroy(() => {
        stopPlaybackLoop();
        capturePlaytimeSlice();
        void flushPlaytime(true);
        void stopPlaytimeTracking(false);
        void releasePlaybackWakeLock();
        clearMediaSession();
        if (stemPlayer) {
            void stemPlayer.dispose();
            stemPlayer = null;
        }
        if (scoreViewer) {
            scoreViewer.dispose();
            scoreViewer = null;
        }
    });

    function clearAnnotationState() {
        annotations = [];
        annotationsVisibilityScope = "none";
        annotationsLoading = false;
        annotationsError = "";
        showAnnotations = false;
        expandedAnnotationId = null;
        visibleSystemIndex = -1;
        visibleSystemTopPx = 0;
        visibleSystemHeightPx = 0;
        closeAnnotationMenu();
    }

    function toggleAnnotationsVisibility() {
        showAnnotations = !showAnnotations;
        if (!showAnnotations) {
            expandedAnnotationId = null;
        }
    }

    function toggleAnnotationBubble(annotationId: string) {
        expandedAnnotationId =
            expandedAnnotationId === annotationId ? null : annotationId;
    }

    function closeAnnotationMenu() {
        annotationMenu = null;
        annotationMenuStyle = "";
    }

    function buildAnnotationMenuStyle(clientX: number, clientY: number) {
        const viewportWidth = window.innerWidth;
        const viewportHeight = window.innerHeight;
        const menuWidth = 236;
        const menuHeight = canAnnotate ? 166 : 144;
        const margin = 12;
        const left = Math.min(
            Math.max(clientX, margin),
            Math.max(margin, viewportWidth - menuWidth - margin),
        );
        const top = Math.min(
            Math.max(clientY, margin),
            Math.max(margin, viewportHeight - menuHeight - margin),
        );
        return `left:${left}px; top:${top}px;`;
    }

    function openAnnotationMenu(context: ScoreAnnotationContext) {
        annotationMenu = {
            barNumber: context.barNumber,
            beatNumber: context.beatNumber,
            positionLabel: context.positionLabel,
            instrumentName: context.instrumentName,
            systemYRatio: context.systemYRatio,
            clientX: context.clientX,
            clientY: context.clientY,
            canAnnotate: canAnnotate && !!context.instrumentName,
        };
        annotationMenuStyle = buildAnnotationMenuStyle(
            context.clientX,
            context.clientY,
        );
    }

    function resolveAnnotationAnchor(annotation: ScoreAnnotationResponse) {
        return (
            scoreViewer?.getAnnotationAnchorForPosition(
                annotation.bar_number,
                annotation.beat_number,
                annotation.instrument,
                annotation.system_y_ratio ?? null,
            ) ?? null
        );
    }

    function normalizeAnnotationText(value: string) {
        return value.replace(/\s+/g, " ").trim().toLowerCase();
    }

    function collectVisibleInstrumentLines() {
        return scoreViewer?.getVisibleInstrumentRows(visibleSystemIndex) ?? [];
    }

    function resolveAnnotationPlacement(annotation: ScoreAnnotationResponse) {
        const defaultPlacement = appShell.annotationDefaultPlacement;
        const instrumentName = annotation.instrument?.trim();
        if (!instrumentName) {
            return defaultPlacement;
        }

        const visibleInstrumentLines = collectVisibleInstrumentLines();
        if (visibleInstrumentLines.length === 0) {
            return defaultPlacement;
        }

        const wanted = normalizeAnnotationText(instrumentName);
        const instrumentIndex = visibleInstrumentLines.findIndex((line) => {
            const text = normalizeAnnotationText(line.instrumentName);
            return (
                text === wanted || text.includes(wanted) || wanted.includes(text)
            );
        });

        if (instrumentIndex < 0) {
            return defaultPlacement;
        }

        if (instrumentIndex < 2) {
            return "below";
        }

        if (instrumentIndex >= visibleInstrumentLines.length - 2) {
            return "above";
        }

        return defaultPlacement;
    }

    function buildAnnotationBubbleStyle(
        renderedAnnotation: RenderedAnnotation,
    ) {
        const containerWidth = scoreContainer?.clientWidth ?? 0;
        const containerHeight =
            visibleSystemHeightPx || scoreContainer?.clientHeight || 0;
        const bubbleWidth = Math.min(260, Math.max(0, window.innerWidth - 40));
        const collapsedBubbleSize = 32;
        const notchTipGap = 7;
        const margin = 12;
        const offset = renderedAnnotation.stackIndex * 18;
        const baseLeft = renderedAnnotation.anchor.xPx + 18 + offset * 0.15;
        const lineTopPx =
            renderedAnnotation.anchor.lineTopPx ?? renderedAnnotation.anchor.topPx;
        const topWithinSystem = lineTopPx - visibleSystemTopPx;
        const left =
            containerWidth > 0
                ? Math.min(
                      Math.max(baseLeft, margin),
                      Math.max(margin, containerWidth - bubbleWidth - margin),
                  )
                : baseLeft;
        const placementOffset =
            renderedAnnotation.placement === "below"
                ? notchTipGap
                : -(collapsedBubbleSize + notchTipGap);
        const top =
            topWithinSystem + placementOffset + offset;
        const clampedTop =
            containerHeight > 0
                ? Math.min(
                      Math.max(top, margin),
                      Math.max(margin, containerHeight - collapsedBubbleSize),
                  )
                : top;

        return `left:${left}px; top:${clampedTop}px;`;
    }

    function sortAnnotationsList(list: ScoreAnnotationResponse[]) {
        return [...list].sort((left, right) => {
            if (left.bar_number !== right.bar_number) {
                return left.bar_number - right.bar_number;
            }
            if (left.beat_number !== right.beat_number) {
                return left.beat_number - right.beat_number;
            }
            if (left.created_at !== right.created_at) {
                return left.created_at.localeCompare(right.created_at);
            }
            return left.id.localeCompare(right.id);
        });
    }

    async function loadAnnotations(key: string) {
        const requestId = ++annotationLoadRequestId;
        annotationsLoading = true;
        annotationsError = "";

        try {
            const client = hasAuth() ? authenticatedApiClient : publicApiClient;
            const response = await client.publicMusicAnnotations(
                encodeURIComponent(key),
            );
            if (requestId !== annotationLoadRequestId) {
                return;
            }
            annotationsVisibilityScope =
                response.visibility_scope as AnnotationVisibilityScope;
            annotations = sortAnnotationsList(response.annotations);
            if (annotations.length > 0) {
                showAnnotations = true;
            } else if (annotationsVisibilityScope === "none") {
                showAnnotations = false;
            }
        } catch (error) {
            if (requestId !== annotationLoadRequestId) {
                return;
            }
            annotations = [];
            annotationsVisibilityScope = "none";
            annotationsError =
                error instanceof Error
                    ? error.message
                    : "Unable to load annotations";
        } finally {
            if (requestId === annotationLoadRequestId) {
                annotationsLoading = false;
            }
        }
    }

    async function handleCreateAnnotation(
        barNumber: number,
        beatNumber: number,
        instrumentName: string | null,
        systemYRatio: number | null,
        comment: string,
    ) {
        if (!hasAuth()) {
            throw new Error("Sign in to add annotations.");
        }
        if (!instrumentName) {
            throw new Error("Instrument not detected for this annotation.");
        }

        const response =
            await authenticatedApiClient.createPublicMusicAnnotation(
                encodeURIComponent(accessKey),
                {
                    comment,
                    instrument: instrumentName,
                    bar_number: barNumber,
                    beat_number: beatNumber,
                    system_y_ratio: systemYRatio,
                },
            );

        annotations = sortAnnotationsList([...annotations, response]);
        annotationsVisibilityScope =
            annotationsVisibilityScope === "none"
                ? "own"
                : annotationsVisibilityScope;
        showAnnotations = true;
        await loadAnnotations(accessKey);
    }

    function openAnnotationComposer() {
        const menu = annotationMenu;
        if (!menu || !menu.canAnnotate) {
            return;
        }

        closeAnnotationMenu();
        showAnnotationModal({
            positionLabel: menu.positionLabel,
            instrumentName: menu.instrumentName,
            onSave: (comment: string) =>
                handleCreateAnnotation(
                    menu.barNumber,
                    menu.beatNumber,
                    menu.instrumentName,
                    menu.systemYRatio,
                    comment,
                ),
        });
    }

    function handleWindowKeydown(event: KeyboardEvent) {
        if (event.key === "Escape" && annotationMenu) {
            closeAnnotationMenu();
        }
    }

    function isPlaybackActive() {
        return playbackState === "playing" || playbackState === "counting-in";
    }

    function getMediaSession() {
        return (navigator as MediaSessionNavigator).mediaSession ?? null;
    }

    function configureMediaSession() {
        const mediaSession = getMediaSession();
        if (!mediaSession || mediaSessionConfigured) {
            return;
        }

        setMediaSessionAction("play", () => {
            if (!isPlaybackActive()) {
                void togglePlayback();
            }
        });
        setMediaSessionAction("pause", () => {
            void pausePlayback();
        });
        setMediaSessionAction("stop", () => {
            stopPlayback();
        });
        setMediaSessionAction("seekbackward", (details) => {
            seekFromMediaSession(
                playbackPosition - Math.max(1, details?.seekOffset ?? 10),
            );
        });
        setMediaSessionAction("seekforward", (details) => {
            seekFromMediaSession(
                playbackPosition + Math.max(1, details?.seekOffset ?? 10),
            );
        });
        setMediaSessionAction("seekto", (details) => {
            if (typeof details?.seekTime === "number") {
                seekFromMediaSession(details.seekTime);
            }
        });
        setMediaSessionAction("previoustrack", () => {
            seekFromMediaSession(playbackPosition - 10);
        });
        setMediaSessionAction("nexttrack", () => {
            seekFromMediaSession(playbackPosition + 10);
        });
        mediaSessionConfigured = true;
    }

    function setMediaSessionAction(
        action: MediaSessionActionName,
        handler: (details?: MediaSessionActionDetails) => void,
    ) {
        try {
            getMediaSession()?.setActionHandler(action, handler);
        } catch {
            /* Ignore actions unsupported by the current browser. */
        }
    }

    function clearMediaSession() {
        const mediaSession = getMediaSession();
        if (!mediaSession || !mediaSessionConfigured) {
            return;
        }

        for (const action of [
            "play",
            "pause",
            "stop",
            "seekbackward",
            "seekforward",
            "seekto",
            "previoustrack",
            "nexttrack",
        ] as MediaSessionActionName[]) {
            try {
                mediaSession.setActionHandler(action, null);
            } catch {
                /* ignore unsupported actions */
            }
        }
        mediaSession.metadata = null;
        mediaSession.playbackState = "none";
        mediaSessionConfigured = false;
    }

    function updateMediaSessionMetadata() {
        const mediaSession = getMediaSession();
        const MetadataConstructor = (
            window as unknown as {
                MediaMetadata?: MediaMetadataConstructor;
            }
        ).MediaMetadata;
        if (!mediaSession || !MetadataConstructor || !publicMusic) {
            return;
        }

        mediaSession.metadata = new MetadataConstructor({
            title: publicMusic.title,
            artist: publicMusic.subtitle?.trim() || "Fumen",
            album: "Fumen",
            artwork: publicMusic.icon_image_url
                ? [{ src: publicMusic.icon_image_url }]
                : undefined,
        });
    }

    function updateMediaSessionState(forcePosition = false) {
        const mediaSession = getMediaSession();
        if (!mediaSession) {
            return;
        }

        mediaSession.playbackState = isPlaybackActive()
            ? "playing"
            : playbackState === "paused"
              ? "paused"
              : "none";
        updateMediaSessionPosition(forcePosition);
    }

    function updateMediaSessionPosition(force = false) {
        const mediaSession = getMediaSession();
        if (!mediaSession?.setPositionState || playbackDuration <= 0) {
            return;
        }

        const now = performance.now();
        if (!force && now - lastMediaSessionPositionUpdateAt < 1000) {
            return;
        }

        lastMediaSessionPositionUpdateAt = now;
        try {
            mediaSession.setPositionState({
                duration: playbackDuration,
                playbackRate: 1,
                position: Math.max(
                    0,
                    Math.min(playbackPosition, playbackDuration),
                ),
            });
        } catch {
            /* Some browsers reject position state during loading/teardown. */
        }
    }

    function seekFromMediaSession(seconds: number) {
        if (!Number.isFinite(seconds)) {
            return;
        }

        const clampedSeconds = Math.max(
            0,
            Math.min(seconds, playbackDuration || 0),
        );
        void handleScoreSeek(clampedSeconds);
    }

    function handleWakeLockRelease() {
        if (wakeLock) {
            wakeLock.removeEventListener("release", handleWakeLockRelease);
            wakeLock = null;
        }
        if (isPlaybackActive() && document.visibilityState === "visible") {
            void requestPlaybackWakeLock();
        }
    }

    async function requestPlaybackWakeLock() {
        if (
            wakeLock ||
            !isPlaybackActive() ||
            document.visibilityState !== "visible"
        ) {
            return;
        }

        const wakeLockApi = (navigator as WakeLockNavigator).wakeLock;
        if (!wakeLockApi) {
            return;
        }

        try {
            const lock = await wakeLockApi.request("screen");
            lock.addEventListener("release", handleWakeLockRelease);
            if (isPlaybackActive()) {
                wakeLock = lock;
            } else {
                lock.removeEventListener("release", handleWakeLockRelease);
                await lock.release();
            }
        } catch {
            // Wake Lock is best-effort: unsupported browsers or battery-saver
            // modes should not interrupt playback.
        }
    }

    async function releasePlaybackWakeLock() {
        const lock = wakeLock;
        if (!lock) {
            return;
        }

        wakeLock = null;
        lock.removeEventListener("release", handleWakeLockRelease);
        try {
            if (!lock.released) {
                await lock.release();
            }
        } catch {
            /* ignore */
        }
    }

    async function loadPublicMusic(key: string) {
        publicLoading = true;
        publicError = "";
        downloadMenuOpen = false;
        clearAnnotationState();
        playtimePending = {};
        playtimeReportingDisabled = false;

        // Needed for nearly every score: fetch alongside the metadata instead of
        // discovering them one after the other.
        void loadScoreEngine().catch(() => {});
        const stemsRequest = publicApiClient.publicMusicStems(
            encodeURIComponent(key),
        );
        stemsRequest.catch(() => {});

        try {
            const music = await publicApiClient.publicMusic(
                encodeURIComponent(key),
            );
            publicMusic = music;
            configureMediaSession();
            updateMediaSessionMetadata();
            updateMediaSessionState(true);
            publicLoading = false;
            await tick();
            await resetMixers();
            mixerRequested = false;

            let scoreTask: Promise<void> = Promise.resolve();
            let stemsTask: Promise<void> | null = null;
            const startStems = (): Promise<void> => {
                mixerRequested = true;
                if (stemsTask || music.stems_status !== "ready") {
                    return Promise.resolve();
                }
                return new Promise((requestsSent) => {
                    stemsTask = loadStemMixer(
                        stemsRequest,
                        () => scoreTask,
                        requestsSent,
                    );
                });
            };
            if (music.musicxml_url && scoreContainer) {
                scoreLoading = true;
                const sv = new ScoreViewer(scoreContainer);
                sv.onClickSeek = (seconds: number) => handleScoreSeek(seconds);
                sv.onAnnotationContextMenu = (context) =>
                    openAnnotationMenu(context);
                sv.onSystemChange = (system) => {
                    visibleSystemIndex = system.index;
                    visibleSystemTopPx = system.topPx;
                    visibleSystemHeightPx = system.heightPx;
                };
                scoreViewer = sv;
                scoreTask = sv
                    // The score itself is small, so it gets the connection to
                    // itself; stems then download while it is being rendered.
                    .load(music.musicxml_url, startStems)
                    .then(() => {
                        scoreLoaded = true;
                    })
                    .catch((err: unknown) => {
                        console.error("[ScoreViewer] load failed:", err);
                        scoreError =
                            err instanceof Error
                                ? `${err.message}\n${err.stack ?? ""}`
                                : String(err);
                    })
                    .finally(() => {
                        scoreLoading = false;
                    });
            }

            await scoreTask;
            void loadAnnotations(key);

            void startStems();
            await stemsTask;
        } catch (error) {
            publicError =
                error instanceof Error
                    ? error.message
                    : "Unable to load this score";
        } finally {
            publicLoading = false;
        }
    }

    async function resetMixers() {
        stopPlaybackLoop();
        void stopPlaytimeTracking(false);
        void releasePlaybackWakeLock();
        playbackState = "stopped";
        playbackPosition = 0;
        playbackDuration = 0;
        updateMediaSessionState(true);
        globalVolume = 1.0;
        mixerTracks = [];
        stemPlaybackReady = false;
        stemsBuffering = false;
        midiLoading = false;
        midiPlayerError = "";
        soloedTrackIds = new Set();

        if (stemPlayer) {
            await stemPlayer.dispose();
            stemPlayer = null;
        }
        if (scoreViewer) {
            scoreViewer.dispose();
            scoreViewer = null;
        }
        scoreLoading = false;
        scoreLoaded = false;
        scoreError = "";
        mixerRequested = false;
        clearAnnotationState();
    }

    async function loadStemMixer(
        stemsRequest: Promise<StemInfo[]>,
        scoreSettled: () => Promise<void>,
        onRequestsSent: () => void,
    ) {
        midiLoading = true;
        midiPlayerError = "";
        stemPlaybackReady = false;
        stemLoadProgress = 0;

        try {
            const stems = await stemsRequest;
            if (stems.length === 0) {
                midiPlayerError = "No stems available for this score";
                return;
            }

            const player = new StemMixerPlayer();
            stemPlayer = player;
            const loaded = await player.loadStems(
                stems.map((stem) => ({
                    id: String(stem.track_index),
                    name: stem.track_name,
                    instrumentName: stem.instrument_name,
                    fullStemUrl: stem.full_stem_url,
                    sizeBytes: stem.size_bytes ?? 0,
                })),
                {
                    onRequestsSent,
                    onProgress: (progress) => {
                        stemLoadProgress = progress;
                    },
                    onBufferingChange: (buffering) => {
                        capturePlaytimeSlice();
                        stemsBuffering = buffering;
                    },
                    onDurationChange: (duration) => {
                        playbackDuration = duration;
                    },
                    onError: (error) => {
                        void pausePlayback();
                        midiPlayerError =
                            error instanceof Error
                                ? error.message
                                : "Unable to load the rest of the stems";
                    },
                },
            );
            // The count-in and cursor need the score's tempo map.
            await scoreSettled();
            player.setLevelMultiplier(15);
            stemPlaybackReady = player.isReadyToPlay();
            mixerTracks = loaded.tracks;
            playbackDuration = player.getDuration();
            playbackPosition = 0;
            playbackState = "stopped";
            updateMediaSessionState(true);
        } catch (error) {
            midiPlayerError =
                error instanceof Error
                    ? error.message
                    : "Unable to prepare stem playback";
        } finally {
            midiLoading = false;
            onRequestsSent();
        }
    }

    async function togglePlayback() {
        const player = stemPlayer;
        if (!player || playbackDuration <= 0) {
            return;
        }

        if (!stemPlaybackReady) {
            midiPlayerError =
                "Stems are still buffering. Wait a moment before starting playback.";
            return;
        }

        try {
            if (
                playbackState === "playing" ||
                playbackState === "counting-in"
            ) {
                await pausePlayback();
                return;
            }

            if (playbackPosition >= playbackDuration - 0.01) {
                player.seek(0);
                playbackPosition = 0;
            }

            const shouldCountIn =
                appShell.enableCountIn && playbackPosition <= 0.01;
            if (shouldCountIn) {
                const countInInfo = scoreViewer?.getCountInInfo() ?? {
                    bpm: 120,
                    beatsPerBar: 4,
                    beatSeconds: 0.5,
                    leadInBeats: 4,
                    pickupBeats: 0,
                };
                const countInBars = Math.max(
                    1,
                    Math.floor(appShell.countInMeasures || 1),
                );
                const beatSeconds =
                    countInInfo.beatSeconds > 0
                        ? countInInfo.beatSeconds
                        : countInInfo.bpm > 0
                          ? 60 / countInInfo.bpm
                          : 0.5;
                const totalCountInBeats =
                    Math.max(1, Math.floor(countInInfo.leadInBeats || 1)) +
                    Math.max(0, countInBars - 1) * countInInfo.beatsPerBar;
                const startDelayBeats = totalCountInBeats;
                await player.play({
                    startDelaySeconds:
                        beatSeconds * startDelayBeats,
                    countInBeats: totalCountInBeats,
                    beatSeconds,
                    beatsPerBar: countInInfo.beatsPerBar,
                });
                playbackState = "counting-in";
                void requestPlaybackWakeLock();
            } else {
                await player.play();
                playbackState = "playing";
                void requestPlaybackWakeLock();
                startPlaytimeTracking();
            }
            updateMediaSessionState(true);
            startPlaybackLoop();
        } catch (error) {
            midiPlayerError =
                error instanceof Error
                    ? error.message
                    : "Unable to start playback";
        }
    }

    async function pausePlayback() {
        const player = stemPlayer;
        if (!player || !isPlaybackActive()) {
            return;
        }

        capturePlaytimeSlice();
        player.pause();
        playbackState = "paused";
        playbackPosition = player.getCurrentTime();
        await stopPlaytimeTracking();
        stopPlaybackLoop();
        void releasePlaybackWakeLock();
        updateMediaSessionState(true);
    }

    function stopPlayback() {
        const player = stemPlayer;
        if (!player) {
            return;
        }

        capturePlaytimeSlice();
        player.stop();
        playbackState = "stopped";
        playbackPosition = 0;
        void stopPlaytimeTracking();
        void releasePlaybackWakeLock();
        stopPlaybackLoop();
        updateMediaSessionState(true);
    }

    function handleSeek(event: Event) {
        const player = stemPlayer;
        if (!player) {
            return;
        }

        const target = event.currentTarget as HTMLInputElement;
        const seconds = Number(target.value);
        void handleScoreSeek(seconds);
    }

    async function handleScoreSeek(seconds: number) {
        capturePlaytimeSlice();
        scoreViewer?.seek(seconds);
        playbackPosition = seconds;
        const player = stemPlayer;
        if (!player) return;
        const wasPlaying = playbackState === "playing";
        const wasCountingIn = playbackState === "counting-in";
        if (wasPlaying || wasCountingIn) {
            player.pause();
            stopPlaybackLoop();
        }
        player.seek(seconds);
        playtimeLastMeasuredAt = performance.now();
        if (wasPlaying) {
            await player.play();
            playbackState = "playing";
            void requestPlaybackWakeLock();
            startPlaytimeTracking();
            startPlaybackLoop();
        } else if (wasCountingIn) {
            playbackState = "paused";
            void releasePlaybackWakeLock();
        }
        updateMediaSessionState(true);
    }

    function updateTrackVolume(trackId: string, volume: number) {
        capturePlaytimeSlice();
        mixerTracks = mixerTracks.map((track) =>
            track.id === trackId ? { ...track, volume } : track,
        );
        if (stemPlayer) {
            stemPlayer.setTrackVolume(trackId, volume);
        }
    }

    function updateGlobalVolume(volume: number) {
        capturePlaytimeSlice();
        globalVolume = volume;
        mixerTracks = mixerTracks.map((track) => ({
            ...track,
            volume: globalVolume,
        }));
        if (stemPlayer) {
            for (const track of mixerTracks) {
                stemPlayer.setTrackVolume(track.id, globalVolume);
            }
        }
    }

    function toggleTrackMute(trackId: string) {
        capturePlaytimeSlice();
        mixerTracks = mixerTracks.map((track) => {
            if (track.id !== trackId) {
                return track;
            }

            const muted = !track.muted;
            const anySoloed = soloedTrackIds.size > 0;
            const effectiveMuted =
                muted || (anySoloed && !soloedTrackIds.has(trackId));
            if (stemPlayer) {
                stemPlayer.setTrackMuted(trackId, effectiveMuted);
            }
            return { ...track, muted };
        });
    }

    function toggleTrackSolo(trackId: string) {
        capturePlaytimeSlice();
        const newSoloedIds = new Set(soloedTrackIds);
        if (newSoloedIds.has(trackId)) {
            newSoloedIds.delete(trackId);
        } else {
            newSoloedIds.add(trackId);
        }
        soloedTrackIds = newSoloedIds;

        const anySoloed = newSoloedIds.size > 0;
        for (const track of mixerTracks) {
            const effectiveMuted =
                track.muted || (anySoloed && !newSoloedIds.has(track.id));
            if (stemPlayer) {
                stemPlayer.setTrackMuted(track.id, effectiveMuted);
            }
        }
    }

    function startPlaybackLoop() {
        stopPlaybackLoop();
        const tickPlayback = () => {
            const player = stemPlayer;
            if (!player) return;
            playbackPosition = player.getCurrentTime();
            updateMediaSessionPosition();
            scoreViewer?.seek(playbackPosition);
            if (stemPlayer) {
                stemPlayer.synchronizePlayback();
                const levels: Record<string, number> = {};
                for (const track of mixerTracks) {
                    levels[track.id] = stemPlayer.getLevel(track.id);
                }
                trackLevels = levels;
            }
            if (playbackState === "counting-in" && playbackPosition > 0.01) {
                playbackState = "playing";
                void requestPlaybackWakeLock();
                updateMediaSessionState(true);
                startPlaytimeTracking();
            }
            if (
                playbackState === "playing" ||
                playbackState === "counting-in"
            ) {
                if (
                    playbackState === "playing" &&
                    playbackDuration > 0 &&
                    playbackPosition >= playbackDuration - 0.03
                ) {
                    capturePlaytimeSlice();
                    player.pause();
                    player.seek(playbackDuration);
                    playbackState = "paused";
                    playbackPosition = playbackDuration;
                    void stopPlaytimeTracking();
                    void releasePlaybackWakeLock();
                    updateMediaSessionState(true);
                    stopPlaybackLoop();
                    return;
                }
                playbackFrame = requestAnimationFrame(tickPlayback);
            }
        };
        playbackFrame = requestAnimationFrame(tickPlayback);
    }

    function stopPlaybackLoop() {
        if (playbackFrame !== null) {
            cancelAnimationFrame(playbackFrame);
            playbackFrame = null;
        }
        trackLevels = {};
    }

    function startPlaytimeTracking() {
        if (!hasAuth() || playtimeReportingDisabled) {
            return;
        }

        void stopPlaytimeTracking(false);
        playtimeLastMeasuredAt = performance.now();
        playtimeLastFlushAt = playtimeLastMeasuredAt;
        playtimeInterval = window.setInterval(() => {
            capturePlaytimeSlice();
            const now = performance.now();
            if (now - playtimeLastFlushAt >= PLAYTIME_FLUSH_INTERVAL_MS) {
                void flushPlaytime();
            }
        }, PLAYTIME_ACCOUNTING_INTERVAL_MS);
    }

    async function stopPlaytimeTracking(flush = true) {
        if (playtimeInterval !== null) {
            clearInterval(playtimeInterval);
            playtimeInterval = null;
        }
        playtimeLastMeasuredAt = 0;
        if (flush) {
            await flushPlaytime();
        }
    }

    function capturePlaytimeSlice() {
        if (
            playbackState !== "playing" ||
            stemsBuffering ||
            !publicMusic ||
            !hasAuth() ||
            playtimeReportingDisabled
        ) {
            playtimeLastMeasuredAt = performance.now();
            return;
        }

        const now = performance.now();
        if (!playtimeLastMeasuredAt) {
            playtimeLastMeasuredAt = now;
            return;
        }

        const deltaSeconds = (now - playtimeLastMeasuredAt) / 1000;
        playtimeLastMeasuredAt = now;
        if (deltaSeconds <= 0) {
            return;
        }

        const audibleTrackIndices = getAudibleTrackIndices();
        for (const trackIndex of audibleTrackIndices) {
            playtimePending[trackIndex] =
                (playtimePending[trackIndex] ?? 0) + deltaSeconds;
        }
    }

    function getAudibleTrackIndices(): number[] {
        if (globalVolume <= 0) {
            return [];
        }

        const anySoloed = soloedTrackIds.size > 0;
        return mixerTracks
            .filter((track) => {
                if (track.muted || track.volume <= 0) {
                    return false;
                }
                return !anySoloed || soloedTrackIds.has(track.id);
            })
            .map((track) => Number(track.id))
            .filter((trackIndex) => Number.isFinite(trackIndex));
    }

    async function flushPlaytime(keepalive = false) {
        if (!publicMusic || !hasAuth() || playtimeReportingDisabled) {
            playtimePending = {};
            return;
        }

        const tracks = Object.entries(playtimePending)
            .map(([trackIndex, seconds]) => ({
                track_index: Number(trackIndex),
                seconds: Number(seconds.toFixed(3)),
            }))
            .filter(
                (track) =>
                    Number.isFinite(track.track_index) &&
                    Number.isFinite(track.seconds) &&
                    track.seconds > 0,
            );
        if (tracks.length === 0) {
            return;
        }

        playtimePending = {};

        try {
            await authenticatedApiClient.reportPublicMusicPlaytime(
                accessKey,
                { tracks },
                { keepalive },
            );
            playtimeLastFlushAt = performance.now();
        } catch (error) {
            if (error instanceof ApiError && error.status < 500) {
                playtimeReportingDisabled = true;
                return;
            }

            for (const track of tracks) {
                playtimePending[track.track_index] =
                    (playtimePending[track.track_index] ?? 0) + track.seconds;
            }
        }
    }
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<svelte:head>
    <title>{listenPageTitle}</title>
    <meta name="description" content={listenShareDescription} />
    <meta property="og:type" content="music.song" />
    <meta property="og:site_name" content="Fumen" />
    <meta property="og:title" content={listenShareTitle} />
    <meta property="og:description" content={listenShareDescription} />
    <meta property="og:url" content={listenShareUrl} />
    <meta property="og:image" content={listenShareImageUrl} />
    <meta property="og:image:type" content="image/png" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content={listenShareTitle} />
    <meta name="twitter:description" content={listenShareDescription} />
    <meta name="twitter:image" content={listenShareImageUrl} />
</svelte:head>

<main class="page public-shell public-listen-shell">
    <section class="content-panel public-content-panel">
        {#if publicError}
            <p class="status error">{publicError}</p>
        {:else}
            <div class="public-card public-workspace">
                <div class="public-score-pane">
                    <div
                        class="score-title-row score-title-bar listen-score-title-bar"
                    >
                        <a
                            class="listen-home-link"
                            href="/"
                            aria-label="Fumen home"
                        >
                            <span class="listen-home-mark" aria-hidden="true"
                            ></span>
                        </a>
                        <h2>
                            <ScoreIcon
                                variant="listen"
                                icon={publicMusic?.icon ?? null}
                                imageUrl={publicMusic?.icon_image_url ?? null}
                            />
                            <span class="listen-score-copy">
                                <span class="listen-score-primary"
                                    >{publicMusic?.title ?? "Loading score"}</span
                                >
                                {#if publicMusic?.subtitle}
                                    <span class="listen-score-subtitle"
                                        >{publicMusic.subtitle}</span
                                    >
                                {/if}
                            </span>
                        </h2>
                        <div class="score-annotation-controls">
                            <button
                                class="score-annotation-toggle"
                                type="button"
                                onclick={toggleAnnotationsVisibility}
                                disabled={annotationsVisibilityScope ===
                                    "none" && !canAnnotate}
                                aria-pressed={showAnnotations}
                                aria-label={annotationToggleLabel}
                            >
                                {#if showAnnotations}
                                    <EyeOff
                                        size={15}
                                        strokeWidth={2.2}
                                        aria-hidden="true"
                                    />
                                {:else}
                                    <Eye
                                        size={15}
                                        strokeWidth={2.2}
                                        aria-hidden="true"
                                    />
                                {/if}
                                <span>{annotationToggleLabel}</span>
                                {#if annotations.length > 0}
                                    <span class="score-annotation-count"
                                        >{annotations.length}</span
                                    >
                                {/if}
                            </button>
                        </div>
                        <div
                            class="download-menu"
                            class:open={downloadMenuOpen}
                        >
                            <button
                                class="download-menu-btn"
                                onclick={() =>
                                    publicMusic &&
                                    (downloadMenuOpen = !downloadMenuOpen)}
                                aria-haspopup="true"
                                aria-expanded={downloadMenuOpen}
                                disabled={!publicMusic}
                            >
                                <Download size={15} strokeWidth={2.2} />
                                <span class="download-menu-label">Download</span
                                >
                                <ChevronDown
                                    class="chevron"
                                    size={12}
                                    strokeWidth={2.5}
                                />
                            </button>
                            {#if downloadMenuOpen && publicMusic}
                                <div class="download-dropdown">
                                    {#if publicMusic.audio_stream_url}
                                        <a
                                            class="download-item"
                                            href={publicMusic.audio_stream_url}
                                            download
                                            onclick={() =>
                                                (downloadMenuOpen = false)}
                                            >Download Audio</a
                                        >
                                    {/if}
                                    {#if publicMusic.midi_download_url}
                                        <a
                                            class="download-item"
                                            href={publicMusic.midi_download_url}
                                            download
                                            onclick={() =>
                                                (downloadMenuOpen = false)}
                                            >Download MIDI</a
                                        >
                                    {/if}
                                    <a
                                        class="download-item"
                                        href={publicMusic.download_url}
                                        download
                                        onclick={() =>
                                            (downloadMenuOpen = false)}
                                        >Download MuseScore</a
                                    >
                                </div>
                            {/if}
                        </div>
                    </div>
                    <div
                        class="score-scroll-area"
                        class:score-scroll-area-loading={scoreLoading &&
                            !scoreError}
                    >
                        <div class="score-scroll-inner">
                            <div class="score-stage">
                                <div
                                    class="score-container"
                                    class:loaded={scoreLoaded}
                                    bind:this={scoreContainer}
                                ></div>
                                {#if showAnnotations && renderedAnnotations.length > 0}
                                    <div class="score-annotation-layer">
                                        {#each renderedAnnotations as renderedAnnotation (renderedAnnotation.annotation.id)}
                                            {@const authorName =
                                                renderedAnnotation.annotation
                                                    .display_name ??
                                                renderedAnnotation.annotation
                                                    .username}
                                            <article
                                                class={`score-annotation-bubble score-annotation-bubble--${renderedAnnotation.placement}`}
                                                class:is-expanded={expandedAnnotationId ===
                                                    renderedAnnotation
                                                        .annotation.id}
                                                style={buildAnnotationBubbleStyle(
                                                    renderedAnnotation,
                                                )}
                                            >
                                                <button
                                                    class="score-annotation-avatar-button"
                                                    type="button"
                                                    aria-expanded={expandedAnnotationId ===
                                                        renderedAnnotation
                                                            .annotation.id}
                                                    aria-label={expandedAnnotationId ===
                                                    renderedAnnotation
                                                        .annotation.id
                                                        ? `Collapse annotation by ${authorName}`
                                                        : `Expand annotation by ${authorName}`}
                                                    onclick={() =>
                                                        toggleAnnotationBubble(
                                                            renderedAnnotation
                                                                .annotation.id,
                                                        )}
                                                >
                                                    <div
                                                        class="score-annotation-avatar"
                                                    >
                                                        {#if renderedAnnotation.annotation.avatar_url}
                                                            <img
                                                                src={renderedAnnotation
                                                                    .annotation
                                                                    .avatar_url}
                                                                alt=""
                                                                class="score-annotation-avatar-image"
                                                            />
                                                        {:else}
                                                            {authorName
                                                                .slice(0, 1)
                                                                .toUpperCase()}
                                                        {/if}
                                                    </div>
                                                </button>
                                                <div
                                                    class="score-annotation-bubble-body"
                                                    aria-hidden={expandedAnnotationId !==
                                                        renderedAnnotation
                                                            .annotation.id}
                                                >
                                                    <div
                                                        class="score-annotation-author"
                                                    >
                                                        <strong
                                                            >{authorName}</strong
                                                        >
                                                        <span>
                                                            @{renderedAnnotation
                                                                .annotation
                                                                .username}
                                                        </span>
                                                    </div>
                                                    <p
                                                        class="score-annotation-comment"
                                                    >
                                                        {renderedAnnotation
                                                            .annotation.comment}
                                                    </p>
                                                </div>
                                            </article>
                                        {/each}
                                    </div>
                                {/if}
                            </div>
                            {#if scoreLoading}
                                <div
                                    class="score-loading-state"
                                    aria-label="Loading score"
                                >
                                    <div class="loading-eq" aria-hidden="true">
                                        <span></span>
                                        <span></span>
                                        <span></span>
                                        <span></span>
                                        <span></span>
                                    </div>
                                    <p class="loading-eq-label">Fumen</p>
                                    <p class="score-loading-copy">
                                        Loading score
                                    </p>
                                </div>
                            {:else if scoreError}
                                <p class="status error">Score: {scoreError}</p>
                            {/if}
                        </div>
                    </div>
                    <div
                        class="playbar"
                        class:is-playing={playbackState === "playing" ||
                            playbackState === "counting-in"}
                        class:is-buffering={stemsBuffering}
                        aria-busy={stemsBuffering}
                    >
                        <button
                            class="playbar-btn playbar-play"
                            onclick={() => void togglePlayback()}
                            disabled={mixerTracks.length === 0 ||
                                midiLoading ||
                                !stemPlaybackReady}
                            aria-label={playbackState === "playing" ||
                            playbackState === "counting-in"
                                ? "Pause"
                                : "Play"}
                        >
                            {#if playbackState === "playing" || playbackState === "counting-in"}
                                <Pause
                                    size={18}
                                    fill="currentColor"
                                    strokeWidth={0}
                                />
                            {:else}
                                <Play
                                    size={18}
                                    fill="currentColor"
                                    strokeWidth={0}
                                />
                            {/if}
                        </button>
                        <button
                            class="playbar-btn playbar-stop"
                            onclick={stopPlayback}
                            disabled={mixerTracks.length === 0 ||
                                midiLoading ||
                                !stemPlaybackReady}
                            aria-label="Stop"
                        >
                            <Square
                                size={14}
                                fill="currentColor"
                                strokeWidth={0}
                            />
                        </button>
                        <div class="playbar-progress">
                            <input
                                class="playbar-track"
                                type="range"
                                min="0"
                                max={playbackDuration || 0}
                                step="0.01"
                                value={playbackPosition}
                                oninput={handleSeek}
                                disabled={mixerTracks.length === 0 ||
                                    midiLoading ||
                                    !stemPlaybackReady}
                                style="--pct: {pct}%; --load-pct: {loadPct}%"
                                aria-label="Playback position"
                            />
                        </div>
                        <span class="playbar-time"
                            >{formatTime(playbackPosition)}<span
                                class="playbar-sep"
                            >
                                /
                            </span>{formatTime(playbackDuration)}</span
                        >
                    </div>
                </div>
                <div class="public-mixer-pane">
                    <Mixer
                        {midiLoading}
                        {mixerTracks}
                        {mixerRequested}
                        {globalVolume}
                        {trackLevels}
                        {midiPlayerError}
                        {soloedTrackIds}
                        stemsError={publicMusic?.stems_error ?? null}
                        onGlobalVolumeChange={updateGlobalVolume}
                        onTrackVolumeChange={updateTrackVolume}
                        onTrackMuteToggle={toggleTrackMute}
                        onTrackSoloToggle={toggleTrackSolo}
                    />
                </div>
            </div>
        {/if}
    </section>

    {#if annotationMenu}
        <div class="annotation-menu-backdrop" role="presentation">
            <button
                class="annotation-menu-dismiss"
                type="button"
                aria-label="Close annotation menu"
                tabindex="-1"
                onclick={closeAnnotationMenu}
            ></button>
            <div class="annotation-menu" style={annotationMenuStyle}>
                <div class="annotation-menu-header">
                    <div>
                        <p class="meta-label">Annotation</p>
                        <p class="annotation-menu-title">
                            {annotationMenu.positionLabel}
                        </p>
                        <p class="annotation-menu-subtitle">
                            {annotationMenu.instrumentName ??
                                "Instrument not detected"}
                        </p>
                    </div>
                    <button
                        class="annotation-menu-close"
                        type="button"
                        onclick={closeAnnotationMenu}
                        aria-label="Close annotation menu"
                    >
                        <X size={14} strokeWidth={2.4} aria-hidden="true" />
                    </button>
                </div>
                <button
                    class="annotation-menu-action"
                    type="button"
                    disabled={!annotationMenu.canAnnotate}
                    onclick={openAnnotationComposer}
                >
                    <MessageSquarePlus
                        size={15}
                        strokeWidth={2.2}
                        aria-hidden="true"
                    />
                    <span>
                        {annotationMenu.canAnnotate
                            ? "Add annotation"
                            : "Sign in to annotate"}
                    </span>
                </button>
                {#if !annotationMenu.canAnnotate}
                    <p class="annotation-menu-hint">
                        Annotations are tied to your account.
                    </p>
                {/if}
            </div>
        </div>
    {/if}
</main>
