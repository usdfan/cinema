(function (root) {
    'use strict';

    var AD_COMMENT_MARKERS = [
        'ppvod-ad-injected',
        'ad-injected',
        'ad_injected',
        'ad-insert',
        'guanggao'
    ];

    var AD_PATH_MARKERS = [
        '/adjump/',
        '/adjump',
        '/ad_ts/',
        '/ads/',
        '/ad/',
        '/advert/',
        '/guanggao/',
        'adjump',
        'guanggao'
    ];

    function isHttpUrl(raw) {
        var s = String(raw || '').trim();
        return s.indexOf('https://') === 0 || s.indexOf('http://') === 0;
    }

    function resolveUrl(baseUrl, target) {
        var t = String(target || '').trim();
        if (!t) return '';
        if (isHttpUrl(t)) return t;
        try {
            return new URL(t, baseUrl).href;
        } catch (_e) {
            return t;
        }
    }

    function rewriteUriAttr(line, baseUrl) {
        return line.replace(/URI="([^"]+)"/, function (_m, rawUri) {
            return 'URI="' + resolveUrl(baseUrl, rawUri) + '"';
        });
    }

    function extractDirAndName(resolvedUrl) {
        var clean = String(resolvedUrl || '').split('?')[0].split('#')[0];
        var idx = clean.lastIndexOf('/');
        if (idx === -1) return { dir: '', name: clean };
        return {
            dir: clean.slice(0, idx + 1),
            name: clean.slice(idx + 1)
        };
    }

    function parseExtinfDuration(line) {
        var rest = String(line || '').replace(/^#EXTINF:/, '').split(',')[0].trim();
        var num = parseFloat(rest);
        return isFinite(num) && num > 0 ? num : 0;
    }

    function looksLikeAdComment(line) {
        var lower = String(line || '').toLowerCase();
        for (var i = 0; i < AD_COMMENT_MARKERS.length; i++) {
            if (lower.indexOf(AD_COMMENT_MARKERS[i]) !== -1) return true;
        }
        return false;
    }

    function looksLikeAdPath(uri) {
        var lower = String(uri || '').toLowerCase();
        for (var i = 0; i < AD_PATH_MARKERS.length; i++) {
            if (lower.indexOf(AD_PATH_MARKERS[i]) !== -1) return true;
        }
        return false;
    }

    function filenamePrefixSignature(name) {
        var dot = name.lastIndexOf('.');
        var stem = dot > 0 ? name.slice(0, dot) : name;
        var trimmed = stem.replace(/\d+$/, '');
        if (trimmed.length >= 4) return trimmed.slice(0, 12);
        if (stem.length >= 4 && /^\d+$/.test(stem)) return '__NUMERIC__';
        return '';
    }

    function rebuildPlaylist(headerLines, blocks, keep, footerLines, resolveUrls) {
        var out = [];
        for (var h = 0; h < headerLines.length; h++) out.push(headerLines[h]);

        var emittedAny = false;
        var prevKeptDir = null;

        for (var i = 0; i < blocks.length; i++) {
            if (!keep[i]) continue;
            var b = blocks[i];

            if (emittedAny && prevKeptDir !== null && prevKeptDir !== b.dominantDir) {
                out.push('#EXT-X-DISCONTINUITY');
            }
            for (var bt = 0; bt < b.blockTags.length; bt++) {
                out.push(b.blockTags[bt]);
            }
            for (var s = 0; s < b.segments.length; s++) {
                var seg = b.segments[s];
                for (var pt = 0; pt < seg.prefixTags.length; pt++) {
                    if (!looksLikeAdComment(seg.prefixTags[pt])) {
                        out.push(seg.prefixTags[pt]);
                    }
                }
                out.push(seg.extinfLine);
                out.push(resolveUrls ? seg.resolvedUri : seg.rawUri);
            }
            emittedAny = true;
            prevKeptDir = b.dominantDir;
        }

        if (footerLines.length === 0) {
            out.push('#EXT-X-ENDLIST');
        } else {
            for (var f = 0; f < footerLines.length; f++) out.push(footerLines[f]);
        }
        return out.join('\n');
    }

    /**
     * 多信号 M3U8 广告段切除引擎（与 Rust 后端 `src/adfilter.rs` 完全同构）
     * @param {string} content
     * @param {string} baseUrl
     * @param {'smart'|'gentle'|'off'} mode
     * @param {boolean} resolveUrls
     */
    function cleanM3u8(content, baseUrl, mode, resolveUrls) {
        var effectiveMode = (mode === 'gentle' || mode === 'off') ? mode : 'smart';
        var rawText = String(content || '');

        if (rawText.indexOf('#EXT-X-STREAM-INF:') !== -1) {
            var masterOut = rawText;
            if (resolveUrls) {
                var mLines = rawText.split(/\r?\n/);
                var rewritten = [];
                for (var mi = 0; mi < mLines.length; mi++) {
                    var ml = mLines[mi].trim();
                    if (!ml) continue;
                    if (ml.charAt(0) === '#') {
                        rewritten.push(ml.indexOf('URI="') !== -1 ? rewriteUriAttr(ml, baseUrl) : ml);
                    } else {
                        rewritten.push(resolveUrl(baseUrl, ml));
                    }
                }
                masterOut = rewritten.join('\n');
            }
            return {
                m3u8: masterOut,
                isMaster: true,
                stats: {
                    mode: effectiveMode,
                    removedBlocks: 0,
                    removedSegments: 0,
                    removedSeconds: 0,
                    totalSegmentsBefore: 0,
                    totalSegmentsAfter: 0,
                    fallbackGuard: false
                }
            };
        }

        var lines = rawText.split(/\r?\n/);
        var headerLines = [];
        var blocks = [];
        var footerLines = [];

        var inSegments = false;
        var curComments = [];
        var curBlockTags = [];
        var curSegments = [];
        var pendingSegTags = [];
        var pendingExtinf = null;

        function flushBlock() {
            if (curSegments.length === 0) return;
            var dirDurs = Object.create(null);
            var totalDur = 0;
            var hasAdPath = false;
            var fpParts = [];

            for (var i = 0; i < curSegments.length; i++) {
                var seg = curSegments[i];
                totalDur += seg.duration;
                dirDurs[seg.dirSig] = (dirDurs[seg.dirSig] || 0) + seg.duration;
                if (looksLikeAdPath(seg.rawUri) || looksLikeAdPath(seg.resolvedUri)) {
                    hasAdPath = true;
                }
                fpParts.push(seg.rawUri);
            }

            var dominantDir = '';
            var bestDur = -1;
            var dirs = Object.keys(dirDurs);
            for (var d = 0; d < dirs.length; d++) {
                if (dirDurs[dirs[d]] > bestDur) {
                    bestDur = dirDurs[dirs[d]];
                    dominantDir = dirs[d];
                }
            }

            var hasKeyNone = false;
            for (var t = 0; t < curBlockTags.length; t++) {
                if (curBlockTags[t].indexOf('#EXT-X-KEY:') === 0 && curBlockTags[t].indexOf('METHOD=NONE') !== -1) {
                    hasKeyNone = true;
                    break;
                }
            }

            var hasExplicitAdComment = false;
            for (var c = 0; c < curComments.length; c++) {
                if (looksLikeAdComment(curComments[c])) {
                    hasExplicitAdComment = true;
                    break;
                }
            }

            blocks.push({
                blockTags: curBlockTags,
                segments: curSegments,
                totalDuration: totalDur,
                dominantDir: dominantDir,
                hasKeyNone: hasKeyNone,
                hasExplicitAdComment: hasExplicitAdComment,
                hasAdPathKeyword: hasAdPath,
                fingerprint: fpParts.join('|')
            });

            curComments = [];
            curBlockTags = [];
            curSegments = [];
        }

        for (var li = 0; li < lines.length; li++) {
            var line = lines[li].trim();
            if (!line) continue;

            if (line === '#EXT-X-ENDLIST') {
                flushBlock();
                footerLines.push(line);
                continue;
            }

            if (line === '#EXT-X-DISCONTINUITY') {
                if (inSegments) {
                    flushBlock();
                    while (pendingSegTags.length > 0) {
                        var moved = pendingSegTags.pop();
                        if (moved.charAt(0) === '#' && moved.indexOf('#EXT') !== 0) {
                            curComments.push(moved);
                        } else {
                            curBlockTags.push(moved);
                        }
                    }
                    curComments.reverse();
                    curBlockTags.reverse();
                }
                continue;
            }

            if (line.indexOf('#EXTINF:') === 0) {
                inSegments = true;
                pendingExtinf = line;
                continue;
            }

            if (line.charAt(0) === '#') {
                var processed = (resolveUrls && line.indexOf('URI="') !== -1)
                    ? rewriteUriAttr(line, baseUrl)
                    : line;

                if (!inSegments) {
                    if (line.indexOf('#EXT') !== 0) {
                        curComments.push(processed);
                    } else {
                        headerLines.push(processed);
                    }
                } else if (curSegments.length === 0 && !pendingExtinf) {
                    if (line.indexOf('#EXT') !== 0) {
                        curComments.push(processed);
                    } else {
                        curBlockTags.push(processed);
                    }
                } else {
                    pendingSegTags.push(processed);
                }
                continue;
            }

            if (pendingExtinf) {
                var duration = parseExtinfDuration(pendingExtinf);
                var resolved = resolveUrl(baseUrl, line);
                var parts = extractDirAndName(resolved);
                curSegments.push({
                    prefixTags: pendingSegTags,
                    extinfLine: pendingExtinf,
                    duration: duration,
                    rawUri: line,
                    resolvedUri: resolved,
                    dirSig: parts.dir,
                    filename: parts.name
                });
                pendingSegTags = [];
                pendingExtinf = null;
            }
        }

        flushBlock();

        var totalSegmentsBefore = 0;
        var totalDurationBefore = 0;
        for (var bi = 0; bi < blocks.length; bi++) {
            totalSegmentsBefore += blocks[bi].segments.length;
            totalDurationBefore += blocks[bi].totalDuration;
        }

        var keepAll = blocks.map(function () { return true; });
        if (totalSegmentsBefore === 0 || blocks.length <= 1 || effectiveMode === 'off') {
            return {
                m3u8: rebuildPlaylist(headerLines, blocks, keepAll, footerLines, !!resolveUrls),
                isMaster: false,
                stats: {
                    mode: effectiveMode,
                    removedBlocks: 0,
                    removedSegments: 0,
                    removedSeconds: 0,
                    totalSegmentsBefore: totalSegmentsBefore,
                    totalSegmentsAfter: totalSegmentsBefore,
                    fallbackGuard: false
                }
            };
        }

        var globalDirDur = Object.create(null);
        var globalPrefixDur = Object.create(null);
        var fpCounts = Object.create(null);

        for (var b2 = 0; b2 < blocks.length; b2++) {
            var blk = blocks[b2];
            fpCounts[blk.fingerprint] = (fpCounts[blk.fingerprint] || 0) + 1;
            for (var s2 = 0; s2 < blk.segments.length; s2++) {
                var seg2 = blk.segments[s2];
                globalDirDur[seg2.dirSig] = (globalDirDur[seg2.dirSig] || 0) + seg2.duration;
                var pfx = filenamePrefixSignature(seg2.filename);
                if (pfx) {
                    globalPrefixDur[pfx] = (globalPrefixDur[pfx] || 0) + seg2.duration;
                }
            }
        }

        var dominantDir = '';
        var dominantDirDur = 0;
        var gDirs = Object.keys(globalDirDur);
        for (var gd = 0; gd < gDirs.length; gd++) {
            if (globalDirDur[gDirs[gd]] > dominantDirDur) {
                dominantDirDur = globalDirDur[gDirs[gd]];
                dominantDir = gDirs[gd];
            }
        }
        var dominantDirRatio = totalDurationBefore > 0 ? dominantDirDur / totalDurationBefore : 0;

        var dominantPrefix = '';
        var dominantPrefixDur = 0;
        var gPfxs = Object.keys(globalPrefixDur);
        for (var gp = 0; gp < gPfxs.length; gp++) {
            if (globalPrefixDur[gPfxs[gp]] > dominantPrefixDur) {
                dominantPrefixDur = globalPrefixDur[gPfxs[gp]];
                dominantPrefix = gPfxs[gp];
            }
        }
        var hasStrongPrefix = !!dominantPrefix && totalDurationBefore > 0 && (dominantPrefixDur / totalDurationBefore) >= 0.55;

        var keep = keepAll.slice();
        var removedBlocks = 0;
        var removedSegments = 0;
        var removedSeconds = 0;

        for (var idx = 0; idx < blocks.length; idx++) {
            var b3 = blocks[idx];
            var isRepeated = (fpCounts[b3.fingerprint] || 0) >= 2;
            var isForeignDir = dominantDirRatio >= 0.50 && b3.dominantDir !== dominantDir;
            var isShortAdLen = b3.totalDuration <= 90 && b3.segments.length <= 30;
            var isAd = false;

            if (b3.hasExplicitAdComment && b3.totalDuration <= 120) {
                isAd = true;
            } else if (b3.hasAdPathKeyword && b3.totalDuration <= 120) {
                isAd = true;
            } else if (isRepeated && isForeignDir && b3.totalDuration <= 65 && b3.segments.length <= 24) {
                isAd = true;
            }

            if (!isAd && effectiveMode === 'smart') {
                if (isForeignDir && isShortAdLen) {
                    isAd = true;
                } else if (idx > 0 && idx + 1 < blocks.length && b3.totalDuration <= 35 && b3.segments.length <= 12) {
                    var blockPfx = b3.segments[0] ? filenamePrefixSignature(b3.segments[0].filename) : '';
                    var prefixMismatch = hasStrongPrefix && blockPfx !== dominantPrefix;
                    if (b3.hasKeyNone || prefixMismatch) {
                        isAd = true;
                    }
                }
            }

            if (isAd) {
                keep[idx] = false;
                removedBlocks += 1;
                removedSegments += b3.segments.length;
                removedSeconds += b3.totalDuration;
            }
        }

        var remainingSegments = Math.max(0, totalSegmentsBefore - removedSegments);
        var removedRatio = totalDurationBefore > 0 ? removedSeconds / totalDurationBefore : 0;
        var fallbackGuard = removedBlocks > 0 && (removedRatio > 0.30 || remainingSegments < 3);

        if (fallbackGuard) {
            keep = keepAll;
            removedBlocks = 0;
            removedSegments = 0;
            removedSeconds = 0;
        }

        return {
            m3u8: rebuildPlaylist(headerLines, blocks, keep, footerLines, !!resolveUrls),
            isMaster: false,
            stats: {
                mode: effectiveMode,
                removedBlocks: removedBlocks,
                removedSegments: removedSegments,
                removedSeconds: Math.round(removedSeconds * 10) / 10,
                totalSegmentsBefore: totalSegmentsBefore,
                totalSegmentsAfter: Math.max(0, totalSegmentsBefore - removedSegments),
                fallbackGuard: fallbackGuard
            }
        };
    }

    /**
     * 创建绑定到当前播放器会话的定制 HLS.js Loader：
     * 1. 默认浏览器直连 CDN 并本地清洗 M3U8（0 服务器流量）；
     * 2. 若遇 CORS 拦截或网络异常且站点启用了后端零带宽清洗兜底，自动切换调用 `m3u8_clean`。
     */
    function createCinemaHlsLoader(HlsCtor, opts) {
        var BaseLoader = HlsCtor.DefaultConfig.loader;
        var getMode = opts && typeof opts.getMode === 'function'
            ? opts.getMode
            : function () { return 'smart'; };
        var onAdStats = opts && typeof opts.onAdStats === 'function'
            ? opts.onAdStats
            : function () {};
        var fetchBackendClean = opts && typeof opts.fetchBackendClean === 'function'
            ? opts.fetchBackendClean
            : null;

        function CinemaLoader(config) {
            BaseLoader.call(this, config);
            var origLoad = this.load.bind(this);

            this.load = function (context, loadConfig, callbacks) {
                var isPlaylist = context && (context.type === 'manifest' || context.type === 'level');
                if (!isPlaylist) {
                    origLoad(context, loadConfig, callbacks);
                    return;
                }

                var mode = getMode();
                var origSuccess = callbacks.onSuccess;
                var origError = callbacks.onError;
                var origTimeout = callbacks.onTimeout;
                var fallbackTriggered = false;

                function tryBackendFallback(errResponse, statsObj, networkDetails, fallbackFn) {
                    if (fallbackTriggered || !fetchBackendClean || !context.url) {
                        fallbackFn();
                        return;
                    }
                    fallbackTriggered = true;
                    fetchBackendClean(context.url, mode).then(function (data) {
                        if (!data || !data.m3u8) {
                            fallbackFn();
                            return;
                        }
                        var s = data.stats || {};
                        if (!data.is_master) {
                            onAdStats({
                                mode: s.mode || mode,
                                removedBlocks: Number(s.removed_blocks) || 0,
                                removedSegments: Number(s.removed_segments) || 0,
                                removedSeconds: Number(s.removed_seconds) || 0,
                                totalSegmentsBefore: Number(s.total_segments_before) || 0,
                                totalSegmentsAfter: Number(s.total_segments_after) || 0,
                                fallbackGuard: !!s.fallback_guard,
                                usedBackendProxy: true
                            });
                        }
                        var now = performance.now();
                        var syntheticStats = statsObj || {
                            aborted: false,
                            loaded: data.m3u8.length,
                            total: data.m3u8.length,
                            retry: 0,
                            chunkCount: 1,
                            bwEstimate: 0,
                            loading: { start: now - 50, first: now - 10, end: now },
                            parsing: { start: 0, end: 0 },
                            buffering: { start: 0, first: 0, end: 0 }
                        };
                        origSuccess(
                            { url: data.final_url || context.url, data: data.m3u8 },
                            syntheticStats,
                            context,
                            null
                        );
                    }).catch(function () {
                        fallbackFn();
                    });
                }

                var wrappedCallbacks = Object.assign({}, callbacks, {
                    onSuccess: function (response, statsObj, ctx, networkDetails) {
                        if (response && typeof response.data === 'string' && response.data.indexOf('#EXTM3U') !== -1) {
                            var base = response.url || (ctx && ctx.url) || context.url || '';
                            var cleaned = cleanM3u8(response.data, base, mode, false);
                            response.data = cleaned.m3u8;
                            if (!cleaned.isMaster) {
                                onAdStats(Object.assign({}, cleaned.stats, { usedBackendProxy: false }));
                            }
                        }
                        return origSuccess(response, statsObj, ctx, networkDetails);
                    },
                    onError: function (errResponse, ctx, networkDetails, statsObj) {
                        tryBackendFallback(errResponse, statsObj, networkDetails, function () {
                            if (origError) origError(errResponse, ctx, networkDetails, statsObj);
                        });
                    },
                    onTimeout: function (statsObj, ctx, networkDetails) {
                        tryBackendFallback(null, statsObj, networkDetails, function () {
                            if (origTimeout) origTimeout(statsObj, ctx, networkDetails);
                        });
                    }
                });

                origLoad(context, loadConfig, wrappedCallbacks);
            };
        }

        CinemaLoader.prototype = Object.create(BaseLoader.prototype);
        CinemaLoader.prototype.constructor = CinemaLoader;
        return CinemaLoader;
    }

    /**
     * 轻量单源画质与首片速度探针（严控生命周期，测完或超时立刻销毁防带宽泄漏）
     */
    function probeStreamQuality(HlsCtor, m3u8Url, timeoutMs) {
        var limit = Number(timeoutMs) || 4500;
        return new Promise(function (resolve) {
            if (!HlsCtor || !HlsCtor.isSupported() || !m3u8Url) {
                resolve({ ok: false, quality: '未知', speedLabel: '--', speedKbps: 0, pingMs: 9999 });
                return;
            }
            var video = document.createElement('video');
            video.muted = true;
            video.preload = 'metadata';
            video.playsInline = true;

            var hls = new HlsCtor({
                enableWorker: false,
                lowLatencyMode: false,
                maxBufferLength: 6,
                maxMaxBufferLength: 8
            });

            var settled = false;
            var startAt = performance.now();
            var fragStart = 0;
            var gotMeta = false;
            var gotFrag = false;
            var speedKbps = 0;
            var pingMs = 0;

            function cleanup() {
                try { hls.destroy(); } catch (_e) {}
                try {
                    video.pause();
                    video.removeAttribute('src');
                    video.load();
                    video.remove();
                } catch (_e) {}
            }

            function finish(ok) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                var w = video.videoWidth || 0;
                cleanup();

                var quality = w >= 3840 ? '4K'
                    : w >= 2560 ? '2K'
                    : w >= 1920 ? '1080p'
                    : w >= 1280 ? '720p'
                    : w >= 854 ? '480p'
                    : w > 0 ? '标清'
                    : '未知';

                var speedLabel = speedKbps >= 1024
                    ? (speedKbps / 1024).toFixed(1) + ' MB/s'
                    : speedKbps > 0
                    ? Math.round(speedKbps) + ' KB/s'
                    : '--';

                resolve({
                    ok: !!ok,
                    quality: quality,
                    width: w,
                    speedKbps: Math.round(speedKbps),
                    speedLabel: speedLabel,
                    pingMs: Math.round(pingMs || (performance.now() - startAt))
                });
            }

            var timer = setTimeout(function () {
                finish(gotMeta || gotFrag);
            }, limit);

            hls.on(HlsCtor.Events.MANIFEST_PARSED, function () {
                pingMs = performance.now() - startAt;
            });

            hls.on(HlsCtor.Events.FRAG_LOADING, function () {
                if (!fragStart) fragStart = performance.now();
            });

            hls.on(HlsCtor.Events.FRAG_LOADED, function (_ev, data) {
                if (!gotFrag && data && data.payload) {
                    var dtSec = Math.max(0.02, (performance.now() - (fragStart || startAt)) / 1000);
                    var bytes = data.payload.byteLength || 0;
                    if (bytes > 0) {
                        speedKbps = (bytes / 1024) / dtSec;
                        gotFrag = true;
                        if (gotMeta) finish(true);
                    }
                }
            });

            hls.on(HlsCtor.Events.ERROR, function (_ev, data) {
                if (data && data.fatal) {
                    finish(false);
                }
            });

            video.onloadedmetadata = function () {
                gotMeta = true;
                if (gotFrag) finish(true);
            };
            video.onerror = function () {
                finish(false);
            };

            try {
                hls.loadSource(m3u8Url);
                hls.attachMedia(video);
            } catch (_e) {
                finish(false);
            }
        });
    }

    var api = {
        cleanM3u8: cleanM3u8,
        createCinemaHlsLoader: createCinemaHlsLoader,
        probeStreamQuality: probeStreamQuality,
        resolveUrl: resolveUrl
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    if (root) {
        root.UsdfanCinemaAdFilter = api;
    }
}(typeof window !== 'undefined' ? window : globalThis));
