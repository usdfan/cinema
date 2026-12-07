(function () {
    'use strict';

    var MODULE_ID = 'usdfan-pc-page-cinema';

    function esc(s) {
        return String(s == null ? '' : s)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function safeUrl(url) {
        var s = String(url || '').trim();
        if (!s) return '';
        if (s.charAt(0) === '/' || s.indexOf('https://') === 0 || s.indexOf('http://') === 0 || s.indexOf('data:image/') === 0) {
            return s;
        }
        return '';
    }

    function formatClock(seconds) {
        var s = Math.max(0, Math.floor(Number(seconds) || 0));
        var h = Math.floor(s / 3600);
        var m = Math.floor((s % 3600) / 60);
        var sec = s % 60;
        var mm = String(m).padStart(2, '0');
        var ss = String(sec).padStart(2, '0');
        return h > 0 ? h + ':' + mm + ':' + ss : mm + ':' + ss;
    }

    function normTitle(s) {
        return String(s || '')
            .toLowerCase()
            .replace(/[\s·\-_:：!！?？,，.。()（）\[\]【】《》'"“”‘’]/g, '');
    }

    function toast(msg, kind) {
        if (!window.LS || !LS.ui || !LS.ui.toast) return;
        var fn = LS.ui.toast[kind || 'info'] || LS.ui.toast.info || LS.ui.toast.success;
        if (typeof fn === 'function') fn(msg);
    }

    var scriptCache = Object.create(null);
    function loadScriptOnce(url) {
        if (scriptCache[url]) return scriptCache[url];
        scriptCache[url] = new Promise(function (resolve, reject) {
            var el = document.createElement('script');
            el.src = url;
            el.async = true;
            el.onload = function () { resolve(); };
            el.onerror = function () {
                delete scriptCache[url];
                reject(new Error('脚本加载失败: ' + url));
            };
            document.head.appendChild(el);
        });
        return scriptCache[url];
    }

    function ensureStylesheetOnce(id, href) {
        if (document.getElementById(id)) return;
        var link = document.createElement('link');
        link.id = id;
        link.rel = 'stylesheet';
        link.href = href;
        document.head.appendChild(link);
    }

    function runPool(items, concurrency, worker) {
        return new Promise(function (resolve) {
            var idx = 0;
            var active = 0;
            var done = 0;
            var total = items.length;
            var results = new Array(total);
            if (total === 0) {
                resolve([]);
                return;
            }
            function next() {
                while (active < concurrency && idx < total) {
                    (function (curIdx) {
                        active++;
                        Promise.resolve()
                            .then(function () { return worker(items[curIdx], curIdx); })
                            .then(function (val) { results[curIdx] = val; })
                            .catch(function () { results[curIdx] = null; })
                            .finally(function () {
                                active--;
                                done++;
                                if (done >= total) resolve(results);
                                else next();
                            });
                    }(idx++));
                }
            }
            next();
        });
    }

    var DOUBAN_TAG_MAP = {
        movie: ['全部', '最新', '豆瓣高分', '冷门佳片', '华语', '欧美', '韩国', '日本'],
        tv: ['全部', '国产剧', '欧美剧', '日剧', '韩剧', '纪录片'],
        anime: ['全部', '日本', '中国大陆', '欧美'],
        variety: ['全部', '国内', '国外']
    };

    var DOUBAN_REGIONS = ['全部', '华语', '中国大陆', '中国香港', '中国台湾', '美国', '日本', '韩国', '英国', '法国'];
    var DOUBAN_YEARS = ['全部', '2026', '2025', '2024', '2023', '2022', '2021', '2020', '2010年代', '2000年代'];

    // =========================================================================
    // 共享双端应用核心
    // =========================================================================
    function launchCinema(env) {
        var isMobile = !!env.mobile;
        var actionBase = env.action;
        var assetBase = env.asset;
        var ver = encodeURIComponent(String(env.version || '1.0.0'));
        var container = env.container;
        var ownNavbar = !!env.ownNavbar;
        var destroyed = false;

        if (isMobile) {
            ensureStylesheetOnce('usdfan-cinema-base-css', assetBase + 'module.css?v=' + ver);
        }

        function api(action, params) {
            if (window.LS && typeof LS.request === 'function') {
                return LS.request(actionBase + action, params || {}, { api_type: 'full' });
            }
            return fetch(actionBase + action, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify(params || {})
            }).then(function (r) { return r.json(); });
        }

        var state = {
            boot: null,
            view: 'discover',
            routeBase: '/cinema',
            config: {},
            sources: [],
            records: [],
            favorites: [],
            searchHistory: [],
            isAdmin: false,
            loggedIn: false,

            // 发现页状态
            discoverMode: 'home', // 'home' | 'browse'
            doubanHome: null,
            doubanTab: 'movie',
            doubanTag: '全部',
            doubanRegion: '全部',
            doubanYear: '全部',
            doubanSort: 'U',
            doubanItems: [],
            doubanStart: 0,
            doubanHasMore: false,
            doubanLoading: false,
            doubanDegraded: false,

            // 片库直览状态
            libSource: '',
            libTypeId: 'all',
            libPage: 1,
            libPageCount: 1,
            libCategories: [],
            libItems: [],
            libLoading: false,

            // 搜索状态
            searchQuery: '',
            searchSourceFilter: 'all',
            searchPending: false,
            searchResponded: 0,
            searchTotalSources: 0,
            searchRawResults: [],
            searchGroups: [],
            searchRunId: 0,

            // 片单状态
            watchTab: 'favorites', // 'favorites' | 'records'
            watchLoaded: false,

            // 播放状态
            playRunId: 0,
            playParams: null,
            playDetail: null,
            playSources: [],
            playSpeedMap: Object.create(null),
            playEpIndex: 0,
            playEpReversed: false,
            playDockTab: 'episodes', // 'episodes' | 'sources' | 'settings'
            playLoadingMsg: '',
            playError: '',
            playAdMode: 'smart',
            playAdStats: null,
            playSkipConfig: { enabled: false, intro_sec: 0, outro_sec: 0 },
            playFavorited: false,
            lightsOut: false
        };

        var playerInstance = null;
        var modalHost = null;
        var veilEl = null;
        var posterDataCache = Object.create(null);
        var posterQueue = [];
        var posterActive = 0;

        // ---------------------------------------------------------------------
        // 海报地址处理与防盗链自动补图队列
        // ---------------------------------------------------------------------
        function formatPosterUrl(origUrl) {
            var u = safeUrl(origUrl);
            if (!u) return '';
            if (u.indexOf('doubanio.com') === -1) return u;
            var mode = state.config.douban_img_mode || 'noreferrer';
            if (mode === 'cmliussss_tx') {
                return u.replace(/img\d+\.doubanio\.com/g, 'img.doubanio.cmliussss.net');
            }
            if (mode === 'cmliussss_ali') {
                return u.replace(/img\d+\.doubanio\.com/g, 'img.doubanio.cmliussss.com');
            }
            if (mode === 'custom' && state.config.douban_img_proxy) {
                return state.config.douban_img_proxy + encodeURIComponent(u);
            }
            return u;
        }

        function pumpPosterQueue() {
            while (posterActive < 3 && posterQueue.length > 0 && !destroyed) {
                var job = posterQueue.shift();
                if (!job || !job.img || !job.img.isConnected) continue;
                if (posterDataCache[job.orig]) {
                    job.img.src = posterDataCache[job.orig];
                    continue;
                }
                posterActive++;
                (function (curJob) {
                    api('poster_proxy', { url: curJob.orig }).then(function (res) {
                        if (res && res.code === 1 && res.data && res.data.data_uri) {
                            posterDataCache[curJob.orig] = res.data.data_uri;
                            if (curJob.img.isConnected) curJob.img.src = res.data.data_uri;
                        } else {
                            applyPosterFallback(curJob.img);
                        }
                    }).catch(function () {
                        applyPosterFallback(curJob.img);
                    }).finally(function () {
                        posterActive--;
                        pumpPosterQueue();
                    });
                }(job));
            }
        }

        function applyPosterFallback(img) {
            if (!img || !img.parentNode) return;
            if (img.classList.contains('cn-spotlight-ambient')) {
                img.style.display = 'none';
                return;
            }
            var title = img.getAttribute('alt') || '影片';
            var box = document.createElement('div');
            box.className = 'cn-poster-fallback';
            box.textContent = title;
            img.parentNode.replaceChild(box, img);
        }

        function renderPosterTag(posterUrl, title, cls) {
            var orig = safeUrl(posterUrl);
            if (!orig) {
                return '<div class="cn-poster-fallback">' + esc(title || '影片') + '</div>';
            }
            var displayUrl = posterDataCache[orig] || formatPosterUrl(orig);
            return '<img class="' + (cls || 'cn-poster-img') + '" src="' + esc(displayUrl) +
                '" data-poster-orig="' + esc(orig) + '" alt="' + esc(title || '') +
                '" loading="lazy" referrerpolicy="no-referrer">';
        }

        // ---------------------------------------------------------------------
        // 剧场熄灯控制
        // ---------------------------------------------------------------------
        function ensureVeil() {
            if (veilEl && veilEl.isConnected) return veilEl;
            veilEl = document.createElement('div');
            veilEl.className = 'cn-lights-veil';
            veilEl.innerHTML = '<button type="button" class="cn-lights-exit" data-exit-lights>恢复开灯 · Esc</button>';
            veilEl.addEventListener('click', function () {
                setLightsOut(false);
            });
            document.body.appendChild(veilEl);
            return veilEl;
        }

        function setLightsOut(on) {
            state.lightsOut = !!on;
            ensureVeil();
            document.body.classList.toggle('usdfan-cinema-lights-out', state.lightsOut);
            if (playerInstance) playerInstance.setLightsOutState(state.lightsOut);
            var btn = rootEl.querySelector('[data-toggle-lights]');
            if (btn) btn.textContent = state.lightsOut ? '恢复开灯' : '剧场熄灯';
        }

        // ---------------------------------------------------------------------
        // 路由解析与同步
        // ---------------------------------------------------------------------
        function parseLocation() {
            var base = state.routeBase || '/cinema';
            var pathname = (window.location.pathname || base).replace(/\/+$/, '') || '/';
            var search = new URLSearchParams(window.location.search || '');
            var sub = '';
            if (pathname === base) {
                sub = '';
            } else if (pathname.indexOf(base + '/') === 0) {
                sub = pathname.slice(base.length + 1).split('/')[0];
            }
            if (sub === 'play') {
                return {
                    view: 'play',
                    params: {
                        source: search.get('source') || '',
                        id: search.get('id') || '',
                        title: search.get('title') || '',
                        year: search.get('year') || '',
                        poster: search.get('poster') || '',
                        kind: search.get('kind') || '',
                        ep: parseInt(search.get('ep') || '0', 10) || 0,
                        t: parseInt(search.get('t') || '0', 10) || 0
                    }
                };
            }
            if (sub === 'search') {
                return { view: 'search', q: search.get('q') || '' };
            }
            if (sub === 'library') {
                return { view: 'library' };
            }
            if (sub === 'watchlist') {
                return { view: 'watchlist' };
            }
            return { view: 'discover' };
        }

        function pushRouteUrl(subPath, queryObj) {
            if (isMobile || !window.history || !window.history.pushState) return;
            var base = state.routeBase || '/cinema';
            var url = subPath ? base + '/' + subPath : base;
            if (queryObj) {
                var qs = new URLSearchParams();
                Object.keys(queryObj).forEach(function (k) {
                    var v = queryObj[k];
                    if (v !== undefined && v !== null && String(v) !== '') {
                        qs.set(k, String(v));
                    }
                });
                var qStr = qs.toString();
                if (qStr) url += '?' + qStr;
            }
            try {
                if (window.location.pathname + window.location.search !== url) {
                    window.history.pushState({ cinemaView: subPath || 'discover' }, '', url);
                }
            } catch (_e) {}
        }

        // ---------------------------------------------------------------------
        // 主容器搭建
        // ---------------------------------------------------------------------
        var rootEl = document.createElement('div');
        rootEl.className = 'usdfan-cinema-root';
        container.innerHTML = '';
        if (isMobile) {
            var mbWrap = document.createElement('div');
            mbWrap.className = 'ls-mb-cinema' + (ownNavbar ? ' has-own-nav' : '');
            mbWrap.appendChild(rootEl);
            container.appendChild(mbWrap);
        } else {
            container.appendChild(rootEl);
        }

        function renderLoadingSkeleton() {
            rootEl.innerHTML =
                '<div class="cn-skel cn-skel-spot"></div>' +
                '<div class="cn-grid">' +
                '<div class="cn-skel cn-skel-card"></div>'.repeat(6) +
                '</div>';
        }

        function renderLoginGate() {
            var title = (state.config && state.config.title) || '影视中心';
            rootEl.innerHTML =
                '<section class="cn-gate">' +
                    '<div class="cn-gate-mark">' +
                        '<svg viewBox="0 0 24 24" width="26" height="26" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>' +
                    '</div>' +
                    '<h1>登录后进入' + esc(title) + '</h1>' +
                    '<p>登录后即可使用多源聚合搜索、M3U8 智能去广告播放，并在电脑端与手机端自动同步收藏片单与观影进度。</p>' +
                    '<button type="button" class="cn-btn-primary" data-open-login>立即登录</button>' +
                '</section>';
        }

        function renderTopbarHtml() {
            var title = (state.config && state.config.title) || '影视中心';
            var v = state.view;
            var adminBtn = state.isAdmin
                ? '<button type="button" class="cn-icon-btn" data-open-ping title="检测内置与自定义播放源状态" aria-label="检测播放源状态">' +
                    '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 12h-4l-3 9L9 3l-3 9H2"/></svg>' +
                  '</button>'
                : '';

            var inner =
                '<header class="cn-topbar">' +
                    '<div class="cn-topbar-left">' +
                        '<a href="javascript:void(0)" class="cn-brand" data-nav="discover">' +
                            '<span class="cn-brand-mark"><svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg></span>' +
                            '<span>' + esc(title) + '</span>' +
                        '</a>' +
                        '<nav class="cn-seg" aria-label="影院视图切换">' +
                            '<button type="button" class="cn-seg-item' + (v === 'discover' ? ' is-active' : '') + '" data-nav="discover">发现</button>' +
                            '<button type="button" class="cn-seg-item' + (v === 'library' ? ' is-active' : '') + '" data-nav="library">片库直览</button>' +
                            '<button type="button" class="cn-seg-item' + (v === 'watchlist' ? ' is-active' : '') + '" data-nav="watchlist">我的片单</button>' +
                        '</nav>' +
                    '</div>' +
                    '<div class="cn-topbar-right">' +
                        '<form class="cn-search-wrap" data-search-form>' +
                            '<div class="cn-search-box">' +
                                '<svg class="cn-search-icon" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/></svg>' +
                                '<input type="search" class="cn-search-input" data-search-input placeholder="搜索片名、剧集或动漫..." value="' + esc(state.searchQuery) + '" autocomplete="off">' +
                                (state.searchQuery ? '<button type="button" class="cn-search-clear" data-search-clear aria-label="清空">✕</button>' : '') +
                            '</div>' +
                            '<div class="cn-search-drop" data-search-drop hidden></div>' +
                        '</form>' +
                        adminBtn +
                    '</div>' +
                '</header>';

            return isMobile && ownNavbar ? '<div class="cn-mb-header">' + inner + '</div>' : inner;
        }

        function renderShell() {
            if (!state.loggedIn) {
                renderLoginGate();
                return;
            }
            rootEl.innerHTML = renderTopbarHtml() + '<div class="cn-main" id="cnMain"></div>';
            renderSearchDropdown();
            renderMainView();
        }

        function renderSearchDropdown() {
            var drop = rootEl.querySelector('[data-search-drop]');
            if (!drop) return;
            if (!state.searchHistory || state.searchHistory.length === 0) {
                drop.innerHTML = '<div class="cn-drop-head"><span>输入片名按回车聚合搜索全部已启用播放源</span></div>';
                return;
            }
            var pills = state.searchHistory.map(function (kw) {
                return '<button type="button" class="cn-history-item" data-history-pick="' + esc(kw) + '">' +
                    '<span>' + esc(kw) + '</span>' +
                '</button>';
            }).join('');
            drop.innerHTML =
                '<div class="cn-drop-head">' +
                    '<span>最近搜索</span>' +
                    '<button type="button" class="cn-link-btn" data-history-clear>清空</button>' +
                '</div>' +
                '<div class="cn-history-list">' + pills + '</div>';
        }

        function updateTopbarActive() {
            var navBtns = rootEl.querySelectorAll('[data-nav]');
            for (var i = 0; i < navBtns.length; i++) {
                var target = navBtns[i].getAttribute('data-nav');
                if (navBtns[i].classList.contains('cn-seg-item')) {
                    navBtns[i].classList.toggle('is-active', target === state.view);
                }
            }
            var inp = rootEl.querySelector('[data-search-input]');
            if (inp && document.activeElement !== inp) {
                inp.value = state.searchQuery || '';
            }
        }

        // ---------------------------------------------------------------------
        // 视图 1：发现页（豆瓣热榜 + 分类筛选 + 继续观看）
        // ---------------------------------------------------------------------
        function renderContinueHtml() {
            if (!state.records || state.records.length === 0) return '';
            var cards = state.records.slice(0, 10).map(function (r) {
                var epText = r.episode_name ? r.episode_name : ('第 ' + (Number(r.episode_index || 0) + 1) + ' 集');
                var timeText = r.position_sec > 0 ? ' · ' + formatClock(r.position_sec) : '';
                var pct = Math.max(4, Math.min(100, Number(r.progress_pct) || 0));
                return '<article class="cn-continue-card" data-play-direct="1" data-source="' + esc(r.source) +
                    '" data-id="' + esc(r.id) + '" data-title="' + esc(r.title) +
                    '" data-year="' + esc(r.year) + '" data-poster="' + esc(r.poster) +
                    '" data-ep="' + esc(r.episode_index) + '" data-t="' + esc(r.position_sec) + '">' +
                    '<div class="cn-continue-thumb">' + renderPosterTag(r.poster, r.title, 'cn-poster-img') + '</div>' +
                    '<div class="cn-continue-info">' +
                        '<div>' +
                            '<div class="cn-continue-name">' + esc(r.title) + '</div>' +
                            '<div class="cn-continue-meta">' + esc(epText + timeText) + '</div>' +
                        '</div>' +
                        '<div class="cn-progress-bar"><div class="cn-progress-fill" style="width:' + pct + '%"></div></div>' +
                    '</div>' +
                    '<button type="button" class="cn-continue-del" data-del-record="1" data-source="' + esc(r.source) + '" data-id="' + esc(r.id) + '" title="移除记录" aria-label="移除记录">✕</button>' +
                '</article>';
            }).join('');

            return '<section class="cn-section">' +
                '<div class="cn-section-head">' +
                    '<h2 class="cn-section-title">继续观看</h2>' +
                    '<button type="button" class="cn-link-btn" data-nav="watchlist" data-watch-tab="records">全部记录</button>' +
                '</div>' +
                '<div class="cn-continue-rail">' + cards + '</div>' +
            '</section>';
        }

        function renderDoubanCardHtml(item) {
            var metaParts = [];
            if (item.year) metaParts.push(esc(item.year));
            if (item.rate) metaParts.push('<span class="cn-card-score">' + esc(item.rate) + ' 分</span>');
            var meta = metaParts.length ? metaParts.join(' · ') : '热门精选';

            return '<article class="cn-card" data-play-match="1" data-title="' + esc(item.title) +
                '" data-year="' + esc(item.year) + '" data-poster="' + esc(item.poster) +
                '" data-kind="' + esc(item.kind || 'movie') + '" data-douban="' + esc(item.id || '') + '">' +
                '<div class="cn-poster-box">' + renderPosterTag(item.poster, item.title, 'cn-poster-img') + '</div>' +
                '<div class="cn-card-title">' + esc(item.title) + '</div>' +
                '<div class="cn-card-meta">' + meta + '</div>' +
            '</article>';
        }

        function renderVodCardHtml(item, extraGroup) {
            var metaParts = [];
            if (item.year) metaParts.push(esc(item.year));
            if (item.remarks) metaParts.push(esc(item.remarks));
            else if (item.episode_count > 1) metaParts.push('共 ' + item.episode_count + ' 集');
            if (extraGroup && extraGroup.sourcesCount > 1) {
                metaParts.push('<span class="cn-card-score">' + extraGroup.sourcesCount + ' 源可用</span>');
            } else if (item.source_name) {
                metaParts.push(esc(item.source_name));
            }
            return '<article class="cn-card" data-play-direct="1" data-source="' + esc(item.source) +
                '" data-id="' + esc(item.id) + '" data-title="' + esc(item.title) +
                '" data-year="' + esc(item.year) + '" data-poster="' + esc(item.poster) + '">' +
                '<div class="cn-poster-box">' + renderPosterTag(item.poster, item.title, 'cn-poster-img') + '</div>' +
                '<div class="cn-card-title">' + esc(item.title) + '</div>' +
                '<div class="cn-card-meta">' + (metaParts.join(' · ') || '高清资源') + '</div>' +
            '</article>';
        }

        function renderDiscoverView(main) {
            var html = '';

            if (state.discoverMode === 'home') {
                if (!state.doubanHome && state.doubanLoading) {
                    main.innerHTML =
                        '<div class="cn-skel cn-skel-spot"></div>' +
                        '<div class="cn-grid">' + '<div class="cn-skel cn-skel-card"></div>'.repeat(12) + '</div>';
                    return;
                }

                if (state.doubanDegraded) {
                    html += '<div class="cn-notice-bar">' +
                        '<span>当前豆瓣榜单连接超时，已自动为您切换为片库直览数据。</span>' +
                        '<button type="button" class="cn-btn-secondary" data-retry-douban>重试豆瓣榜单</button>' +
                    '</div>';
                    main.innerHTML = html + '<div id="cnDegradedLib"></div>';
                    renderLibraryInner(main.querySelector('#cnDegradedLib'));
                    return;
                }

                var spot = state.doubanHome && state.doubanHome.spotlight;
                if (spot && spot.title) {
                    var sMeta = [];
                    if (spot.year) sMeta.push(esc(spot.year));
                    if (spot.rate) sMeta.push('<span class="cn-spotlight-score">' + esc(spot.rate) + ' 分</span>');
                    var cleanSub = String(spot.subtitle || '').trim();
                    if (spot.year && cleanSub.indexOf(spot.year) === 0) {
                        cleanSub = cleanSub.slice(spot.year.length).replace(/^\s*\/\s*/, '').trim();
                    }
                    if (cleanSub) sMeta.push(esc(cleanSub));

                    var ambientSrc = safeUrl(spot.backdrop || spot.poster);
                    var ambientHtml = ambientSrc
                        ? '<img class="cn-spotlight-ambient" src="' + esc(posterDataCache[ambientSrc] || formatPosterUrl(ambientSrc)) +
                            '" data-poster-orig="' + esc(ambientSrc) + '" alt="" referrerpolicy="no-referrer">'
                        : '';

                    html += '<section class="cn-spotlight">' +
                        ambientHtml +
                        '<div class="cn-spotlight-copy">' +
                            '<h1 class="cn-spotlight-title">' + esc(spot.title) + '</h1>' +
                            '<p class="cn-spotlight-meta">' + sMeta.join(' · ') + '</p>' +
                            '<p class="cn-spotlight-sub">自动匹配内置高清无广告线路，点击即可进入放映厅。</p>' +
                            '<button type="button" class="cn-btn-primary" data-play-match="1" data-title="' + esc(spot.title) +
                                '" data-year="' + esc(spot.year || '') + '" data-poster="' + esc(spot.poster || '') +
                                '" data-kind="' + esc(spot.kind || 'movie') + '" data-douban="' + esc(spot.id || '') + '">' +
                                '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>' +
                                '<span>立即播放</span>' +
                            '</button>' +
                        '</div>' +
                        '<div class="cn-spotlight-poster">' + renderPosterTag(spot.poster, spot.title, 'cn-poster-img') + '</div>' +
                    '</section>';
                }

                html += renderContinueHtml();

                var rails = (state.doubanHome && state.doubanHome.rails) || [];
                for (var r = 0; r < rails.length; r++) {
                    var rail = rails[r];
                    if (!rail.items || rail.items.length === 0) continue;
                    html += '<section class="cn-section">' +
                        '<div class="cn-section-head">' +
                            '<h2 class="cn-section-title">' + esc(rail.title) + '</h2>' +
                            '<button type="button" class="cn-link-btn" data-browse-tab="' + esc(rail.key) + '">更多筛选</button>' +
                        '</div>' +
                        '<div class="cn-grid">' +
                            rail.items.slice(0, 12).map(renderDoubanCardHtml).join('') +
                        '</div>' +
                    '</section>';
                }
                main.innerHTML = html || '<div class="cn-empty"><p>暂无推荐片单，请切换片库直览查看最新更新。</p><button type="button" class="cn-btn-primary" data-nav="library">进入片库直览</button></div>';
                return;
            }

            // 分类多维筛选模式
            var tagList = DOUBAN_TAG_MAP[state.doubanTab] || ['全部'];
            html += '<div class="cn-filter-bar">' +
                '<div class="cn-seg">' +
                    '<button type="button" class="cn-seg-item" data-discover-home>精选首页</button>' +
                    '<button type="button" class="cn-seg-item' + (state.doubanTab === 'movie' ? ' is-active' : '') + '" data-browse-tab="movie">电影</button>' +
                    '<button type="button" class="cn-seg-item' + (state.doubanTab === 'tv' ? ' is-active' : '') + '" data-browse-tab="tv">剧集</button>' +
                    '<button type="button" class="cn-seg-item' + (state.doubanTab === 'anime' ? ' is-active' : '') + '" data-browse-tab="anime">动漫</button>' +
                    '<button type="button" class="cn-seg-item' + (state.doubanTab === 'variety' ? ' is-active' : '') + '" data-browse-tab="variety">综艺</button>' +
                '</div>' +
                '<div class="cn-select-row">' +
                    '<select class="cn-select" data-db-filter="tag" aria-label="类型">' +
                        tagList.map(function (t) { return '<option value="' + esc(t) + '"' + (state.doubanTag === t ? ' selected' : '') + '>分类：' + esc(t) + '</option>'; }).join('') +
                    '</select>' +
                    '<select class="cn-select" data-db-filter="region" aria-label="地区">' +
                        DOUBAN_REGIONS.map(function (r) { return '<option value="' + esc(r) + '"' + (state.doubanRegion === r ? ' selected' : '') + '>地区：' + esc(r) + '</option>'; }).join('') +
                    '</select>' +
                    '<select class="cn-select" data-db-filter="year" aria-label="年份">' +
                        DOUBAN_YEARS.map(function (y) { return '<option value="' + esc(y) + '"' + (state.doubanYear === y ? ' selected' : '') + '>年份：' + esc(y) + '</option>'; }).join('') +
                    '</select>' +
                    '<select class="cn-select" data-db-filter="sort" aria-label="排序">' +
                        '<option value="U"' + (state.doubanSort === 'U' ? ' selected' : '') + '>排序：综合热度</option>' +
                        '<option value="R"' + (state.doubanSort === 'R' ? ' selected' : '') + '>排序：最新上映</option>' +
                        '<option value="S"' + (state.doubanSort === 'S' ? ' selected' : '') + '>排序：评分最高</option>' +
                    '</select>' +
                '</div>' +
            '</div>';

            if (state.doubanLoading && state.doubanItems.length === 0) {
                html += '<div class="cn-grid">' + '<div class="cn-skel cn-skel-card"></div>'.repeat(12) + '</div>';
            } else if (state.doubanItems.length === 0) {
                html += '<div class="cn-empty"><p>当前筛选条件下暂无影片。</p></div>';
            } else {
                html += '<div class="cn-grid">' + state.doubanItems.map(renderDoubanCardHtml).join('') + '</div>';
                if (state.doubanHasMore) {
                    html += '<div class="cn-load-more"><button type="button" class="cn-btn-secondary" data-db-more>' +
                        (state.doubanLoading ? '加载中...' : '加载更多') + '</button></div>';
                }
            }
            main.innerHTML = html;
        }

        function loadDoubanHome(force) {
            if (state.doubanHome && !force) {
                renderMainView();
                return;
            }
            state.doubanLoading = true;
            state.doubanDegraded = false;
            renderMainView();
            api('douban_home', {}).then(function (res) {
                state.doubanLoading = false;
                if (res && res.code === 1 && res.data && !res.data.degraded) {
                    state.doubanHome = res.data;
                    state.doubanDegraded = false;
                } else {
                    state.doubanDegraded = true;
                    loadLibrary(false);
                }
                if (state.view === 'discover') renderMainView();
            }).catch(function () {
                state.doubanLoading = false;
                state.doubanDegraded = true;
                loadLibrary(false);
                if (state.view === 'discover') renderMainView();
            });
        }

        function loadDoubanList(append) {
            if (!append) {
                state.doubanStart = 0;
                state.doubanItems = [];
            }
            state.doubanLoading = true;
            renderMainView();
            api('douban_list', {
                tab: state.doubanTab,
                tag: state.doubanTag,
                region: state.doubanRegion,
                year: state.doubanYear,
                sort: state.doubanSort,
                start: state.doubanStart,
                limit: 24
            }).then(function (res) {
                state.doubanLoading = false;
                if (res && res.code === 1 && res.data) {
                    var list = res.data.items || [];
                    state.doubanItems = append ? state.doubanItems.concat(list) : list;
                    state.doubanStart = state.doubanItems.length;
                    state.doubanHasMore = !!res.data.has_more;
                } else {
                    toast((res && res.msg) || '豆瓣分类加载失败，请稍后重试', 'error');
                }
                if (state.view === 'discover') renderMainView();
            }).catch(function () {
                state.doubanLoading = false;
                toast('网络异常，无法加载榜单', 'error');
                if (state.view === 'discover') renderMainView();
            });
        }

        // ---------------------------------------------------------------------
        // 视图 2：片库直览（高可用兜底 + 直接浏览内置资源站片库）
        // ---------------------------------------------------------------------
        function renderLibraryInner(target) {
            if (!target) return;
            var srcOpts = state.sources.map(function (s) {
                return '<option value="' + esc(s.key) + '"' + (state.libSource === s.key ? ' selected' : '') + '>片源：' + esc(s.name) + '</option>';
            }).join('');
            var catOpts = '<option value="all"' + (state.libTypeId === 'all' ? ' selected' : '') + '>全部分类</option>' +
                state.libCategories.map(function (c) {
                    return '<option value="' + esc(c.id) + '"' + (String(state.libTypeId) === String(c.id) ? ' selected' : '') + '>' + esc(c.name) + '</option>';
                }).join('');

            var html = '<div class="cn-filter-bar">' +
                '<h2 class="cn-section-title">片库直览</h2>' +
                '<div class="cn-select-row">' +
                    '<select class="cn-select" data-lib-source aria-label="选择资源站">' + srcOpts + '</select>' +
                    '<select class="cn-select" data-lib-cat aria-label="选择分类">' + catOpts + '</select>' +
                '</div>' +
            '</div>';

            if (state.libLoading && state.libItems.length === 0) {
                html += '<div class="cn-grid">' + '<div class="cn-skel cn-skel-card"></div>'.repeat(12) + '</div>';
            } else if (state.libItems.length === 0) {
                html += '<div class="cn-empty"><p>当前源暂无片单数据，请尝试切换上方其他播放源。</p></div>';
            } else {
                html += '<div class="cn-grid">' + state.libItems.map(function (it) { return renderVodCardHtml(it); }).join('') + '</div>';
                if (state.libPage < state.libPageCount) {
                    html += '<div class="cn-load-more"><button type="button" class="cn-btn-secondary" data-lib-more>' +
                        (state.libLoading ? '加载中...' : '加载下一页') + '</button></div>';
                }
            }
            target.innerHTML = html;
        }

        function loadLibrary(append) {
            if (!state.libSource) {
                state.libSource = state.config.default_library_source || (state.sources[0] && state.sources[0].key) || '';
            }
            if (!append) {
                state.libPage = 1;
                state.libItems = [];
            }
            state.libLoading = true;
            if (state.view === 'library' || state.doubanDegraded) renderMainView();

            api('library_list', {
                source: state.libSource,
                type_id: state.libTypeId === 'all' ? '' : state.libTypeId,
                page: state.libPage
            }).then(function (res) {
                state.libLoading = false;
                if (res && res.code === 1 && res.data) {
                    var d = res.data;
                    state.libCategories = d.categories || state.libCategories;
                    state.libPageCount = Number(d.pagecount) || 1;
                    var list = d.items || [];
                    state.libItems = append ? state.libItems.concat(list) : list;
                } else {
                    toast((res && res.msg) || '片库加载失败', 'error');
                }
                if (state.view === 'library' || state.doubanDegraded) renderMainView();
            }).catch(function () {
                state.libLoading = false;
                if (state.view === 'library' || state.doubanDegraded) renderMainView();
            });
        }

        // ---------------------------------------------------------------------
        // 视图 3：前端并发多源聚合流式搜索
        // ---------------------------------------------------------------------
        function rebuildSearchGroups() {
            var filtered = state.searchRawResults;
            if (state.searchSourceFilter !== 'all') {
                filtered = filtered.filter(function (it) { return it.source === state.searchSourceFilter; });
            }
            var map = Object.create(null);
            var order = [];
            var qNorm = normTitle(state.searchQuery);

            for (var i = 0; i < filtered.length; i++) {
                var item = filtered[i];
                var key = normTitle(item.title) + '|' + (item.year || '');
                if (!map[key]) {
                    map[key] = {
                        primary: item,
                        items: [item],
                        exact: normTitle(item.title) === qNorm ? 2 : (normTitle(item.title).indexOf(qNorm) !== -1 ? 1 : 0)
                    };
                    order.push(key);
                } else {
                    map[key].items.push(item);
                    var curPrimary = map[key].primary;
                    if ((item.episode_count || 0) > (curPrimary.episode_count || 0)) {
                        map[key].primary = item;
                    }
                    // 优先保留有效 HTTPS 海报，避免部分源空图或 HTTP 混合内容导致灰框
                    var pNow = String(map[key].primary.poster || '');
                    var pCand = String(item.poster || '');
                    if ((!pNow || pNow.indexOf('https://') !== 0) && pCand.indexOf('https://') === 0) {
                        map[key].primary = Object.assign({}, map[key].primary, { poster: pCand });
                    }
                }
            }

            state.searchGroups = order.map(function (k) {
                var g = map[k];
                return {
                    primary: g.primary,
                    items: g.items,
                    sourcesCount: g.items.length,
                    exact: g.exact
                };
            }).sort(function (a, b) {
                if (b.exact !== a.exact) return b.exact - a.exact;
                return b.sourcesCount - a.sourcesCount;
            });
        }

        function runSearch(keyword) {
            var kw = String(keyword || '').trim();
            state.searchQuery = kw;
            state.view = 'search';
            state.searchSourceFilter = 'all';
            pushRouteUrl('search', kw ? { q: kw } : {});
            updateTopbarActive();
            if (!kw) {
                state.searchRawResults = [];
                state.searchGroups = [];
                state.searchPending = false;
                renderMainView();
                return;
            }

            // 记录云端搜索历史
            api('history_add', { keyword: kw }).then(function (res) {
                if (res && res.code === 1 && res.data && Array.isArray(res.data.items)) {
                    state.searchHistory = res.data.items;
                    renderSearchDropdown();
                }
            }).catch(function () {});

            var runId = ++state.searchRunId;
            state.searchRawResults = [];
            state.searchGroups = [];
            state.searchResponded = 0;
            state.searchTotalSources = state.sources.length;
            state.searchPending = true;
            renderMainView();

            runPool(state.sources, 5, function (src) {
                return api('search_one', { source: src.key, q: kw, page: 1 }).then(function (res) {
                    if (destroyed || runId !== state.searchRunId) return;
                    state.searchResponded++;
                    if (res && res.code === 1 && res.data && Array.isArray(res.data.items)) {
                        for (var i = 0; i < res.data.items.length; i++) {
                            state.searchRawResults.push(res.data.items[i]);
                        }
                        rebuildSearchGroups();
                    }
                    if (state.view === 'search') renderMainView();
                }).catch(function () {
                    if (destroyed || runId !== state.searchRunId) return;
                    state.searchResponded++;
                    if (state.view === 'search') renderMainView();
                });
            }).then(function () {
                if (destroyed || runId !== state.searchRunId) return;
                state.searchPending = false;
                if (state.view === 'search') renderMainView();
            });
        }

        function renderSearchView(main) {
            var kw = state.searchQuery;
            var statusText = state.searchPending
                ? '正在并发检索 ' + state.searchResponded + ' / ' + state.searchTotalSources + ' 个源 · 已汇总 ' + state.searchGroups.length + ' 部影片'
                : '共检索 ' + state.searchTotalSources + ' 个播放源 · 找到 ' + state.searchGroups.length + ' 部影片';

            var srcOpts = '<option value="all"' + (state.searchSourceFilter === 'all' ? ' selected' : '') + '>全部播放源</option>' +
                state.sources.map(function (s) {
                    return '<option value="' + esc(s.key) + '"' + (state.searchSourceFilter === s.key ? ' selected' : '') + '>' + esc(s.name) + '</option>';
                }).join('');

            var html = '<div class="cn-search-status">' +
                '<div>' +
                    '<h2 class="cn-section-title">搜索「' + esc(kw || '全部') + '」</h2>' +
                    '<div class="cn-section-sub">' + esc(statusText) + '</div>' +
                '</div>' +
                '<select class="cn-select" data-search-src-filter aria-label="按源筛选">' + srcOpts + '</select>' +
            '</div>';

            if (!kw) {
                html += '<div class="cn-empty"><p>请在上方输入片名或关键词开始全源搜索。</p></div>';
            } else if (state.searchGroups.length === 0 && state.searchPending) {
                html += '<div class="cn-grid">' + '<div class="cn-skel cn-skel-card"></div>'.repeat(6) + '</div>';
            } else if (state.searchGroups.length === 0) {
                html += '<div class="cn-empty"><p>未能匹配到相关影片，建议缩短片名关键词再试。</p></div>';
            } else {
                html += '<div class="cn-grid">' + state.searchGroups.map(function (g, idx) {
                    var it = g.primary;
                    var metaParts = [];
                    if (it.year) metaParts.push(esc(it.year));
                    if (it.remarks) metaParts.push(esc(it.remarks));
                    else if (it.episode_count > 1) metaParts.push('共 ' + it.episode_count + ' 集');
                    metaParts.push('<span class="cn-card-score">' + (g.sourcesCount > 1 ? g.sourcesCount + ' 源可选' : esc(it.source_name)) + '</span>');

                    return '<article class="cn-card" data-play-group="' + idx + '">' +
                        '<div class="cn-poster-box">' + renderPosterTag(it.poster, it.title, 'cn-poster-img') + '</div>' +
                        '<div class="cn-card-title">' + esc(it.title) + '</div>' +
                        '<div class="cn-card-meta">' + metaParts.join(' · ') + '</div>' +
                    '</article>';
                }).join('') + '</div>';
            }
            main.innerHTML = html;
        }

        // ---------------------------------------------------------------------
        // 视图 4：我的片单（云端收藏 + 观看历史）
        // ---------------------------------------------------------------------
        function loadWatchlist() {
            state.watchLoaded = false;
            Promise.all([
                api('favorites_list', { limit: 100 }),
                api('records_list', { limit: 60 })
            ]).then(function (arr) {
                if (arr[0] && arr[0].code === 1 && arr[0].data) state.favorites = arr[0].data.items || [];
                if (arr[1] && arr[1].code === 1 && arr[1].data) state.records = arr[1].data.items || [];
                state.watchLoaded = true;
                if (state.view === 'watchlist') renderMainView();
            }).catch(function () {
                state.watchLoaded = true;
                if (state.view === 'watchlist') renderMainView();
            });
        }

        function renderWatchlistView(main) {
            var isFav = state.watchTab === 'favorites';
            var html = '<div class="cn-filter-bar">' +
                '<div class="cn-seg">' +
                    '<button type="button" class="cn-seg-item' + (isFav ? ' is-active' : '') + '" data-watch-tab="favorites">我的收藏 (' + state.favorites.length + ')</button>' +
                    '<button type="button" class="cn-seg-item' + (!isFav ? ' is-active' : '') + '" data-watch-tab="records">观看历史 (' + state.records.length + ')</button>' +
                '</div>' +
                (!isFav && state.records.length > 0
                    ? '<button type="button" class="cn-btn-secondary" data-clear-records>清空历史</button>'
                    : '') +
            '</div>';

            if (!state.watchLoaded) {
                html += '<div class="cn-grid">' + '<div class="cn-skel cn-skel-card"></div>'.repeat(6) + '</div>';
            } else if (isFav) {
                if (state.favorites.length === 0) {
                    html += '<div class="cn-empty"><p>还没有收藏影片，在播放页点击收藏即可自动同步到这里。</p></div>';
                } else {
                    html += '<div class="cn-grid">' + state.favorites.map(function (f) {
                        return renderVodCardHtml({
                            source: f.source,
                            id: f.id,
                            title: f.title,
                            poster: f.poster,
                            year: f.year,
                            remarks: f.remarks,
                            source_name: ''
                        });
                    }).join('') + '</div>';
                }
            } else {
                if (state.records.length === 0) {
                    html += '<div class="cn-empty"><p>还没有观影记录，挑选一部影片开始放映吧。</p></div>';
                } else {
                    html += '<div class="cn-grid">' + state.records.map(function (r) {
                        var epText = r.episode_name || ('第 ' + (Number(r.episode_index || 0) + 1) + ' 集');
                        return '<article class="cn-card" data-play-direct="1" data-source="' + esc(r.source) +
                            '" data-id="' + esc(r.id) + '" data-title="' + esc(r.title) +
                            '" data-year="' + esc(r.year) + '" data-poster="' + esc(r.poster) +
                            '" data-ep="' + esc(r.episode_index) + '" data-t="' + esc(r.position_sec) + '">' +
                            '<div class="cn-poster-box">' + renderPosterTag(r.poster, r.title, 'cn-poster-img') + '</div>' +
                            '<div class="cn-card-title">' + esc(r.title) + '</div>' +
                            '<div class="cn-card-meta">' + esc(epText) + ' · ' + formatClock(r.position_sec) + '</div>' +
                        '</article>';
                    }).join('') + '</div>';
                }
            }
            main.innerHTML = html;
        }

        // ---------------------------------------------------------------------
        // 视图 5：深炭黑放映舞台与播放页（自动匹配、测速优选、去广告、选集、换源）
        // ---------------------------------------------------------------------
        function destroyPlayer() {
            if (playerInstance) {
                playerInstance.destroy();
                playerInstance = null;
            }
            if (state.lightsOut) setLightsOut(false);
        }

        function ensurePlayerScripts() {
            return Promise.all([
                window.UsdfanCinemaAdFilter ? Promise.resolve() : loadScriptOnce(assetBase + 'adfilter.js?v=' + ver),
                window.UsdfanCinemaPlayer ? Promise.resolve() : loadScriptOnce(assetBase + 'player.js?v=' + ver),
                window.Hls ? Promise.resolve() : loadScriptOnce(assetBase + 'vendor/hls.min.js?v=' + ver)
            ]);
        }

        function openPlay(params, preloadedSources) {
            destroyPlayer();
            var runId = ++state.playRunId;
            state.view = 'play';
            state.playParams = params || {};
            state.playDetail = null;
            state.playSources = Array.isArray(preloadedSources) ? preloadedSources.slice() : [];
            state.playSpeedMap = Object.create(null);
            state.playEpIndex = Number(params.ep) || 0;
            state.playEpReversed = false;
            state.playDockTab = 'episodes';
            state.playError = '';
            state.playAdStats = null;
            state.playFavorited = false;
            state.playSkipConfig = { enabled: false, intro_sec: 0, outro_sec: 0 };
            state.playLoadingMsg = params.source && params.id
                ? '正在加载播放线路...'
                : '正在多源并发匹配并测速优选...';

            pushRouteUrl('play', {
                source: params.source || '',
                id: params.id || '',
                title: params.title || '',
                year: params.year || '',
                kind: params.kind || '',
                ep: params.ep || ''
            });
            updateTopbarActive();
            renderMainView();

            ensurePlayerScripts().then(function () {
                if (destroyed || runId !== state.playRunId) return;
                if (params.source && params.id) {
                    return startDirectPlay(runId, params);
                }
                return startMatchedPlay(runId, params);
            }).catch(function (err) {
                if (destroyed || runId !== state.playRunId) return;
                state.playError = (err && err.message) || '播放器组件加载失败';
                renderPlayView(rootEl.querySelector('#cnMain'));
            });
        }

        function startDirectPlay(runId, params) {
            return api('detail', { source: params.source, id: params.id }).then(function (res) {
                if (destroyed || runId !== state.playRunId) return;
                if (!res || res.code !== 1 || !res.data) {
                    state.playError = (res && res.msg) || '无法获取该影片播放地址';
                    renderPlayView(rootEl.querySelector('#cnMain'));
                    return;
                }
                var detail = res.data;
                state.playDetail = detail;
                state.playFavorited = !!detail.favorited;
                state.playSkipConfig = detail.skip_config || { enabled: false, intro_sec: 0, outro_sec: 0 };
                if (!state.playSources.some(function (s) { return s.source === detail.source && s.id === detail.id; })) {
                    state.playSources.unshift(detail);
                }
                mountAndPlayCurrentEpisode(Number(params.t) || 0);

                // 后台并发补充其他可换源
                if (detail.title && state.playSources.length <= 1) {
                    discoverAlternateSources(runId, detail.title, detail.year, detail.episode_count > 1 ? 'tv' : 'movie');
                }
            });
        }

        function startMatchedPlay(runId, params) {
            var title = String(params.title || '').trim();
            if (!title) {
                state.playError = '缺少片名或源参数';
                renderPlayView(rootEl.querySelector('#cnMain'));
                return;
            }
            var targetNorm = normTitle(title);
            var targetYear = String(params.year || '').trim();
            var targetKind = String(params.kind || '').trim();
            var matched = [];

            return runPool(state.sources, 5, function (src) {
                return api('search_one', { source: src.key, q: title, page: 1 }).then(function (res) {
                    if (destroyed || runId !== state.playRunId) return;
                    if (!res || res.code !== 1 || !res.data || !Array.isArray(res.data.items)) return;
                    var list = res.data.items;
                    for (var i = 0; i < list.length; i++) {
                        var it = list[i];
                        var itNorm = normTitle(it.title);
                        var exactTitle = itNorm === targetNorm || itNorm.indexOf(targetNorm) === 0;
                        if (!exactTitle) continue;
                        var yearOk = !targetYear || !it.year || it.year === targetYear;
                        var kindOk = !targetKind ||
                            (targetKind === 'movie' && (it.episode_count || 1) <= 2) ||
                            (targetKind === 'tv' && (it.episode_count || 1) >= 1);
                        if (yearOk && kindOk) {
                            matched.push(it);
                            break;
                        }
                    }
                }).catch(function () {});
            }).then(function () {
                if (destroyed || runId !== state.playRunId) return;
                if (matched.length === 0) {
                    state.playError = '内置播放源暂未收录《' + title + '》，建议点上方搜索手动查看相似结果。';
                    renderPlayView(rootEl.querySelector('#cnMain'));
                    return;
                }
                state.playSources = matched;

                // 自动测速优选前 4 路
                var shouldProbe = state.config.auto_optimize !== false && matched.length > 1 && window.Hls && window.UsdfanCinemaAdFilter;
                if (!shouldProbe) {
                    return selectSourceAndLoad(runId, matched[0], 0);
                }

                state.playLoadingMsg = '找到 ' + matched.length + ' 路片源，正在测速优选最快高清线路...';
                renderPlayView(rootEl.querySelector('#cnMain'));

                var candidates = matched.slice(0, 4);
                return Promise.all(candidates.map(function (item) {
                    var firstUrl = item.first_url || (item.episodes && item.episodes[0] && item.episodes[0].url) || '';
                    return window.UsdfanCinemaAdFilter.probeStreamQuality(window.Hls, firstUrl, 4000).then(function (info) {
                        state.playSpeedMap[item.source + ':' + item.id] = info;
                        return { item: item, info: info };
                    });
                })).then(function (probed) {
                    if (destroyed || runId !== state.playRunId) return;
                    probed.sort(function (a, b) {
                        if (a.info.ok !== b.info.ok) return a.info.ok ? -1 : 1;
                        if ((b.info.width || 0) !== (a.info.width || 0)) return (b.info.width || 0) - (a.info.width || 0);
                        return (b.info.speedKbps || 0) - (a.info.speedKbps || 0);
                    });
                    return selectSourceAndLoad(runId, probed[0].item, 0);
                });
            });
        }

        function discoverAlternateSources(runId, title, year, kind) {
            var targetNorm = normTitle(title);
            runPool(state.sources, 4, function (src) {
                if (state.playSources.some(function (s) { return s.source === src.key; })) return;
                return api('search_one', { source: src.key, q: title, page: 1 }).then(function (res) {
                    if (destroyed || runId !== state.playRunId) return;
                    if (!res || res.code !== 1 || !res.data || !Array.isArray(res.data.items)) return;
                    var hit = res.data.items.find(function (it) {
                        var sameTitle = normTitle(it.title) === targetNorm;
                        var sameYear = !year || !it.year || it.year === year;
                        var sameKind = !kind || (kind === 'movie' ? (it.episode_count || 1) <= 2 : true);
                        return sameTitle && sameYear && sameKind;
                    });
                    if (hit && !state.playSources.some(function (s) { return s.source === hit.source && s.id === hit.id; })) {
                        state.playSources.push(hit);
                        if (state.view === 'play' && state.playDockTab === 'sources') {
                            updatePlayDockBody();
                        }
                    }
                }).catch(function () {});
            });
        }

        function selectSourceAndLoad(runId, item, resumeSec) {
            return api('detail', { source: item.source, id: item.id }).then(function (res) {
                if (destroyed || runId !== state.playRunId) return;
                var detail = (res && res.code === 1 && res.data) ? res.data : item;
                if (!detail.poster && state.playParams && state.playParams.poster) {
                    detail.poster = state.playParams.poster;
                }
                state.playDetail = detail;
                state.playFavorited = !!detail.favorited;
                state.playSkipConfig = detail.skip_config || { enabled: false, intro_sec: 0, outro_sec: 0 };
                pushRouteUrl('play', {
                    source: detail.source,
                    id: detail.id,
                    title: detail.title,
                    ep: state.playEpIndex
                });
                mountAndPlayCurrentEpisode(resumeSec || 0);
            });
        }

        function mountAndPlayCurrentEpisode(resumeSec) {
            var detail = state.playDetail;
            if (!detail || !detail.episodes || detail.episodes.length === 0) {
                state.playError = '该影片暂无有效选集地址';
                renderPlayView(rootEl.querySelector('#cnMain'));
                return;
            }
            if (state.playEpIndex >= detail.episodes.length) state.playEpIndex = 0;
            state.playLoadingMsg = '';
            state.playError = '';
            state.playAdStats = null;

            var main = rootEl.querySelector('#cnMain');
            renderPlayView(main);

            var screenEl = main.querySelector('#cnPlayerMount');
            if (!screenEl) return;

            var ep = detail.episodes[state.playEpIndex];
            var hasNext = state.playEpIndex + 1 < detail.episodes.length;

            if (!playerInstance) {
                playerInstance = new window.UsdfanCinemaPlayer(screenEl, {
                    adMode: state.playAdMode,
                    skipConfig: state.playSkipConfig,
                    lightsOut: state.lightsOut,
                    hasNext: hasNext,
                    fetchBackendClean: state.config.backend_clean === false ? null : function (url, mode) {
                        return api('m3u8_clean', { url: url, mode: mode }).then(function (r) {
                            return r && r.code === 1 ? r.data : null;
                        });
                    },
                    onAdStats: function (stats) {
                        state.playAdStats = stats;
                        updateAdStatsDisplay();
                    },
                    onToggleLightsOut: function (on) {
                        setLightsOut(on);
                    },
                    onNextEpisode: function () {
                        if (state.playDetail && state.playEpIndex + 1 < state.playDetail.episodes.length) {
                            switchEpisode(state.playEpIndex + 1);
                        }
                    },
                    onRequestSwitchSource: function () {
                        state.playDockTab = 'sources';
                        updatePlayDockTabs();
                        updatePlayDockBody();
                    },
                    onProgress: function (posSec, durSec) {
                        saveWatchProgress(posSec, durSec);
                    }
                });
            } else {
                playerInstance.setSkipConfig(state.playSkipConfig);
            }

            // 查找云端断点续播（若外部未显式传入 resumeSec）
            var targetResume = Number(resumeSec) || 0;
            if (targetResume === 0) {
                var rec = state.records.find(function (r) {
                    return r.source === detail.source && r.id === detail.id && Number(r.episode_index) === state.playEpIndex;
                });
                if (rec && rec.position_sec > 5) targetResume = Number(rec.position_sec);
            }

            playerInstance.load(ep.url, {
                resumeTime: targetResume,
                hasNext: hasNext,
                autoplay: true
            });
            saveWatchProgress(targetResume, 0);
        }

        function switchEpisode(epIdx) {
            if (!state.playDetail || !state.playDetail.episodes[epIdx]) return;
            state.playEpIndex = epIdx;
            state.playAdStats = null;
            var ep = state.playDetail.episodes[epIdx];
            var hasNext = epIdx + 1 < state.playDetail.episodes.length;
            pushRouteUrl('play', {
                source: state.playDetail.source,
                id: state.playDetail.id,
                title: state.playDetail.title,
                ep: epIdx
            });
            if (playerInstance) {
                playerInstance.load(ep.url, { resumeTime: 0, hasNext: hasNext, autoplay: true });
            }
            var sub = rootEl.querySelector('.cn-dock-sub');
            if (sub) {
                sub.textContent = state.playDetail.source_name + ' · 正在播放 ' + ep.name;
            }
            updatePlayDockBody();
            saveWatchProgress(0, 0);
        }

        function saveWatchProgress(posSec, durSec) {
            var d = state.playDetail;
            if (!d || !state.loggedIn) return;
            var ep = (d.episodes && d.episodes[state.playEpIndex]) || { name: '' };
            var payload = {
                source: d.source,
                id: d.id,
                title: d.title,
                poster: d.poster || '',
                year: d.year || '',
                douban_id: d.douban_id || '',
                episode_index: state.playEpIndex,
                episode_name: ep.name || '',
                total_episodes: (d.episodes && d.episodes.length) || 1,
                position_sec: Math.max(0, Math.floor(posSec || 0)),
                duration_sec: Math.max(0, Math.floor(durSec || 0))
            };
            // 更新内存列表便于返回首页立即看到最新进度
            var pct = payload.duration_sec > 0 ? Math.min(100, Math.round((payload.position_sec / payload.duration_sec) * 100)) : 5;
            state.records = [Object.assign({ progress_pct: pct }, payload)].concat(
                state.records.filter(function (r) { return !(r.source === d.source && r.id === d.id); })
            ).slice(0, 40);

            api('record_save', payload).catch(function () {});
        }

        function probeAllPlaySources() {
            if (!window.Hls || !window.UsdfanCinemaAdFilter || state.playSources.length === 0) return;
            toast('正在检测各可用源的清晰度与实时速度...', 'info');
            runPool(state.playSources, 3, function (item) {
                var firstUrl = item.first_url || (item.episodes && item.episodes[0] && item.episodes[0].url) || '';
                return window.UsdfanCinemaAdFilter.probeStreamQuality(window.Hls, firstUrl, 4200).then(function (info) {
                    state.playSpeedMap[item.source + ':' + item.id] = info;
                    if (state.view === 'play' && state.playDockTab === 'sources') updatePlayDockBody();
                });
            });
        }

        function renderDockBodyHtml() {
            var d = state.playDetail;
            if (!d) {
                return '<div class="cn-ctrl-desc">' + esc(state.playLoadingMsg || '加载中...') + '</div>';
            }

            if (state.playDockTab === 'episodes') {
                var eps = d.episodes || [];
                var indices = eps.map(function (_e, i) { return i; });
                if (state.playEpReversed) indices.reverse();
                return '<div class="cn-ep-toolbar">' +
                    '<span>共 ' + eps.length + ' 集</span>' +
                    '<button type="button" class="cn-link-btn" data-toggle-ep-order>' + (state.playEpReversed ? '切为正序' : '切为倒序') + '</button>' +
                '</div>' +
                '<div class="cn-ep-grid">' +
                    indices.map(function (i) {
                        var active = i === state.playEpIndex ? ' is-active' : '';
                        return '<button type="button" class="cn-ep-btn' + active + '" data-pick-ep="' + i + '" title="' + esc(eps[i].name) + '">' + esc(eps[i].name) + '</button>';
                    }).join('') +
                '</div>';
            }

            if (state.playDockTab === 'sources') {
                var itemsHtml = state.playSources.map(function (s, idx) {
                    var active = s.source === d.source && s.id === d.id ? ' is-active' : '';
                    var speed = state.playSpeedMap[s.source + ':' + s.id];
                    var rightLabel = speed
                        ? (speed.ok ? esc(speed.quality + ' · ' + speed.speedLabel) : '超时')
                        : (active ? '当前线路' : '点击切换');
                    return '<button type="button" class="cn-src-item' + active + '" data-switch-source="' + idx + '">' +
                        '<div>' +
                            '<div class="cn-src-name">' + esc(s.source_name || s.source) + '</div>' +
                            '<div class="cn-src-meta">' + esc(s.remarks || ('共 ' + (s.episode_count || (s.episodes && s.episodes.length) || 1) + ' 集')) + '</div>' +
                        '</div>' +
                        '<div class="cn-src-speed">' + rightLabel + '</div>' +
                    '</button>';
                }).join('');

                return '<div class="cn-ep-toolbar">' +
                    '<span>可用源 ' + state.playSources.length + ' 路</span>' +
                    '<button type="button" class="cn-link-btn" data-probe-sources>一键测速</button>' +
                '</div>' +
                '<div class="cn-src-list">' + itemsHtml + '</div>';
            }

            // 去广告与跳过片头片尾面板
            var sc = state.playSkipConfig || { enabled: false, intro_sec: 0, outro_sec: 0 };
            var adStatText = '';
            if (state.playAdStats) {
                var st = state.playAdStats;
                if (st.removedBlocks > 0) {
                    adStatText = '本集已切除 ' + st.removedBlocks + ' 段广告（' + st.removedSegments + ' 切片 · 约省 ' + Math.round(st.removedSeconds) + ' 秒）' +
                        (st.usedBackendProxy ? ' · 后端文本清洗' : ' · 本地直连清洗');
                } else if (st.fallbackGuard) {
                    adStatText = '触发防误杀保护，已保留完整原始片段。';
                } else if (state.playAdMode !== 'off') {
                    adStatText = '当前线路流纯净，未检测到插播广告切片。';
                }
            }

            return '<div class="cn-ctrl-group">' +
                '<div class="cn-ctrl-label">M3U8 智能去广告</div>' +
                '<p class="cn-ctrl-desc">自动识别并切除资源站中途插入的切片广告，遇特殊片源可即时切换档位。</p>' +
                '<div class="cn-dark-seg">' +
                    '<button type="button" class="' + (state.playAdMode === 'smart' ? 'is-active' : '') + '" data-ad-mode="smart">智能切除</button>' +
                    '<button type="button" class="' + (state.playAdMode === 'gentle' ? 'is-active' : '') + '" data-ad-mode="gentle">温和兼容</button>' +
                    '<button type="button" class="' + (state.playAdMode === 'off' ? 'is-active' : '') + '" data-ad-mode="off">关闭</button>' +
                '</div>' +
                '<div class="cn-ad-stat-line" id="cnAdStatLine">' + esc(adStatText) + '</div>' +
            '</div>' +
            '<div class="cn-ctrl-group">' +
                '<div class="cn-skip-row">' +
                    '<span class="cn-ctrl-label" style="margin:0">自动跳过片头片尾</span>' +
                    '<input type="checkbox" id="cnSkipEnable"' + (sc.enabled ? ' checked' : '') + ' style="width:18px;height:18px;accent-color:#e03131;cursor:pointer">' +
                '</div>' +
                '<div class="cn-skip-inputs">' +
                    '<div class="cn-dark-field">' +
                        '<label for="cnSkipIntro">片头秒数</label>' +
                        '<input type="number" id="cnSkipIntro" min="0" max="1800" value="' + esc(sc.intro_sec || 0) + '">' +
                    '</div>' +
                    '<div class="cn-dark-field">' +
                        '<label for="cnSkipOutro">片尾提前秒数</label>' +
                        '<input type="number" id="cnSkipOutro" min="0" max="1800" value="' + esc(sc.outro_sec || 0) + '">' +
                    '</div>' +
                '</div>' +
                '<div class="cn-skip-quick">' +
                    '<button type="button" class="cn-btn-ghost-dark" data-mark-intro>设当前为片头</button>' +
                    '<button type="button" class="cn-btn-ghost-dark" data-mark-outro>设当前为片尾</button>' +
                '</div>' +
            '</div>';
        }

        function updateAdStatsDisplay() {
            var el = rootEl.querySelector('#cnAdStatLine');
            if (!el || !state.playAdStats) return;
            var st = state.playAdStats;
            if (st.removedBlocks > 0) {
                el.textContent = '本集已切除 ' + st.removedBlocks + ' 段广告（' + st.removedSegments + ' 切片 · 约省 ' + Math.round(st.removedSeconds) + ' 秒）' +
                    (st.usedBackendProxy ? ' · 后端文本清洗' : ' · 本地直连清洗');
            } else if (st.fallbackGuard) {
                el.textContent = '触发防误杀保护，已保留完整原始片段。';
            } else {
                el.textContent = '当前线路流纯净，未检测到插播广告切片。';
            }
        }

        function updatePlayDockTabs() {
            var tabs = rootEl.querySelectorAll('[data-dock-tab]');
            for (var i = 0; i < tabs.length; i++) {
                tabs[i].classList.toggle('is-active', tabs[i].getAttribute('data-dock-tab') === state.playDockTab);
            }
        }

        function updatePlayDockBody() {
            var body = rootEl.querySelector('#cnDockBody');
            if (body) body.innerHTML = renderDockBodyHtml();
        }

        function renderPlayView(main) {
            if (!main) return;
            var d = state.playDetail;
            var title = (d && d.title) || (state.playParams && state.playParams.title) || '正在放映';
            var epName = d && d.episodes && d.episodes[state.playEpIndex] ? d.episodes[state.playEpIndex].name : '';

            var screenContent = state.playError
                ? '<div class="cn-player"><div class="cn-player-error"><div class="cn-player-error-title">暂时无法播放</div><div class="cn-player-error-msg">' + esc(state.playError) + '</div><div class="cn-player-error-actions"><button type="button" class="cn-btn-primary" data-nav="discover">返回首页</button></div></div></div>'
                : (!d
                    ? '<div class="cn-player"><div class="cn-player-spinner"><span class="cn-spin-ring"></span><span class="cn-spin-text">' + esc(state.playLoadingMsg || '正在加载...') + '</span></div></div>'
                    : '');

            var detailBandHtml = '';
            if (d) {
                var metaBits = [];
                if (d.year) metaBits.push(esc(d.year));
                if (d.area) metaBits.push(esc(d.area));
                if (d.type_name) metaBits.push(esc(d.type_name));
                if (d.director) metaBits.push('导演：' + esc(d.director));
                if (d.actor) metaBits.push('主演：' + esc(d.actor));

                detailBandHtml = '<section class="cn-detail-band">' +
                    '<div class="cn-detail-poster">' + renderPosterTag(d.poster, d.title, 'cn-poster-img') + '</div>' +
                    '<div>' +
                        '<div class="cn-detail-top">' +
                            '<h1 class="cn-detail-title">' + esc(d.title) + '</h1>' +
                            '<button type="button" class="cn-btn-secondary cn-fav-btn' + (state.playFavorited ? ' is-on' : '') + '" data-toggle-fav>' +
                                (state.playFavorited ? '已收藏片单' : '加入片单') +
                            '</button>' +
                        '</div>' +
                        '<p class="cn-detail-meta">' + (metaBits.join(' · ') || '高清在线放映') + '</p>' +
                        '<p class="cn-detail-desc">' + esc(d.desc || '暂无剧情简介。') + '</p>' +
                    '</div>' +
                '</section>';
            }

            main.innerHTML =
                '<div class="cn-play-crumb">' +
                    '<button type="button" class="cn-back-btn" data-play-back>← 返回浏览</button>' +
                    '<button type="button" class="cn-btn-secondary" data-toggle-lights>' + (state.lightsOut ? '恢复开灯' : '剧场熄灯') + '</button>' +
                '</div>' +
                '<section class="cn-stage">' +
                    '<div class="cn-stage-screen" id="cnPlayerMount">' + screenContent + '</div>' +
                    '<aside class="cn-stage-dock">' +
                        '<div class="cn-dock-head">' +
                            '<h2 class="cn-dock-title">' + esc(title) + '</h2>' +
                            '<div class="cn-dock-sub">' + esc(d ? (d.source_name + (epName ? ' · 正在播放 ' + epName : '')) : '匹配片源中...') + '</div>' +
                        '</div>' +
                        '<div class="cn-dock-tabs">' +
                            '<button type="button" class="cn-dock-tab' + (state.playDockTab === 'episodes' ? ' is-active' : '') + '" data-dock-tab="episodes">选集</button>' +
                            '<button type="button" class="cn-dock-tab' + (state.playDockTab === 'sources' ? ' is-active' : '') + '" data-dock-tab="sources">换源测速</button>' +
                            '<button type="button" class="cn-dock-tab' + (state.playDockTab === 'settings' ? ' is-active' : '') + '" data-dock-tab="settings">去广告与跳过</button>' +
                        '</div>' +
                        '<div class="cn-dock-body" id="cnDockBody">' + renderDockBodyHtml() + '</div>' +
                    '</aside>' +
                '</section>' +
                detailBandHtml;
        }

        function persistSkipConfig() {
            var d = state.playDetail;
            if (!d) return;
            var en = rootEl.querySelector('#cnSkipEnable');
            var intro = rootEl.querySelector('#cnSkipIntro');
            var outro = rootEl.querySelector('#cnSkipOutro');
            var nextCfg = {
                enabled: en ? !!en.checked : state.playSkipConfig.enabled,
                intro_sec: intro ? Math.max(0, Math.min(1800, parseInt(intro.value, 10) || 0)) : state.playSkipConfig.intro_sec,
                outro_sec: outro ? Math.max(0, Math.min(1800, parseInt(outro.value, 10) || 0)) : state.playSkipConfig.outro_sec
            };
            state.playSkipConfig = nextCfg;
            if (playerInstance) playerInstance.setSkipConfig(nextCfg);
            api('skip_save', {
                series_key: d.source + ':' + d.id,
                enabled: nextCfg.enabled,
                intro_sec: nextCfg.intro_sec,
                outro_sec: nextCfg.outro_sec
            }).then(function () {
                toast('跳过片头片尾配置已同步', 'success');
            }).catch(function () {});
        }

        // ---------------------------------------------------------------------
        // 管理员源健康检测弹窗
        // ---------------------------------------------------------------------
        function openPingModal() {
            closePingModal();
            modalHost = document.createElement('div');
            modalHost.className = 'cn-modal-host';
            var rowsHtml = state.sources.map(function (s) {
                return '<tr data-ping-row="' + esc(s.key) + '">' +
                    '<td>' + esc(s.name) + ' <span style="color:#6b7280">(' + esc(s.key) + ')</span></td>' +
                    '<td data-ping-status>检测中...</td>' +
                    '<td data-ping-ms>--</td>' +
                    '<td data-ping-info>--</td>' +
                '</tr>';
            }).join('');

            modalHost.innerHTML =
                '<div class="cn-modal">' +
                    '<div class="cn-modal-head">' +
                        '<h3>播放源实时连通性检测</h3>' +
                        '<button type="button" class="cn-btn-secondary" data-close-ping>关闭</button>' +
                    '</div>' +
                    '<div class="cn-modal-body">' +
                        '<table class="cn-ping-table">' +
                            '<thead><tr><th>播放源</th><th>状态</th><th>耗时</th><th>详情</th></tr></thead>' +
                            '<tbody>' + rowsHtml + '</tbody>' +
                        '</table>' +
                    '</div>' +
                '</div>';

            modalHost.addEventListener('click', function (e) {
                if (e.target === modalHost || e.target.closest('[data-close-ping]')) {
                    closePingModal();
                }
            });
            document.body.appendChild(modalHost);

            runPool(state.sources, 4, function (s) {
                var t0 = performance.now();
                return api('source_ping', { source: s.key }).then(function (res) {
                    if (!modalHost || !modalHost.isConnected) return;
                    var dt = Math.round(performance.now() - t0);
                    var tr = modalHost.querySelector('[data-ping-row="' + s.key + '"]');
                    if (!tr) return;
                    var d = res && res.code === 1 && res.data ? res.data : { ok: false, error: (res && res.msg) || '请求失败' };
                    tr.querySelector('[data-ping-status]').innerHTML = d.ok
                        ? '<span class="cn-status-ok">可用</span>'
                        : '<span class="cn-status-fail">异常</span>';
                    tr.querySelector('[data-ping-ms]').textContent = dt + ' ms';
                    tr.querySelector('[data-ping-info]').textContent = d.ok
                        ? ('首页 ' + d.item_count + ' 条 · M3U8 正常')
                        : (d.error || '不可用');
                });
            });
        }

        function closePingModal() {
            if (modalHost && modalHost.parentNode) modalHost.parentNode.removeChild(modalHost);
            modalHost = null;
        }

        // ---------------------------------------------------------------------
        // 主视图调度
        // ---------------------------------------------------------------------
        function renderMainView() {
            var main = rootEl.querySelector('#cnMain');
            if (!main) return;
            if (state.view === 'discover') renderDiscoverView(main);
            else if (state.view === 'library') renderLibraryInner(main);
            else if (state.view === 'search') renderSearchView(main);
            else if (state.view === 'watchlist') renderWatchlistView(main);
            else if (state.view === 'play') renderPlayView(main);
        }

        function switchTopView(view, opts) {
            if (state.view === 'play' && view !== 'play') destroyPlayer();
            state.view = view;
            if (opts && opts.watchTab) state.watchTab = opts.watchTab;
            pushRouteUrl(view === 'discover' ? '' : view);
            updateTopbarActive();
            if (view === 'discover') {
                state.discoverMode = 'home';
                loadDoubanHome(false);
            } else if (view === 'library') {
                loadLibrary(false);
            } else if (view === 'watchlist') {
                renderMainView();
                loadWatchlist();
            } else {
                renderMainView();
            }
        }

        // ---------------------------------------------------------------------
        // 全局事件委托与图片错误捕获
        // ---------------------------------------------------------------------
        rootEl.addEventListener('error', function (e) {
            var img = e.target;
            if (!img || img.tagName !== 'IMG') return;
            var orig = img.getAttribute('data-poster-orig');
            if (!orig || img.getAttribute('data-poster-retried') === '1') {
                applyPosterFallback(img);
                return;
            }
            img.setAttribute('data-poster-retried', '1');
            if (orig.indexOf('doubanio.com') !== -1 && state.loggedIn) {
                posterQueue.push({ img: img, orig: orig });
                pumpPosterQueue();
            } else {
                applyPosterFallback(img);
            }
        }, true);

        rootEl.addEventListener('submit', function (e) {
            if (e.target.closest('[data-search-form]')) {
                e.preventDefault();
                var inp = rootEl.querySelector('[data-search-input]');
                var drop = rootEl.querySelector('[data-search-drop]');
                if (drop) drop.hidden = true;
                if (inp) runSearch(inp.value);
            }
        });

        rootEl.addEventListener('focusin', function (e) {
            if (e.target.matches('[data-search-input]')) {
                var drop = rootEl.querySelector('[data-search-drop]');
                if (drop) drop.hidden = false;
            }
        });

        rootEl.addEventListener('change', function (e) {
            var dbFilter = e.target.getAttribute('data-db-filter');
            if (dbFilter) {
                if (dbFilter === 'tag') state.doubanTag = e.target.value;
                else if (dbFilter === 'region') state.doubanRegion = e.target.value;
                else if (dbFilter === 'year') state.doubanYear = e.target.value;
                else if (dbFilter === 'sort') state.doubanSort = e.target.value;
                loadDoubanList(false);
                return;
            }
            if (e.target.matches('[data-lib-source]')) {
                state.libSource = e.target.value;
                state.libTypeId = 'all';
                state.libCategories = [];
                loadLibrary(false);
                return;
            }
            if (e.target.matches('[data-lib-cat]')) {
                state.libTypeId = e.target.value;
                loadLibrary(false);
                return;
            }
            if (e.target.matches('[data-search-src-filter]')) {
                state.searchSourceFilter = e.target.value;
                rebuildSearchGroups();
                renderMainView();
                return;
            }
            if (e.target.id === 'cnSkipEnable' || e.target.id === 'cnSkipIntro' || e.target.id === 'cnSkipOutro') {
                persistSkipConfig();
            }
        });

        rootEl.addEventListener('click', function (e) {
            if (e.target.closest('[data-open-login]')) {
                if (isMobile) {
                    if (window.LS && LS.router && LS.router.push) LS.router.push('/login');
                    else window.location.href = '/login';
                } else if (window.LS && LS.loginDialog && LS.loginDialog.open) {
                    LS.loginDialog.open();
                } else {
                    window.location.href = '/login';
                }
                return;
            }

            if (e.target.closest('[data-open-ping]')) {
                openPingModal();
                return;
            }

            var navEl = e.target.closest('[data-nav]');
            if (navEl) {
                e.preventDefault();
                var wt = navEl.getAttribute('data-watch-tab');
                switchTopView(navEl.getAttribute('data-nav'), wt ? { watchTab: wt } : null);
                return;
            }

            if (e.target.closest('[data-search-clear]')) {
                state.searchQuery = '';
                var inp = rootEl.querySelector('[data-search-input]');
                if (inp) { inp.value = ''; inp.focus(); }
                return;
            }

            var histBtn = e.target.closest('[data-history-pick]');
            if (histBtn) {
                var drop = rootEl.querySelector('[data-search-drop]');
                if (drop) drop.hidden = true;
                runSearch(histBtn.getAttribute('data-history-pick'));
                return;
            }

            if (e.target.closest('[data-history-clear]')) {
                api('history_clear', {}).then(function () {
                    state.searchHistory = [];
                    renderSearchDropdown();
                }).catch(function () {});
                return;
            }

            if (e.target.closest('[data-retry-douban]')) {
                loadDoubanHome(true);
                return;
            }

            if (e.target.closest('[data-discover-home]')) {
                state.discoverMode = 'home';
                loadDoubanHome(false);
                return;
            }

            var browseBtn = e.target.closest('[data-browse-tab]');
            if (browseBtn) {
                state.discoverMode = 'browse';
                state.doubanTab = browseBtn.getAttribute('data-browse-tab') || 'movie';
                state.doubanTag = '全部';
                state.doubanRegion = '全部';
                state.doubanYear = '全部';
                state.doubanSort = 'U';
                loadDoubanList(false);
                return;
            }

            if (e.target.closest('[data-db-more]')) {
                if (!state.doubanLoading) loadDoubanList(true);
                return;
            }

            if (e.target.closest('[data-lib-more]')) {
                if (!state.libLoading) {
                    state.libPage++;
                    loadLibrary(true);
                }
                return;
            }

            var watchTabBtn = e.target.closest('[data-watch-tab]');
            if (watchTabBtn && state.view === 'watchlist') {
                state.watchTab = watchTabBtn.getAttribute('data-watch-tab');
                renderMainView();
                return;
            }

            if (e.target.closest('[data-clear-records]')) {
                api('records_clear', {}).then(function () {
                    state.records = [];
                    renderMainView();
                    toast('已清空观看历史', 'success');
                }).catch(function () {});
                return;
            }

            var delRec = e.target.closest('[data-del-record]');
            if (delRec) {
                e.stopPropagation();
                var dSrc = delRec.getAttribute('data-source');
                var dId = delRec.getAttribute('data-id');
                api('record_delete', { source: dSrc, id: dId }).then(function () {
                    state.records = state.records.filter(function (r) { return !(r.source === dSrc && r.id === dId); });
                    renderMainView();
                }).catch(function () {});
                return;
            }

            var groupCard = e.target.closest('[data-play-group]');
            if (groupCard) {
                var gIdx = parseInt(groupCard.getAttribute('data-play-group'), 10);
                var grp = state.searchGroups[gIdx];
                if (grp && grp.primary) {
                    openPlay({
                        source: grp.primary.source,
                        id: grp.primary.id,
                        title: grp.primary.title,
                        year: grp.primary.year,
                        poster: grp.primary.poster
                    }, grp.items);
                }
                return;
            }

            var directCard = e.target.closest('[data-play-direct]');
            if (directCard) {
                openPlay({
                    source: directCard.getAttribute('data-source') || '',
                    id: directCard.getAttribute('data-id') || '',
                    title: directCard.getAttribute('data-title') || '',
                    year: directCard.getAttribute('data-year') || '',
                    poster: directCard.getAttribute('data-poster') || '',
                    ep: parseInt(directCard.getAttribute('data-ep') || '0', 10) || 0,
                    t: parseInt(directCard.getAttribute('data-t') || '0', 10) || 0
                });
                return;
            }

            var matchCard = e.target.closest('[data-play-match]');
            if (matchCard) {
                openPlay({
                    title: matchCard.getAttribute('data-title') || '',
                    year: matchCard.getAttribute('data-year') || '',
                    poster: matchCard.getAttribute('data-poster') || '',
                    kind: matchCard.getAttribute('data-kind') || 'movie',
                    douban: matchCard.getAttribute('data-douban') || ''
                });
                return;
            }

            if (e.target.closest('[data-play-back]')) {
                switchTopView(state.searchQuery ? 'search' : (state.doubanDegraded ? 'library' : 'discover'));
                return;
            }

            if (e.target.closest('[data-toggle-lights]')) {
                setLightsOut(!state.lightsOut);
                return;
            }

            var dockTab = e.target.closest('[data-dock-tab]');
            if (dockTab) {
                state.playDockTab = dockTab.getAttribute('data-dock-tab');
                updatePlayDockTabs();
                updatePlayDockBody();
                return;
            }

            if (e.target.closest('[data-toggle-ep-order]')) {
                state.playEpReversed = !state.playEpReversed;
                updatePlayDockBody();
                return;
            }

            var epBtn = e.target.closest('[data-pick-ep]');
            if (epBtn) {
                switchEpisode(parseInt(epBtn.getAttribute('data-pick-ep'), 10) || 0);
                return;
            }

            if (e.target.closest('[data-probe-sources]')) {
                probeAllPlaySources();
                return;
            }

            var srcBtn = e.target.closest('[data-switch-source]');
            if (srcBtn) {
                var sIdx = parseInt(srcBtn.getAttribute('data-switch-source'), 10);
                var targetSrc = state.playSources[sIdx];
                if (targetSrc) {
                    var curTime = playerInstance ? playerInstance.getTime().currentTime : 0;
                    toast('正在切换至 ' + (targetSrc.source_name || targetSrc.source) + '...', 'info');
                    selectSourceAndLoad(state.playRunId, targetSrc, curTime);
                }
                return;
            }

            var adModeBtn = e.target.closest('[data-ad-mode]');
            if (adModeBtn) {
                var newMode = adModeBtn.getAttribute('data-ad-mode');
                state.playAdMode = newMode;
                state.playAdStats = null;
                try { localStorage.setItem('usdfan_cinema_admode', newMode); } catch (_e) {}
                if (playerInstance) playerInstance.setAdMode(newMode, true);
                updatePlayDockBody();
                toast('去广告模式已切换并重新加载本集', 'info');
                return;
            }

            if (e.target.closest('[data-mark-intro]')) {
                var t1 = playerInstance ? playerInstance.getTime().currentTime : 0;
                if (t1 <= 0) { toast('请先播放至片头结束处再设置', 'info'); return; }
                var introInp = rootEl.querySelector('#cnSkipIntro');
                var enBox = rootEl.querySelector('#cnSkipEnable');
                if (introInp) introInp.value = String(t1);
                if (enBox) enBox.checked = true;
                persistSkipConfig();
                return;
            }

            if (e.target.closest('[data-mark-outro]')) {
                var tm = playerInstance ? playerInstance.getTime() : { currentTime: 0, duration: 0 };
                if (tm.duration <= tm.currentTime || tm.duration <= 0) {
                    toast('请先加载影片并定位到片尾开始处', 'info');
                    return;
                }
                var rem = Math.max(5, Math.min(1800, tm.duration - tm.currentTime));
                var outroInp = rootEl.querySelector('#cnSkipOutro');
                var enBox2 = rootEl.querySelector('#cnSkipEnable');
                if (outroInp) outroInp.value = String(rem);
                if (enBox2) enBox2.checked = true;
                persistSkipConfig();
                return;
            }

            if (e.target.closest('[data-toggle-fav]')) {
                var d = state.playDetail;
                if (!d) return;
                api('favorite_toggle', {
                    source: d.source,
                    id: d.id,
                    title: d.title,
                    poster: d.poster || '',
                    year: d.year || '',
                    douban_id: d.douban_id || '',
                    remarks: d.remarks || ''
                }).then(function (res) {
                    if (res && res.code === 1 && res.data) {
                        state.playFavorited = !!res.data.favorited;
                        var btn = rootEl.querySelector('[data-toggle-fav]');
                        if (btn) {
                            btn.classList.toggle('is-on', state.playFavorited);
                            btn.textContent = state.playFavorited ? '已收藏片单' : '加入片单';
                        }
                        toast(state.playFavorited ? '已加入我的片单' : '已移出我的片单', 'success');
                    }
                }).catch(function () {});
            }
        });

        function onDocClick(e) {
            if (!e.target.closest('[data-search-form]')) {
                var drop = rootEl.querySelector('[data-search-drop]');
                if (drop) drop.hidden = true;
            }
        }
        function onDocKey(e) {
            if (e.key === 'Escape') {
                if (modalHost) closePingModal();
                else if (state.lightsOut) setLightsOut(false);
            }
        }
        function onPopState() {
            if (isMobile || !state.loggedIn) return;
            var loc = parseLocation();
            if (loc.view === 'play') openPlay(loc.params);
            else if (loc.view === 'search') runSearch(loc.q || '');
            else switchTopView(loc.view);
        }

        document.addEventListener('click', onDocClick);
        document.addEventListener('keydown', onDocKey);
        if (!isMobile) window.addEventListener('popstate', onPopState);

        // ---------------------------------------------------------------------
        // 启动加载 Bootstrap
        // ---------------------------------------------------------------------
        renderLoadingSkeleton();
        var readyPromise = api('bootstrap', {}).then(function (res) {
            if (destroyed) return;
            if (!res || res.code !== 1 || !res.data) {
                rootEl.innerHTML = '<div class="cn-empty"><p>' + esc((res && res.msg) || '影视中心初始化失败，请刷新重试。') + '</p></div>';
                return;
            }
            var d = res.data;
            state.boot = d;
            state.loggedIn = !!d.logged_in;
            state.isAdmin = !!d.is_admin;
            state.config = d.config || {};
            state.routeBase = state.config.route || '/cinema';
            state.sources = d.sources || [];
            state.records = d.records || [];
            state.searchHistory = d.search_history || [];

            var savedMode = '';
            try { savedMode = localStorage.getItem('usdfan_cinema_admode') || ''; } catch (_e) {}
            state.playAdMode = (savedMode === 'smart' || savedMode === 'gentle' || savedMode === 'off')
                ? savedMode
                : (state.config.adblock_mode || 'smart');

            if (!isMobile && state.config.title && d.site && d.site.name) {
                document.title = state.config.title + ' - ' + d.site.name;
            }

            if (!state.loggedIn) {
                renderLoginGate();
                return;
            }

            var initial = parseLocation();
            if (initial.view === 'play') {
                state.view = 'play';
                renderShell();
                openPlay(initial.params);
            } else if (initial.view === 'search' && initial.q) {
                state.view = 'search';
                renderShell();
                runSearch(initial.q);
            } else if (initial.view === 'library' || state.config.default_engine === 'library') {
                state.view = 'library';
                renderShell();
                loadLibrary(false);
            } else if (initial.view === 'watchlist') {
                state.view = 'watchlist';
                renderShell();
                loadWatchlist();
            } else {
                state.view = 'discover';
                renderShell();
                loadDoubanHome(false);
            }
        }).catch(function () {
            if (destroyed) return;
            rootEl.innerHTML = '<div class="cn-empty"><p>网络异常，影视中心加载失败，请稍后重试。</p></div>';
        });

        return {
            ready: readyPromise,
            refresh: function () {
                if (!state.loggedIn || destroyed) return;
                api('records_list', { limit: 12 }).then(function (res) {
                    if (res && res.code === 1 && res.data) {
                        state.records = res.data.items || [];
                        if (state.view === 'discover' || state.view === 'watchlist') renderMainView();
                    }
                }).catch(function () {});
            },
            pause: function () {
                if (playerInstance) playerInstance.pauseAndFlush();
                if (state.lightsOut) setLightsOut(false);
            },
            leave: function () {
                destroyed = true;
                destroyPlayer();
                closePingModal();
                document.removeEventListener('click', onDocClick);
                document.removeEventListener('keydown', onDocKey);
                if (!isMobile) window.removeEventListener('popstate', onPopState);
                if (veilEl && veilEl.parentNode) veilEl.parentNode.removeChild(veilEl);
                veilEl = null;
            }
        };
    }

    window.UsdfanCinema = {
        launch: launchCinema
    };

    // PC 端页面模块自动启动（仅在命中本模块 ID 时运行，嵌入 LS.header / LS.footer）
    if (window.module && window.module.id === MODULE_ID) {
        if (window.LS && typeof LS.header === 'function') LS.header();

        var wrap = document.createElement('div');
        wrap.className = 'ls-page-content';
        var footerNode = document.querySelector('.ls-footer');
        if (footerNode && footerNode.parentNode) {
            footerNode.parentNode.insertBefore(wrap, footerNode);
        } else {
            document.body.appendChild(wrap);
        }

        var app = launchCinema({
            action: window.module.action_base,
            asset: window.module.asset_base,
            version: window.module.version || '1.0.0',
            container: wrap,
            mobile: false
        });

        app.ready.finally(function () {
            if (window.LS && typeof LS.footer === 'function') LS.footer();
        });
    }
}());
