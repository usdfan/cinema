(function () {
    'use strict';

    LS.page.registerModule({
        css: 'mobile.css',

        init: function (page) {
            var self = this;
            var ver = String(self.__moduleVersion || '1.0.0');
            if (window.LS && LS.ui && typeof LS.ui.loadingHtml === 'function') {
                page.el.innerHTML = LS.ui.loadingHtml('正在进入影视中心...');
            }

            var ownNavbar = !!(page.isTab && page.data && page.data.navbar && page.data.navbar.type === 'disabled');
            var cdnBase = String(self.__moduleCdnUrl || '').replace(/\/+$/, '') + '/';
            var actionBase = String(self.__moduleUrl || '').replace(/\/+$/, '') + '/';

            function loadScriptSafe(url) {
                if (window.LS && LS.utils && typeof LS.utils.loadJS === 'function') {
                    try {
                        var maybe = LS.utils.loadJS(url);
                        if (maybe && typeof maybe.then === 'function') return maybe;
                    } catch (_e) {}
                }
                return new Promise(function (resolve, reject) {
                    var s = document.createElement('script');
                    s.src = url;
                    s.async = true;
                    s.onload = function () { resolve(); };
                    s.onerror = function () { reject(new Error('加载模块脚本失败')); };
                    document.head.appendChild(s);
                });
            }

            var ensureCore = window.UsdfanCinema
                ? Promise.resolve()
                : loadScriptSafe(cdnBase + 'module.js?v=' + encodeURIComponent(ver));

            return ensureCore.then(function () {
                page._cinemaApp = window.UsdfanCinema.launch({
                    action: actionBase,
                    asset: cdnBase,
                    version: ver,
                    container: page.el,
                    mobile: true,
                    ownNavbar: ownNavbar
                });
                return page._cinemaApp.ready;
            });
        },

        onShow: function (page) {
            if (page && page._cinemaApp && typeof page._cinemaApp.refresh === 'function') {
                page._cinemaApp.refresh();
            }
        },

        onHide: function (page) {
            if (page && page._cinemaApp && typeof page._cinemaApp.pause === 'function') {
                page._cinemaApp.pause();
            }
        },

        onDestroy: function (page) {
            if (page && page._cinemaApp && typeof page._cinemaApp.leave === 'function') {
                page._cinemaApp.leave();
                page._cinemaApp = null;
            }
        }
    });
}());
