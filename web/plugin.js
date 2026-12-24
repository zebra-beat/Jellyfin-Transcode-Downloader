(() => {
    const SUPPORTED_LOCALES = ['en-us', 'de', 'fr', 'es', 'zh-cn', 'nl'];

    // Bitrate rungs, calibrated for H.264 and aligned with Jellyfin's ResolutionNormalizer
    // thresholds (>28M -> 2160p, >13.5M -> 1440p, >6M -> 1080p, >3M -> 720p).
    const QUALITY_TIERS = [
        { resolution: '2160p', maxWidth: 3840, bitrate: 120_000_000 },
        { resolution: '2160p', maxWidth: 3840, bitrate:  80_000_000 },
        { resolution: '2160p', maxWidth: 3840, bitrate:  60_000_000 },
        { resolution: '2160p', maxWidth: 3840, bitrate:  40_000_000 },
        { resolution: '2160p', maxWidth: 3840, bitrate:  29_000_000 },
        { resolution: '1440p', maxWidth: 2560, bitrate:  20_000_000 },
        { resolution: '1440p', maxWidth: 2560, bitrate:  15_000_000 },
        { resolution: '1080p', maxWidth: 1920, bitrate:  12_000_000 },
        { resolution: '1080p', maxWidth: 1920, bitrate:   8_000_000 },
        { resolution: '1080p', maxWidth: 1920, bitrate:   6_200_000 },
        { resolution: '720p',  maxWidth: 1280, bitrate:   4_000_000 },
        { resolution: '720p',  maxWidth: 1280, bitrate:   3_200_000 },
        { resolution: '720p',  maxWidth: 1280, bitrate:   1_500_000 },
        { resolution: '480p',  maxWidth:  768, bitrate:     720_000 },
        { resolution: '360p',  maxWidth:  640, bitrate:     420_000 },
    ];

    // --- Codecs ---

    // `factor` scales the H.264-calibrated tiers above to a roughly equivalent quality.
    const VIDEO_CODECS = [
        { id: 'h264', label: 'H.264 (AVC)',  tag: 'H264', factor: 1 },
        { id: 'hevc', label: 'HEVC (H.265)', tag: 'HEVC', factor: 0.65 },
        { id: 'av1',  label: 'AV1',          tag: 'AV1',  factor: 0.5 },
    ];

    const AUDIO_CODECS = [
        { id: 'aac',  label: 'AAC',  tag: 'AAC' },
        { id: 'opus', label: 'Opus', tag: 'Opus' },
    ];

    const DEFAULT_VIDEO_CODEC = 'h264';
    const DEFAULT_AUDIO_CODEC = 'aac';

    const STORAGE_VIDEO_CODEC = 'transcodeDownloader.videoCodec';
    const STORAGE_AUDIO_CODEC = 'transcodeDownloader.audioCodec';
    const STORAGE_BATCH_MODE = 'transcodeDownloader.batchMode';

    function getSavedBatchMode() {
        try {
            const val = window.localStorage.getItem(STORAGE_BATCH_MODE);
            return val === 'individual' ? 'individual' : 'zip';
        } catch (_) {
            return 'zip';
        }
    }

    function saveBatchMode(mode) {
        try {
            window.localStorage.setItem(STORAGE_BATCH_MODE, mode === 'individual' ? 'individual' : 'zip');
        } catch (_) {
            // localStorage unavailable — selection won't persist.
        }
    }

    let selectedVideoCodec = DEFAULT_VIDEO_CODEC;
    let selectedAudioCodec = DEFAULT_AUDIO_CODEC;

    // { video: { h264: { encoder, hardware, supported, allowed }, … }, audio: { … } }
    let codecCapabilities = null;
    // false while unknown and whenever the capability probe failed — the UI then stays on
    // H.264/AAC and hides the selectors rather than guessing what the server can do.
    let codecCapabilitiesResolved = false;
    let codecCapabilitiesPromise = null;

    function findCodec(catalogue, id) {
        return catalogue.find(codec => codec.id === id) || null;
    }

    function codecTag(catalogue, id) {
        const codec = findCodec(catalogue, id);
        return codec ? codec.tag : String(id).toUpperCase();
    }

    function codecLabel(catalogue, id) {
        const codec = findCodec(catalogue, id);
        return codec ? codec.label : String(id).toUpperCase();
    }

    function videoCodecFactor(id) {
        const codec = findCodec(VIDEO_CODECS, id);
        return codec ? codec.factor : 1;
    }

    // Mirrors Jellyfin's EncodingHelper.GetVideoBitrateScaleFactor so we can convert
    // a source video stream's bitrate back to its H.264-equivalent base bitrate.
    function sourceVideoCodecFactor(codecName) {
        if (!codecName) return 1;
        const c = String(codecName).toLowerCase();
        if (c === 'av1') return 0.5;
        if (c === 'hevc' || c === 'h265' || c === 'vp9') return 0.6;
        return 1;
    }

    function getSourceResolutionInfo(videoStream) {
        if (!videoStream || (!videoStream.Width && !videoStream.Height)) return null;
        const w = videoStream.Width || 0;
        const h = videoStream.Height || 0;
        if (w >= 3200 || h >= 1800) return { label: '2160p', maxWidth: 3840, minH264Bitrate: 28_500_000 };
        if (w >= 2200 || h >= 1300) return { label: '1440p', maxWidth: 2560, minH264Bitrate: 14_000_000 };
        if (w >= 1600 || h >= 900)  return { label: '1080p', maxWidth: 1920, minH264Bitrate:  6_200_000 };
        if (w >= 1100 || h >= 600)  return { label: '720p',  maxWidth: 1280, minH264Bitrate:  3_200_000 };
        if (w >= 700  || h >= 420)  return { label: '480p',  maxWidth:  768, minH264Bitrate:    740_000 };
        return { label: '360p', maxWidth: 640, minH264Bitrate: 370_000 };
    }

    // Round a scaled bitrate to a readable step so codec-relative labels stay legible.
    // With factor 1 (H.264) every tier round-trips to its original value.
    function scaleBitrate(baseBitrate, factor) {
        const scaled = baseBitrate * factor;
        if (scaled >= 10_000_000) return Math.round(scaled / 1_000_000) * 1_000_000;
        if (scaled >= 1_000_000) return Math.round(scaled / 100_000) * 100_000;
        return Math.round(scaled / 10_000) * 10_000;
    }

    function formatBitrate(bitrate) {
        if (bitrate >= 1_000_000) return `${Number((bitrate / 1_000_000).toFixed(1))} Mbps`;
        return `${Math.round(bitrate / 1000)} kbps`;
    }

    function formatBytes(bytes) {
        if (!bytes || bytes <= 0) return '';
        const GB = 1024 * 1024 * 1024;
        const MB = 1024 * 1024;
        if (bytes >= GB) return `~${(bytes / GB).toFixed(1)} GB`;
        return `~${Math.max(1, Math.round(bytes / MB))} MB`;
    }

    function getSourceMetrics(item) {
        const source = item && item.MediaSources && item.MediaSources[0];
        const mediaStreams = (source && Array.isArray(source.MediaStreams)) ? source.MediaStreams : [];
        const videoStream = mediaStreams.find(s => s.Type === 'Video') || null;
        const sourceRes = getSourceResolutionInfo(videoStream);
        const rawSourceBitrate = Math.max(
            (videoStream && videoStream.BitRate) || 0,
            (source && source.Bitrate) || 0
        );
        const srcCodecFactor = sourceVideoCodecFactor(videoStream && videoStream.Codec);
        const sourceH264Bitrate = rawSourceBitrate
            ? Math.round(rawSourceBitrate / srcCodecFactor)
            : 0;
        return { source, mediaStreams, videoStream, sourceRes, rawSourceBitrate, sourceH264Bitrate };
    }

    function computeMatchedBitrate(metrics, targetFactor) {
        if (!metrics || !metrics.rawSourceBitrate) return 0;
        let matched = scaleBitrate(metrics.sourceH264Bitrate, targetFactor);
        if (metrics.sourceRes) {
            const minForRes = scaleBitrate(metrics.sourceRes.minH264Bitrate, targetFactor);
            matched = metrics.rawSourceBitrate >= minForRes
                ? Math.min(metrics.rawSourceBitrate, Math.max(matched, minForRes))
                : metrics.rawSourceBitrate;
        } else {
            matched = Math.min(metrics.rawSourceBitrate, matched);
        }
        return matched;
    }

    function resolveEpisodeBitrate(metrics, mode, fixedBitrate, factor) {
        if (mode === 'fixed') return fixedBitrate;
        if (mode === 'matched') {
            return computeMatchedBitrate(metrics, factor) || metrics.rawSourceBitrate || scaleBitrate(8_000_000, factor);
        }
        return metrics.rawSourceBitrate || scaleBitrate(8_000_000, factor);
    }

    function estimateEpisodeBytes(episode, bitrate) {
        const durationSeconds = (episode && episode.RunTimeTicks ? episode.RunTimeTicks : 0) / 10_000_000;
        return durationSeconds > 0 ? (bitrate * durationSeconds) / 8 : 0;
    }

    function formatBatchResolutionLabel(metricsList) {
        const resList = metricsList.map(m => m && m.sourceRes).filter(Boolean);
        if (resList.length === 0) return 'Original';
        let min = resList[0];
        let max = resList[0];
        for (const res of resList) {
            if (res.maxWidth < min.maxWidth) min = res;
            if (res.maxWidth > max.maxWidth) max = res;
        }
        return min.label === max.label ? min.label : `${min.label}–${max.label}`;
    }

    function collectAudioLanguages(episodes) {
        const seen = new Set();
        const languages = [];
        for (const ep of episodes) {
            const source = ep && ep.MediaSources && ep.MediaSources[0];
            const streams = (source && Array.isArray(source.MediaStreams)) ? source.MediaStreams : [];
            for (const stream of streams) {
                if (stream.Type !== 'Audio' || !stream.Language) continue;
                const code = String(stream.Language).toLowerCase();
                if (seen.has(code)) continue;
                seen.add(code);
                languages.push({ code, label: code.toUpperCase() });
            }
        }
        return languages;
    }

    function resolveEpisodeAudioStreamIndex(episode, selectedLang) {
        if (!selectedLang) return null;
        const target = String(selectedLang).toLowerCase();
        const source = episode && episode.MediaSources && episode.MediaSources[0];
        const streams = (source && Array.isArray(source.MediaStreams)) ? source.MediaStreams : [];
        const matches = streams.filter(s => s.Type === 'Audio' && s.Language && String(s.Language).toLowerCase() === target);
        if (matches.length === 0) return null;
        const match = matches.find(s => s.IsDefault) || matches[0];
        return match ? match.Index : null;
    }

    // --- i18n ---

    // Fallback strings used when strings fetch fails or locale is en-us.
    const FALLBACK_STRINGS = {
        ChooseQuality: 'Choose quality',
        LoadingMediaInfo: 'Loading media info…',
        NoTranscodeOptions: 'No transcode options available.',
        ItemNotTranscodable: 'Transcoded downloads are only available for movies, episodes, seasons, and shows.',
        Waiting: 'Waiting…',
        DownloadTranscode: 'Download (Transcode…)',
        DownloadAllTranscode: 'Download all (Transcode…)',
        DownloadFailed: 'Download failed.',
        ChooseVideoCodec: 'Video codec',
        ChooseAudioCodec: 'Audio codec',
        CodecUnsupported: "not supported by this server's FFmpeg",
        CodecDisabledByAdmin: 'disabled by the server administrator',
        SoftwareEncodingHint: 'Software encoding — this can take a long time and the file is held in memory until it finishes.',
        DownloadFailedCodec: 'Download failed — the server could not encode with {codec}.',
        DownloadFailedStatus: 'Download failed (HTTP {status}).',
        BrowserHandoffHint: 'The Jellyfin Android app cannot save downloads itself, so this opens in your browser. The file is saved as stream.mp4 — rename it afterwards.',
        BrowserHandoffStarted: 'Handed to your browser — check its downloads.',
        BrowserHandoffFailed: 'Could not open your browser.',
        SaveAsDefault: 'Save as default',
        SavedAsDefault: 'Saved as default!',
        SaveAsDefaultPromptTitle: 'Save as default?',
        SaveAsDefaultPromptText: 'You selected {video} / {audio} for this download. Would you like to save this selection as your default for future downloads?',
        SaveAsDefaultBtn: 'Save as default',
        JustThisOnceBtn: 'Just this once',
        AudioTrack: 'Audio track',
        DefaultTrack: 'Default',
        KeepSourceResolution: 'Source resolution ({resolution})',
        OriginalBitrate: 'Original bitrate',
        MatchedQuality: 'Matched quality',
        LoadingEpisodes: 'Loading episodes…',
        NoEpisodesFound: 'No downloadable episodes found.',
        BatchSummarySingle: '1 episode',
        BatchSummarySeason: '{count} episodes',
        BatchSummarySeries: '{seasons} seasons · {count} episodes',
        IncludeSpecials: 'Include Specials ({count})',
        AudioLanguage: 'Audio language',
        DefaultPerEpisode: 'Default (per episode)',
        BatchNotSupportedInAndroidApp: 'Downloading entire seasons or shows is not supported inside the Jellyfin Android app. Open Jellyfin in your browser or on a desktop instead.',
        QueueHeader: 'Download queue ({count})',
        CancelAll: 'Cancel all',
        BatchDownloadMode: 'Save as',
        BatchModeZip: 'Single ZIP (Background)',
        BatchModeIndividual: 'Individual files',
        BatchModeZipHint: 'Transcodes in the background on the server and saves all episodes in one .zip file.',
        BatchModeAndroidZipHint: 'Individual files are not supported in the Jellyfin Android app; Single ZIP runs on the server and downloads via your browser.',
        BatchZipStarting: 'Starting background ZIP…',
        BatchZipQueued: 'Queued (0 / {total} episodes)',
        BatchZipTranscoding: 'Transcoding {current} / {total} · {episode}',
        BatchZipReady: 'Ready · {completed} / {total} episodes ({size})',
        BatchZipReadyPartial: 'Ready · {completed} / {total} episodes ({failed} failed) · {size}',
        BatchZipFailed: 'Background ZIP failed.',
        BatchZipStartFailed: 'Could not start background ZIP ({status}).',
        SaveZipBtn: 'Save ZIP',
    };

    // Populated by initStrings(); null until loaded.
    let loadedStrings = null;

    function t(key) {
        if (loadedStrings && loadedStrings[key]) return loadedStrings[key];
        return FALLBACK_STRINGS[key] || key;
    }

    // Resolve locale → candidate list with fallback chain: exact → base → en-us
    function resolveLocaleCandidates(locale) {
        const lower = (locale || '').toLowerCase().replace('_', '-');
        const base = lower.split('-')[0];
        const candidates = [];
        if (SUPPORTED_LOCALES.includes(lower)) candidates.push(lower);
        if (base !== lower && SUPPORTED_LOCALES.includes(base)) candidates.push(base);
        if (!candidates.includes('en-us')) candidates.push('en-us');
        return candidates;
    }

    async function fetchStrings(locale) {
        const candidates = resolveLocaleCandidates(locale);
        const base = document.querySelector('script[src*="TranscodeDownloader/ClientScript"]');
        const origin = base
            ? new URL(base.src).origin
            : window.location.origin;
        const basePath = base
            ? new URL(base.src).pathname.replace('/TranscodeDownloader/ClientScript', '')
            : '';

        for (const candidate of candidates) {
            try {
                const res = await fetch(`${origin}${basePath}/TranscodeDownloader/strings/${candidate}.json`);
                if (!res.ok) continue;
                const strings = await res.json();
                return { lang: candidate, strings };
            } catch (_) {
                // try next candidate
            }
        }
        return null;
    }

    // Eagerly load strings; resolves once loaded (or on failure).
    let stringsPromise = null;

    function initStrings() {
        stringsPromise = new Promise((resolve) => {
            function tryLoad(attempt) {
                // globalize sets document.documentElement.lang to the normalized locale
                // (e.g. 'de', 'en-us') during its module init — before any deferred script runs.
                const locale = document.documentElement.lang || null;
                if (locale) {
                    fetchStrings(locale).then(result => {
                        if (result) loadedStrings = result.strings;
                        console.log('[TranscodeDownloader] strings loaded for locale:', locale);
                        resolve();
                    }).catch(() => resolve());
                } else if (attempt < 20) {
                    setTimeout(() => tryLoad(attempt + 1), 250);
                } else {
                    console.warn('[TranscodeDownloader] locale not detected, using fallback strings');
                    resolve();
                }
            }
            tryLoad(0);
        });
    }

    // --- Download queue ---
    // Each entry: { id, filename, estimatedBytes, url, stopUrl, abortController, status: 'waiting'|'active' }
    const downloadQueue = [];
    let queueProcessing = false;
    let serverBatchJobs = [];
    let serverBatchPollTimer = null;
    const autoDownloadedBatchJobs = new Set();

    function randomId() {
        const bytes = new Uint8Array(16);
        (window.crypto || window.msCrypto).getRandomValues(bytes);
        return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
    }

    // Jellyfin only deletes a progressive transcode's temp file when it kills the job, and it
    // never kills a job whose ffmpeg already exited (TranscodeManager.PingTimer bails out on
    // HasExited before arming the kill timer). A completed download always ends that way, so the
    // file would sit in the transcode folder until the next server restart. Killing the job
    // explicitly is the only cleanup path — see docs/adr/0004-stop-active-encoding-after-download.md.
    function stopActiveEncoding(entry) {
        if (!entry.stopUrl) return;
        const stopUrl = entry.stopUrl;
        const headers = entry.authHeaders || {};
        entry.stopUrl = null; // never fire twice for the same job
        try {
            fetch(stopUrl, { method: 'DELETE', headers, keepalive: true }).catch((err) => {
                console.warn('[TranscodeDownloader] failed to stop server transcode:', err);
            });
        } catch (err) {
            console.warn('[TranscodeDownloader] failed to stop server transcode:', err);
        }
    }

    // A closed tab aborts the fetch, which is enough for a still-running ffmpeg (the server's kill
    // timer takes over) but not for one that already finished — that job needs the same explicit
    // stop as a completed download.
    window.addEventListener('pagehide', () => {
        downloadQueue.forEach(stopActiveEncoding);
    });

    function buildStopUrl(baseUrl, deviceId, playSessionId, token) {
        return `${baseUrl}/Videos/ActiveEncodings?deviceId=${encodeURIComponent(deviceId)}`
            + `&playSessionId=${playSessionId}&api_key=${token}`;
    }

    // --- Deferred transcode cleanup (browser handoff only) ---

    // A download handed to the system browser (see handOffToBrowser) leaves this page with no
    // completion signal, so the ADR-0004 stop cannot be fired when it ends. The job is recorded
    // instead and stopped on a later page load, once it is old enough that ffmpeg has certainly
    // exited — at which point DELETE /Videos/ActiveEncodings only deletes the leftover temp file.
    // The age threshold is what keeps the stop from killing a transcode the browser is still
    // streaming; leaving the file a few hours longer is the cheaper mistake.
    const STORAGE_PENDING_STOPS = 'transcodeDownloader.pendingStops';
    const PENDING_STOP_MIN_AGE_MS = 6 * 60 * 60 * 1000;
    const PENDING_STOP_MAX = 50;

    function readPendingStops() {
        try {
            const raw = window.localStorage.getItem(STORAGE_PENDING_STOPS);
            const parsed = raw ? JSON.parse(raw) : [];
            return Array.isArray(parsed) ? parsed.filter(e => e && e.baseUrl && e.deviceId && e.playSessionId) : [];
        } catch (_) {
            return [];
        }
    }

    function writePendingStops(entries) {
        try {
            window.localStorage.setItem(STORAGE_PENDING_STOPS, JSON.stringify(entries));
        } catch (_) {
            // localStorage unavailable — the temp file then survives until the server restarts,
            // which is the pre-existing behaviour rather than a new failure.
        }
    }

    // The token is deliberately not stored: it can expire or be revoked between the handoff and
    // the flush, so the stop is rebuilt with whatever token the session holds at that point.
    function rememberPendingStop(baseUrl, deviceId, playSessionId) {
        const entries = readPendingStops();
        entries.push({ baseUrl, deviceId, playSessionId, at: Date.now() });
        writePendingStops(entries.slice(-PENDING_STOP_MAX));
    }

    function flushPendingStops() {
        const entries = readPendingStops();
        const now = Date.now();
        const due = entries.filter(entry => now - (entry.at || 0) >= PENDING_STOP_MIN_AGE_MS);
        if (due.length === 0) return;

        getApiClient(0, 10, (client) => {
            const token = client.accessToken();
            const baseUrl = client.serverAddress() || window.location.origin;
            const headers = getAuthHeaders(client);
            due.forEach((entry) => {
                const url = buildStopUrl(entry.baseUrl || baseUrl, entry.deviceId, entry.playSessionId, token);
                fetch(url, { method: 'DELETE', headers }).catch((err) => {
                    console.warn('[TranscodeDownloader] deferred transcode stop failed:', err);
                });
            });
            // Re-read rather than reusing `entries`, so a handoff recorded while the ApiClient
            // was still resolving is not dropped. Due entries go whether or not the requests
            // succeed: a stop that fails now will not start succeeding later, and retrying
            // forever would grow the list without bound.
            writePendingStops(readPendingStops().filter(entry => now - (entry.at || 0) < PENDING_STOP_MIN_AGE_MS));
        }, () => {
            // No ApiClient — leave the entries in place and retry on the next page load.
        });
    }

    function enqueue(entry) {
        downloadQueue.push(entry);
        renderQueue();
        if (!queueProcessing) processQueue();
    }

    function enqueueMany(entries) {
        if (!entries || entries.length === 0) return;
        downloadQueue.push(...entries);
        renderQueue();
        if (!queueProcessing) processQueue();
    }

    function removeFromQueue(id) {
        const idx = downloadQueue.findIndex(e => e.id === id);
        if (idx === -1) return;
        const entry = downloadQueue[idx];
        if (entry.status === 'active' && entry.abortController) {
            entry.abortController.abort();
        }
        downloadQueue.splice(idx, 1);
        renderQueue();
        // If we cancelled the active item, processQueue will continue in the loop
    }

    function clearQueue() {
        const items = downloadQueue.splice(0, downloadQueue.length);
        items.forEach((entry) => {
            if (entry.status === 'active' && entry.abortController) {
                entry.abortController.abort();
            }
            stopActiveEncoding(entry);
        });
        const jobsToCancel = serverBatchJobs.slice();
        jobsToCancel.forEach(job => deleteServerBatchJob(job.jobId));
        renderQueue();
    }

    async function processQueue() {
        if (queueProcessing) return;
        if (downloadQueue.length === 0) return;

        queueProcessing = true;
        while (downloadQueue.length > 0) {
            const entry = downloadQueue[0];
            entry.status = 'active';
            entry.abortController = new AbortController();
            renderQueue();

            try {
                const response = await fetch(entry.url, { signal: entry.abortController.signal });
                if (!response.ok) {
                    const httpError = new Error(`HTTP ${response.status}`);
                    httpError.status = response.status;
                    throw httpError;
                }
                const blob = await readStream(response.body, entry.estimatedBytes, entry);
                triggerBlobDownload(blob, entry.filename);
                updateEntryProgress(entry, 1, entry.estimatedBytes, entry.estimatedBytes > 0 ? null : entry.receivedBytes);
                await new Promise(r => setTimeout(r, 1000));
            } catch (err) {
                if (err.name !== 'AbortError') {
                    console.error('[TranscodeDownloader] Download failed:', err);
                    updateEntryStatus(entry, describeFailure(entry, err));
                    await new Promise(r => setTimeout(r, 3000));
                }
            }

            // Whether the download finished, failed, or was aborted, the server-side job is done
            // with — and it will not clean up its own temp file.
            stopActiveEncoding(entry);

            // Remove this entry (whether done, failed, or aborted)
            const idx = downloadQueue.indexOf(entry);
            if (idx !== -1) downloadQueue.splice(idx, 1);
            renderQueue();
        }
        queueProcessing = false;
    }

    // An HTTP status means the server rejected the request outright, which disproves "the
    // encoder failed to start" — so it always wins over the codec heuristic. Only a request the
    // server accepted and then failed to deliver a single byte for points at an encoder that
    // Jellyfin resolves to but FFmpeg does not actually have.
    function describeFailure(entry, err) {
        if (err && err.status) return t('DownloadFailedStatus').replace('{status}', err.status);
        if (!entry.receivedBytes && entry.videoCodec && entry.videoCodec !== DEFAULT_VIDEO_CODEC) {
            return t('DownloadFailedCodec').replace('{codec}', codecLabel(VIDEO_CODECS, entry.videoCodec));
        }
        return t('DownloadFailed');
    }

    // --- Stream reader ---

    async function readStream(body, estimatedBytes, entry) {
        const reader = body.getReader();
        const chunks = [];
        let received = 0;

        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            received += value.byteLength;
            entry.receivedBytes = received;
            updateEntryProgress(entry, estimatedBytes > 0 ? received / estimatedBytes : 0, estimatedBytes, received);
        }

        // A transcode that dies on startup can still return 200 and then close the stream
        // immediately. Without this, the user gets a 0-byte .mp4 reported as a success.
        if (received === 0) throw new Error('Transcode produced no data');

        return new Blob(chunks, { type: 'video/mp4' });
    }

    // --- Queue panel UI ---

    function injectQueuePanel() {
        if (document.getElementById('qd-queue-panel')) return;

        const panel = document.createElement('div');
        panel.id = 'qd-queue-panel';
        panel.style.cssText = 'display:none;position:fixed;bottom:16px;right:16px;background:#1a1a1a;border:1px solid #444;border-radius:6px;color:#fff;font-size:13px;min-width:320px;max-width:400px;z-index:9999;font-family:monospace;overflow:hidden;';

        const header = document.createElement('div');
        header.id = 'qd-queue-header';
        header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 14px;background:#222;border-bottom:1px solid #333;font-size:12px;color:#ccc;';

        const title = document.createElement('span');
        title.id = 'qd-queue-title';
        header.appendChild(title);

        const cancelAllBtn = document.createElement('button');
        cancelAllBtn.id = 'qd-cancel-all-btn';
        cancelAllBtn.type = 'button';
        cancelAllBtn.style.cssText = 'padding:2px 8px;border-radius:4px;border:1px solid #666;background:#333;color:#fff;cursor:pointer;font-size:11px;font-family:inherit;display:none;flex-shrink:0;';
        cancelAllBtn.addEventListener('click', clearQueue);
        header.appendChild(cancelAllBtn);

        panel.appendChild(header);

        const list = document.createElement('div');
        list.id = 'qd-queue-list';
        list.style.cssText = 'max-height:50vh;overflow-y:auto;';
        panel.appendChild(list);

        document.body.appendChild(panel);
    }

    function renderQueue() {
        const panel = document.getElementById('qd-queue-panel');
        const list = document.getElementById('qd-queue-list');
        if (!panel || !list) return;

        const totalCount = downloadQueue.length + serverBatchJobs.length;
        if (totalCount === 0) {
            panel.style.display = 'none';
            list.textContent = '';
            return;
        }

        panel.style.display = 'block';

        const titleEl = document.getElementById('qd-queue-title');
        if (titleEl) {
            titleEl.textContent = t('QueueHeader').replace('{count}', totalCount);
        }
        const cancelAllBtn = document.getElementById('qd-cancel-all-btn');
        if (cancelAllBtn) {
            cancelAllBtn.textContent = t('CancelAll');
            cancelAllBtn.style.display = totalCount > 1 ? 'inline-block' : 'none';
        }

        // Remove rows for entries and batch jobs that are no longer active
        Array.from(list.children).forEach(row => {
            const entryId = row.dataset.entryId;
            const batchJobId = row.dataset.batchJobId;
            if (entryId && !downloadQueue.find(e => e.id === entryId)) row.remove();
            if (batchJobId && !serverBatchJobs.find(j => j.jobId === batchJobId)) row.remove();
        });

        // Render server-side background batch ZIP jobs at the top
        serverBatchJobs.forEach((job, i) => {
            let row = list.querySelector(`[data-batch-job-id="${job.jobId}"]`);
            if (!row) {
                row = document.createElement('div');
                row.dataset.batchJobId = job.jobId;
                row.style.cssText = 'padding:10px 14px;border-bottom:1px solid #2a2a2a;';

                const top = document.createElement('div');
                top.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;';

                const name = document.createElement('div');
                name.className = 'qd-batch-name';
                name.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:bold;';
                top.appendChild(name);

                const cancelBtn = document.createElement('button');
                cancelBtn.type = 'button';
                cancelBtn.textContent = '✕';
                cancelBtn.style.cssText = 'padding:2px 8px;border-radius:4px;border:1px solid #666;background:#333;color:#fff;cursor:pointer;font-size:12px;flex-shrink:0;';
                cancelBtn.addEventListener('click', () => deleteServerBatchJob(job.jobId));
                top.appendChild(cancelBtn);
                row.appendChild(top);

                const meta = document.createElement('div');
                meta.className = 'qd-batch-meta';
                meta.style.cssText = 'font-size:11px;color:#888;margin-bottom:4px;';
                row.appendChild(meta);

                const track = document.createElement('div');
                track.className = 'qd-batch-track';
                track.style.cssText = 'height:5px;background:#333;border-radius:3px;margin-bottom:4px;';
                const fill = document.createElement('div');
                fill.className = 'qd-batch-fill';
                fill.style.cssText = 'height:100%;width:0%;background:#00a4dc;border-radius:3px;transition:width 0.2s;';
                track.appendChild(fill);
                row.appendChild(track);

                const statusEl = document.createElement('div');
                statusEl.className = 'qd-batch-status';
                statusEl.style.cssText = 'font-size:12px;color:#aaa;';
                row.appendChild(statusEl);

                const saveBtn = document.createElement('button');
                saveBtn.type = 'button';
                saveBtn.className = 'qd-batch-save-btn';
                saveBtn.style.cssText = 'display:none;margin-top:6px;background:#00a4dc;color:#fff;border:none;padding:5px 12px;border-radius:4px;font-size:12px;font-weight:600;cursor:pointer;font-family:inherit;';
                saveBtn.addEventListener('click', () => {
                    const current = serverBatchJobs.find(j => j.jobId === job.jobId);
                    if (current) saveBatchZip(current);
                });
                row.appendChild(saveBtn);

                const sibling = list.children[i];
                if (sibling) list.insertBefore(row, sibling);
                else list.appendChild(row);
            }

            const nameEl = row.querySelector('.qd-batch-name');
            if (nameEl) nameEl.textContent = `📦 ${job.title}`;
            const metaEl = row.querySelector('.qd-batch-meta');
            if (metaEl) {
                metaEl.textContent = job.codecLabel || '';
                metaEl.style.display = job.codecLabel ? 'block' : 'none';
            }

            const track = row.querySelector('.qd-batch-track');
            const fill = row.querySelector('.qd-batch-fill');
            const statusEl = row.querySelector('.qd-batch-status');
            const saveBtn = row.querySelector('.qd-batch-save-btn');
            if (saveBtn) saveBtn.textContent = `⬇ ${t('SaveZipBtn')}`;

            const total = Math.max(1, job.totalEpisodes || 0);
            if (job.status === 'queued') {
                if (track) track.style.display = 'block';
                if (fill) { fill.style.width = '0%'; fill.style.background = '#00a4dc'; }
                if (statusEl) {
                    statusEl.style.color = '#888';
                    statusEl.textContent = t('BatchZipQueued').replace('{total}', job.totalEpisodes);
                }
                if (saveBtn) saveBtn.style.display = 'none';
            } else if (job.status === 'running') {
                const epFrac = job.currentEpisodeEstimatedBytes > 0
                    ? Math.min(job.currentEpisodeBytes / job.currentEpisodeEstimatedBytes, 0.99)
                    : 0;
                const pct = Math.min(100, Math.round(((job.completedEpisodes + job.failedEpisodes + epFrac) / total) * 100));
                if (track) track.style.display = 'block';
                if (fill) { fill.style.width = pct + '%'; fill.style.background = '#00a4dc'; }
                if (statusEl) {
                    statusEl.style.color = '#aaa';
                    const epMB = job.currentEpisodeBytes > 0 ? ` (${(job.currentEpisodeBytes / 1_048_576).toFixed(1)} MB)` : '';
                    statusEl.textContent = t('BatchZipTranscoding')
                        .replace('{current}', job.currentEpisodeIndex || (job.completedEpisodes + job.failedEpisodes + 1))
                        .replace('{total}', job.totalEpisodes)
                        .replace('{episode}', job.currentEpisodeName || '') + epMB;
                }
                if (saveBtn) saveBtn.style.display = 'none';
            } else if (job.status === 'completed') {
                if (track) track.style.display = 'block';
                if (fill) { fill.style.width = '100%'; fill.style.background = '#4caf50'; }
                const sizeText = formatBytes(job.zipSizeBytes || job.totalBytesWritten) || '0 MB';
                if (statusEl) {
                    statusEl.style.color = '#81c784';
                    statusEl.textContent = job.failedEpisodes > 0
                        ? t('BatchZipReadyPartial')
                            .replace('{completed}', job.completedEpisodes)
                            .replace('{total}', job.totalEpisodes)
                            .replace('{failed}', job.failedEpisodes)
                            .replace('{size}', sizeText)
                        : t('BatchZipReady')
                            .replace('{completed}', job.completedEpisodes)
                            .replace('{total}', job.totalEpisodes)
                            .replace('{size}', sizeText);
                }
                if (saveBtn) saveBtn.style.display = job.downloadToken ? 'inline-block' : 'none';
            } else {
                if (track) track.style.display = 'none';
                if (statusEl) {
                    statusEl.style.color = '#e57373';
                    statusEl.textContent = job.errorMessage || t('BatchZipFailed');
                }
                if (saveBtn) saveBtn.style.display = 'none';
            }
        });

        // Add rows for new local queue entries and update status of existing ones
        downloadQueue.forEach((entry, i) => {
            const listIndex = serverBatchJobs.length + i;
            let row = list.querySelector(`[data-entry-id="${entry.id}"]`);

            if (!row) {
                // Build the row for the first time
                row = document.createElement('div');
                row.dataset.entryId = entry.id;
                row.style.cssText = 'padding:10px 14px;border-bottom:1px solid #2a2a2a;';

                const top = document.createElement('div');
                top.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;';

                const name = document.createElement('div');
                name.style.cssText = 'flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:bold;';
                name.textContent = entry.filename;

                const cancelBtn = document.createElement('button');
                cancelBtn.textContent = '✕';
                cancelBtn.style.cssText = 'padding:2px 8px;border-radius:4px;border:1px solid #666;background:#333;color:#fff;cursor:pointer;font-size:12px;flex-shrink:0;';
                cancelBtn.addEventListener('click', () => removeFromQueue(entry.id));

                top.appendChild(name);
                top.appendChild(cancelBtn);
                row.appendChild(top);

                // Codec + bitrate, so several queued items of the same title stay distinguishable
                if (entry.codecLabel) {
                    const meta = document.createElement('div');
                    meta.style.cssText = 'font-size:11px;color:#888;margin-bottom:4px;';
                    meta.textContent = entry.codecLabel;
                    row.appendChild(meta);
                }

                // Progress bar (always created; hidden for waiting items)
                const track = document.createElement('div');
                track.className = 'qd-track';
                track.style.cssText = 'height:5px;background:#333;border-radius:3px;margin-bottom:4px;display:none;';
                const fill = document.createElement('div');
                fill.id = `qd-fill-${entry.id}`;
                fill.style.cssText = 'height:100%;width:0%;background:#00a4dc;border-radius:3px;transition:width 0.2s;';
                track.appendChild(fill);
                row.appendChild(track);

                const statusEl = document.createElement('div');
                statusEl.id = `qd-status-${entry.id}`;
                statusEl.style.cssText = 'font-size:12px;';
                row.appendChild(statusEl);

                // Insert at correct position
                const sibling = list.children[listIndex];
                if (sibling) list.insertBefore(row, sibling);
                else list.appendChild(row);
            }

            // Update active/waiting appearance without touching the fill width
            const track = row.querySelector('.qd-track');
            const statusEl = row.querySelector(`#qd-status-${entry.id}`);
            if (entry.status === 'active') {
                if (track) track.style.display = 'block';
                if (statusEl) statusEl.style.color = '#aaa';
            } else {
                if (track) track.style.display = 'none';
                if (statusEl) { statusEl.style.color = '#666'; statusEl.textContent = t('Waiting'); }
            }
        });
    }

    function updateEntryProgress(entry, ratio, estimatedBytes, receivedBytes) {
        const fill = document.getElementById(`qd-fill-${entry.id}`);
        const statusEl = document.getElementById(`qd-status-${entry.id}`);
        if (!fill || !statusEl) return;

        const receivedMB = receivedBytes != null ? (receivedBytes / 1_048_576).toFixed(1) : null;
        if (!estimatedBytes || estimatedBytes <= 0) {
            fill.style.width = '100%';
            statusEl.textContent = receivedMB != null ? `${receivedMB} MB` : '';
            return;
        }

        const pct = Math.min(Math.round(ratio * 100), 100);
        fill.style.width = pct + '%';

        const estimatedMB = (estimatedBytes / 1_048_576).toFixed(1);
        statusEl.textContent = receivedMB != null
            ? `${receivedMB} MB / ~${estimatedMB} MB · ${pct}%`
            : `~${estimatedMB} MB · ${pct}%`;
    }

    function updateEntryStatus(entry, text) {
        const statusEl = document.getElementById(`qd-status-${entry.id}`);
        if (statusEl) statusEl.textContent = text;
    }

    // --- Jellyfin Android app (WebView) handoff ---

    // The Jellyfin Android app hosts jellyfin-web in a WebView that registers no
    // DownloadListener — org.jellyfin.mobile has none anywhere, because its own Download button
    // goes through the NativeInterface.downloadFiles bridge, which takes item ids and resolves
    // the URL natively. A WebView with no DownloadListener silently discards every download the
    // page starts, so the blob <a download> click below vanishes: the transcode streams to 100%,
    // no file is written and nothing is logged. NativeShell.openUrl fires an ACTION_VIEW intent
    // and the system browser downloads the URL instead, which is the only path that works inside
    // the app. See issue #33.
    function isAndroidAppWebView() {
        const shell = window.NativeShell;
        if (!shell || typeof shell.openUrl !== 'function') return false;
        // The desktop shell defines NativeShell too and saves blobs perfectly well; NativeInterface
        // is the Android app's own JS bridge, so it is what distinguishes the two.
        if (!window.NativeInterface || typeof window.NativeInterface.openUrl !== 'function') return false;
        return /Android/i.test(navigator.userAgent || '');
    }

    // Handing the URL over ends this page's involvement: the browser owns the transfer, so there
    // is no progress, no cancel and no filename of ours — the file lands under the request path
    // as stream.mp4 because Jellyfin's stream endpoint sends no Content-Disposition.
    function handOffToBrowser(url, baseUrl, deviceId, playSessionId) {
        try {
            window.NativeShell.openUrl(url);
        } catch (err) {
            console.error('[TranscodeDownloader] browser handoff failed:', err);
            showTransientNotice(t('BrowserHandoffFailed'));
            return;
        }
        rememberPendingStop(baseUrl, deviceId, playSessionId);
        showTransientNotice(t('BrowserHandoffStarted'));
    }

    // The queue panel only renders queued entries, and a handoff never becomes one — this is the
    // only feedback the user gets that anything happened at all.
    function showTransientNotice(text) {
        const existing = document.getElementById('qd-notice');
        if (existing) existing.remove();

        const notice = document.createElement('div');
        notice.id = 'qd-notice';
        notice.textContent = text;
        // left+right with margin-left:auto keeps it hugging the right edge on a desktop viewport
        // without letting it overflow the left edge of a phone narrower than max-width.
        notice.style.cssText = 'position:fixed;bottom:16px;left:16px;right:16px;max-width:400px;margin-left:auto;'
            + 'background:#1a1a1a;border:1px solid #444;border-radius:6px;color:#fff;font-size:13px;'
            + 'font-family:monospace;padding:12px 16px;z-index:9999;';
        document.body.appendChild(notice);
        setTimeout(() => notice.remove(), 8000);
    }

    function triggerBlobDownload(blob, filename) {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }

    function triggerUrlDownload(url, filename) {
        const a = document.createElement('a');
        a.href = url;
        if (filename) a.download = filename;
        a.style.display = 'none';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
    }

    // --- Item metadata ---

    function extractItemIdFromLocation(loc) {
        const location = loc || window.location;
        const hash = (location && location.hash) || '';
        const search = (location && location.search) || '';
        const pathname = (location && location.pathname) || '';

        const hashQueryStart = hash.indexOf('?');
        if (hashQueryStart !== -1) {
            const id = new URLSearchParams(hash.slice(hashQueryStart)).get('id');
            if (isItemId(id)) return id;
        }

        if (search) {
            const id = new URLSearchParams(search).get('id');
            if (isItemId(id)) return id;
        }

        const hashMatch = hash.match(/\/details\/([0-9a-f-]{32,36})/i);
        if (hashMatch && isItemId(hashMatch[1])) return hashMatch[1];

        const pathMatch = pathname.match(/\/details\/([0-9a-f-]{32,36})/i);
        if (pathMatch && isItemId(pathMatch[1])) return pathMatch[1];

        return null;
    }

    // Item ids are 32 hex digits; menu entries carry a command name in the same attribute
    // (`data-id="download"`), so every candidate has to be shape-checked before it is trusted.
    function isItemId(value) {
        return typeof value === 'string' && /^[0-9a-f]{32}$/i.test(value.replace(/-/g, ''));
    }

    // The item the *next* action sheet will act on, or null when the trigger carried no item.
    let contextMenuItemId = null;

    // An action sheet is not always about the item in the address bar: the episode rows of a
    // season or series page each open one for their own episode, and Jellyfin resolves that
    // item from the closest ancestor carrying data-id (shortcuts.js → getItem). Mirroring that
    // lookup keeps our entry pointed at the same item Jellyfin's own Download entry uses;
    // without it a season page downloads /Videos/{seasonId}/… and the server throws.
    function recordContextMenuTarget(event) {
        const target = event.target;
        const holder = target && typeof target.closest === 'function' ? target.closest('[data-id]') : null;
        const id = holder ? holder.getAttribute('data-id') : null;
        contextMenuItemId = isItemId(id) ? id : null;
    }

    // Consumed on injection: a sheet opened by anything we did not see (so the id would be
    // stale) falls back to the address bar, which is right for detail pages — their More button
    // has no data-id ancestor at all.
    function takeContextMenuItemId() {
        const id = contextMenuItemId;
        contextMenuItemId = null;
        return id;
    }

    function getApiClient(attempt, maxAttempts, callback, onFail) {
        if (window.ApiClient && window.ApiClient.accessToken && window.ApiClient.getCurrentUserId) {
            callback(window.ApiClient);
        } else if (attempt < maxAttempts) {
            setTimeout(() => getApiClient(attempt + 1, maxAttempts, callback, onFail), 500);
        } else {
            console.error('[TranscodeDownloader] ApiClient not available after retries');
            if (onFail) onFail();
        }
    }

    function getAuthHeaders(client) {
        if (!client) return {};
        const token = typeof client.accessToken === 'function' ? client.accessToken() : '';
        const headers = {};
        if (token) {
            headers['X-Emby-Token'] = token;
            if (typeof client.authorizationHeader === 'function') {
                const authHeader = client.authorizationHeader();
                if (authHeader) headers['Authorization'] = authHeader;
            }
            if (!headers['Authorization']) {
                const appName = typeof client.appName === 'function' ? client.appName() : 'Jellyfin Web';
                const deviceName = typeof client.deviceName === 'function' ? client.deviceName() : 'Web Browser';
                const deviceId = typeof client.deviceId === 'function' ? client.deviceId() : '';
                const appVersion = typeof client.appVersion === 'function' ? client.appVersion() : '';
                headers['Authorization'] = `MediaBrowser Client="${appName}", Device="${deviceName}", DeviceId="${deviceId}", Version="${appVersion}", Token="${token}"`;
            }
        }
        return headers;
    }

    // --- Codec capabilities ---

    // Jellyfin serialises with PascalCase; tolerate camelCase so the contract survives a
    // serializer change without breaking the client.
    function readField(obj, name) {
        if (!obj) return undefined;
        if (obj[name] !== undefined) return obj[name];
        return obj[name.charAt(0).toLowerCase() + name.slice(1)];
    }

    function parseCapabilityList(list) {
        const map = {};
        (list || []).forEach((entry) => {
            const id = readField(entry, 'Codec');
            if (!id) return;
            map[String(id).toLowerCase()] = {
                encoder: readField(entry, 'Encoder') || '',
                hardware: readField(entry, 'IsHardware') === true,
                supported: readField(entry, 'IsSupported') === true,
                allowed: readField(entry, 'IsAllowedByAdmin') === true,
            };
        });
        return map;
    }

    function readStoredCodec(key) {
        try {
            return window.localStorage.getItem(key);
        } catch (_) {
            return null;
        }
    }

    function storeCodec(key, value) {
        try {
            window.localStorage.setItem(key, value);
        } catch (_) {
            // localStorage can be unavailable (private mode, sandboxed iframe) — preference
            // simply won't stick.
        }
    }

    function getSavedCodec(kind) {
        return readStoredCodec(kind === 'video' ? STORAGE_VIDEO_CODEC : STORAGE_AUDIO_CODEC) ||
               (kind === 'video' ? DEFAULT_VIDEO_CODEC : DEFAULT_AUDIO_CODEC);
    }

    function saveCurrentCodecsAsDefault() {
        storeCodec(STORAGE_VIDEO_CODEC, selectedVideoCodec);
        storeCodec(STORAGE_AUDIO_CODEC, selectedAudioCodec);
    }

    function isCurrentSelectionDefault() {
        return selectedVideoCodec === getSavedCodec('video') && selectedAudioCodec === getSavedCodec('audio');
    }

    // Why a codec cannot be used, or null when it can.
    function codecBlockReason(kind, id) {
        if (!codecCapabilities) return null;
        const capability = codecCapabilities[kind][id];
        if (!capability) return 'unsupported';
        if (!capability.allowed) return 'admin';
        if (!capability.supported) return 'unsupported';
        return null;
    }

    function codecReasonText(reason) {
        return reason === 'admin' ? t('CodecDisabledByAdmin') : t('CodecUnsupported');
    }

    function isCodecSelectable(kind, id) {
        const catalogue = kind === 'video' ? VIDEO_CODECS : AUDIO_CODECS;
        return !!findCodec(catalogue, id) && codecBlockReason(kind, id) === null;
    }

    function firstSelectableCodec(kind) {
        const catalogue = kind === 'video' ? VIDEO_CODECS : AUDIO_CODECS;
        const codec = catalogue.find(candidate => isCodecSelectable(kind, candidate.id));
        return codec ? codec.id : null;
    }

    // A stored preference is only honoured if the server still offers that codec.
    function resolveCodecPreference(kind, storageKey, fallback) {
        const stored = readStoredCodec(storageKey);
        if (stored && isCodecSelectable(kind, stored)) return stored;
        if (isCodecSelectable(kind, fallback)) return fallback;
        return firstSelectableCodec(kind) || fallback;
    }

    // Sets active selection for the current sheet without auto-mutating stored defaults.
    function selectCodec(kind, id) {
        if (kind === 'video') {
            selectedVideoCodec = id;
        } else {
            selectedAudioCodec = id;
        }
    }

    const FALLBACK_CAPABILITIES_PAYLOAD = {
        VideoCodecs: [
            { Codec: 'h264', Encoder: 'libx264', IsHardware: false, IsSupported: true, IsAllowedByAdmin: true },
            { Codec: 'hevc', Encoder: 'libx265', IsHardware: false, IsSupported: true, IsAllowedByAdmin: true },
            { Codec: 'av1',  Encoder: 'libsvtav1', IsHardware: false, IsSupported: true, IsAllowedByAdmin: true },
        ],
        AudioCodecs: [
            { Codec: 'aac',  Encoder: 'aac', IsHardware: false, IsSupported: true, IsAllowedByAdmin: true },
            { Codec: 'opus', Encoder: 'libopus', IsHardware: false, IsSupported: true, IsAllowedByAdmin: true },
        ],
    };

    // Fetched on first quality-sheet open. Probes the server controller using Jellyfin 12.2
    // compliant auth headers; if the endpoint is unavailable or returns an error, gracefully
    // falls back to standard client capabilities so the user is never locked out.
    function fetchCodecCapabilities() {
        if (codecCapabilitiesPromise) return codecCapabilitiesPromise;

        const probe = new Promise((resolve) => {
            getApiClient(0, 10, async (client) => {
                const useFallback = (reason) => {
                    console.warn(`[TranscodeDownloader] Codec capabilities probe (${reason}), using fallback profile`);
                    codecCapabilities = {
                        video: parseCapabilityList(FALLBACK_CAPABILITIES_PAYLOAD.VideoCodecs),
                        audio: parseCapabilityList(FALLBACK_CAPABILITIES_PAYLOAD.AudioCodecs),
                    };
                    codecCapabilitiesResolved = true;
                    selectedVideoCodec = resolveCodecPreference('video', STORAGE_VIDEO_CODEC, DEFAULT_VIDEO_CODEC);
                    selectedAudioCodec = resolveCodecPreference('audio', STORAGE_AUDIO_CODEC, DEFAULT_AUDIO_CODEC);
                    resolve();
                };

                try {
                    const baseUrl = client.serverAddress() || window.location.origin;
                    const token = client.accessToken();
                    const url = `${baseUrl}/TranscodeDownloader/Codecs?api_key=${encodeURIComponent(token)}`;
                    const res = await fetch(url, { headers: getAuthHeaders(client) });

                    if (!res.ok) {
                        useFallback(`HTTP ${res.status}`);
                        return;
                    }

                    const payload = await res.json();
                    codecCapabilities = {
                        video: parseCapabilityList(readField(payload, 'VideoCodecs')),
                        audio: parseCapabilityList(readField(payload, 'AudioCodecs')),
                    };
                    codecCapabilitiesResolved = true;
                    selectedVideoCodec = resolveCodecPreference('video', STORAGE_VIDEO_CODEC, DEFAULT_VIDEO_CODEC);
                    selectedAudioCodec = resolveCodecPreference('audio', STORAGE_AUDIO_CODEC, DEFAULT_AUDIO_CODEC);
                    resolve();
                } catch (err) {
                    useFallback(err && err.message ? err.message : String(err));
                }
            }, () => {
                codecCapabilities = {
                    video: parseCapabilityList(FALLBACK_CAPABILITIES_PAYLOAD.VideoCodecs),
                    audio: parseCapabilityList(FALLBACK_CAPABILITIES_PAYLOAD.AudioCodecs),
                };
                codecCapabilitiesResolved = true;
                selectedVideoCodec = DEFAULT_VIDEO_CODEC;
                selectedAudioCodec = DEFAULT_AUDIO_CODEC;
                resolve();
            });
        });

        codecCapabilitiesPromise = probe;
        return probe;
    }

    let currentItemId = null;
    let currentItemPromise = null;

    function fetchItemMetadata(itemId) {
        return new Promise((resolve) => {
            getApiClient(0, 10, async (client) => {
                try {
                    const userId = client.getCurrentUserId();
                    resolve(await client.getItem(userId, itemId));
                } catch (err) {
                    console.error('[TranscodeDownloader] Metadata fetch failed:', err);
                    resolve(null);
                }
            }, () => resolve(null));
        });
    }

    // Prefetched for the item on screen; a sheet opened for any other item fetches its own.
    function itemMetadata(itemId) {
        if (itemId === currentItemId && currentItemPromise) return currentItemPromise;
        return fetchItemMetadata(itemId);
    }

    function isBatchContainer(item) {
        return !!item && (item.Type === 'Season' || item.Type === 'Series');
    }

    function fetchItemEpisodes(item) {
        return new Promise((resolve) => {
            getApiClient(0, 10, async (client) => {
                try {
                    const userId = client.getCurrentUserId();
                    const token = client.accessToken();
                    const baseUrl = client.serverAddress() || window.location.origin;
                    let url;
                    if (item.Type === 'Series') {
                        url = `${baseUrl}/Shows/${encodeURIComponent(item.Id)}/Episodes?userId=${encodeURIComponent(userId)}&isMissing=false&fields=MediaSources,MediaStreams&api_key=${encodeURIComponent(token)}`;
                    } else if (item.SeriesId) {
                        url = `${baseUrl}/Shows/${encodeURIComponent(item.SeriesId)}/Episodes?seasonId=${encodeURIComponent(item.Id)}&userId=${encodeURIComponent(userId)}&isMissing=false&fields=MediaSources,MediaStreams&api_key=${encodeURIComponent(token)}`;
                    } else {
                        url = `${baseUrl}/Users/${encodeURIComponent(userId)}/Items?ParentId=${encodeURIComponent(item.Id)}&IncludeItemTypes=Episode&Recursive=true&isMissing=false&Fields=MediaSources,MediaStreams&SortBy=ParentIndexNumber,IndexNumber&api_key=${encodeURIComponent(token)}`;
                    }
                    const res = await fetch(url, { headers: getAuthHeaders(client) });
                    if (!res.ok) {
                        console.error('[TranscodeDownloader] Episode fetch failed: HTTP', res.status);
                        resolve([]);
                        return;
                    }
                    const payload = await res.json();
                    const items = Array.isArray(readField(payload, 'Items')) ? readField(payload, 'Items') : [];
                    const episodes = items.filter(ep => ep && ep.Id && !ep.IsFolder && ep.LocationType !== 'Virtual' && (!ep.MediaType || ep.MediaType === 'Video'));
                    resolve(episodes);
                } catch (err) {
                    console.error('[TranscodeDownloader] Episode fetch failed:', err);
                    resolve([]);
                }
            }, () => resolve([]));
        });
    }

    // A season, a series or a song has no single video stream to re-encode (seasons and series
    // are handled via isBatchContainer / renderBatchQualitySheet instead). An absent MediaType is
    // treated as playable so a sparse DTO never blocks a download that used to work.
    function isTranscodable(item) {
        if (!item || item.IsFolder === true) return false;
        return !item.MediaType || item.MediaType === 'Video';
    }

    let currentDetailItem = null;

    function syncDetailPageButton() {
        const activePage = document.querySelector('.itemDetailsPage:not(.hide), .detailPage:not(.hide), [data-type="details"]:not(.hide)');
        const bar = activePage ? activePage.querySelector('.mainDetailButtons') : document.querySelector('.mainDetailButtons');
        if (!bar) return;

        const existing = bar.querySelector('[data-id="qd-detail-download-all"]');
        if (!currentDetailItem || !isBatchContainer(currentDetailItem)) {
            if (existing) existing.remove();
            return;
        }

        const itemId = currentDetailItem.Id;
        if (existing && existing.getAttribute('data-qd-item-id') === itemId) return;
        if (existing) existing.remove();

        const btn = document.createElement('button');
        btn.setAttribute('is', 'emby-button');
        btn.setAttribute('type', 'button');
        btn.className = 'button-flat detailButton emby-button';
        btn.setAttribute('data-id', 'qd-detail-download-all');
        btn.setAttribute('data-qd-item-id', itemId);
        btn.setAttribute('title', t('DownloadAllTranscode'));
        btn.setAttribute('aria-label', t('DownloadAllTranscode'));

        const content = document.createElement('div');
        content.className = 'detailButton-content';
        const icon = document.createElement('span');
        icon.className = 'material-icons detailButton-icon file_download';
        icon.setAttribute('aria-hidden', 'true');
        content.appendChild(icon);
        btn.appendChild(content);

        btn.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            showQualitySheet(itemId);
        });

        const moreBtn = bar.querySelector('.btnMoreCommands');
        if (moreBtn) {
            bar.insertBefore(btn, moreBtn);
        } else {
            bar.appendChild(btn);
        }
    }

    function onRouteChange() {
        const itemId = extractItemIdFromLocation();
        if (!itemId) {
            currentItemId = null;
            currentItemPromise = null;
            currentDetailItem = null;
            syncDetailPageButton();
            return;
        }

        if (itemId === currentItemId) {
            syncDetailPageButton();
            return;
        }

        currentItemId = itemId;
        currentDetailItem = null;
        const promise = fetchItemMetadata(itemId);
        currentItemPromise = promise;
        syncDetailPageButton();

        promise.then((item) => {
            if (currentItemId === itemId) {
                currentDetailItem = item;
                syncDetailPageButton();
            }
        }).catch(() => {});
    }

    // --- Action sheet menu injection ---

    function makeMenuItem(icon, label, onClick) {
        const btn = document.createElement('button');
        btn.setAttribute('is', 'emby-button');
        btn.setAttribute('type', 'button');
        btn.className = 'listItem listItem-button actionSheetMenuItem emby-button';
        btn.setAttribute('data-id', 'qd-' + label.replace(/\s+/g, '-').toLowerCase());

        const iconSpan = document.createElement('span');
        iconSpan.className = `actionsheetMenuItemIcon listItemIcon listItemIcon-transparent material-icons ${icon}`;
        iconSpan.setAttribute('aria-hidden', 'true');

        const body = document.createElement('div');
        body.className = 'listItemBody actionsheetListItemBody';
        const text = document.createElement('div');
        text.className = 'listItemBodyText actionSheetItemText';
        text.textContent = label;
        body.appendChild(text);

        btn.appendChild(iconSpan);
        btn.appendChild(body);
        btn.addEventListener('click', onClick);
        return btn;
    }

    function injectMenuItems(downloadBtn) {
        if (downloadBtn.parentNode.querySelector('[data-id^="qd-"]')) return;

        // Bound now, while the sheet's trigger is still known — by the time the entry is
        // clicked the click target is the entry itself.
        const itemId = takeContextMenuItemId() || extractItemIdFromLocation();
        if (!itemId) return;

        const isDownloadAll = downloadBtn.getAttribute('data-id') === 'downloadall';
        const label = isDownloadAll ? t('DownloadAllTranscode') : t('DownloadTranscode');
        const transcodeBtn = makeMenuItem('video_settings', label, () => {
            closeActiveSheet();
            showQualitySheet(itemId);
        });

        downloadBtn.insertAdjacentElement('afterend', transcodeBtn);
    }

    function closeActiveSheet() {
        const backdrop = document.querySelector('.actionSheetScrim, .dialogBackdrop, .mdl-overlay');
        if (backdrop) backdrop.click();
    }

    // --- Codec selector ---

    function makeCodecChip(kind, codec, onSelect) {
        const reason = codecBlockReason(kind, codec.id);
        const selected = (kind === 'video' ? selectedVideoCodec : selectedAudioCodec) === codec.id;

        const chip = document.createElement('button');
        chip.type = 'button';
        chip.setAttribute('data-id', `qd-codec-${kind}-${codec.id}`);
        chip.textContent = codec.label;
        chip.style.cssText = 'padding:6px 14px;border-radius:16px;font-size:13px;font-family:inherit;color:#fff;'
            + `border:1px solid ${selected ? '#00a4dc' : '#444'};`
            + `background:${selected ? 'rgba(0,164,220,0.2)' : 'transparent'};`
            + (reason ? 'opacity:0.4;cursor:not-allowed;' : 'cursor:pointer;');

        if (reason) {
            chip.disabled = true;
            chip.title = codecReasonText(reason);
        } else {
            chip.setAttribute('aria-pressed', selected ? 'true' : 'false');
            chip.addEventListener('click', () => onSelect(codec.id));
        }

        return chip;
    }

    function buildCodecRow(catalogue, kind, label, onSelect) {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'margin-bottom:10px;';

        const title = document.createElement('div');
        title.style.cssText = 'font-size:13px;font-weight:600;color:#fff;opacity:0.7;margin-bottom:6px;';
        title.textContent = label;
        wrap.appendChild(title);

        const chips = document.createElement('div');
        chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;';
        catalogue.forEach(codec => chips.appendChild(makeCodecChip(kind, codec, onSelect)));
        wrap.appendChild(chips);

        // Unavailable codecs stay visible with the reason spelled out — a silent absence is
        // impossible for a user to self-diagnose.
        catalogue.forEach((codec) => {
            const reason = codecBlockReason(kind, codec.id);
            if (!reason) return;
            const note = document.createElement('div');
            note.style.cssText = 'font-size:12px;color:#888;margin-top:6px;';
            note.textContent = `${codec.label} — ${codecReasonText(reason)}`;
            wrap.appendChild(note);
        });

        return wrap;
    }

    // Warn when the selected codec resolves to a software encoder. x264 is the status quo and
    // fast enough; libx265 and especially libsvtav1 can run for hours, and the whole file is
    // held in memory until the transcode finishes.
    function buildSoftwareEncodingHint() {
        if (!codecCapabilities || selectedVideoCodec === DEFAULT_VIDEO_CODEC) return null;
        const capability = codecCapabilities.video[selectedVideoCodec];
        if (!capability || capability.hardware) return null;

        const hint = document.createElement('div');
        hint.style.cssText = 'font-size:12px;color:#d0a24c;margin-top:2px;';
        hint.textContent = t('SoftwareEncodingHint');
        return hint;
    }

    function formatAudioStreamLabel(stream) {
        const lang = stream.Language ? stream.Language.toUpperCase() : '';
        const title = stream.Title || stream.DisplayTitle || '';
        const channels = stream.ChannelLayout || (stream.Channels ? `${stream.Channels}ch` : '');
        let label = title || lang || `Track ${stream.Index}`;
        if (channels && !label.includes(channels)) {
            label += ` (${channels})`;
        }
        if (stream.IsDefault) {
            label += ` · ${t('DefaultTrack')}`;
        }
        return label;
    }

    function buildAudioStreamRow(audioStreams, selectedIndex, onSelect) {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'margin-bottom:10px;';

        const title = document.createElement('div');
        title.style.cssText = 'font-size:13px;font-weight:600;color:#fff;opacity:0.7;margin-bottom:6px;';
        title.textContent = t('AudioTrack');
        wrap.appendChild(title);

        const chips = document.createElement('div');
        chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;';

        audioStreams.forEach((stream) => {
            const selected = selectedIndex === stream.Index;
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.setAttribute('data-id', `qd-audiotrack-${stream.Index}`);
            chip.textContent = formatAudioStreamLabel(stream);
            chip.style.cssText = 'padding:6px 14px;border-radius:16px;font-size:13px;font-family:inherit;color:#fff;'
                + `border:1px solid ${selected ? '#00a4dc' : '#444'};`
                + `background:${selected ? 'rgba(0,164,220,0.2)' : 'transparent'};cursor:pointer;`;
            chip.setAttribute('aria-pressed', selected ? 'true' : 'false');
            chip.addEventListener('click', () => onSelect(stream.Index));
            chips.appendChild(chip);
        });

        wrap.appendChild(chips);
        return wrap;
    }

    function buildAudioLanguageRow(languages, selectedLang, onSelect) {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'margin-bottom:10px;';

        const title = document.createElement('div');
        title.style.cssText = 'font-size:13px;font-weight:600;color:#fff;opacity:0.7;margin-bottom:6px;';
        title.textContent = t('AudioLanguage');
        wrap.appendChild(title);

        const chips = document.createElement('div');
        chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;';

        const makeChip = (id, label, value) => {
            const selected = selectedLang === value;
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.setAttribute('data-id', id);
            chip.textContent = label;
            chip.style.cssText = 'padding:6px 14px;border-radius:16px;font-size:13px;font-family:inherit;color:#fff;'
                + `border:1px solid ${selected ? '#00a4dc' : '#444'};`
                + `background:${selected ? 'rgba(0,164,220,0.2)' : 'transparent'};cursor:pointer;`;
            chip.setAttribute('aria-pressed', selected ? 'true' : 'false');
            chip.addEventListener('click', () => onSelect(value));
            chips.appendChild(chip);
        };

        makeChip('qd-audiolang-default', t('DefaultPerEpisode'), null);
        languages.forEach((lang) => {
            makeChip(`qd-audiolang-${lang.code}`, lang.label, lang.code);
        });

        wrap.appendChild(chips);
        return wrap;
    }

    function showSaveDefaultPrompt(videoCodecId, audioCodecId, onSaveDefault, onJustOnce) {
        const vTag = codecLabel(VIDEO_CODECS, videoCodecId);
        const aTag = codecLabel(AUDIO_CODECS, audioCodecId);

        const scrim = document.createElement('div');
        scrim.id = 'qd-default-prompt-scrim';
        scrim.style.cssText = 'position:fixed;inset:0;z-index:10001;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.65);padding:16px;box-sizing:border-box;';

        const modal = document.createElement('div');
        modal.style.cssText = 'background:#1e1e1e;border:1px solid #444;border-radius:12px;padding:22px;max-width:400px;width:100%;color:#fff;font-family:inherit;box-shadow:0 12px 40px rgba(0,0,0,0.6);';

        const title = document.createElement('div');
        title.style.cssText = 'font-size:16px;font-weight:600;margin-bottom:10px;color:#fff;';
        title.textContent = t('SaveAsDefaultPromptTitle');
        modal.appendChild(title);

        const body = document.createElement('div');
        body.style.cssText = 'font-size:13px;color:#bbb;line-height:1.45;margin-bottom:20px;';
        body.textContent = t('SaveAsDefaultPromptText').replace('{video}', vTag).replace('{audio}', aTag);
        modal.appendChild(body);

        const btnRow = document.createElement('div');
        btnRow.style.cssText = 'display:flex;justify-content:flex-end;gap:10px;flex-wrap:wrap;';

        const onceBtn = document.createElement('button');
        onceBtn.type = 'button';
        onceBtn.style.cssText = 'background:#333;color:#fff;border:1px solid #555;padding:8px 16px;border-radius:6px;font-size:13px;cursor:pointer;font-family:inherit;';
        onceBtn.textContent = t('JustThisOnceBtn');
        onceBtn.addEventListener('click', () => {
            scrim.remove();
            onJustOnce();
        });

        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.style.cssText = 'background:#00a4dc;color:#fff;border:none;padding:8px 16px;border-radius:6px;font-size:13px;font-weight:600;cursor:pointer;font-family:inherit;';
        saveBtn.textContent = t('SaveAsDefaultBtn');
        saveBtn.addEventListener('click', () => {
            scrim.remove();
            onSaveDefault();
        });

        btnRow.appendChild(onceBtn);
        btnRow.appendChild(saveBtn);
        modal.appendChild(btnRow);

        scrim.addEventListener('click', (e) => {
            if (e.target === scrim) scrim.remove();
        });

        scrim.appendChild(modal);
        document.body.appendChild(scrim);
    }

    function buildCodecSection(onCodecChange, audioStreams, getAudioStreamIndex, setAudioStreamIndex, audioLangOptions) {
        const section = document.createElement('div');
        section.style.cssText = 'padding:8px 20px 4px;';

        const render = () => {
            section.textContent = '';
            const onSelect = (kind) => (id) => {
                selectCodec(kind, id);
                render();
                onCodecChange();
            };
            section.appendChild(buildCodecRow(VIDEO_CODECS, 'video', t('ChooseVideoCodec'), onSelect('video')));
            section.appendChild(buildCodecRow(AUDIO_CODECS, 'audio', t('ChooseAudioCodec'), onSelect('audio')));

            if (audioLangOptions) {
                const languages = audioLangOptions.getLanguages();
                if (languages.length > 1) {
                    section.appendChild(buildAudioLanguageRow(languages, audioLangOptions.getSelected(), (lang) => {
                        audioLangOptions.onSelect(lang);
                        render();
                    }));
                }
            } else if (audioStreams && audioStreams.length > 1) {
                section.appendChild(buildAudioStreamRow(audioStreams, getAudioStreamIndex(), (idx) => {
                    setAudioStreamIndex(idx);
                    render();
                }));
            }

            const hint = buildSoftwareEncodingHint();
            if (hint) section.appendChild(hint);

            // Default status & Save-as-default button
            const defaultWrap = document.createElement('div');
            defaultWrap.style.cssText = 'display:flex;align-items:center;justify-content:space-between;margin-top:6px;padding-top:6px;border-top:1px solid #2a2a2a;font-size:12px;color:#888;';

            const defaultStatus = document.createElement('span');
            const savedV = codecTag(VIDEO_CODECS, getSavedCodec('video'));
            const savedA = codecTag(AUDIO_CODECS, getSavedCodec('audio'));
            defaultStatus.textContent = `Default: ${savedV} · ${savedA}`;

            const saveBtn = document.createElement('button');
            saveBtn.type = 'button';
            const isDef = isCurrentSelectionDefault();
            saveBtn.style.cssText = 'background:transparent;border:1px solid ' + (isDef ? '#444' : '#00a4dc') + ';'
                + 'color:' + (isDef ? '#777' : '#00a4dc') + ';padding:3px 10px;border-radius:12px;font-size:12px;cursor:' + (isDef ? 'default' : 'pointer') + ';font-family:inherit;';
            saveBtn.textContent = isDef ? `✓ ${t('SavedAsDefault')}` : `★ ${t('SaveAsDefault')}`;
            if (!isDef) {
                saveBtn.addEventListener('click', () => {
                    saveCurrentCodecsAsDefault();
                    render();
                });
            }
            defaultWrap.appendChild(defaultStatus);
            defaultWrap.appendChild(saveBtn);
            section.appendChild(defaultWrap);
        };

        render();
        section._rerender = render;
        return section;
    }

    // --- Quality overlay ---

    function buildBatchModeRow(selectedMode, isAndroid, onSelect) {
        const wrap = document.createElement('div');
        wrap.style.cssText = 'padding:8px 20px 6px;border-bottom:1px solid #2a2a2a;';

        const title = document.createElement('div');
        title.style.cssText = 'font-size:13px;font-weight:600;color:#fff;opacity:0.7;margin-bottom:6px;';
        title.textContent = t('BatchDownloadMode');
        wrap.appendChild(title);

        const chips = document.createElement('div');
        chips.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px;';

        const makeChip = (id, label, value, disabled) => {
            const selected = selectedMode === value;
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.setAttribute('data-id', id);
            chip.textContent = label;
            chip.style.cssText = 'padding:6px 14px;border-radius:16px;font-size:13px;font-family:inherit;color:#fff;'
                + `border:1px solid ${selected ? '#00a4dc' : '#444'};`
                + `background:${selected ? 'rgba(0,164,220,0.2)' : 'transparent'};`
                + (disabled ? 'opacity:0.4;cursor:not-allowed;' : 'cursor:pointer;');
            if (disabled) {
                chip.disabled = true;
            } else {
                chip.setAttribute('aria-pressed', selected ? 'true' : 'false');
                chip.addEventListener('click', () => onSelect(value));
            }
            chips.appendChild(chip);
        };

        makeChip('qd-batch-mode-zip', t('BatchModeZip'), 'zip', false);
        makeChip('qd-batch-mode-individual', t('BatchModeIndividual'), 'individual', isAndroid);
        wrap.appendChild(chips);

        if (isAndroid) {
            const hint = document.createElement('div');
            hint.style.cssText = 'font-size:12px;color:#d0a24c;margin-top:6px;line-height:1.35;';
            hint.textContent = t('BatchModeAndroidZipHint');
            wrap.appendChild(hint);
        } else if (selectedMode === 'zip') {
            const hint = document.createElement('div');
            hint.style.cssText = 'font-size:12px;color:#aaa;margin-top:6px;line-height:1.35;';
            hint.textContent = t('BatchModeZipHint');
            wrap.appendChild(hint);
        }

        return wrap;
    }

    async function renderBatchQualitySheet(scrim, sheet, header, item) {
        const isAndroid = isAndroidAppWebView();
        let selectedBatchMode = isAndroid ? 'zip' : getSavedBatchMode();

        const loadingEl = document.createElement('div');
        loadingEl.style.cssText = 'padding:16px 20px;color:#aaa;font-size:14px;';
        loadingEl.textContent = t('LoadingEpisodes');
        sheet.appendChild(loadingEl);

        const allEpisodes = await fetchItemEpisodes(item);
        if (!document.getElementById('qd-quality-sheet')) return;

        loadingEl.remove();

        if (allEpisodes.length === 0) {
            const notice = document.createElement('div');
            notice.style.cssText = 'padding:16px 20px;color:#aaa;font-size:14px;';
            notice.textContent = t('NoEpisodesFound');
            sheet.appendChild(notice);
            return;
        }

        const regularEpisodes = allEpisodes.filter(ep => ep.ParentIndexNumber !== 0);
        const specialEpisodes = allEpisodes.filter(ep => ep.ParentIndexNumber === 0);
        const canToggleSpecials = item.Type === 'Series' && specialEpisodes.length > 0 && regularEpisodes.length > 0;
        let includeSpecials = false;
        let selectedAudioLang = null;

        const getActiveEpisodes = () => (canToggleSpecials && !includeSpecials) ? regularEpisodes : allEpisodes;

        const summaryEl = document.createElement('div');
        summaryEl.style.cssText = 'padding:12px 20px 6px;border-bottom:1px solid #2a2a2a;';

        const titleEl = document.createElement('div');
        titleEl.style.cssText = 'font-size:15px;font-weight:600;color:#fff;margin-bottom:2px;';
        titleEl.textContent = item.Type === 'Season' && item.SeriesName
            ? `${item.SeriesName} — ${item.Name}`
            : item.Name;
        summaryEl.appendChild(titleEl);

        const countEl = document.createElement('div');
        countEl.style.cssText = 'font-size:12px;color:#aaa;';
        summaryEl.appendChild(countEl);

        let specialsChip = null;
        const updateSummary = () => {
            const active = getActiveEpisodes();
            const seasonSet = new Set(active.map(ep => ep.ParentIndexNumber).filter(n => n != null));
            if (active.length === 1) {
                countEl.textContent = t('BatchSummarySingle');
            } else if (item.Type === 'Series' && seasonSet.size > 1) {
                countEl.textContent = t('BatchSummarySeries')
                    .replace('{seasons}', seasonSet.size)
                    .replace('{count}', active.length);
            } else {
                countEl.textContent = t('BatchSummarySeason').replace('{count}', active.length);
            }
            if (specialsChip) {
                specialsChip.style.border = `1px solid ${includeSpecials ? '#00a4dc' : '#444'}`;
                specialsChip.style.background = includeSpecials ? 'rgba(0,164,220,0.2)' : 'transparent';
                specialsChip.setAttribute('aria-pressed', includeSpecials ? 'true' : 'false');
            }
        };

        let codecSection = null;
        const tierList = document.createElement('div');

        const startBatchDownload = (mode, fixedBitrate) => {
            const episodes = getActiveEpisodes().slice();
            const videoCodec = selectedVideoCodec;
            const audioCodec = selectedAudioCodec;
            const audioLang = selectedAudioLang;
            const batchMode = selectedBatchMode;

            const executeDownload = () => {
                scrim.remove();
                if (batchMode === 'zip') {
                    onBatchZipClick(episodes, mode, fixedBitrate, videoCodec, audioCodec, audioLang, item);
                } else {
                    onBatchTranscodeClick(episodes, mode, fixedBitrate, videoCodec, audioCodec, audioLang, item);
                }
            };

            if (isCurrentSelectionDefault()) {
                executeDownload();
            } else {
                showSaveDefaultPrompt(videoCodec, audioCodec, () => {
                    saveCurrentCodecsAsDefault();
                    executeDownload();
                }, () => {
                    executeDownload();
                });
            }
        };

        const renderTiers = () => {
            tierList.textContent = '';
            const factor = videoCodecFactor(selectedVideoCodec);
            const activeEpisodes = getActiveEpisodes();
            const episodeItems = activeEpisodes.map(ep => ({ ep, metrics: getSourceMetrics(ep) }));
            const metricsList = episodeItems.map(x => x.metrics);

            let maxRawBitrate = 0;
            let highestRes = null;
            for (const m of metricsList) {
                if (m.rawSourceBitrate > maxRawBitrate) maxRawBitrate = m.rawSourceBitrate;
                if (m.sourceRes && (!highestRes || m.sourceRes.maxWidth > highestRes.maxWidth)) {
                    highestRes = m.sourceRes;
                }
            }

            let hasOptions = false;
            let ceilingBitrate = Infinity;

            if (maxRawBitrate > 0) {
                const resLabel = formatBatchResolutionLabel(metricsList);
                const keepResTitle = t('KeepSourceResolution').replace('{resolution}', resLabel);

                let totalMatchedBytes = 0;
                let totalOriginalBytes = 0;
                let sumMatchedBitrate = 0;
                let sumOriginalBitrate = 0;
                let countWithBitrate = 0;
                let maxMatchedBitrate = 0;

                for (const { ep, metrics } of episodeItems) {
                    const matchedBr = resolveEpisodeBitrate(metrics, 'matched', 0, factor);
                    const originalBr = resolveEpisodeBitrate(metrics, 'original', 0, factor);
                    totalMatchedBytes += estimateEpisodeBytes(ep, matchedBr);
                    totalOriginalBytes += estimateEpisodeBytes(ep, originalBr);
                    if (metrics.rawSourceBitrate > 0) {
                        const rawMatched = computeMatchedBitrate(metrics, factor) || metrics.rawSourceBitrate;
                        sumMatchedBitrate += rawMatched;
                        sumOriginalBitrate += metrics.rawSourceBitrate;
                        if (rawMatched > maxMatchedBitrate) maxMatchedBitrate = rawMatched;
                        countWithBitrate++;
                    }
                }

                const avgMatchedBitrate = countWithBitrate > 0 ? sumMatchedBitrate / countWithBitrate : 0;
                const avgOriginalBitrate = countWithBitrate > 0 ? sumOriginalBitrate / countWithBitrate : 0;
                ceilingBitrate = Math.min(maxRawBitrate, maxMatchedBitrate || maxRawBitrate);

                const matchedSize = formatBytes(totalMatchedBytes);
                const originalSize = formatBytes(totalOriginalBytes);
                const matchedSizeSuffix = matchedSize ? ` (${matchedSize})` : '';
                const originalSizeSuffix = originalSize ? ` (${originalSize})` : '';

                if (countWithBitrate > 0 && avgMatchedBitrate < avgOriginalBitrate * 0.92) {
                    const matchedBtn = makeMenuItem(
                        'high_quality',
                        `${keepResTitle} · ${t('MatchedQuality')}${matchedSizeSuffix}`,
                        () => startBatchDownload('matched', 0)
                    );
                    tierList.appendChild(matchedBtn);

                    const origBtn = makeMenuItem(
                        'high_quality',
                        `${keepResTitle} · ${t('OriginalBitrate')}${originalSizeSuffix}`,
                        () => startBatchDownload('original', 0)
                    );
                    tierList.appendChild(origBtn);
                } else {
                    const origBtn = makeMenuItem(
                        'high_quality',
                        `${keepResTitle} · ${t('OriginalBitrate')}${originalSizeSuffix}`,
                        () => startBatchDownload('original', 0)
                    );
                    tierList.appendChild(origBtn);
                }

                const divider = document.createElement('div');
                divider.style.cssText = 'height:1px;background:#2a2a2a;margin:4px 20px;';
                tierList.appendChild(divider);
                hasOptions = true;
            }

            for (const tier of QUALITY_TIERS) {
                const bitrate = scaleBitrate(tier.bitrate, factor);
                if (maxRawBitrate > 0 && bitrate >= ceilingBitrate) continue;
                const effectiveRes = (highestRes && tier.maxWidth > highestRes.maxWidth)
                    ? highestRes.label
                    : tier.resolution;

                let totalTierBytes = 0;
                for (const { ep, metrics } of episodeItems) {
                    const epBr = resolveEpisodeBitrate(metrics, 'fixed', bitrate, factor);
                    totalTierBytes += estimateEpisodeBytes(ep, epBr);
                }
                const sizeText = formatBytes(totalTierBytes);
                const sizeSuffix = sizeText ? ` (${sizeText})` : '';

                const btn = makeMenuItem('video_settings', `${effectiveRes} · ${formatBitrate(bitrate)}${sizeSuffix}`, () => {
                    startBatchDownload('fixed', bitrate);
                });
                tierList.appendChild(btn);
                hasOptions = true;
            }

            if (!hasOptions) {
                const empty = document.createElement('div');
                empty.style.cssText = 'padding:16px 20px;color:#aaa;font-size:14px;';
                empty.textContent = t('NoTranscodeOptions');
                tierList.appendChild(empty);
            }
        };

        if (canToggleSpecials) {
            specialsChip = document.createElement('button');
            specialsChip.type = 'button';
            specialsChip.setAttribute('data-id', 'qd-include-specials');
            specialsChip.textContent = t('IncludeSpecials').replace('{count}', specialEpisodes.length);
            specialsChip.style.cssText = 'margin-top:8px;padding:5px 12px;border-radius:16px;font-size:12px;font-family:inherit;color:#fff;cursor:pointer;';
            specialsChip.addEventListener('click', () => {
                includeSpecials = !includeSpecials;
                updateSummary();
                const availableLangs = collectAudioLanguages(getActiveEpisodes());
                if (selectedAudioLang && !availableLangs.some(l => l.code === selectedAudioLang)) {
                    selectedAudioLang = null;
                }
                if (codecSection && typeof codecSection._rerender === 'function') {
                    codecSection._rerender();
                }
                renderTiers();
            });
            summaryEl.appendChild(specialsChip);
        }

        updateSummary();
        sheet.insertBefore(summaryEl, header);

        if (codecCapabilitiesResolved) {
            codecSection = buildCodecSection(
                renderTiers,
                null,
                null,
                null,
                {
                    getLanguages: () => collectAudioLanguages(getActiveEpisodes()),
                    getSelected: () => selectedAudioLang,
                    onSelect: (lang) => { selectedAudioLang = lang; },
                }
            );
            sheet.insertBefore(codecSection, header);
        }

        const modeRowHolder = document.createElement('div');
        const renderModeRow = () => {
            modeRowHolder.textContent = '';
            modeRowHolder.appendChild(buildBatchModeRow(selectedBatchMode, isAndroid, (nextMode) => {
                selectedBatchMode = nextMode;
                if (!isAndroid) saveBatchMode(nextMode);
                renderModeRow();
            }));
        };
        renderModeRow();
        sheet.insertBefore(modeRowHolder, header);

        renderTiers();
        sheet.appendChild(tierList);
    }

    async function showQualitySheet(itemId) {
        if (document.getElementById('qd-quality-sheet')) return;

        // Ensure strings are loaded before rendering UI
        if (stringsPromise) await stringsPromise;

        // Reset to user's saved defaults when opening a sheet
        selectedVideoCodec = resolveCodecPreference('video', STORAGE_VIDEO_CODEC, DEFAULT_VIDEO_CODEC);
        selectedAudioCodec = resolveCodecPreference('audio', STORAGE_AUDIO_CODEC, DEFAULT_AUDIO_CODEC);

        const metadataPromise = itemMetadata(itemId);

        // Runs alongside the metadata fetch; memoised for the rest of the page session.
        const capabilitiesPromise = fetchCodecCapabilities();

        const scrim = document.createElement('div');
        scrim.id = 'qd-quality-sheet';
        scrim.style.cssText = 'position:fixed;inset:0;z-index:10000;display:flex;align-items:flex-end;justify-content:center;background:rgba(0,0,0,0.5);';
        scrim.addEventListener('click', (e) => { if (e.target === scrim) scrim.remove(); });

        const sheet = document.createElement('div');
        sheet.style.cssText = 'background:#1a1a1a;border-radius:12px 12px 0 0;width:100%;max-width:600px;max-height:80vh;overflow-y:auto;padding:8px 0 24px;';

        const header = document.createElement('div');
        header.style.cssText = 'padding:16px 20px 8px;font-size:15px;font-weight:600;color:#fff;opacity:0.7;';
        header.textContent = t('ChooseQuality');
        sheet.appendChild(header);

        const loadingEl = document.createElement('div');
        loadingEl.style.cssText = 'padding:16px 20px;color:#aaa;font-size:14px;';
        loadingEl.textContent = t('LoadingMediaInfo');
        sheet.appendChild(loadingEl);

        scrim.appendChild(sheet);
        document.body.appendChild(scrim);

        const item = await metadataPromise;
        await capabilitiesPromise;
        if (!document.getElementById('qd-quality-sheet')) return;

        loadingEl.remove();

        if (isBatchContainer(item)) {
            await renderBatchQualitySheet(scrim, sheet, header, item);
            return;
        }

        // A sheet can be opened for an item with nothing to transcode (a collection, a song);
        // saying so beats firing a request the server can only fail. A metadata fetch that
        // failed outright is reported as "no options" instead of a wrong claim about the type.
        if (!isTranscodable(item)) {
            const notice = document.createElement('div');
            notice.style.cssText = 'padding:16px 20px;color:#aaa;font-size:14px;';
            notice.textContent = item ? t('ItemNotTranscodable') : t('NoTranscodeOptions');
            sheet.appendChild(notice);
            return;
        }

        const metrics = getSourceMetrics(item);
        const { mediaStreams, sourceRes, rawSourceBitrate } = metrics;
        const audioStreams = mediaStreams.filter(s => s.Type === 'Audio');
        const defaultAudioStream = audioStreams.find(s => s.IsDefault) || audioStreams[0];
        let selectedAudioStreamIndex = defaultAudioStream ? defaultAudioStream.Index : null;

        const tierList = document.createElement('div');

        const startDownload = (bitrate) => {
            const videoCodec = selectedVideoCodec;
            const audioCodec = selectedAudioCodec;
            const audioStreamIndex = selectedAudioStreamIndex;

            const executeDownload = () => {
                scrim.remove();
                onTranscodeMenuClick(bitrate, item.Id || itemId, item, videoCodec, audioCodec, audioStreamIndex);
            };

            if (isCurrentSelectionDefault()) {
                executeDownload();
            } else {
                showSaveDefaultPrompt(videoCodec, audioCodec, () => {
                    saveCurrentCodecsAsDefault();
                    executeDownload();
                }, () => {
                    executeDownload();
                });
            }
        };

        const renderTiers = () => {
            tierList.textContent = '';
            const factor = videoCodecFactor(selectedVideoCodec);
            let hasOptions = false;
            let ceilingBitrate = Infinity;

            if (rawSourceBitrate > 0) {
                const resLabel = sourceRes ? sourceRes.label : 'Original';
                const keepResTitle = t('KeepSourceResolution').replace('{resolution}', resLabel);
                const matchedBitrate = computeMatchedBitrate(metrics, factor);

                ceilingBitrate = Math.min(rawSourceBitrate, matchedBitrate);

                if (matchedBitrate < rawSourceBitrate * 0.92) {
                    const matchedBtn = makeMenuItem(
                        'high_quality',
                        `${keepResTitle} · ${formatBitrate(matchedBitrate)} (${t('MatchedQuality')})`,
                        () => startDownload(matchedBitrate)
                    );
                    tierList.appendChild(matchedBtn);

                    const origBtn = makeMenuItem(
                        'high_quality',
                        `${keepResTitle} · ${formatBitrate(rawSourceBitrate)} (${t('OriginalBitrate')})`,
                        () => startDownload(rawSourceBitrate)
                    );
                    tierList.appendChild(origBtn);
                } else {
                    const origBtn = makeMenuItem(
                        'high_quality',
                        `${keepResTitle} · ${formatBitrate(rawSourceBitrate)}`,
                        () => startDownload(rawSourceBitrate)
                    );
                    tierList.appendChild(origBtn);
                }

                const divider = document.createElement('div');
                divider.style.cssText = 'height:1px;background:#2a2a2a;margin:4px 20px;';
                tierList.appendChild(divider);
                hasOptions = true;
            }

            for (const tier of QUALITY_TIERS) {
                const bitrate = scaleBitrate(tier.bitrate, factor);
                if (rawSourceBitrate > 0 && bitrate >= ceilingBitrate) continue;
                const effectiveRes = (sourceRes && tier.maxWidth > sourceRes.maxWidth)
                    ? sourceRes.label
                    : tier.resolution;
                const btn = makeMenuItem('video_settings', `${effectiveRes} · ${formatBitrate(bitrate)}`, () => {
                    startDownload(bitrate);
                });
                tierList.appendChild(btn);
                hasOptions = true;
            }

            if (!hasOptions) {
                const empty = document.createElement('div');
                empty.style.cssText = 'padding:16px 20px;color:#aaa;font-size:14px;';
                empty.textContent = t('NoTranscodeOptions');
                tierList.appendChild(empty);
            }
        };

        // Offered when codec capabilities resolved (either probed from server or fallback profile)
        if (codecCapabilitiesResolved) {
            sheet.insertBefore(buildCodecSection(
                renderTiers,
                audioStreams,
                () => selectedAudioStreamIndex,
                (idx) => { selectedAudioStreamIndex = idx; }
            ), header);
        }

        // Said before the choice, not after: picking a tier in the app leaves for the browser
        // immediately, and a transcode that surprises the user has already cost server time.
        if (isAndroidAppWebView()) {
            const handoffHint = document.createElement('div');
            handoffHint.style.cssText = 'padding:0 20px 8px;font-size:12px;color:#d0a24c;';
            handoffHint.textContent = t('BrowserHandoffHint');
            sheet.appendChild(handoffHint);
        }

        renderTiers();
        sheet.appendChild(tierList);
    }

    // --- Download actions ---

    function onTranscodeMenuClick(bitrate, itemId, item, videoCodec, audioCodec, audioStreamIndex) {
        if (!item) return;
        getApiClient(0, 5, (client) => {
            const token = client.accessToken();
            const baseUrl = client.serverAddress() || window.location.origin;
            const authHeaders = getAuthHeaders(client);
            addToQueue(baseUrl, itemId, token, authHeaders, bitrate, item, videoCodec, audioCodec, audioStreamIndex);
        });
    }

    function onBatchTranscodeClick(episodes, mode, fixedBitrate, videoCodec, audioCodec, audioLang, parentItem) {
        if (!episodes || episodes.length === 0) return;
        const fallbackSeriesName = parentItem && (parentItem.Type === 'Series' ? parentItem.Name : parentItem.SeriesName) || '';
        const factor = videoCodecFactor(videoCodec);
        getApiClient(0, 5, (client) => {
            const token = client.accessToken();
            const baseUrl = client.serverAddress() || window.location.origin;
            const authHeaders = getAuthHeaders(client);
            const entries = episodes.map((ep) => {
                const metrics = getSourceMetrics(ep);
                const bitrate = resolveEpisodeBitrate(metrics, mode, fixedBitrate, factor);
                const audioStreamIndex = resolveEpisodeAudioStreamIndex(ep, audioLang);
                return buildQueueEntry(baseUrl, ep.Id, token, authHeaders, bitrate, ep, videoCodec, audioCodec, audioStreamIndex, fallbackSeriesName);
            });
            enqueueMany(entries);
        });
    }

    function formatEpisodeFilename(item, suffix, fallbackSeriesName) {
        const pad = (n) => String(n).padStart(2, '0');
        if (item.Type === 'Movie') {
            return item.ProductionYear
                ? `${item.Name} (${item.ProductionYear})${suffix}.mp4`
                : `${item.Name}${suffix}.mp4`;
        }
        if (item.Type === 'Episode') {
            const series = item.SeriesName || fallbackSeriesName || '';
            const hasSeason = item.ParentIndexNumber != null;
            const hasEp = item.IndexNumber != null;
            const code = hasSeason && hasEp
                ? `S${pad(item.ParentIndexNumber)}E${pad(item.IndexNumber)}`
                : hasEp
                    ? `E${pad(item.IndexNumber)}`
                    : '';
            const prefix = [series, code].filter(Boolean).join(' ');
            const title = item.Name || '';
            const base = [prefix, title].filter(Boolean).join(' - ') || 'episode';
            return `${base}${suffix}.mp4`;
        }
        return `download${suffix}.mp4`;
    }

    function buildZipEntryPath(episode, filename, isMultiSeason) {
        if (!isMultiSeason) return filename;
        const pad = (n) => String(n).padStart(2, '0');
        if (episode && episode.ParentIndexNumber === 0) return `Specials/${filename}`;
        if (episode && episode.ParentIndexNumber != null) {
            return `Season ${pad(episode.ParentIndexNumber)}/${filename}`;
        }
        return filename;
    }

    function buildBatchZipFileName(parentItem, mode, fixedBitrate, videoCodec, audioCodec, audioLang) {
        const videoTag = codecTag(VIDEO_CODECS, videoCodec);
        const audioTag = codecTag(AUDIO_CODECS, audioCodec);
        const langTag = audioLang ? ` ${String(audioLang).toUpperCase()}` : '';
        const qualityTag = mode === 'fixed'
            ? formatBitrate(fixedBitrate).replace(' ', '')
            : (mode === 'matched' ? 'Source' : 'Original');
        const baseName = parentItem && parentItem.Type === 'Season' && parentItem.SeriesName
            ? `${parentItem.SeriesName} - ${parentItem.Name}`
            : ((parentItem && parentItem.Name) || 'Show');
        return `${baseName} [${videoTag} ${qualityTag} ${audioTag}${langTag}].zip`;
    }

    function readBatchJobDto(raw) {
        if (!raw) return null;
        return {
            jobId: readField(raw, 'JobId') || '',
            title: readField(raw, 'Title') || '',
            zipFileName: readField(raw, 'ZipFileName') || 'transcode-batch.zip',
            codecLabel: readField(raw, 'CodecLabel') || '',
            status: String(readField(raw, 'Status') || 'queued').toLowerCase(),
            totalEpisodes: readField(raw, 'TotalEpisodes') || 0,
            completedEpisodes: readField(raw, 'CompletedEpisodes') || 0,
            failedEpisodes: readField(raw, 'FailedEpisodes') || 0,
            currentEpisodeIndex: readField(raw, 'CurrentEpisodeIndex') || 0,
            currentEpisodeName: readField(raw, 'CurrentEpisodeName') || '',
            currentEpisodeBytes: readField(raw, 'CurrentEpisodeBytes') || 0,
            currentEpisodeEstimatedBytes: readField(raw, 'CurrentEpisodeEstimatedBytes') || 0,
            totalBytesWritten: readField(raw, 'TotalBytesWritten') || 0,
            totalEstimatedBytes: readField(raw, 'TotalEstimatedBytes') || 0,
            zipSizeBytes: readField(raw, 'ZipSizeBytes') || 0,
            downloadToken: readField(raw, 'DownloadToken') || null,
            errorMessage: readField(raw, 'ErrorMessage') || null,
            createdAtUtc: readField(raw, 'CreatedAtUtc') || '',
            completedAtUtc: readField(raw, 'CompletedAtUtc') || null,
        };
    }

    function upsertServerBatchJob(job) {
        if (!job || !job.jobId) return;
        const idx = serverBatchJobs.findIndex(j => j.jobId === job.jobId);
        if (idx >= 0) serverBatchJobs[idx] = job;
        else serverBatchJobs.unshift(job);
        serverBatchJobs.sort((a, b) => String(b.createdAtUtc).localeCompare(String(a.createdAtUtc)));
    }

    function saveBatchZip(job) {
        if (!job || !job.jobId || !job.downloadToken) return;
        getApiClient(0, 5, (client) => {
            const baseUrl = client.serverAddress() || window.location.origin;
            const url = `${baseUrl}/TranscodeDownloader/BatchJobs/${encodeURIComponent(job.jobId)}/Download?token=${encodeURIComponent(job.downloadToken)}`;
            if (isAndroidAppWebView()) {
                try {
                    window.NativeShell.openUrl(url);
                    showTransientNotice(t('BrowserHandoffStarted'));
                } catch (err) {
                    console.error('[TranscodeDownloader] batch ZIP browser handoff failed:', err);
                    showTransientNotice(t('BrowserHandoffFailed'));
                }
            } else {
                triggerUrlDownload(url, job.zipFileName);
            }
        });
    }

    function hasActiveServerBatchJobs() {
        return serverBatchJobs.some(j => j.status === 'queued' || j.status === 'running');
    }

    function startServerBatchPolling() {
        if (serverBatchPollTimer) return;
        serverBatchPollTimer = setInterval(() => {
            if (!hasActiveServerBatchJobs()) {
                clearInterval(serverBatchPollTimer);
                serverBatchPollTimer = null;
                return;
            }
            fetchServerBatchJobs(false);
        }, 2000);
    }

    function fetchServerBatchJobs(isInitialLoad) {
        return new Promise((resolve) => {
            getApiClient(0, 10, async (client) => {
                try {
                    const baseUrl = client.serverAddress() || window.location.origin;
                    const token = client.accessToken();
                    const res = await fetch(
                        `${baseUrl}/TranscodeDownloader/BatchJobs?api_key=${encodeURIComponent(token)}`,
                        { headers: getAuthHeaders(client) }
                    );
                    if (!res.ok) {
                        resolve();
                        return;
                    }
                    const payload = await res.json();
                    const list = Array.isArray(payload) ? payload.map(readBatchJobDto).filter(Boolean) : [];
                    serverBatchJobs = list.sort((a, b) => String(b.createdAtUtc).localeCompare(String(a.createdAtUtc)));

                    const isAndroid = isAndroidAppWebView();
                    serverBatchJobs.forEach((job) => {
                        if (job.status === 'completed' && job.downloadToken) {
                            if (isInitialLoad) {
                                // Don't auto-re-download old completed ZIPs on page reload.
                                autoDownloadedBatchJobs.add(job.jobId);
                            } else if (!autoDownloadedBatchJobs.has(job.jobId)) {
                                autoDownloadedBatchJobs.add(job.jobId);
                                if (!isAndroid) {
                                    const url = `${baseUrl}/TranscodeDownloader/BatchJobs/${encodeURIComponent(job.jobId)}/Download?token=${encodeURIComponent(job.downloadToken)}`;
                                    triggerUrlDownload(url, job.zipFileName);
                                }
                            }
                        }
                    });

                    renderQueue();
                    if (hasActiveServerBatchJobs()) {
                        startServerBatchPolling();
                    } else if (serverBatchPollTimer) {
                        clearInterval(serverBatchPollTimer);
                        serverBatchPollTimer = null;
                    }
                } catch (err) {
                    console.warn('[TranscodeDownloader] Could not fetch batch ZIP jobs:', err);
                }
                resolve();
            }, () => resolve());
        });
    }

    function deleteServerBatchJob(jobId) {
        serverBatchJobs = serverBatchJobs.filter(j => j.jobId !== jobId);
        renderQueue();
        getApiClient(0, 5, (client) => {
            const baseUrl = client.serverAddress() || window.location.origin;
            const token = client.accessToken();
            fetch(
                `${baseUrl}/TranscodeDownloader/BatchJobs/${encodeURIComponent(jobId)}?api_key=${encodeURIComponent(token)}`,
                { method: 'DELETE', headers: getAuthHeaders(client) }
            ).catch((err) => {
                console.warn('[TranscodeDownloader] Failed to delete batch ZIP job:', err);
            });
        });
    }

    function onBatchZipClick(episodes, mode, fixedBitrate, videoCodec, audioCodec, audioLang, parentItem) {
        if (!episodes || episodes.length === 0) return;
        const fallbackSeriesName = parentItem && (parentItem.Type === 'Series' ? parentItem.Name : parentItem.SeriesName) || '';
        const factor = videoCodecFactor(videoCodec);
        const videoTag = codecTag(VIDEO_CODECS, videoCodec);
        const audioTag = codecTag(AUDIO_CODECS, audioCodec);
        const langTag = audioLang ? ` ${String(audioLang).toUpperCase()}` : '';
        const qualityTag = mode === 'fixed'
            ? formatBitrate(fixedBitrate)
            : (mode === 'matched' ? t('MatchedQuality') : t('OriginalBitrate'));
        const seasonSet = new Set(episodes.map(ep => ep.ParentIndexNumber).filter(n => n != null));
        const isMultiSeason = parentItem && parentItem.Type === 'Series' && seasonSet.size > 1;
        const title = parentItem && parentItem.Type === 'Season' && parentItem.SeriesName
            ? `${parentItem.SeriesName} — ${parentItem.Name}`
            : ((parentItem && parentItem.Name) || 'Show');
        const zipFileName = buildBatchZipFileName(parentItem, mode, fixedBitrate, videoCodec, audioCodec, audioLang);

        const items = episodes.map((ep) => {
            const source = ep.MediaSources && ep.MediaSources[0];
            const mediaSourceId = source && source.Id ? source.Id : ep.Id;
            const metrics = getSourceMetrics(ep);
            const bitrate = resolveEpisodeBitrate(metrics, mode, fixedBitrate, factor);
            const audioStreamIndex = resolveEpisodeAudioStreamIndex(ep, audioLang);
            let trackTag = '';
            if (audioStreamIndex != null && source && Array.isArray(source.MediaStreams)) {
                const stream = source.MediaStreams.find(s => s.Index === audioStreamIndex && s.Type === 'Audio');
                if (stream && (stream.Language || stream.Title)) {
                    trackTag = ` ${stream.Language ? stream.Language.toUpperCase() : stream.Title}`;
                }
            }
            const suffix = ` [${videoTag} ${formatBitrate(bitrate).replace(' ', '')} ${audioTag}${trackTag}]`;
            const filename = formatEpisodeFilename(ep, suffix, fallbackSeriesName);
            const entryPath = buildZipEntryPath(ep, filename, isMultiSeason);
            const estimatedBytes = Math.round(estimateEpisodeBytes(ep, bitrate));
            return {
                ItemId: ep.Id,
                MediaSourceId: mediaSourceId,
                VideoBitrate: bitrate,
                VideoCodec: videoCodec,
                AudioCodec: audioCodec,
                AudioStreamIndex: audioStreamIndex,
                EntryPath: entryPath,
                DisplayName: ep.Name || filename,
                EstimatedBytes: estimatedBytes,
            };
        });

        showTransientNotice(t('BatchZipStarting'));

        getApiClient(0, 5, async (client) => {
            try {
                const baseUrl = client.serverAddress() || window.location.origin;
                const token = client.accessToken();
                const headers = Object.assign({ 'Content-Type': 'application/json' }, getAuthHeaders(client));
                const res = await fetch(
                    `${baseUrl}/TranscodeDownloader/BatchJobs?api_key=${encodeURIComponent(token)}`,
                    {
                        method: 'POST',
                        headers,
                        body: JSON.stringify({
                            Title: title,
                            ZipFileName: zipFileName,
                            CodecLabel: `${videoTag} · ${qualityTag} · ${audioTag}${langTag}`,
                            Items: items,
                        }),
                    }
                );
                if (!res.ok) {
                    showTransientNotice(t('BatchZipStartFailed').replace('{status}', `HTTP ${res.status}`));
                    return;
                }
                const job = readBatchJobDto(await res.json());
                if (job) {
                    upsertServerBatchJob(job);
                    renderQueue();
                    startServerBatchPolling();
                }
            } catch (err) {
                console.error('[TranscodeDownloader] Failed to start batch ZIP job:', err);
                showTransientNotice(t('BatchZipStartFailed').replace('{status}', err && err.message ? err.message : 'network error'));
            }
        });
    }

    function buildQueueEntry(baseUrl, itemId, token, authHeaders, selectedBitrate, item, videoCodec, audioCodec, audioStreamIndex, fallbackSeriesName) {
        const source = item.MediaSources && item.MediaSources[0];
        const mediaSourceId = source && source.Id
            ? source.Id
            : itemId;
        // Identifies the server-side transcoding job so it can be killed (and its temp file
        // deleted) once the download ends. Both are per-download and synthetic: the pair also
        // seeds the transcode's output filename, so a fresh id keeps a new download from picking
        // up a stale file, and a device id of our own keeps this out of the real playback
        // session's transcoding info in the dashboard.
        const playSessionId = randomId();
        const deviceId = `transcode-downloader-${playSessionId}`;
        const audioStreamParam = audioStreamIndex != null ? `&AudioStreamIndex=${audioStreamIndex}` : '';
        // A single codec is sent deliberately: a comma-separated list lets the server silently
        // downgrade while the UI still claims the codec the user picked.
        const url = `${baseUrl}/Videos/${itemId}/stream.mp4?MediaSourceId=${mediaSourceId}&VideoBitrate=${selectedBitrate}&VideoCodec=${videoCodec}&AudioCodec=${audioCodec}&MaxAudioChannels=2&allowVideoStreamCopy=false&allowAudioStreamCopy=false&Static=false&PlaySessionId=${playSessionId}&DeviceId=${encodeURIComponent(deviceId)}${audioStreamParam}&api_key=${token}`;
        const stopUrl = buildStopUrl(baseUrl, deviceId, playSessionId, token);

        const videoTag = codecTag(VIDEO_CODECS, videoCodec);
        const audioTag = codecTag(AUDIO_CODECS, audioCodec);

        let trackTag = '';
        if (audioStreamIndex != null && source && Array.isArray(source.MediaStreams)) {
            const stream = source.MediaStreams.find(s => s.Index === audioStreamIndex && s.Type === 'Audio');
            if (stream && (stream.Language || stream.Title)) {
                trackTag = ` ${stream.Language ? stream.Language.toUpperCase() : stream.Title}`;
            }
        }

        const suffix = ` [${videoTag} ${formatBitrate(selectedBitrate).replace(' ', '')} ${audioTag}${trackTag}]`;
        const filename = formatEpisodeFilename(item, suffix, fallbackSeriesName);

        const durationSeconds = (item.RunTimeTicks || 0) / 10_000_000;
        const estimatedBytes = durationSeconds > 0 ? (selectedBitrate * durationSeconds) / 8 : 0;

        return {
            id: `${itemId}-${playSessionId}`,
            filename,
            estimatedBytes,
            url,
            stopUrl,
            authHeaders,
            deviceId,
            playSessionId,
            videoCodec,
            audioCodec,
            audioStreamIndex,
            codecLabel: `${videoTag} · ${formatBitrate(selectedBitrate)} · ${audioTag}${trackTag}`,
            receivedBytes: 0,
            abortController: null,
            status: 'waiting',
        };
    }

    function addToQueue(baseUrl, itemId, token, authHeaders, selectedBitrate, item, videoCodec, audioCodec, audioStreamIndex) {
        const entry = buildQueueEntry(baseUrl, itemId, token, authHeaders, selectedBitrate, item, videoCodec, audioCodec, audioStreamIndex);
        // Nothing below this point applies inside the Android app: there is no queue entry, no
        // progress and no filename of ours once the browser owns the transfer.
        if (isAndroidAppWebView()) {
            handOffToBrowser(entry.url, baseUrl, entry.deviceId, entry.playSessionId);
            return;
        }
        enqueue(entry);
    }

    // Capture phase, so the trigger is recorded before Jellyfin's own handler opens the sheet.
    document.addEventListener('click', recordContextMenuTarget, true);
    document.addEventListener('contextmenu', recordContextMenuTarget, true);

    const ITEM_MENU_COMMAND_IDS = new Set([
        'edit', 'delete', 'refresh', 'addtoplaylist', 'addtocollection',
        'share', 'identify', 'editimages', 'editsubtitles', 'open',
        'resume', 'queue', 'queuenext', 'copy-stream',
    ]);

    function isItemContextMenu(scroller) {
        if (!scroller || typeof scroller.querySelectorAll !== 'function') return false;
        const items = scroller.querySelectorAll('.actionSheetMenuItem[data-id]');
        for (const el of items) {
            if (ITEM_MENU_COMMAND_IDS.has(el.getAttribute('data-id'))) return true;
        }
        return false;
    }

    function collectActionSheetContainers() {
        const scrollers = Array.from(document.querySelectorAll('.actionSheetScroller'));
        if (scrollers.length > 0) return scrollers;
        const containers = new Set();
        document.querySelectorAll('.actionSheetMenuItem').forEach((el) => {
            if (el.parentNode) containers.add(el.parentNode);
        });
        return Array.from(containers);
    }

    function processActionSheets() {
        const locId = extractItemIdFromLocation();
        if (locId !== currentItemId) {
            onRouteChange();
        } else if (currentDetailItem && isBatchContainer(currentDetailItem)) {
            syncDetailPageButton();
        }

        const containers = collectActionSheetContainers();
        for (const scroller of containers) {
            if (scroller.querySelector('[data-id^="qd-"]')) continue;

            const downloadBtn = scroller.querySelector('.actionSheetMenuItem[data-id="download"], .actionSheetMenuItem[data-id="downloadall"]');
            if (downloadBtn) {
                injectMenuItems(downloadBtn);
                continue;
            }

            if (scroller.dataset && scroller.dataset.qdChecked === '1') continue;
            if (!isItemContextMenu(scroller)) continue;

            if (scroller.dataset) scroller.dataset.qdChecked = '1';
            const itemId = takeContextMenuItemId() || extractItemIdFromLocation();
            if (!itemId) continue;

            itemMetadata(itemId).then((item) => {
                if (!scroller.isConnected || scroller.querySelector('[data-id^="qd-"]')) return;
                if (!isBatchContainer(item) && !isTranscodable(item)) return;

                const label = isBatchContainer(item) ? t('DownloadAllTranscode') : t('DownloadTranscode');
                const transcodeBtn = makeMenuItem('video_settings', label, () => {
                    closeActiveSheet();
                    showQualitySheet(itemId);
                });

                const deleteBtn = scroller.querySelector('.actionSheetMenuItem[data-id="delete"]');
                const divider = scroller.querySelector('.actionSheetDivider');
                if (deleteBtn) {
                    deleteBtn.insertAdjacentElement('beforebegin', transcodeBtn);
                } else if (divider) {
                    divider.insertAdjacentElement('beforebegin', transcodeBtn);
                } else {
                    scroller.appendChild(transcodeBtn);
                }
            }).catch(() => {});
        }
    }

    const _menuObserver = new MutationObserver(processActionSheets);
    _menuObserver.observe(document.body, { childList: true, subtree: true });

    console.log('[TranscodeDownloader] plugin loaded');
    window.addEventListener('hashchange', onRouteChange);
    window.addEventListener('popstate', onRouteChange);

    onRouteChange();

    injectQueuePanel();
    initStrings();
    flushPendingStops();
    fetchServerBatchJobs(true);

    // Re-fetch strings whenever Jellyfin changes the UI language (updates document.documentElement.lang).
    new MutationObserver(() => {
        const locale = document.documentElement.lang;
        if (!locale) return;
        fetchStrings(locale).then(result => {
            if (result) {
                loadedStrings = result.strings;
                console.log('[TranscodeDownloader] strings reloaded for locale:', locale);
            }
        }).catch(() => {});
    }).observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
})();
