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

            var ensureCore = window.UsdfanCinema
                ? Promise.resolve()
                : LS.utils.loadJS(cdnBase + 'module.js?v=' + encodeURIComponent(ver));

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
