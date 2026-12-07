(function (root) {
    'use strict';

    function formatClock(seconds) {
        var s = Math.max(0, Math.floor(Number(seconds) || 0));
        var h = Math.floor(s / 3600);
        var m = Math.floor((s % 3600) / 60);
        var sec = s % 60;
        var mm = String(m).padStart(2, '0');
        var ss = String(sec).padStart(2, '0');
        return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
    }

    function esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    var SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

    /**
     * 全自研影院 HLS 播放器（封装原生 <video> + 自托管 hls.js + 去广告 HUD + 片头片尾跳过 + 剧场熄灯）
     */
    function UsdfanCinemaPlayer(container, opts) {
        this.container = container;
        this.opts = opts || {};
        this.hls = null;
        this.video = null;
        this.destroyed = false;
        this.currentUrl = '';
        this.adMode = this.opts.adMode || 'smart';
        this.skipConfig = Object.assign({ enabled: false, intro_sec: 0, outro_sec: 0 }, this.opts.skipConfig || {});
        this.hasAppliedIntroSkip = false;
        this.hasTriggeredOutroNext = false;
        this.lastProgressSyncAt = 0;
        this.hideTimer = null;
        this.hudTimer = null;
        this.wakeLock = null;
        this.seeking = false;
        this.lightsOut = !!this.opts.lightsOut;
        this.hasNext = !!this.opts.hasNext;
        this.lastVolume = 0.85;
        this.playbackRate = 1;
        this.touchStartX = 0;
        this.touchStartY = 0;
        this.touchStartTime = 0;
        this.touchSwiping = false;
        this.lastTapAt = 0;

        try {
            var sv = parseFloat(localStorage.getItem('usdfan_cinema_vol'));
            if (isFinite(sv) && sv >= 0 && sv <= 1) this.lastVolume = sv;
            var sr = parseFloat(localStorage.getItem('usdfan_cinema_rate'));
            if (isFinite(sr) && SPEEDS.indexOf(sr) !== -1) this.playbackRate = sr;
        } catch (_e) {}

        this._buildDom();
        this._bindEvents();
    }

    UsdfanCinemaPlayer.prototype._buildDom = function () {
        this.container.innerHTML =
            '<div class="cn-player is-controls-visible" tabindex="0">' +
                '<video class="cn-player-video" playsinline webkit-playsinline preload="auto"></video>' +
                '<div class="cn-player-spinner" aria-hidden="true"><span class="cn-spin-ring"></span><span class="cn-spin-text">正在加载影片流...</span></div>' +
                '<div class="cn-player-error" hidden>' +
                    '<div class="cn-player-error-title">当前线路播放受阻</div>' +
                    '<div class="cn-player-error-msg"></div>' +
                    '<div class="cn-player-error-actions">' +
                        '<button type="button" class="cn-btn-primary" data-pl-retry>重新加载</button>' +
                        '<button type="button" class="cn-btn-ghost-dark" data-pl-switch-src>切换其他源</button>' +
                    '</div>' +
                '</div>' +
                '<div class="cn-player-hud" aria-live="polite" hidden></div>' +
                '<div class="cn-player-skip-bar" hidden>' +
                    '<span class="cn-player-skip-text"></span>' +
                    '<button type="button" class="cn-player-skip-undo" data-pl-undo-skip>回到起点</button>' +
                '</div>' +
                '<button type="button" class="cn-player-bigplay" data-pl-toggle aria-label="播放">' +
                    '<svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>' +
                '</button>' +
                '<div class="cn-player-chrome">' +
                    '<div class="cn-scrub" data-pl-scrub role="slider" aria-label="播放进度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">' +
                        '<div class="cn-scrub-tip" hidden>00:00</div>' +
                        '<div class="cn-scrub-track">' +
                            '<div class="cn-scrub-buf"></div>' +
                            '<div class="cn-scrub-fill"></div>' +
                            '<div class="cn-scrub-thumb"></div>' +
                        '</div>' +
                    '</div>' +
                    '<div class="cn-ctrl-row">' +
                        '<div class="cn-ctrl-left">' +
                            '<button type="button" class="cn-ctrl-btn" data-pl-toggle title="播放 / 暂停 (Space)" aria-label="播放或暂停">' +
                                '<svg class="cn-ic-play" viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>' +
                                '<svg class="cn-ic-pause" viewBox="0 0 24 24" width="20" height="20" fill="currentColor" hidden><path d="M6 5h4v14H6zm8 0h4v14h-4z"/></svg>' +
                            '</button>' +
                            '<button type="button" class="cn-ctrl-btn cn-ctrl-next" data-pl-next title="下一集 (N)" aria-label="下一集"' + (this.hasNext ? '' : ' hidden') + '>' +
                                '<svg viewBox="0 0 24 24" width="19" height="19" fill="currentColor"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z"/></svg>' +
                            '</button>' +
                            '<button type="button" class="cn-ctrl-btn cn-hide-xs" data-pl-seek="-10" title="快退 10 秒 (←)" aria-label="快退 10 秒">-10s</button>' +
                            '<button type="button" class="cn-ctrl-btn cn-hide-xs" data-pl-seek="10" title="快进 10 秒 (→)" aria-label="快进 10 秒">+10s</button>' +
                            '<span class="cn-time"><span data-pl-cur>00:00</span> / <span data-pl-dur>00:00</span></span>' +
                        '</div>' +
                        '<div class="cn-ctrl-right">' +
                            '<div class="cn-vol-wrap cn-hide-xs">' +
                                '<button type="button" class="cn-ctrl-btn" data-pl-mute title="静音 (M)" aria-label="静音">' +
                                    '<svg class="cn-ic-vol" viewBox="0 0 24 24" width="19" height="19" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z"/></svg>' +
                                    '<svg class="cn-ic-muted" viewBox="0 0 24 24" width="19" height="19" fill="currentColor" hidden><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51C20.63 14.91 21 13.5 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06c1.38-.31 2.63-.95 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z"/></svg>' +
                                '</button>' +
                                '<input type="range" class="cn-vol-range" data-pl-vol min="0" max="1" step="0.05" value="' + this.lastVolume + '" aria-label="音量">' +
                            '</div>' +
                            '<button type="button" class="cn-ctrl-btn cn-ctrl-text" data-pl-rate title="切换倍速">' + (this.playbackRate === 1 ? '倍速' : this.playbackRate + 'x') + '</button>' +
                            '<button type="button" class="cn-ctrl-btn cn-hide-xs" data-pl-pip title="画中画" aria-label="画中画">' +
                                '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M19 7h-8v6h8V7zm2-4H3c-1.1 0-2 .9-2 2v14c0 1.1.9 1.98 2 1.98h18c1.1 0 2-.88 2-1.98V5c0-1.1-.9-2-2-2zm0 16.01H3V4.98h18v14.03z"/></svg>' +
                            '</button>' +
                            '<button type="button" class="cn-ctrl-btn cn-ctrl-text' + (this.lightsOut ? ' is-active' : '') + '" data-pl-lights title="剧场熄灯 (L)">' + (this.lightsOut ? '开灯' : '熄灯') + '</button>' +
                            '<button type="button" class="cn-ctrl-btn" data-pl-fs title="全屏 (F)" aria-label="全屏">' +
                                '<svg viewBox="0 0 24 24" width="19" height="19" fill="currentColor"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>' +
                            '</button>' +
                        '</div>' +
                    '</div>' +
                '</div>' +
            '</div>';

        this.el = this.container.querySelector('.cn-player');
        this.video = this.container.querySelector('.cn-player-video');
        this.spinner = this.container.querySelector('.cn-player-spinner');
        this.spinText = this.container.querySelector('.cn-spin-text');
        this.errorBox = this.container.querySelector('.cn-player-error');
        this.errorMsg = this.container.querySelector('.cn-player-error-msg');
        this.hud = this.container.querySelector('.cn-player-hud');
        this.skipBar = this.container.querySelector('.cn-player-skip-bar');
        this.skipText = this.container.querySelector('.cn-player-skip-text');
        this.bigPlay = this.container.querySelector('.cn-player-bigplay');
        this.scrub = this.container.querySelector('[data-pl-scrub]');
        this.scrubTip = this.container.querySelector('.cn-scrub-tip');
        this.scrubBuf = this.container.querySelector('.cn-scrub-buf');
        this.scrubFill = this.container.querySelector('.cn-scrub-fill');
        this.scrubThumb = this.container.querySelector('.cn-scrub-thumb');
        this.curEl = this.container.querySelector('[data-pl-cur]');
        this.durEl = this.container.querySelector('[data-pl-dur]');
        this.playIc = this.container.querySelector('.cn-ic-play');
        this.pauseIc = this.container.querySelector('.cn-ic-pause');
        this.volIc = this.container.querySelector('.cn-ic-vol');
        this.mutedIc = this.container.querySelector('.cn-ic-muted');
        this.volRange = this.container.querySelector('[data-pl-vol]');
        this.rateBtn = this.container.querySelector('[data-pl-rate]');
        this.lightsBtn = this.container.querySelector('[data-pl-lights]');
        this.nextBtn = this.container.querySelector('[data-pl-next]');

        this.video.volume = this.lastVolume;
        this.video.playbackRate = this.playbackRate;
    };

    UsdfanCinemaPlayer.prototype._bindEvents = function () {
        var self = this;
        var v = this.video;

        this._onKeyDown = function (e) {
            if (self.destroyed) return;
            var tag = e.target && e.target.tagName ? e.target.tagName.toLowerCase() : '';
            if (tag === 'input' || tag === 'textarea' || tag === 'select' || (e.target && e.target.isContentEditable)) {
                return;
            }
            if (e.key === ' ' || e.code === 'Space') {
                e.preventDefault();
                self.togglePlay();
            } else if (e.key === 'ArrowLeft') {
                e.preventDefault();
                self.seekBy(-10);
            } else if (e.key === 'ArrowRight') {
                e.preventDefault();
                self.seekBy(10);
            } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                self.setVolume(Math.min(1, v.volume + 0.1));
                self.showHud('音量 ' + Math.round(v.volume * 100) + '%');
            } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                self.setVolume(Math.max(0, v.volume - 0.1));
                self.showHud('音量 ' + Math.round(v.volume * 100) + '%');
            } else if (e.key === 'f' || e.key === 'F') {
                e.preventDefault();
                self.toggleFullscreen();
            } else if (e.key === 'm' || e.key === 'M') {
                e.preventDefault();
                self.toggleMute();
            } else if (e.key === 'l' || e.key === 'L') {
                e.preventDefault();
                self.toggleLightsOut();
            } else if ((e.key === 'n' || e.key === 'N') && self.hasNext) {
                e.preventDefault();
                if (typeof self.opts.onNextEpisode === 'function') self.opts.onNextEpisode();
            }
        };
        document.addEventListener('keydown', this._onKeyDown);

        this.el.addEventListener('mousemove', function () { self._revealControls(); });
        this.el.addEventListener('mouseleave', function () {
            if (!v.paused && !self.seeking) self._scheduleHide(800);
        });

        this.el.addEventListener('click', function (e) {
            if (e.target.closest('[data-pl-toggle]')) {
                e.stopPropagation();
                self.togglePlay();
                return;
            }
            if (e.target.closest('[data-pl-next]')) {
                e.stopPropagation();
                if (typeof self.opts.onNextEpisode === 'function') self.opts.onNextEpisode();
                return;
            }
            var seekBtn = e.target.closest('[data-pl-seek]');
            if (seekBtn) {
                e.stopPropagation();
                self.seekBy(Number(seekBtn.getAttribute('data-pl-seek')) || 0);
                return;
            }
            if (e.target.closest('[data-pl-mute]')) {
                e.stopPropagation();
                self.toggleMute();
                return;
            }
            if (e.target.closest('[data-pl-rate]')) {
                e.stopPropagation();
                self.cycleRate();
                return;
            }
            if (e.target.closest('[data-pl-pip]')) {
                e.stopPropagation();
                self.togglePiP();
                return;
            }
            if (e.target.closest('[data-pl-lights]')) {
                e.stopPropagation();
                self.toggleLightsOut();
                return;
            }
            if (e.target.closest('[data-pl-fs]')) {
                e.stopPropagation();
                self.toggleFullscreen();
                return;
            }
            if (e.target.closest('[data-pl-retry]')) {
                e.stopPropagation();
                self.load(self.currentUrl, { resumeTime: v.currentTime || 0, autoplay: true });
                return;
            }
            if (e.target.closest('[data-pl-switch-src]')) {
                e.stopPropagation();
                if (typeof self.opts.onRequestSwitchSource === 'function') self.opts.onRequestSwitchSource();
                return;
            }
            if (e.target.closest('[data-pl-undo-skip]')) {
                e.stopPropagation();
                v.currentTime = 0;
                self.skipBar.hidden = true;
                return;
            }
            if (e.target === v) {
                self.togglePlay();
            }
        });

        this.el.addEventListener('dblclick', function (e) {
            if (e.target === v) self.toggleFullscreen();
        });

        // 移动端触控：双击两侧快进/快退，横向滑动拖动进度
        v.addEventListener('touchstart', function (e) {
            if (!e.touches || e.touches.length !== 1) return;
            var t = e.touches[0];
            self.touchStartX = t.clientX;
            self.touchStartY = t.clientY;
            self.touchStartTime = v.currentTime || 0;
            self.touchSwiping = false;
            self._revealControls();
        }, { passive: true });

        v.addEventListener('touchmove', function (e) {
            if (!e.touches || e.touches.length !== 1 || !v.duration) return;
            var t = e.touches[0];
            var dx = t.clientX - self.touchStartX;
            var dy = t.clientY - self.touchStartY;
            if (!self.touchSwiping && Math.abs(dx) > 18 && Math.abs(dx) > Math.abs(dy) * 1.4) {
                self.touchSwiping = true;
            }
            if (self.touchSwiping) {
                var deltaSec = (dx / Math.max(200, self.el.clientWidth)) * Math.min(180, v.duration * 0.4);
                var target = Math.max(0, Math.min(v.duration, self.touchStartTime + deltaSec));
                self.showHud((deltaSec >= 0 ? '+' : '') + Math.round(deltaSec) + 's · ' + formatClock(target), 1200);
                self._pendingTouchTarget = target;
            }
        }, { passive: true });

        v.addEventListener('touchend', function (e) {
            if (self.touchSwiping && typeof self._pendingTouchTarget === 'number') {
                v.currentTime = self._pendingTouchTarget;
                self._pendingTouchTarget = null;
                self.touchSwiping = false;
                return;
            }
            var now = Date.now();
            if (now - self.lastTapAt < 280 && e.changedTouches && e.changedTouches[0]) {
                var rect = self.el.getBoundingClientRect();
                var x = e.changedTouches[0].clientX - rect.left;
                if (x < rect.width * 0.35) self.seekBy(-10);
                else if (x > rect.width * 0.65) self.seekBy(10);
                else self.togglePlay();
                self.lastTapAt = 0;
            } else {
                self.lastTapAt = now;
            }
        });

        if (this.volRange) {
            this.volRange.addEventListener('input', function () {
                self.setVolume(parseFloat(self.volRange.value));
            });
        }

        // 进度条拖拽与悬停时间预览
        function ratioFromEvent(ev) {
            var rect = self.scrub.getBoundingClientRect();
            var clientX = ev.touches && ev.touches[0] ? ev.touches[0].clientX : ev.clientX;
            return Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
        }

        this.scrub.addEventListener('mousemove', function (e) {
            if (!v.duration || !isFinite(v.duration)) return;
            var r = ratioFromEvent(e);
            self.scrubTip.hidden = false;
            self.scrubTip.textContent = formatClock(r * v.duration);
            self.scrubTip.style.left = (r * 100) + '%';
        });
        this.scrub.addEventListener('mouseleave', function () {
            if (!self.seeking) self.scrubTip.hidden = true;
        });

        function startSeek(e) {
            if (!v.duration || !isFinite(v.duration)) return;
            self.seeking = true;
            var r = ratioFromEvent(e);
            self._renderProgress(r * v.duration, v.duration);
            var onMove = function (ev) {
                var nr = ratioFromEvent(ev);
                self._renderProgress(nr * v.duration, v.duration);
                self.scrubTip.hidden = false;
                self.scrubTip.textContent = formatClock(nr * v.duration);
                self.scrubTip.style.left = (nr * 100) + '%';
            };
            var onUp = function (ev) {
                document.removeEventListener('mousemove', onMove);
                document.removeEventListener('mouseup', onUp);
                document.removeEventListener('touchmove', onMove);
                document.removeEventListener('touchend', onUp);
                var endRatio = ratioFromEvent(ev.changedTouches ? ev.changedTouches[0] : ev);
                v.currentTime = endRatio * v.duration;
                self.seeking = false;
                self.scrubTip.hidden = true;
                self._emitProgress(true);
            };
            document.addEventListener('mousemove', onMove);
            document.addEventListener('mouseup', onUp);
            document.addEventListener('touchmove', onMove, { passive: true });
            document.addEventListener('touchend', onUp);
        }
        this.scrub.addEventListener('mousedown', startSeek);
        this.scrub.addEventListener('touchstart', startSeek, { passive: true });

        // Video 媒体事件
        v.addEventListener('waiting', function () {
            self.spinner.hidden = false;
            self.spinText.textContent = '正在缓冲...';
        });
        v.addEventListener('playing', function () {
            self.spinner.hidden = true;
            self.errorBox.hidden = true;
            self._syncPlayState();
            self._acquireWakeLock();
            self._scheduleHide(2600);
        });
        v.addEventListener('pause', function () {
            self._syncPlayState();
            self._releaseWakeLock();
            self._revealControls(true);
            self._emitProgress(true);
        });
        v.addEventListener('loadedmetadata', function () {
            self.durEl.textContent = formatClock(v.duration);
            v.playbackRate = self.playbackRate;
            if (typeof self._pendingResume === 'number' && self._pendingResume > 3 && v.duration && self._pendingResume < v.duration - 10) {
                v.currentTime = self._pendingResume;
                self.showHud('已恢复至 ' + formatClock(self._pendingResume), 2600);
                self._pendingResume = null;
                self.hasAppliedIntroSkip = true;
            } else {
                self._checkIntroSkip();
            }
        });
        v.addEventListener('timeupdate', function () {
            if (!self.seeking) self._renderProgress(v.currentTime, v.duration);
            self._checkIntroSkip();
            self._checkOutroSkip();
            var now = Date.now();
            if (now - self.lastProgressSyncAt >= 15000 && v.currentTime > 2) {
                self._emitProgress(false);
            }
        });
        v.addEventListener('progress', function () {
            if (!v.duration || !v.buffered || !v.buffered.length) return;
            var end = v.buffered.end(v.buffered.length - 1);
            var pct = Math.min(100, (end / v.duration) * 100);
            self.scrubBuf.style.width = pct + '%';
        });
        v.addEventListener('ended', function () {
            self._emitProgress(true);
            if (self.hasNext && typeof self.opts.onNextEpisode === 'function') {
                self.showHud('本集播放完毕，正在切换下一集...', 2400);
                setTimeout(function () {
                    if (!self.destroyed) self.opts.onNextEpisode();
                }, 900);
            }
        });
    };

    UsdfanCinemaPlayer.prototype._checkIntroSkip = function () {
        if (this.hasAppliedIntroSkip) return;
        var sc = this.skipConfig;
        if (!sc || !sc.enabled || !(sc.intro_sec > 0)) return;
        if (!this.video.duration || this.video.duration <= sc.intro_sec + 15) return;
        if (this.video.currentTime < sc.intro_sec - 1) {
            this.hasAppliedIntroSkip = true;
            this.video.currentTime = sc.intro_sec;
            this.skipText.textContent = '已自动跳过片头至 ' + formatClock(sc.intro_sec);
            this.skipBar.hidden = false;
            var self = this;
            clearTimeout(this._skipBarTimer);
            this._skipBarTimer = setTimeout(function () {
                if (self.skipBar) self.skipBar.hidden = true;
            }, 5000);
        }
    };

    UsdfanCinemaPlayer.prototype._checkOutroSkip = function () {
        if (this.hasTriggeredOutroNext || !this.hasNext) return;
        var sc = this.skipConfig;
        if (!sc || !sc.enabled || !(sc.outro_sec > 0)) return;
        if (!this.video.duration || this.video.duration <= sc.outro_sec + 30) return;
        if (this.video.currentTime >= this.video.duration - sc.outro_sec) {
            this.hasTriggeredOutroNext = true;
            this.showHud('已跳过片尾，自动进入下一集', 2500);
            if (typeof this.opts.onNextEpisode === 'function') {
                this.opts.onNextEpisode();
            }
        }
    };

    UsdfanCinemaPlayer.prototype._renderProgress = function (cur, dur) {
        var c = isFinite(cur) && cur > 0 ? cur : 0;
        var d = isFinite(dur) && dur > 0 ? dur : 0;
        var pct = d > 0 ? Math.min(100, (c / d) * 100) : 0;
        this.curEl.textContent = formatClock(c);
        this.durEl.textContent = formatClock(d);
        this.scrubFill.style.width = pct + '%';
        this.scrubThumb.style.left = pct + '%';
        this.scrub.setAttribute('aria-valuenow', String(Math.round(pct)));
    };

    UsdfanCinemaPlayer.prototype._syncPlayState = function () {
        var paused = this.video.paused;
        this.playIc.hidden = !paused;
        this.pauseIc.hidden = paused;
        this.el.classList.toggle('is-paused', paused);
    };

    UsdfanCinemaPlayer.prototype._revealControls = function (keepVisible) {
        this.el.classList.add('is-controls-visible');
        clearTimeout(this.hideTimer);
        if (!keepVisible && !this.video.paused && !this.seeking) {
            this._scheduleHide(2800);
        }
    };

    UsdfanCinemaPlayer.prototype._scheduleHide = function (ms) {
        var self = this;
        clearTimeout(this.hideTimer);
        this.hideTimer = setTimeout(function () {
            if (!self.destroyed && !self.video.paused && !self.seeking) {
                self.el.classList.remove('is-controls-visible');
            }
        }, ms || 2600);
    };

    UsdfanCinemaPlayer.prototype.showHud = function (text, durationMs) {
        if (!this.hud) return;
        this.hud.textContent = text;
        this.hud.hidden = false;
        clearTimeout(this.hudTimer);
        var self = this;
        this.hudTimer = setTimeout(function () {
            if (self.hud) self.hud.hidden = true;
        }, durationMs || 3400);
    };

    UsdfanCinemaPlayer.prototype._emitProgress = function (force) {
        if (!this.video || typeof this.opts.onProgress !== 'function') return;
        var cur = Math.floor(this.video.currentTime || 0);
        var dur = Math.floor(this.video.duration || 0);
        if (!force && cur < 2) return;
        this.lastProgressSyncAt = Date.now();
        this.opts.onProgress(cur, dur);
    };

    UsdfanCinemaPlayer.prototype.load = function (m3u8Url, options) {
        var self = this;
        var loadOpts = options || {};
        this.currentUrl = String(m3u8Url || '').trim();
        this.hasAppliedIntroSkip = false;
        this.hasTriggeredOutroNext = false;
        this._pendingResume = typeof loadOpts.resumeTime === 'number' ? loadOpts.resumeTime : null;
        if (typeof loadOpts.hasNext === 'boolean') {
            this.hasNext = loadOpts.hasNext;
            if (this.nextBtn) this.nextBtn.hidden = !this.hasNext;
        }

        this.errorBox.hidden = true;
        this.skipBar.hidden = true;
        this.spinner.hidden = false;
        this.spinText.textContent = '正在解析并净化视频流...';

        this._destroyHls();
        if (!this.currentUrl) {
            this._showError('播放地址为空，请尝试切换其他播放源');
            return;
        }

        var HlsCtor = root.Hls;
        var AdFilter = root.UsdfanCinemaAdFilter;

        if (HlsCtor && HlsCtor.isSupported()) {
            var LoaderClass = AdFilter
                ? AdFilter.createCinemaHlsLoader(HlsCtor, {
                    getMode: function () { return self.adMode; },
                    fetchBackendClean: self.opts.fetchBackendClean || null,
                    onAdStats: function (stats) {
                        if (typeof self.opts.onAdStats === 'function') self.opts.onAdStats(stats);
                        if (stats && stats.removedBlocks > 0) {
                            var sec = Math.round(stats.removedSeconds || 0);
                            self.showHud('已净化 ' + stats.removedBlocks + ' 段插播广告 · 约省 ' + sec + ' 秒', 4200);
                        }
                    }
                })
                : HlsCtor.DefaultConfig.loader;

            var hls = new HlsCtor({
                enableWorker: true,
                lowLatencyMode: false,
                backBufferLength: 60,
                maxBufferLength: 30,
                fragLoadingMaxRetry: 4,
                manifestLoadingMaxRetry: 2,
                loader: LoaderClass
            });
            this.hls = hls;

            hls.on(HlsCtor.Events.MANIFEST_PARSED, function () {
                self.spinner.hidden = true;
                if (loadOpts.autoplay !== false) {
                    var p = self.video.play();
                    if (p && typeof p.catch === 'function') {
                        p.catch(function () { self._syncPlayState(); });
                    }
                }
            });

            hls.on(HlsCtor.Events.ERROR, function (_ev, data) {
                if (!data || !data.fatal) return;
                if (data.type === HlsCtor.ErrorTypes.MEDIA_ERROR) {
                    hls.recoverMediaError();
                    return;
                }
                if (data.type === HlsCtor.ErrorTypes.NETWORK_ERROR && !self._networkRecovered) {
                    self._networkRecovered = true;
                    hls.startLoad();
                    return;
                }
                self._showError('该线路暂时无法连接或已被源站限流，建议点击切换其他高速源。');
            });

            this._networkRecovered = false;
            hls.loadSource(this.currentUrl);
            hls.attachMedia(this.video);
        } else if (this.video.canPlayType('application/vnd.apple.mpegurl')) {
            // 极少数不支持 MSE / ManagedMediaSource 的老版 Safari 回落原生 HLS
            this.video.src = this.currentUrl;
            this.video.onerror = function () {
                self._showError('当前浏览器原生 HLS 无法加载此线路，请尝试切换播放源。');
            };
            if (loadOpts.autoplay !== false) {
                var p2 = this.video.play();
                if (p2 && typeof p2.catch === 'function') p2.catch(function () {});
            }
        } else {
            this._showError('当前浏览器不支持 HLS 视频播放。');
        }
    };

    UsdfanCinemaPlayer.prototype._showError = function (msg) {
        this.spinner.hidden = true;
        this.errorMsg.textContent = msg;
        this.errorBox.hidden = false;
    };

    UsdfanCinemaPlayer.prototype.setAdMode = function (mode, reload) {
        this.adMode = mode;
        if (reload && this.currentUrl) {
            var cur = this.video.currentTime || 0;
            this.load(this.currentUrl, { resumeTime: cur, autoplay: !this.video.paused });
        }
    };

    UsdfanCinemaPlayer.prototype.setSkipConfig = function (cfg) {
        this.skipConfig = Object.assign({ enabled: false, intro_sec: 0, outro_sec: 0 }, cfg || {});
    };

    UsdfanCinemaPlayer.prototype.setLightsOutState = function (on) {
        this.lightsOut = !!on;
        if (this.lightsBtn) {
            this.lightsBtn.classList.toggle('is-active', this.lightsOut);
            this.lightsBtn.textContent = this.lightsOut ? '开灯' : '熄灯';
        }
    };

    UsdfanCinemaPlayer.prototype.toggleLightsOut = function () {
        this.setLightsOutState(!this.lightsOut);
        if (typeof this.opts.onToggleLightsOut === 'function') {
            this.opts.onToggleLightsOut(this.lightsOut);
        }
    };

    UsdfanCinemaPlayer.prototype.togglePlay = function () {
        if (this.video.paused) {
            var p = this.video.play();
            if (p && typeof p.catch === 'function') p.catch(function () {});
        } else {
            this.video.pause();
        }
    };

    UsdfanCinemaPlayer.prototype.seekBy = function (delta) {
        if (!this.video || !isFinite(this.video.duration)) return;
        var next = Math.max(0, Math.min(this.video.duration, (this.video.currentTime || 0) + delta));
        this.video.currentTime = next;
        this.showHud((delta > 0 ? '+' : '') + delta + 's · ' + formatClock(next), 1400);
    };

    UsdfanCinemaPlayer.prototype.setVolume = function (vol) {
        var v = Math.max(0, Math.min(1, Number(vol) || 0));
        this.video.volume = v;
        this.video.muted = v === 0;
        if (v > 0) {
            this.lastVolume = v;
            try { localStorage.setItem('usdfan_cinema_vol', String(v)); } catch (_e) {}
        }
        if (this.volRange) this.volRange.value = String(v);
        this.volIc.hidden = v === 0;
        this.mutedIc.hidden = v > 0;
    };

    UsdfanCinemaPlayer.prototype.toggleMute = function () {
        if (this.video.muted || this.video.volume === 0) {
            this.setVolume(this.lastVolume > 0 ? this.lastVolume : 0.8);
            this.showHud('取消静音', 1200);
        } else {
            this.video.muted = true;
            if (this.volRange) this.volRange.value = '0';
            this.volIc.hidden = true;
            this.mutedIc.hidden = false;
            this.showHud('已静音', 1200);
        }
    };

    UsdfanCinemaPlayer.prototype.cycleRate = function () {
        var idx = SPEEDS.indexOf(this.playbackRate);
        this.playbackRate = SPEEDS[(idx + 1) % SPEEDS.length];
        this.video.playbackRate = this.playbackRate;
        this.rateBtn.textContent = this.playbackRate === 1 ? '倍速' : this.playbackRate + 'x';
        try { localStorage.setItem('usdfan_cinema_rate', String(this.playbackRate)); } catch (_e) {}
        this.showHud('播放速度 ' + this.playbackRate + 'x', 1400);
    };

    UsdfanCinemaPlayer.prototype.togglePiP = function () {
        if (!document.pictureInPictureEnabled) {
            this.showHud('当前浏览器不支持画中画', 1800);
            return;
        }
        if (document.pictureInPictureElement) {
            document.exitPictureInPicture().catch(function () {});
        } else {
            this.video.requestPictureInPicture().catch(function () {});
        }
    };

    UsdfanCinemaPlayer.prototype.toggleFullscreen = function () {
        var target = this.el;
        if (document.fullscreenElement || document.webkitFullscreenElement) {
            if (document.exitFullscreen) document.exitFullscreen().catch(function () {});
            else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
        } else if (target.requestFullscreen) {
            target.requestFullscreen().catch(function () {});
        } else if (this.video && this.video.webkitEnterFullscreen) {
            this.video.webkitEnterFullscreen();
        }
    };

    UsdfanCinemaPlayer.prototype.getTime = function () {
        return {
            currentTime: Math.floor((this.video && this.video.currentTime) || 0),
            duration: Math.floor((this.video && this.video.duration) || 0)
        };
    };

    UsdfanCinemaPlayer.prototype.pauseAndFlush = function () {
        if (this.video && !this.video.paused) {
            this.video.pause();
        }
        this._emitProgress(true);
        this._releaseWakeLock();
    };

    UsdfanCinemaPlayer.prototype._acquireWakeLock = function () {
        var self = this;
        if (navigator.wakeLock && navigator.wakeLock.request && !this.wakeLock) {
            navigator.wakeLock.request('screen').then(function (sentinel) {
                self.wakeLock = sentinel;
                sentinel.addEventListener('release', function () { self.wakeLock = null; });
            }).catch(function () {});
        }
    };

    UsdfanCinemaPlayer.prototype._releaseWakeLock = function () {
        if (this.wakeLock) {
            this.wakeLock.release().catch(function () {});
            this.wakeLock = null;
        }
    };

    UsdfanCinemaPlayer.prototype._destroyHls = function () {
        if (this.hls) {
            try { this.hls.destroy(); } catch (_e) {}
            this.hls = null;
        }
    };

    UsdfanCinemaPlayer.prototype.destroy = function () {
        if (this.destroyed) return;
        this.destroyed = true;
        this._emitProgress(true);
        clearTimeout(this.hideTimer);
        clearTimeout(this.hudTimer);
        clearTimeout(this._skipBarTimer);
        document.removeEventListener('keydown', this._onKeyDown);
        this._releaseWakeLock();
        this._destroyHls();
        if (this.video) {
            try {
                this.video.pause();
                this.video.removeAttribute('src');
                this.video.load();
            } catch (_e) {}
        }
        if (this.container) this.container.innerHTML = '';
    };

    UsdfanCinemaPlayer.formatClock = formatClock;
    UsdfanCinemaPlayer.esc = esc;

    root.UsdfanCinemaPlayer = UsdfanCinemaPlayer;
}(typeof window !== 'undefined' ? window : globalThis));
