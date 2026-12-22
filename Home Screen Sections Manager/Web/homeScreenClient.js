(function () {
    'use strict';

    var CLIENT_VERSION = "0.1.0.70";
    if (window.HomeScreenManagerClient) {
        if (window.HomeScreenManagerClient.version === CLIENT_VERSION) {
            window.HomeScreenManagerClient.refresh();
            return;
        }
        try {
            var reloadKey = "hssm-client-reload-version";
            if (window.sessionStorage.getItem(reloadKey) !== CLIENT_VERSION) {
                window.sessionStorage.setItem(reloadKey, CLIENT_VERSION);
                window.location.reload();
                return;
            }
        } catch (_) { /* Continue with the new client when session storage is unavailable. */ }
    }

    var SECTION_PAGE_SIZE = 16;
    var modernHomeTabs = null;
    var modernHomeTabsParent = null;
    var modernHomeTabsNext = null;
    var homeRetryTimer = null;
    var lastContainer = null;
    var lastSignature = '';
    var lastError = '';
    var renderedSectionCount = 0;
    var defaultSections = ['smalllibrarytiles', 'resume', 'resumeaudio', 'resumebook', 'livetv', 'nextup', 'latestmedia'];
    var settingsCache = null;
    var settingsCacheAt = 0;
    var settingsRequest = null;
    var settingsReconcileQueued = false;
    var mediaBarTimer = null;
    var mediaBarSourceKey = '';
    var mediaBarPayload = null;
    var mediaBarMessageBound = false;
    var mediaBarLoadSequence = 0;
    var detailWorkKey = '';
    var collectionsWorkKey = '';
    var breadcrumbsWorkKey = '';
    var infiniteLoading = false;
    var infiniteLibraryKey = '';
    var modernInfiniteContainer = null;
    var modernInfiniteObserver = null;
    var modernInfinitePoll = null;
    var modernInfiniteReadyObserver = null;
    var modernInfiniteReadyPage = null;
    var myListRenderKey = '';
    var myListRevision = 0;
    var searchTimer = null;
    var searchMode = 'core';
    var originalHeaderHomeHtml = null;
    var runtimeGeneration = 0;
    var routeGeneration = 0;
    var heartStatusTimer = null;
    var pendingHeartIds = {};
    var sectionRuntime = {};
    var skippedSectionRequest = {};
    // Leave capacity for Jellyfin's own navigation requests. A separate
    // four-request lane per page could consume every HTTP/1.1 connection to a
    // remote server after navigation and leave native Collections waiting
    // behind plugin requests that were started by the previous page.
    var globalSectionRequestLane = createLimiter(2);
    var heartRequestLane = createLimiter(1);
    var mediaBarMetadataLane = createLimiter(1);
    var likedItemsById = {};
    var likedItemsLoaded = false;
    var likedItemsRequest = null;
    var clientReadyTimer = null;
    var clientReadyAttempts = 0;
    var routeEventTimer = null;
    var latestNativePreferences = {};
    var liveViewsCache = null;
    var liveViewsCacheAt = 0;
    var liveViewsRequest = null;
    var homeSettingsListenerContainer = null;
    var homeTabsListener = null;
    var viewShowHook = null;
    var lastFeatureScope = null;
    var lastFeatureRoute = '';
    var pageContextWorkKey = '';
    var ownedMyListTabIndex = 2;
    var mediaBarOwnerObserver = null;
    var mediaBarOwnerHomeTab = null;
    var initialHomeSelectionNormalized = false;
    var watchAgainCaches = {};
    var watchAgainRequests = {};
    var topRecoveryRequests = {};
    var mediaBarMetadataRequests = {};
    var topRowRenderKey = '';
    var topRowMessageRenderKey = '';
    var topRowLoadSequence = 0;
    var topRowLibraryRouteKey = '';
    var topRowLibraryId = '';
    var topRowLibraryRequestKey = '';
    var topChromeSyncBound = false;
    var topChromeMutationObserver = null;
    var topChromeSyncFrame = 0;
    var titleMarqueeHoverBound = false;
    var sectionVisibilityObserver = null;
    var cardArtworkObserver = null;
    var explicitMediaBarObserver = null;

    function createLimiter(maximum) {
        var active = 0;
        var pending = [];
        function next() {
            if (active >= maximum || !pending.length) return;
            var task = pending.shift();
            active += 1;
            Promise.resolve().then(task.work).then(task.resolve, task.reject).finally(function () { active -= 1; next(); });
        }
        return function (work) {
            return new Promise(function (resolve, reject) { pending.push({ work: work, resolve: resolve, reject: reject }); next(); });
        };
    }

    function loadCardArtwork(target) {
        if (!target || target.dataset.hssmImageLoaded === 'true') return;
        var source = String(target.dataset.hssmImageUrl || '');
        target.dataset.hssmImageLoaded = 'true';
        delete target.dataset.hssmImageUrl;
        if (source) {
            var image = 'url("' + source.replace(/"/g, '%22') + '")';
            target.style.backgroundImage = image;
        }
    }

    function observeCardArtwork(scope) {
        if (!scope) return;
        var targets = Array.from(scope.querySelectorAll('[data-hssm-image-url]'));
        if (!targets.length) return;
        if (typeof IntersectionObserver !== 'function') {
            targets.forEach(loadCardArtwork);
            return;
        }
        if (!cardArtworkObserver) {
            cardArtworkObserver = new IntersectionObserver(function (entries) {
                entries.forEach(function (entry) {
                    if (!entry.isIntersecting) return;
                    cardArtworkObserver.unobserve(entry.target);
                    loadCardArtwork(entry.target);
                });
            }, { root:null, rootMargin:'500px 700px', threshold:0.01 });
        }
        targets.forEach(function (target) { cardArtworkObserver.observe(target); });
    }

    function sectionRequestLane(state) {
        if (!state || !state.container) return createLimiter(1);
        // One request per managed page lets a newly selected custom page use
        // the second global slot while an old Home request finishes, without
        // letting either page monopolize the browser/server connection pool.
        if (!state.container._hssmSectionRequestLane) state.container._hssmSectionRequestLane = createLimiter(1);
        return state.container._hssmSectionRequestLane;
    }

    function queueVisibleSectionRequest(state, work) {
        return sectionRequestLane(state)(function () {
            if (!sectionStateIsCurrent(state) || !managedSectionContainerIsActive(state.container)) return skippedSectionRequest;
            return globalSectionRequestLane(function () {
                if (!sectionStateIsCurrent(state) || !managedSectionContainerIsActive(state.container)) return skippedSectionRequest;
                var controller = typeof AbortController === 'function' ? new AbortController() : null;
                state._hssmRequestController = controller;
                return Promise.resolve(work(controller ? controller.signal : null)).finally(function () {
                    if (state._hssmRequestController === controller) state._hssmRequestController = null;
                });
            });
        });
    }

    function abortInactiveSectionRequests() {
        Object.keys(sectionRuntime).forEach(function (id) {
            var state = sectionRuntime[id];
            if (!state || !state._hssmRequestController) return;
            if (sectionStateIsCurrent(state) && managedSectionContainerIsActive(state.container)) return;
            state._hssmRequestController.abort();
            state._hssmRequestController = null;
        });
    }

    function prop(value, pascal, camel, fallback) {
        if (!value) return fallback;
        if (value[pascal] !== undefined && value[pascal] !== null) return value[pascal];
        if (value[camel] !== undefined && value[camel] !== null) return value[camel];
        return fallback;
    }

    function escapeHtml(value) {
        var element = document.createElement('span');
        element.textContent = value === undefined || value === null ? '' : String(value);
        return element.innerHTML;
    }

    function currentUserId() {
        return window.ApiClient && typeof ApiClient.getCurrentUserId === 'function' ? ApiClient.getCurrentUserId() : '';
    }

    function isHomeRoute() {
        var hash = String(window.location.hash || '').toLowerCase();
        return !hash || /^#\/home(?:\.html)?(?:[/?]|$)/.test(hash);
    }

    function modernAppBar() {
        if (!document.querySelector('main.MuiBox-root')) return null;
        return Array.from(document.querySelectorAll('header.MuiAppBar-root')).find(function (header) {
            return header.getBoundingClientRect().height > 0;
        }) || null;
    }

    function visibleHeader() {
        return modernAppBar() || document.querySelector('.skinHeader');
    }

    function headerContent() {
        var modern = modernAppBar();
        return modern ? modern.querySelector('.MuiToolbar-root') : document.querySelector('.skinHeader .headerLeft, .headerLeft');
    }

    function syncModernHomeTabs() {
        var modern = modernAppBar();
        var home = isHomeRoute() && !isDashboardScreen() && !isPlaybackScreen();
        if (!modern || !home) {
            if (modernHomeTabs) {
                var parent = modernHomeTabsParent && modernHomeTabsParent.isConnected ? modernHomeTabsParent : document.querySelector('.skinHeader');
                if (parent && modernHomeTabs.parentNode !== parent) parent.insertBefore(modernHomeTabs, modernHomeTabsNext && modernHomeTabsNext.parentNode === parent ? modernHomeTabsNext : null);
                modernHomeTabs.classList.remove('hssm-modern-home-tabs');
            }
            return;
        }
        if (!modernHomeTabs) {
            var tabs = document.querySelector('.skinHeader .headerTabs');
            // Wait until Jellyfin's Home controller has initialized its cached
            // tab container. Retain that same node and all native listeners.
            if (!tabs || !tabs.querySelector('[is="emby-tabs"]')) return;
            modernHomeTabs = tabs;
            modernHomeTabsParent = tabs.parentNode;
            modernHomeTabsNext = tabs.nextSibling;
        }
        modernHomeTabs.classList.add('hssm-modern-home-tabs');
        if (modernHomeTabs.parentNode !== modern) modern.appendChild(modernHomeTabs);
        // Jellyfin's OffsetAppBar measures its own children and supplies the
        // matching content spacer. No native hidden wrapper is made visible.
    }

    function visibleIndexPage() {
        var indexPage = document.getElementById("indexPage");
        return indexPage && !indexPage.hidden && !indexPage.classList.contains("hide") ? indexPage : null;
    }

    function activeHomeContainer() {
        if (!isHomeRoute()) return null;
        var indexPage = visibleIndexPage();
        var homeTab = indexPage && indexPage.querySelector("#homeTab");
        if (!homeTab || homeTab.hidden || homeTab.classList.contains("hide") || !homeTab.classList.contains("is-active")) return null;
        return homeTab.querySelector(":scope > .homeSectionsContainer, :scope > .sections.homeSectionsContainer");
    }

    function myListPageMarker() {
        var indexPage = visibleIndexPage();
        return indexPage ? indexPage.querySelector(".hssm-my-list-page") : null;
    }

    function homeTabsElement() {
        if (!isHomeRoute() || !visibleIndexPage()) return null;
        return document.querySelector('.headerTabs:not(.hide) [is="emby-tabs"]');
    }

    function updatePageTabArrowState(tabs, slider) {
        if (!tabs || !slider || !tabs.classList.contains('hssm-page-tabs-overflow')) return;
        var header = tabs.closest('.headerTabs');
        var left = header && header.querySelector(':scope > .hssm-page-nav-arrow-left');
        var right = header && header.querySelector(':scope > .hssm-page-nav-arrow-right');
        var maximum = Math.max(0, slider.scrollWidth - slider.clientWidth);
        if (left) left.disabled = slider.scrollLeft <= 1;
        if (right) right.disabled = slider.scrollLeft >= maximum - 1;
    }

    function syncPageTabWindow(tabs, slider, customPages) {
        if (!tabs || !slider || !customPages || customPages.length <= 4) {
            if (tabs) tabs.style.removeProperty('--hssm-page-tabs-window-width');
            return;
        }
        var visibleButtons = Array.from(slider.querySelectorAll(':scope > .emby-tab-button')).filter(function (button) {
            return !button.hidden && !button.classList.contains('hssm-hidden-page-tab');
        });
        var first = visibleButtons[0];
        var fourthCustom = customPages[3];
        if (!first || !fourthCustom) return;
        var sliderStyle = window.getComputedStyle(slider);
        var paddingLeft = parseFloat(sliderStyle.paddingLeft) || 0;
        var paddingRight = parseFloat(sliderStyle.paddingRight) || 0;
        var width = Math.ceil(Math.max(1, fourthCustom.offsetLeft + fourthCustom.offsetWidth - first.offsetLeft + paddingLeft + paddingRight));
        var current = parseFloat(tabs.style.getPropertyValue('--hssm-page-tabs-window-width')) || 0;
        if (Math.abs(current - width) > 1) tabs.style.setProperty('--hssm-page-tabs-window-width', width + 'px');
    }

    function updatePageTabOverflow(tabs, slider) {
        if (!tabs || !slider) return;
        var header = tabs.closest('.headerTabs');
        if (!header) return;
        var customPages = Array.from(slider.querySelectorAll('.hssm-custom-page-tab')).filter(function (button) { return !button.hidden && !button.classList.contains('hssm-hidden-page-tab'); });
        var enabled = customPages.length > 4;
        syncPageTabWindow(tabs, slider, customPages);
        header.classList.toggle('hssm-page-tabs-overflow-shell', enabled);
        tabs.classList.toggle('hssm-page-tabs-overflow', enabled);
        var left = header.querySelector(':scope > .hssm-page-nav-arrow-left');
        var right = header.querySelector(':scope > .hssm-page-nav-arrow-right');
        if (!enabled) {
            if (left) left.remove();
            if (right) right.remove();
            slider.scrollLeft = 0;
            tabs.style.removeProperty('--hssm-page-tabs-window-width');
            return;
        }
        if (!left) {
            left = document.createElement('button');
            left.type = 'button';
            left.className = 'hssm-page-nav-arrow hssm-page-nav-arrow-left';
            left.setAttribute('aria-label', 'Scroll page navigation left');
            left.textContent = '‹';
            header.insertBefore(left, tabs);
        }
        if (!right) {
            right = document.createElement('button');
            right.type = 'button';
            right.className = 'hssm-page-nav-arrow hssm-page-nav-arrow-right';
            right.setAttribute('aria-label', 'Scroll page navigation right');
            right.textContent = '›';
            header.insertBefore(right, tabs.nextSibling);
        }
        if (left.dataset.hssmPageNavBound !== 'true') {
            left.dataset.hssmPageNavBound = 'true';
            left.addEventListener('click', function () { slider.scrollBy({ left:-Math.max(180, slider.clientWidth * 0.72), behavior:'smooth' }); });
        }
        if (right.dataset.hssmPageNavBound !== 'true') {
            right.dataset.hssmPageNavBound = 'true';
            right.addEventListener('click', function () { slider.scrollBy({ left:Math.max(180, slider.clientWidth * 0.72), behavior:'smooth' }); });
        }
        if (slider.dataset.hssmPageOverflowBound !== 'true') {
            slider.dataset.hssmPageOverflowBound = 'true';
            slider.addEventListener('scroll', function () { updatePageTabArrowState(tabs, slider); }, { passive:true });
            slider.addEventListener('wheel', function (event) {
                if (!tabs.classList.contains('hssm-page-tabs-overflow')) return;
                var delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
                var maximum = Math.max(0, slider.scrollWidth - slider.clientWidth);
                var canMove = delta < 0 ? slider.scrollLeft > 0 : delta > 0 && slider.scrollLeft < maximum;
                if (!delta || !canMove) return;
                event.preventDefault();
                slider.scrollLeft = Math.max(0, Math.min(maximum, slider.scrollLeft + delta));
            }, { passive:false });
            if (typeof ResizeObserver === 'function') {
                var observer = new ResizeObserver(function () {
                    var currentCustomPages = Array.from(slider.querySelectorAll('.hssm-custom-page-tab')).filter(function (button) { return !button.hidden && !button.classList.contains('hssm-hidden-page-tab'); });
                    syncPageTabWindow(tabs, slider, currentCustomPages);
                    updatePageTabArrowState(tabs, slider);
                });
                observer.observe(slider);
                slider.hssmPageOverflowResizeObserver = observer;
            }
        }
        window.requestAnimationFrame(function () {
            syncPageTabWindow(tabs, slider, customPages);
            updatePageTabArrowState(tabs, slider);
        });
    }

    function ensureOwnedMyListPage(settings) {
        var indexPage = visibleIndexPage();
        var pageOrder = prop(settings || {}, 'PageOrder', 'pageOrder', []).map(sectionOrderEntry);
        var myListOrder = pageOrder.find(function (entry) { return entry.id === 'my-list'; });
        var enabled = setting(settings || {}, 'EnableMyList', false) && !(myListOrder && myListOrder.hidden);
        var myListDefinition = prop(settings || {}, 'Pages', 'pages', []).find(function (page) { return String(prop(page, 'Id', 'id', '')) === 'my-list'; });
        var myListTitle = String(prop(myListDefinition, 'Name', 'name', 'My List') || 'My List');
        var tabs = homeTabsElement();
        var slider = tabs && tabs.querySelector('.emby-tabs-slider');
        if (indexPage && slider) {
            Array.from(indexPage.querySelectorAll('.hssm-my-list-page:not(.hssm-owned-my-list-page)')).forEach(function (legacy) {
                var legacyIndex = legacy.getAttribute('data-index');
                if (legacyIndex !== null) {
                    var legacyButton = slider.querySelector('.emby-tab-button[data-index="' + CSS.escape(legacyIndex) + '"]');
                    if (legacyButton) legacyButton.remove();
                }
                legacy.remove();
            });
        }
        var existing = indexPage && indexPage.querySelector('.hssm-owned-my-list-page');
        var tabButton = slider && slider.querySelector('.hssm-my-list-tab');
        if (!enabled || !indexPage || !tabs || !slider) {
            if (!enabled) {
                if (existing) existing.remove();
                if (tabButton) tabButton.remove();
            }
            return null;
        }
        var used = Array.from(indexPage.querySelectorAll(':scope > .pageTabContent[data-index]')).map(function (panel) { return Number(panel.dataset.index); }).filter(Number.isFinite);
        ownedMyListTabIndex = Math.max(2, used.length ? Math.max.apply(Math, used) + 1 : 2);
        if (existing) ownedMyListTabIndex = Number(existing.dataset.index || ownedMyListTabIndex);
        if (!existing) {
            existing = document.createElement('div');
            existing.className = 'tabContent pageTabContent hssm-my-list-page hssm-owned-my-list-page';
            existing.dataset.index = String(ownedMyListTabIndex);
            existing.innerHTML = '<div class="sections homeSectionsContainer hssm-my-list-container"></div>';
            indexPage.appendChild(existing);
        }
        if (!tabButton) {
            tabButton = document.createElement('button');
            tabButton.type = 'button';
            tabButton.setAttribute('is', 'emby-button');
            tabButton.className = 'emby-tab-button hssm-my-list-tab';
            tabButton.innerHTML = '<div class="emby-button-foreground"></div>';
            slider.appendChild(tabButton);
        }
        tabButton.querySelector('.emby-button-foreground').textContent = myListTitle;
        existing.dataset.hssmPageTitle = myListTitle;
        tabButton.dataset.index = String(ownedMyListTabIndex);
        if (tabButton.dataset.hssmOwnedBound !== 'true') {
            tabButton.dataset.hssmOwnedBound = 'true';
            tabButton.addEventListener('click', function (event) {
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation();
                showOwnedHomePanel(ownedMyListTabIndex);
            }, true);
        }
        if (window.CustomElements && typeof window.CustomElements.upgradeSubtree === 'function') window.CustomElements.upgradeSubtree(tabs);
        if (typeof tabs.refresh === 'function') tabs.refresh();
        return existing;
    }

    function ensureOwnedPages(settings) {
        var indexPage = visibleIndexPage();
        var tabs = homeTabsElement();
        var slider = tabs && tabs.querySelector('.emby-tabs-slider');
        if (!indexPage || !tabs || !slider) return;
        var myList = ensureOwnedMyListPage(settings);
        var definitions = prop(settings, 'Pages', 'pages', []).filter(function (page) { return String(prop(page, 'Id', 'id', '')) !== 'my-list'; });
        var order = prop(settings, 'PageOrder', 'pageOrder', []).map(sectionOrderEntry);
        var hidden = {};
        order.forEach(function (entry) { hidden[entry.id] = entry.hidden; });
        hidden.favorites = hidden.favorites || setting(settings, 'HideFavorites', false);
        Array.from(indexPage.querySelectorAll(':scope > .hssm-owned-custom-page')).forEach(function (panel) {
            var id = panel.dataset.hssmPageId;
            if (!definitions.some(function (definition) { return String(prop(definition, 'Id', 'id', '')) === id; })) panel.remove();
        });
        Array.from(slider.querySelectorAll('.hssm-custom-page-tab')).forEach(function (button) {
            if (!definitions.some(function (definition) { return String(prop(definition, 'Id', 'id', '')) === button.dataset.hssmPageId; })) button.remove();
        });
        var used = Array.from(indexPage.querySelectorAll(':scope > .pageTabContent[data-index]')).map(function (panel) { return Number(panel.dataset.index); }).filter(Number.isFinite);
        var nextIndex = Math.max(2, used.length ? Math.max.apply(Math, used) + 1 : 2);
        definitions.forEach(function (definition) {
            var id = String(prop(definition, 'Id', 'id', ''));
            var name = String(prop(definition, 'Name', 'name', 'Page'));
            var panel = indexPage.querySelector(':scope > .hssm-owned-custom-page[data-hssm-page-id="' + CSS.escape(id) + '"]');
            var button = slider.querySelector('.hssm-custom-page-tab[data-hssm-page-id="' + CSS.escape(id) + '"]');
            if (!id || hidden[id]) { if(panel)panel.remove(); if(button)button.remove(); return; }
            var index = panel ? Number(panel.dataset.index) : nextIndex++;
            if (!panel) {
                panel = document.createElement('div');
                panel.className = 'tabContent pageTabContent hssm-owned-custom-page';
                panel.dataset.index = String(index);
                panel.dataset.hssmPageId = id;
                panel.innerHTML = '<div class="sections homeSectionsContainer hssm-custom-page-container"></div>';
                indexPage.appendChild(panel);
            }
            panel.dataset.hssmPageTitle = name;
            if (!button) {
                button = document.createElement('button');
                button.type = 'button';
                button.setAttribute('is', 'emby-button');
                button.className = 'emby-tab-button hssm-custom-page-tab';
                button.dataset.hssmPageId = id;
                button.innerHTML = '<div class="emby-button-foreground"></div>';
                slider.appendChild(button);
            }
            button.dataset.index = String(index);
            button.querySelector('.emby-button-foreground').textContent = name;
            if (button.dataset.hssmOwnedBound !== 'true') {
                button.dataset.hssmOwnedBound = 'true';
                button.addEventListener('click', function (event) { event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); showOwnedHomePanel(index); }, true);
            }
        });
        var favoritesButton = slider.querySelector('.emby-tab-button[data-index="1"]');
        var favoritesPanel = indexPage.querySelector('#favoritesTab, :scope > .pageTabContent[data-index="1"]');
        if (favoritesButton) {
            favoritesButton.hidden = !!hidden.favorites;
            favoritesButton.classList.toggle('hssm-hidden-page-tab', !!hidden.favorites);
        }
        if (favoritesPanel) favoritesPanel.dataset.hssmPageHidden = hidden.favorites ? 'true' : 'false';
        if (hidden.favorites && favoritesPanel && favoritesPanel.classList.contains('is-active')) showOwnedHomePanel(0);
        if (myList) {
            Array.from(slider.querySelectorAll('.emby-tab-button')).filter(function (button) {
                return button !== slider.querySelector('.hssm-my-list-tab') && String(button.textContent || '').trim().toLowerCase() === 'my list';
            }).forEach(function (button) {
                var index = button.dataset.index;
                button.remove();
                var panel = indexPage.querySelector(':scope > .pageTabContent[data-index="' + CSS.escape(String(index || '')) + '"]');
                if (panel && !panel.classList.contains('hssm-owned-my-list-page')) panel.remove();
            });
        }
        var buttonById = { home:slider.querySelector('.emby-tab-button[data-index="0"]'), favorites:favoritesButton, 'my-list':slider.querySelector('.hssm-my-list-tab') };
        definitions.forEach(function (definition) { var id=String(prop(definition,'Id','id','')); buttonById[id]=slider.querySelector('.hssm-custom-page-tab[data-hssm-page-id="' + CSS.escape(id) + '"]'); });
        order.forEach(function (entry) { var button=buttonById[entry.id]; if(button && !entry.hidden) slider.appendChild(button); });
        Object.keys(buttonById).forEach(function (id) { var button=buttonById[id]; if(button && !button.hidden && !order.some(function(entry){return entry.id===id;})) slider.appendChild(button); });
        if (buttonById.home) slider.insertBefore(buttonById.home, slider.firstChild);
        if (buttonById.home && buttonById.home.dataset.hssmHomeBound !== 'true') {
            buttonById.home.dataset.hssmHomeBound = 'true';
            buttonById.home.addEventListener('click', function () { showOwnedHomePanel(0); }, true);
        }
        if (window.CustomElements && typeof window.CustomElements.upgradeSubtree === 'function') window.CustomElements.upgradeSubtree(tabs);
        if (typeof tabs.refresh === 'function') tabs.refresh();
        updatePageTabOverflow(tabs, slider);
    }

    function showOwnedHomePanel(index) {
        var indexPage = visibleIndexPage();
        var tabs = homeTabsElement();
        if (!indexPage || !tabs) return;
        Array.from(indexPage.querySelectorAll(':scope > .pageTabContent[data-index]')).forEach(function (panel) {
            panel.classList.toggle('is-active', Number(panel.dataset.index) === Number(index));
        });
        Array.from(tabs.querySelectorAll('.emby-tab-button[data-index]')).forEach(function (button) {
            button.classList.toggle('emby-tab-button-active', Number(button.dataset.index) === Number(index));
        });
        var activeButton = tabs.querySelector('.emby-tab-button-active[data-index]');
        var slider = tabs.querySelector('.emby-tabs-slider');
        if (activeButton && slider && tabs.classList.contains('hssm-page-tabs-overflow')) activeButton.scrollIntoView({ behavior:'smooth', block:'nearest', inline:'nearest' });
        tabs.setAttribute('data-index', String(index));
        syncOwnedMediaBarVisibility();
        lastFeatureScope = null;
        lastFeatureRoute = '';
        queueRouteRefresh(false);
    }

    function normalizeInitialHomeSelection() {
        if (initialHomeSelectionNormalized || !isHomeRoute()) return false;
        var indexPage = visibleIndexPage();
        var tabs = homeTabsElement();
        var homePanel = indexPage && indexPage.querySelector(':scope > .pageTabContent[data-index="0"]');
        var homeButton = tabs && tabs.querySelector('.emby-tab-button[data-index="0"]');
        if (!indexPage || !tabs || !homePanel || !homeButton) return false;
        initialHomeSelectionNormalized = true;
        showOwnedHomePanel(0);
        return true;
    }

    function activeMyListContainer() {
        var marker = myListPageMarker();
        if (!marker) return null;
        var panel = marker.closest(".pageTabContent") || marker;
        var panelIndex = panel.getAttribute("data-index");
        var activeButton = panelIndex === null ? null : document.querySelector('.headerTabs .emby-tab-button-active[data-index="' + CSS.escape(panelIndex) + '"], #indexPage .emby-tab-button-active[data-index="' + CSS.escape(panelIndex) + '"]');
        if (!panel.classList.contains("is-active") && !activeButton) return null;
        var container = marker.querySelector(".hssm-my-list-container");
        if (!container) {
            container = document.createElement("div");
            container.className = "sections homeSectionsContainer hssm-my-list-container";
            marker.appendChild(container);
        }
        container.classList.add("homeSectionsContainer");
        return container;
    }

    function activeFavoritesPanel() {
        var indexPage = visibleIndexPage();
        var favoritesTab = indexPage && indexPage.querySelector("#favoritesTab");
        return favoritesTab && favoritesTab.classList.contains("is-active") ? favoritesTab : null;
    }

    function activeCustomPagePanel() {
        var indexPage = visibleIndexPage();
        return indexPage ? indexPage.querySelector(':scope > .hssm-owned-custom-page.is-active') : null;
    }

    function activeCustomPageContainer() {
        var panel = activeCustomPagePanel();
        return panel ? panel.querySelector(':scope > .hssm-custom-page-container') : null;
    }

    function pageSectionsContainer(panel, pageId) {
        if (!panel) return null;
        var container = panel.querySelector(':scope > .hssm-page-sections-container');
        if (!container) {
            container = document.createElement('div');
            container.className = 'sections homeSectionsContainer hssm-page-sections-container';
            container.dataset.hssmPageId = pageId;
            panel.appendChild(container);
        }
        return container;
    }

    function activeManagedSectionContainer() {
        var custom = activeCustomPageContainer();
        if (custom) return custom;
        var myList = myListPageMarker();
        if (myList && (myList.classList.contains('is-active') || activeMyListContainer())) return activeMyListContainer();
        var favorites = activeFavoritesPanel();
        if (favorites) return pageSectionsContainer(favorites, 'favorites');
        return activeHomeContainer();
    }

    function managedSectionContainerIsActive(container) {
        if (!container || !container.isConnected) return false;
        var customPanel = container.closest('.hssm-owned-custom-page');
        if (customPanel) return customPanel.classList.contains('is-active');
        var tabPanel = container.closest('.pageTabContent[data-index]');
        if (tabPanel) return tabPanel.classList.contains('is-active');
        return container === activeHomeContainer();
    }

    function pageIdForContainer(container) {
        if (!container) return '';
        var custom = container.closest('.hssm-owned-custom-page');
        if (custom) return custom.dataset.hssmPageId || '';
        if (container.closest('.hssm-my-list-page')) return 'my-list';
        if (container.closest('#favoritesTab')) return 'favorites';
        return 'home';
    }

    function pageLayoutOrder(settings, pageId) {
        var layouts = prop(settings, 'PageLayouts', 'pageLayouts', []);
        var layout = layouts.find(function (candidate) { return String(prop(candidate, 'PageId', 'pageId', 'home')) === pageId; });
        var order = layout ? prop(layout, 'SectionOrder', 'sectionOrder', []).slice() : pageId === 'home' ? prop(settings, 'SectionOrder', 'sectionOrder', []).slice() : [];
        if (pageId === 'my-list' && !order.some(function (value) { return sectionOrderEntry(value).id === 'my-list-content'; })) order.unshift('my-list-content');
        return order;
    }

    function settingsForPage(settings, pageId) {
        var scoped = Object.assign({}, settings);
        scoped.SectionOrder = pageLayoutOrder(settings, pageId);
        scoped.sectionOrder = scoped.SectionOrder;
        return scoped;
    }

    function defaultMyListSection() {
        return {
            Id:'my-list-content', Name:'Added to My List', PageId:'my-list', Type:'my-list-content',
            SourceIds:[], ItemIds:[], ContentOrder:'title-ascending', ArtSize:'medium', ArtType:'automatic',
            ArtShape:'poster', ShowText:true, ShowSectionName:true, IsVisible:true, IsMediaBar:false, IsApplied:true
        };
    }

    function sectionsForPage(settings, pageId) {
        var allSections = prop(settings, 'Sections', 'sections', []);
        var sections = allSections.filter(function (section) {
            var id = String(prop(section, 'Id', 'id', ''));
            return id.indexOf('jellyfin-') !== 0 && String(prop(section, 'PageId', 'pageId', 'home') || 'home') === pageId && prop(section, 'IsVisible', 'isVisible', true) !== false;
        });
        if (pageId === 'my-list' && setting(settings, 'EnableMyList', false) && !allSections.some(function (section) { return String(prop(section, 'Id', 'id', '')) === 'my-list-content'; })) sections.unshift(defaultMyListSection());
        return sections;
    }

    function getJson(path, parameters, signal) {
        var url = ApiClient.getUrl(path, parameters);
        // ApiClient 1.11's getJSON timeout rejects without cancelling the
        // underlying fetch. Section requests use the browser fetch contract so
        // leaving a custom page actually closes its old response and frees the
        // server for Jellyfin's next native page request.
        if (!signal || typeof window.fetch !== 'function' || typeof ApiClient.setRequestHeaders !== 'function') return ApiClient.getJSON(url);
        var headers = { accept:'application/json' };
        ApiClient.setRequestHeaders(headers);
        return window.fetch(url, { method:'GET', headers:headers, credentials:'same-origin', signal:signal }).then(function (response) {
            if (!response.ok) throw response;
            return response.json();
        });
    }

    function queryItems(parameters, signal) {
        var userId = currentUserId();
        if (!userId) return Promise.resolve([]);
        var options = Object.assign({
            Fields: 'PrimaryImageAspectRatio,PrimaryImageItemId,PrimaryImageTag,DateCreated,PremiereDate,ProductionYear,CommunityRating,SortName,Tags,Overview,RunTimeTicks,ChildCount,RecursiveItemCount,ParentId,ParentIndexNumber,IndexNumber,IsVirtualItem,SeriesId,SeriesName,SeriesPrimaryImageTag,ParentLogoImageTag,ParentLogoItemId,UserData,People,Artists,AlbumArtists,ArtistItems,Album,AlbumId',
            ImageTypeLimit: 1,
            EnableImageTypes: 'Primary,Art,Backdrop,Banner,Logo,Thumb,Disc,Box,BoxRear,Screenshot,Menu,Chapter'
        }, parameters || {});
        return getJson('Users/' + encodeURIComponent(userId) + '/Items', options, signal).then(function (result) {
            return prop(result, 'Items', 'items', []);
        });
    }

    function sectionImageTypes(section) {
        var selected = normalizedArtType(section || {});
        var types = ['Primary', 'Thumb', 'Backdrop', 'Logo'];
        if (selected !== 'Automatic' && types.indexOf(selected) < 0) types.unshift(selected);
        return types.join(',');
    }

    function sectionItemOptions(section) {
        var mediaBar = prop(section, 'IsMediaBar', 'isMediaBar', false) === true;
        var sectionType = String(prop(section, 'Type', 'type', ''));
        var fields = [
            'PrimaryImageAspectRatio','PrimaryImageItemId','PrimaryImageTag','DateCreated','PremiereDate','ProductionYear',
            'SortName','RunTimeTicks','ParentId','ParentIndexNumber','IndexNumber','IsVirtualItem',
            'SeriesId','SeriesName','SeriesPrimaryImageTag','ParentLogoImageTag','ParentLogoItemId','UserData',
            'Artists','AlbumArtists','ArtistItems','Album','AlbumId'
        ];
        if (sectionType !== 'crunchyroll-top-5-100') fields.push('CommunityRating');
        if (mediaBar) fields.push('Tags','Overview','People','ChildCount','RecursiveItemCount');
        else if (isRankedTopSectionType(sectionType)) fields.push('Tags');
        else if (String(prop(section, 'ArtShape', 'artShape', '')).toLowerCase() === 'book'
            || String(prop(section, 'Type', 'type', '')).toLowerCase().indexOf('reading') >= 0) fields.push('People');
        return {
            // Cold custom-page loads should not ask Jellyfin to resolve every
            // supported image family. Keep the metadata cards and Media Bars
            // actually consume, plus the one explicitly selected art type.
            EnableImageTypes:sectionImageTypes(section),
            Fields:fields.join(','),
            ImageTypeLimit:1,
            EnableTotalRecordCount:false
        };
    }

    function topRowItemOptions(section) {
        return {
            Fields:'PrimaryImageAspectRatio',
            EnableImageTypes:sectionImageTypes(section),
            ImageTypeLimit:1,
            EnableTotalRecordCount:false
        };
    }

    function queryItemSummaries(parameters, signal) {
        var userId = currentUserId();
        if (!userId) return Promise.resolve([]);
        var options = Object.assign({
            Fields:'CommunityRating,SortName,Tags',
            EnableImages:false,
            ImageTypeLimit:0,
            EnableTotalRecordCount:false
        }, parameters || {});
        return getJson('Users/' + encodeURIComponent(userId) + '/Items', options, signal).then(function (result) {
            return prop(result, 'Items', 'items', []);
        });
    }

    function queryIds(ids, options, signal) {
        var usable = (ids || []).map(String).filter(Boolean);
        var chunks = [];
        for (var index = 0; index < usable.length; index += 50) chunks.push(usable.slice(index, index + 50));
        return chunks.reduce(function (work, chunk) {
            return work.then(function (groups) {
                return queryItems(Object.assign({}, options || {}, { Ids: chunk.join(',') }), signal).then(function (items) {
                    groups.push(items);
                    return groups;
                });
            });
        }, Promise.resolve([])).then(function (groups) {
            var byId = {};
            groups.forEach(function (items) {
                items.forEach(function (item) { byId[String(prop(item, 'Id', 'id', ''))] = item; });
            });
            return usable.map(function (id) { return byId[id]; }).filter(Boolean);
        });
    }

    function queryUserDataIds(ids) {
        return queryIds(ids, {
            Fields:'UserData',
            EnableImages:false,
            ImageTypeLimit:0,
            EnableTotalRecordCount:false
        });
    }

    function watchAgainItems(section, signal) {
        section = section || {};
        var configuredMaximum = maximumSectionItems(section);
        var desiredItems = Number.isFinite(configuredMaximum) ? Math.min(200, configuredMaximum) : 100;
        var context = JSON.stringify([
            sectionSignature(section),
            sectionImageTypes(section),
            prop(section, 'IsMediaBar', 'isMediaBar', false) === true ? 'media-bar' : 'row',
            desiredItems
        ]);
        var cached = watchAgainCaches[context];
        if (cached && Date.now() - cached.savedAt < 30 * 1000) return Promise.resolve(cached.items);
        var persisted = cacheRead('watch-again:' + context, 5 * 60 * 1000);
        if (Array.isArray(persisted)) {
            watchAgainCaches[context] = { savedAt:Date.now(), items:persisted };
            return Promise.resolve(persisted);
        }
        if (watchAgainRequests[context]) return watchAgainRequests[context];
        var options = sectionItemOptions(section);
        var movieHistoryLimit = Math.max(100, Math.min(500, desiredItems * 3));
        var episodeHistoryLimit = Math.max(300, Math.min(2000, desiredItems * 10));
        // These can be large libraries. Run the two history reads one after
        // another so Watch Again never consumes both plugin request slots or
        // competes with Jellyfin's native navigation request.
        watchAgainRequests[context] = queryItems(Object.assign({}, options, {
            Filters:'IsPlayed', IncludeItemTypes:'Movie', Recursive:true,
            SortBy:'DatePlayed,SortName', SortOrder:'Descending', Limit:movieHistoryLimit,
            EnableTotalRecordCount:false
        }), signal).then(function (movies) {
            return queryItems(Object.assign({}, options, {
                Filters:'IsPlayed', IncludeItemTypes:'Episode', Recursive:true, IsVirtualItem:false,
                SortBy:'DatePlayed,SortName', SortOrder:'Descending', Limit:episodeHistoryLimit,
                EnableTotalRecordCount:false
            }), signal).then(function (episodes) { return [movies, episodes]; });
        }).then(function (groups) {
            var latestEpisodeBySeries = {};
            groups[1].forEach(function (episode) {
                var userData = prop(episode, 'UserData', 'userData', {}) || {};
                var seriesId = String(prop(episode, 'SeriesId', 'seriesId', ''));
                if (!seriesId || prop(userData, 'Played', 'played', false) !== true) return;
                var existing = latestEpisodeBySeries[seriesId];
                if (!existing || dateValue(episode, 'completed') > dateValue(existing, 'completed')) {
                    latestEpisodeBySeries[seriesId] = episode;
                }
            });
            var seriesIds = Object.keys(latestEpisodeBySeries);
            return queryIds(seriesIds, options, signal).catch(function (error) {
                if (error && error.name === 'AbortError') throw error;
                return [];
            }).then(function (seriesItems) {
                var seriesById = {};
                seriesItems.forEach(function (series) {
                    seriesById[String(prop(series, 'Id', 'id', ''))] = series;
                });
                var episodes = seriesIds.map(function (seriesId) {
                    var episode = latestEpisodeBySeries[seriesId];
                    var series = seriesById[seriesId] || {};
                    var tags = prop(series, 'ImageTags', 'imageTags', {}) || {};
                    var seriesName = String(prop(series, 'Name', 'name', prop(episode, 'SeriesName', 'seriesName', '')) || '');
                    var seasonNumber = Math.max(0, Number(prop(episode, 'ParentIndexNumber', 'parentIndexNumber', 0)) || 0);
                    var episodeNumber = Math.max(0, Number(prop(episode, 'IndexNumber', 'indexNumber', 0)) || 0);
                    var episodeCode = 'S' + String(seasonNumber).padStart(2, '0') + 'E' + String(episodeNumber).padStart(2, '0');
                    return Object.assign({}, episode, {
                        SeriesName:seriesName,
                        SeriesPrimaryImageTag:String(tags.Primary || tags.primary || prop(episode, 'SeriesPrimaryImageTag', 'seriesPrimaryImageTag', '') || ''),
                        _hssmWatchAgainEpisode:true,
                        _hssmWatchAgainSeriesId:seriesId,
                        _hssmWatchAgainTitle:[String(prop(episode, 'Name', 'name', '')), episodeCode, seriesName].filter(Boolean).join(' ')
                    });
                });
                var combined = orderItems(uniqueItems(groups[0].concat(episodes)), section).slice(0, desiredItems);
                watchAgainCaches[context] = { savedAt:Date.now(), items:combined };
                cacheWrite('watch-again:' + context, combined);
                return combined;
            });
        }).finally(function () { delete watchAgainRequests[context]; });
        return watchAgainRequests[context];
    }

    function loadWatchAgainItems(start, limit, section, signal) {
        section = section || {};
        return watchAgainItems(section, signal).then(function (items) {
            var offset = Math.max(0, Number(start) || 0);
            var count = Math.max(1, Math.min(100, Number(limit) || SECTION_PAGE_SIZE));
            return orderItems(items, section).slice(offset, offset + count);
        });
    }

    function cacheContext() {
        var server = window.ApiClient && typeof ApiClient.serverId === 'function' ? ApiClient.serverId() : 'server';
        return String(server || 'server') + ':' + String(currentUserId() || 'anonymous');
    }

    function cacheRead(name, maximumAge) {
        try {
            var stored = JSON.parse(localStorage.getItem('hssm-v3:' + cacheContext() + ':' + name) || 'null');
            if (!stored || Date.now() - Number(stored.savedAt || 0) > maximumAge) return null;
            return stored.value;
        } catch (_) { return null; }
    }

    function cacheWrite(name, value) {
        try { localStorage.setItem('hssm-v3:' + cacheContext() + ':' + name, JSON.stringify({ savedAt:Date.now(), value:value })); } catch (_) {}
    }

    function cacheRemove(name) {
        try { localStorage.removeItem('hssm-v3:' + cacheContext() + ':' + name); } catch (_) {}
    }

    function clearSectionCaches() {
        try {
            var prefix = 'hssm-v3:' + cacheContext() + ':section:';
            Object.keys(localStorage).filter(function (key) { return key.indexOf(prefix) === 0; }).forEach(function (key) { localStorage.removeItem(key); });
        } catch (_) {}
    }

    function sectionSignature(section) {
        var ids = prop(section, 'ItemIds', 'itemIds', []).map(String);
        var itemCount = Math.max(ids.length, Number(prop(section, 'ItemCount', 'itemCount', ids.length)) || 0);
        var itemTail = prop(section, 'ItemIdTail', 'itemIdTail', ids.slice(-5)).map(String);
        var sources = prop(section, 'SourceIds', 'sourceIds', []).map(String);
        return JSON.stringify([
            String(prop(section, 'Id', 'id', '')),
            String(prop(section, 'Type', 'type', '')),
            String(prop(section, 'ContentOrder', 'contentOrder', '')),
            Number(prop(section, 'MaxItems', 'maxItems', 0)) || 0,
            Number(prop(section, 'DisplayTopCount', 'displayTopCount', 0)) || 0,
            String(prop(section, 'CrunchyrollRatingMode', 'crunchyrollRatingMode', 'upvotes')),
            String(prop(section, 'CrunchyrollRatingOrder', 'crunchyrollRatingOrder', 'descending')),
            (prop(section, 'CrunchyrollStarRatings', 'crunchyrollStarRatings', [5]) || [5]).map(Number),
            itemCount, ids.slice(0, 5), itemTail, sources
        ]);
    }

    function sectionCache(section) {
        var id = String(prop(section, 'Id', 'id', ''));
        var cached = cacheRead('section:' + id, 24 * 60 * 60 * 1000);
        return cached && cached.signature === sectionSignature(section) && Array.isArray(cached.items) ? cached : null;
    }

    function saveSectionCache(section, items, cursor) {
        var id = String(prop(section, 'Id', 'id', ''));
        cacheWrite('section:' + id, { signature:sectionSignature(section), items:items, cursor:cursor });
    }

    function uniqueItems(items) {
        var seen = {};
        return (items || []).filter(function (item) {
            var id = String(prop(item, 'Id', 'id', ''));
            if (!id || seen[id]) return false;
            seen[id] = true;
            return true;
        });
    }

    function withoutNavigationFolders(items) {
        var navigationTypes = ['folder','collectionfolder','userrootfolder','aggregatefolder','storagefolder','channelfolder'];
        return (items || []).filter(function (item) {
            return navigationTypes.indexOf(String(prop(item, 'Type', 'type', '')).toLowerCase()) < 0;
        });
    }

    function postJson(path, body) {
        return ApiClient.ajax({
            type: 'POST',
            url: ApiClient.getUrl(path),
            data: JSON.stringify(body),
            contentType: 'application/json',
            dataType: 'json'
        });
    }

    function tagSource(value, sectionName) {
        var pieces = String(value || '').split('|');
        return {
            SourceLibraryId: resolvedLibraryId(pieces.shift() || ''),
            MetadataType: pieces.shift() || '',
            MetadataValue: pieces.join('|'),
            AdditionalLibraryIds: [],
            CollectionTitle: sectionName || '',
            Overview: '',
            ExistingCollectionAction: '',
            ArtPreference: 'JellyfinDefault'
        };
    }

    function loadTopItemsFromSources(section, signal) {
        var sources = prop(section, 'SourceIds', 'sourceIds', []).map(String).filter(Boolean);
        var sectionType = String(prop(section, 'Type', 'type', ''));
        var limit = Math.max(5, Math.min(100, Number(prop(section, 'DisplayTopCount', 'displayTopCount', 10)) || 10));
        var key = JSON.stringify([
            sectionSignature(section),
            sectionImageTypes(section),
            sources,
            limit,
            String(prop(section, 'Name', 'name', ''))
        ]);
        var persisted = cacheRead('top-recovery:' + key, 6 * 60 * 60 * 1000);
        if (Array.isArray(persisted)) return Promise.resolve(persisted);
        if (topRecoveryRequests[key]) return topRecoveryRequests[key];
        topRecoveryRequests[key] = sources.reduce(function (work, source) {
            return work.then(function (items) {
                var split = source.indexOf('|');
                var sourceType = split < 0 ? '' : source.slice(0, split);
                var sourceId = split < 0 ? '' : source.slice(split + 1);
                if (sourceType === 'collection' || sourceType === 'library') {
                    return queryItemSummaries({
                        ParentId:sourceType === 'library' ? resolvedLibraryId(sourceId) : sourceId,
                        Recursive:true, Limit:5000, EnableTotalRecordCount:false,
                        Fields:sectionType === 'crunchyroll-top-5-100' ? 'SortName,Tags' : 'CommunityRating,SortName,Tags'
                    }, signal).then(function (loaded) { return items.concat(sourceType === 'library' ? withoutNavigationFolders(loaded) : loaded); });
                }
                if (sourceType === 'tag') {
                    return postJson('CollectionManager/individual-collection-drafts/preview', tagSource(sourceId, prop(section, 'Name', 'name', ''))).then(function (preview) {
                        var ids = prop(preview, 'Items', 'items', []).map(function (item) { return String(prop(item, 'Id', 'id', '')); }).filter(Boolean);
                        return queryIds(ids, sectionItemOptions(section), signal).then(function (loaded) { return items.concat(loaded); });
                    });
                }
                return items;
            });
        }, Promise.resolve([])).then(function (items) {
            var ids = rankedTopEntries(uniqueItems(items), section)
                .slice(0, limit)
                .map(function (entry) { return String(prop(entry.item, 'Id', 'id', '')); })
                .filter(Boolean);
            return queryIds(ids, sectionItemOptions(section), signal).then(function (loaded) {
                cacheWrite('top-recovery:' + key, loaded);
                return loaded;
            });
        }).finally(function () { delete topRecoveryRequests[key]; });
        return topRecoveryRequests[key];
    }

    function activeSectionDraft(section) {
        var type = String(prop(section, 'Type', 'type', ''));
        var drafts = prop(section, 'Drafts', 'drafts', []) || [];
        if (!drafts.length) return null;
        if (type === 'rotating-sections') {
            var interval = Math.max(1, Number(prop(section, 'RotationIntervalMinutes', 'rotationIntervalMinutes', 1440)) || 1440);
            var start = Math.max(0, Number(prop(section, 'RotationStartUnixMilliseconds', 'rotationStartUnixMilliseconds', 0)) || 0);
            return drafts[Math.floor(Math.max(0, Date.now() - start) / (interval * 60000)) % drafts.length];
        }
        if (type === 'seasonal-sections') {
            var now = new Date();
            var today = (now.getMonth() + 1) * 100 + now.getDate();
            return drafts.find(function (draft) {
                var start = Math.max(1, Number(prop(draft, 'StartMonth', 'startMonth', 1))) * 100 + Math.max(1, Number(prop(draft, 'StartDay', 'startDay', 1)));
                var end = Math.max(1, Number(prop(draft, 'EndMonth', 'endMonth', 12))) * 100 + Math.max(1, Number(prop(draft, 'EndDay', 'endDay', 31)));
                return start <= end ? today >= start && today <= end : today >= start || today <= end;
            }) || null;
        }
        return null;
    }

    function imdbTaggedRating(item) {
        var tags = prop(item, 'Tags', 'tags', []);
        for (var index = 0; index < tags.length; index++) {
            var text = String(tags[index]);
            var match = text.match(/(?:^|\b)IMDb(?:\s+Rating)?[^0-9]{0,12}([0-9]+(?:\.[0-9]+)?)(?:\s*\/\s*10)?/i)
                || text.match(/(?:^|\b)(?:Community\s+)?Rating[^0-9]{0,12}([0-9]+(?:\.[0-9]+)?)(?:\s*\/\s*10)?/i);
            var tagged = match ? Number(match[1]) : NaN;
            if (Number.isFinite(tagged) && tagged > 0 && tagged <= 10) return tagged;
        }
        var nativeRating = Number(prop(item, 'CommunityRating', 'communityRating', NaN));
        return Number.isFinite(nativeRating) && nativeRating > 0 ? nativeRating : null;
    }

    function isRankedTopSectionType(type) {
        return type === 'top-10-50' || type === 'crunchyroll-top-5-100';
    }

    function crunchyrollVoteNumber(value) {
        var match = String(value || '').trim().replace(/,/g, '').match(/^([0-9]+(?:\.[0-9]+)?)\s*([kmb])?$/i);
        if (!match) return null;
        var suffix = String(match[2] || '').toLowerCase();
        var multiplier = suffix === 'k' ? 1000 : suffix === 'm' ? 1000000 : suffix === 'b' ? 1000000000 : 1;
        var number = Number(match[1]) * multiplier;
        return Number.isFinite(number) ? number : null;
    }

    function crunchyrollTaggedRating(item) {
        var tags = prop(item, 'Tags', 'tags', []);
        for (var index = 0; index < tags.length; index++) {
            var match = String(tags[index]).match(/^\s*crunchyrollratings\s*:\s*([0-9][0-9,.]*\s*[kmb]?)\s+upvotes?\s*\/\s*([0-9][0-9,.]*\s*[kmb]?)\s+downvotes?\s*$/i);
            if (!match) continue;
            var upvotes = crunchyrollVoteNumber(match[1]);
            var downvotes = crunchyrollVoteNumber(match[2]);
            if (upvotes == null || downvotes == null) continue;
            return { score:upvotes - downvotes, upvotes:upvotes, downvotes:downvotes };
        }
        return null;
    }

    function crunchyrollOverallRating(item) {
        var tags = prop(item, 'Tags', 'tags', []);
        for (var index = 0; index < tags.length; index++) {
            var match = String(tags[index]).match(/^\s*crunchyrollrating\s*:\s*([0-9]+(?:\.[0-9]+)?)\s*\/\s*5(?:\s+from\s+[0-9][0-9,]*\s+ratings?)?\s*$/i);
            var rating = match ? Number(match[1]) : NaN;
            if (Number.isFinite(rating) && rating >= 0 && rating <= 5) return rating;
        }
        return null;
    }

    function rankedTopEntries(items, section) {
        var sectionType = String(prop(section, 'Type', 'type', ''));
        if (sectionType === 'crunchyroll-top-5-100') {
            var mode = String(prop(section, 'CrunchyrollRatingMode', 'crunchyrollRatingMode', 'upvotes'));
            if (mode === 'upvotes') {
                return items.map(function (item) { return { item:item, rating:crunchyrollTaggedRating(item) }; })
                    .filter(function (entry) { return !!entry.rating; })
                    .sort(function (left, right) { return right.rating.score - left.rating.score || right.rating.upvotes - left.rating.upvotes || left.rating.downvotes - right.rating.downvotes; });
            }
            var order = String(prop(section, 'CrunchyrollRatingOrder', 'crunchyrollRatingOrder', 'descending'));
            var stars = {};
            (prop(section, 'CrunchyrollStarRatings', 'crunchyrollStarRatings', [5]) || [5]).forEach(function (value) { stars[Number(value)] = true; });
            var rated = items.map(function (item) { return { item:item, rating:crunchyrollOverallRating(item) }; }).filter(function (entry) { return Number.isFinite(entry.rating); });
            if (mode === 'star-categories') rated = rated.filter(function (entry) { return stars[Math.floor(entry.rating)] === true; });
            return rated.sort(function (left, right) { return order === 'ascending' ? left.rating - right.rating : right.rating - left.rating; });
        }
        return items.map(function (item) { return { item:item, rating:imdbTaggedRating(item) }; })
            .filter(function (entry) { return Number.isFinite(entry.rating); })
            .sort(function (left, right) { return right.rating - left.rating; });
    }

    function taggedRating(item) {
        var tags = prop(item, 'Tags', 'tags', []);
        for (var index = 0; index < tags.length; index++) {
            var match = String(tags[index]).match(/(?:community|tmdb|rating)\s*:\s*([0-9]+(?:\.[0-9]+)?)/i);
            if (match) return Number(match[1]);
        }
        return Number(prop(item, 'CommunityRating', 'communityRating', 0)) || 0;
    }

    function dateValue(item, field) {
        if (field === 'completed') {
            var userData = prop(item, 'UserData', 'userData', {}) || {};
            var completed = prop(userData, 'LastPlayedDate', 'lastPlayedDate', '');
            var completedParsed = Date.parse(completed);
            return Number.isFinite(completedParsed) ? completedParsed : 0;
        }
        var value = field === 'release'
            ? prop(item, 'PremiereDate', 'premiereDate', '') || prop(item, 'ProductionYear', 'productionYear', 0)
            : prop(item, 'DateCreated', 'dateCreated', '');
        var parsed = typeof value === 'number' ? value : Date.parse(value);
        return Number.isFinite(parsed) ? parsed : 0;
    }

    function orderItems(items, section) {
        var sectionType = String(prop(section, 'Type', 'type', ''));
        if (sectionType.indexOf('recently-listened-') === 0) return items.slice().sort(function (left, right) { return Number(prop(left, '_hssmRecentListeningIndex', '_hssmRecentListeningIndex', Number.MAX_SAFE_INTEGER)) - Number(prop(right, '_hssmRecentListeningIndex', '_hssmRecentListeningIndex', Number.MAX_SAFE_INTEGER)); });
        var order = isRankedTopSectionType(sectionType) ? 'rating-descending' : String(prop(section, 'ContentOrder', 'contentOrder', 'title-ascending'));
        var manualIds = prop(section, 'ItemIds', 'itemIds', []).map(String);
        var sourceIds = prop(section, 'SourceIds', 'sourceIds', []).map(String);
        var ranks = {};
        (manualIds.length ? manualIds : sourceIds).forEach(function (id, index) { ranks[id] = index; });
        var sorted = items.slice();
        if (isRankedTopSectionType(sectionType) && manualIds.length) {
            return sorted.sort(function (left, right) {
                return (ranks[String(prop(left, 'Id', 'id', ''))] ?? Number.MAX_SAFE_INTEGER) - (ranks[String(prop(right, 'Id', 'id', ''))] ?? Number.MAX_SAFE_INTEGER);
            });
        }
        if (order === 'random') {
            if (!section._hssmRandomRanks) section._hssmRandomRanks = {};
            sorted.forEach(function (item) {
                var itemId = String(prop(item, 'Id', 'id', ''));
                if (section._hssmRandomRanks[itemId] === undefined) section._hssmRandomRanks[itemId] = Math.random();
            });
            return sorted.sort(function (left, right) {
                return section._hssmRandomRanks[String(prop(left, 'Id', 'id', ''))] - section._hssmRandomRanks[String(prop(right, 'Id', 'id', ''))];
            });
        }
        if (order === 'manual') {
            return sorted.sort(function (left, right) {
                return (ranks[String(prop(left, 'Id', 'id', ''))] ?? Number.MAX_SAFE_INTEGER) - (ranks[String(prop(right, 'Id', 'id', ''))] ?? Number.MAX_SAFE_INTEGER);
            });
        }
        if (order === 'title-descending') return sorted.sort(function (left, right) { return String(prop(right, 'SortName', 'sortName', prop(right, 'Name', 'name', ''))).localeCompare(String(prop(left, 'SortName', 'sortName', prop(left, 'Name', 'name', '')))); });
        if (order === 'release-date-ascending') return sorted.sort(function (left, right) { return dateValue(left, 'release') - dateValue(right, 'release'); });
        if (order === 'release-date-descending') return sorted.sort(function (left, right) { return dateValue(right, 'release') - dateValue(left, 'release'); });
        if (order === 'date-added-descending') return sorted.sort(function (left, right) { return dateValue(right, 'added') - dateValue(left, 'added'); });
        if (order === 'date-added-ascending') return sorted.sort(function (left, right) { return dateValue(left, 'added') - dateValue(right, 'added'); });
        if (order === 'completed-descending') return sorted.sort(function (left, right) { return dateValue(right, 'completed') - dateValue(left, 'completed'); });
        if (order === 'completed-ascending') return sorted.sort(function (left, right) { return dateValue(left, 'completed') - dateValue(right, 'completed'); });
        if (order === 'rating-descending') return sorted.sort(function (left, right) {
            if (sectionType === 'crunchyroll-top-5-100') {
                var crunchyrollMode = String(prop(section, 'CrunchyrollRatingMode', 'crunchyrollRatingMode', 'upvotes'));
                if (crunchyrollMode !== 'upvotes') {
                    var leftOverall = crunchyrollOverallRating(left) || 0;
                    var rightOverall = crunchyrollOverallRating(right) || 0;
                    return String(prop(section, 'CrunchyrollRatingOrder', 'crunchyrollRatingOrder', 'descending')) === 'ascending' ? leftOverall - rightOverall : rightOverall - leftOverall;
                }
                var leftCrunchyroll = crunchyrollTaggedRating(left) || { score:0, upvotes:0, downvotes:Number.MAX_SAFE_INTEGER };
                var rightCrunchyroll = crunchyrollTaggedRating(right) || { score:0, upvotes:0, downvotes:Number.MAX_SAFE_INTEGER };
                return rightCrunchyroll.score - leftCrunchyroll.score || rightCrunchyroll.upvotes - leftCrunchyroll.upvotes || leftCrunchyroll.downvotes - rightCrunchyroll.downvotes;
            }
            var leftRating = sectionType === 'top-10-50' ? imdbTaggedRating(left) : taggedRating(left);
            var rightRating = sectionType === 'top-10-50' ? imdbTaggedRating(right) : taggedRating(right);
            return (rightRating || 0) - (leftRating || 0);
        });
        return sorted.sort(function (left, right) { return String(prop(left, 'SortName', 'sortName', prop(left, 'Name', 'name', ''))).localeCompare(String(prop(right, 'SortName', 'sortName', prop(right, 'Name', 'name', '')))); });
    }

    function maximumSectionItems(section) {
        var value = Number(prop(section, 'MaxItems', 'maxItems', 0)) || 0;
        return value > 0 ? Math.max(1, Math.min(10000, Math.floor(value))) : Number.POSITIVE_INFINITY;
    }

    function normalizedArtType(section) {
        var type = String(prop(section, 'ArtType', 'artType', 'automatic')).toLowerCase();
        var names = {
            poster: 'Primary',
            primary: 'Primary',
            art: 'Art',
            backdrop: 'Backdrop',
            banner: 'Banner',
            logo: 'Logo',
            thumb: 'Thumb',
            disc: 'Disc',
            box: 'Box',
            'box-rear': 'BoxRear',
            screenshot: 'Screenshot',
            menu: 'Menu',
            chapter: 'Chapter'
        };
        return names[type] || 'Automatic';
    }

    function imageCandidate(item, type) {
        var id = String(prop(item, 'Id', 'id', ''));
        var imageTags = prop(item, 'ImageTags', 'imageTags', {}) || {};
        if (type === 'Backdrop') {
            var backdrops = prop(item, 'BackdropImageTags', 'backdropImageTags', []) || [];
            if (backdrops.length) return { id: id, type: type };
            var parentBackdrops = prop(item, 'ParentBackdropImageTags', 'parentBackdropImageTags', []) || [];
            var parentBackdropId = prop(item, 'ParentBackdropItemId', 'parentBackdropItemId', '');
            if (parentBackdrops.length && parentBackdropId) return { id: String(parentBackdropId), type: type };
            return null;
        }
        if (type === 'Thumb') {
            if (imageTags.Thumb) return { id: id, type: type };
            var parentThumbTag = prop(item, 'ParentThumbImageTag', 'parentThumbImageTag', '');
            var parentThumbId = prop(item, 'ParentThumbItemId', 'parentThumbItemId', '');
            if (parentThumbTag && parentThumbId) return { id: String(parentThumbId), type: type };
            return null;
        }
        if (type === 'Primary') {
            if (imageTags.Primary) return { id: id, type: type };
            var seriesTag = prop(item, 'SeriesPrimaryImageTag', 'seriesPrimaryImageTag', '');
            var seriesId = prop(item, 'SeriesId', 'seriesId', '');
            if (seriesTag && seriesId) return { id: String(seriesId), type: type };
            var primaryTag = prop(item, 'PrimaryImageTag', 'primaryImageTag', '');
            var primaryId = prop(item, 'PrimaryImageItemId', 'primaryImageItemId', id);
            if (primaryTag) return { id: String(primaryId || id), type: type };
            return null;
        }
        return imageTags[type] ? { id: id, type: type } : null;
    }

    function cardImage(item, section) {
        var shape = String(prop(section, 'ArtShape', 'artShape', 'poster'));
        var selected = normalizedArtType(section);
        var preferred = selected === 'Automatic'
            ? (shape === 'wide' ? ['Backdrop', 'Thumb', 'Banner', 'Primary'] : ['Primary', 'Thumb', 'Backdrop'])
            : [selected, 'Primary', 'Thumb', 'Backdrop'];
        var candidate = null;
        preferred.some(function (type) {
            candidate = imageCandidate(item, type);
            return !!candidate;
        });
        if (!candidate) return '';
        // Jellyfin scales to these limits before the artwork reaches the card.
        // Allow for high-density screens while retaining the existing 1x sizes.
        var pixelRatio = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
        var baseSize = shape === 'wide' ? [640, 360] : (shape === 'poster' || shape === 'book' ? [420, 630] : [480, 480]);
        var dimensions = { maxWidth: Math.ceil(baseSize[0] * pixelRatio), maxHeight: Math.ceil(baseSize[1] * pixelRatio), quality: 90 };
        return ApiClient.getUrl('Items/' + encodeURIComponent(candidate.id) + '/Images/' + candidate.type, dimensions);
    }

    function cardShape(section) {
        var shape = String(prop(section, 'ArtShape', 'artShape', 'poster'));
        if (shape === 'wide') return { name: 'wide', card: 'overflowBackdropCard', padder: 'cardPadder-backdrop' };
        if (shape === 'book') return { name: 'book', card: 'overflowPortraitCard', padder: 'cardPadder-overflowPortrait' };
        if (shape === 'square') return { name: 'square', card: 'overflowSquareCard', padder: 'cardPadder-square' };
        if (shape === 'circle') return { name: 'circle', card: 'overflowSquareCard', padder: 'cardPadder-square' };
        return { name: 'poster', card: 'overflowPortraitCard', padder: 'cardPadder-overflowPortrait' };
    }

    function personNames(values) {
        return (values || []).map(function (value) { return String(typeof value === 'string' ? value : prop(value, 'Name', 'name', '')); }).filter(Boolean);
    }

    function bookAuthor(item) {
        var allPeople = prop(item, 'People', 'people', []) || [];
        var people = allPeople.filter(function (person) {
            var role = String(prop(person, 'Type', 'type', prop(person, 'Role', 'role', ''))).toLowerCase();
            return role === 'author' || role === 'writer';
        });
        if (!people.length && (String(prop(item, 'Type', 'type', '')) === 'Book' || String(prop(item, 'Type', 'type', '')) === 'AudioBook')) {
            people = allPeople.filter(function (person) {
                return String(prop(person, 'Type', 'type', prop(person, 'Role', 'role', ''))).toLowerCase() === 'composer';
            });
        }
        var title = String(prop(item, 'Name', 'name', '')).trim().toLowerCase();
        var scalarAuthor = String(prop(item, 'AlbumArtist', 'albumArtist', '') || '').trim();
        return personNames(people)
            .concat(personNames(prop(item, 'AlbumArtists', 'albumArtists', [])), scalarAuthor ? [scalarAuthor] : [], personNames(prop(item, 'Artists', 'artists', [])))
            .filter(function (name, index, values) { return !!name && name.trim().toLowerCase() !== title && values.indexOf(name) === index; })
            .join(', ');
    }

    function card(item, section, rank) {
        var id = String(prop(item, 'Id', 'id', ''));
        var name = String(prop(item, 'Name', 'name', ''));
        var type = String(prop(item, 'Type', 'type', ''));
        var isMyList = String(prop(section, 'Id', 'id', '')) === 'my-list' || String(prop(section, 'Type', 'type', '')) === 'my-list-content';
        var isContinue = isContinueSectionType(String(prop(section, 'Type', 'type', '')));
        var isWatchAgainEpisode = prop(item, '_hssmWatchAgainEpisode', '_hssmWatchAgainEpisode', false) === true;
        var isWatchAgain = String(prop(section, 'Type', 'type', '')) === 'watch-again' || isWatchAgainEpisode;
        var seriesId = String(prop(item, '_hssmWatchAgainSeriesId', '_hssmWatchAgainSeriesId', prop(item, 'SeriesId', 'seriesId', '')));
        var seriesName = String(prop(item, 'SeriesName', 'seriesName', ''));
        var year = prop(item, 'ProductionYear', 'productionYear', '');
        var serverId = typeof ApiClient.serverId === 'function' ? ApiClient.serverId() : '';
        var mediaType = String(prop(item, 'MediaType', 'mediaType', type === 'Movie' || type === 'Series' || type === 'Episode' || type === 'Video' ? 'Video' : ''));
        var isFolder = type === 'Series' || type === 'Season' || type === 'BoxSet' || type === 'CollectionFolder';
        var href = '#/details?id=' + encodeURIComponent(id) + (serverId ? '&serverId=' + encodeURIComponent(serverId) : '');
        var seriesHref = '#/details?id=' + encodeURIComponent(seriesId || id) + (serverId ? '&serverId=' + encodeURIComponent(serverId) : '');
        var shape = cardShape(section);
        var useSeriesPrimary = type === 'Episode' && seriesId && (isMyList || isWatchAgain || isContinue);
        var imageItem = useSeriesPrimary ? Object.assign({}, item, { Id:seriesId, ImageTags:{ Primary:prop(item, 'SeriesPrimaryImageTag', 'seriesPrimaryImageTag', '') || 'series-primary' }, BackdropImageTags:[], ParentBackdropImageTags:[] }) : item;
        var imageUrl = cardImage(imageItem, isWatchAgain && type === 'Episode' ? Object.assign({}, section, { ArtType:'primary', artType:'primary' }) : section);
        var showText = prop(section, 'ShowText', 'showText', true) !== false;
        // CSS background images are otherwise fetched immediately, including
        // cards many rows below the viewport. Keep the URL inert until the
        // shared artwork observer says the card is close enough to be useful.
        var imageSource = imageUrl ? ' data-hssm-image-url="' + escapeHtml(imageUrl) + '"' : '';
        var footer = '';
        var textClass = 'cardText hssm-card-text' + (shape.name === 'circle' ? ' cardTextCentered hssm-card-text-centered' : ' hssm-card-text-left');
        if (showText && isMyList && type === 'Episode') {
            footer = '<div class="' + textClass + ' cardText-first hssm-card-title"><bdi><a is="emby-linkbutton" href="' + escapeHtml(seriesHref) + '" class="itemAction textActionButton">' + escapeHtml(seriesName || 'Unknown Series') + '</a></bdi></div><div class="' + textClass + ' cardText-secondary hssm-card-year"><bdi><a is="emby-linkbutton" href="' + escapeHtml(href) + '" class="itemAction textActionButton">' + escapeHtml(name) + '</a></bdi></div>';
        } else if (showText && isContinue && type === 'Episode') {
            var continueSeason = Math.max(0, Number(prop(item, 'ParentIndexNumber', 'parentIndexNumber', 0)) || 0);
            var continueEpisode = Math.max(0, Number(prop(item, 'IndexNumber', 'indexNumber', 0)) || 0);
            var continueCode = 'S' + String(continueSeason).padStart(2, '0') + 'E' + String(continueEpisode).padStart(2, '0');
            var continueTitle = [name, continueCode, seriesName].filter(Boolean).join(' ');
            footer = '<div class="' + textClass + ' cardText-first hssm-card-title"><bdi><a is="emby-linkbutton" href="' + escapeHtml(href) + '" class="itemAction textActionButton">' + escapeHtml(continueTitle) + '</a></bdi></div>';
        } else if (showText && isWatchAgain && type === 'Episode') {
            var seasonNumber = Math.max(0, Number(prop(item, 'ParentIndexNumber', 'parentIndexNumber', 0)) || 0);
            var episodeNumber = Math.max(0, Number(prop(item, 'IndexNumber', 'indexNumber', 0)) || 0);
            var episodeCode = 'S' + String(seasonNumber).padStart(2, '0') + 'E' + String(episodeNumber).padStart(2, '0');
            var watchAgainTitle = String(prop(item, '_hssmWatchAgainTitle', '_hssmWatchAgainTitle', '')) || [name, episodeCode, seriesName].filter(Boolean).join(' ');
            footer = '<div class="' + textClass + ' cardText-first hssm-card-title"><bdi><a is="emby-linkbutton" href="' + escapeHtml(href) + '" class="itemAction textActionButton">' + escapeHtml(watchAgainTitle) + '</a></bdi></div>';
        } else if (showText) {
            var author = type === 'Book' || type === 'AudioBook' ? bookAuthor(item) : '';
            footer = '<div class="' + textClass + ' cardText-first hssm-card-title"><bdi><a is="emby-linkbutton" href="' + escapeHtml(href) + '" class="itemAction textActionButton">' + escapeHtml(name) + '</a></bdi></div>' + (author ? '<div class="' + textClass + ' cardText-secondary hssm-card-author"><bdi>' + escapeHtml(author) + '</bdi></div>' : year ? '<div class="' + textClass + ' cardText-secondary hssm-card-year"><bdi>' + escapeHtml(year) + '</bdi></div>' : '');
        }
        var rankDigits = String(rank || '').length;
        var rankMarkup = rank && prop(section, 'ShowRankNumbers', 'showRankNumbers', true) !== false ? '<span class="hssm-rank-number hssm-rank-digits-' + rankDigits + '" aria-hidden="true"><span class="hssm-rank-glyph">' + rank + '</span></span>' : '';
        var playMarkup = '<div class="cardOverlayContainer itemAction" data-action="link"><a href="' + escapeHtml(href) + '" class="cardImageContainer" aria-label="' + escapeHtml(name) + '"></a>' +
            '<button is="paper-icon-button-light" type="button" class="cardOverlayButton cardOverlayButton-hover itemAction paper-icon-button-light cardOverlayFab-primary" data-action="resume" title="Play" aria-label="Play ' + escapeHtml(name) + '"><span class="material-icons cardOverlayButtonIcon cardOverlayButtonIcon-hover play_arrow" aria-hidden="true"></span></button></div>';
        return '<div class="card ' + shape.card + ' card-hoverable card-withuserdata hssm-client-card" data-id="' + escapeHtml(id) + '" data-serverid="' + escapeHtml(serverId) + '" data-type="' + escapeHtml(type) + '" data-mediatype="' + escapeHtml(mediaType) + '" data-isfolder="' + String(isFolder) + '">' +
            '<div class="cardBox' + (showText ? ' cardBox-bottompadded' : '') + '"><div class="cardScalable">' + rankMarkup + '<div class="cardPadder ' + shape.padder + '"></div>' +
            '<a is="emby-linkbutton" href="' + escapeHtml(href) + '" data-action="link" class="cardImageContainer coveredImage cardContent itemAction" aria-label="' + escapeHtml(name) + '"' + imageSource + '></a>' + playMarkup +
            '</div>' + footer + '</div></div>';
    }

    function sectionNode(section, items, loading, forceOwnedScroller) {
        var node = document.createElement('div');
        var id = String(prop(section, 'Id', 'id', ''));
        var name = String(prop(section, 'Name', 'name', ''));
        var artSize = String(prop(section, 'ArtSize', 'artSize', 'medium'));
        var artShape = cardShape(section).name;
        var artType = String(prop(section, 'ArtType', 'artType', 'automatic'));
        var pageId = String(prop(section, 'PageId', 'pageId', 'home'));
        var type = String(prop(section, 'Type', 'type', ''));
        var showSectionName = prop(section, 'ShowSectionName', 'showSectionName', true) !== false;
        var titleDestination = sectionTitleDestination(section);
        var titleAttributes = type === 'my-list-content'
            ? ' href="#/home" data-hssm-open-my-list="true"'
            : titleDestination ? ' href="' + escapeHtml(titleDestination) + '"' : ' href="#" data-hssm-open-section="' + escapeHtml(id) + '"';
        var sectionTitleMarkup = showSectionName ? '<div class="sectionTitleContainer sectionTitleContainer-cards padded-left"><a is="emby-linkbutton" class="more button-flat button-flat-mini sectionTitleTextButton hssm-section-title-link"' + titleAttributes + '><h2 class="sectionTitle sectionTitle-cards">' + escapeHtml(name) + '</h2><span class="material-icons chevron_right" aria-hidden="true"></span></a></div>' : '';
        var ownsScroller = forceOwnedScroller === true || (pageId !== 'home' && pageId !== 'my-list');
        var ranked = isRankedTopSectionType(type) && prop(section, 'ShowRankNumbers', 'showRankNumbers', true) !== false;
        node.className = 'verticalSection emby-scroller-container hssm-client-section hssm-size-' + artSize + ' hssm-shape-' + artShape + ' hssm-art-' + artType + (showSectionName ? '' : ' hssm-hide-section-name') + (ranked ? ' hssm-top-ranked hssm-rank-' + String(prop(section, 'RankNumberColorMode', 'rankNumberColorMode', 'solid')) : '');
        node.style.setProperty('--hssm-rank-one', String(prop(section, 'RankNumberColorOne', 'rankNumberColorOne', '#f5f5f7')));
        node.style.setProperty('--hssm-rank-two', String(prop(section, 'RankNumberColorTwo', 'rankNumberColorTwo', '#f5f5f7')));
        var rankShadow = String(prop(section, 'RankNumberShadowColor', 'rankNumberShadowColor', '#000000'));
        var rankShadowMatch = /^#([0-9a-f]{6})$/i.exec(rankShadow);
        if (rankShadowMatch) {
            var rankShadowNumber = parseInt(rankShadowMatch[1], 16);
            rankShadow = 'rgba(' + ((rankShadowNumber >> 16) & 255) + ', ' + ((rankShadowNumber >> 8) & 255) + ', ' + (rankShadowNumber & 255) + ', 0.55)';
        }
        node.style.setProperty('--hssm-rank-shadow', rankShadow);
        var rankFont = String(prop(section, 'RankNumberFontDataUrl', 'rankNumberFontDataUrl', ''));
        if (rankFont && isRankedTopSectionType(type)) { var family = 'hssm-rank-' + id.replace(/[^a-z0-9_-]/gi, ''); var styleId = family + '-font'; var fontStyle = document.getElementById(styleId); if (!fontStyle) { fontStyle = document.createElement('style'); fontStyle.id = styleId; document.head.appendChild(fontStyle); } fontStyle.textContent = '@font-face{font-family:"' + family + '";src:url("' + rankFont.replace(/"/g, '') + '")}'; node.style.setProperty('--hssm-rank-font', '"' + family + '"'); }
        node.dataset.hssmSectionId = id;
        if (!items.length) {
            if (loading) {
                node.innerHTML = sectionTitleMarkup + '<p class="hssm-section-loading padded-left">Loading section content…</p>';
                node.dataset.hssmLoading = 'true';
            } else if (String(prop(section, 'Type', 'type', '')) === 'my-list-content') {
                node.innerHTML = sectionTitleMarkup + '<p class="hssm-empty-list padded-left">My List is empty.</p>';
            } else {
                node.hidden = true;
            }
            return node;
        }
        var cards = items.map(function (item, index) { return card(item, section, isRankedTopSectionType(type) ? index + 1 : 0); }).join('');
        var scroller = ownsScroller
            ? '<div class="hssm-owned-scroll-shell"><button type="button" class="hssm-scroll-button hssm-scroll-button-left emby-button" data-hssm-scroll-direction="left" aria-label="Scroll ' + escapeHtml(name) + ' left"><span class="material-icons chevron_left" aria-hidden="true"></span></button><div class="hssm-client-scroller hssm-owned-horizontal-scroll padded-top-focusscale padded-bottom-focusscale"><div is="emby-itemscontainer" class="focuscontainer-x itemsContainer hssm-client-items">' + cards + '</div></div><button type="button" class="hssm-scroll-button hssm-scroll-button-right emby-button" data-hssm-scroll-direction="right" aria-label="Scroll ' + escapeHtml(name) + ' right"><span class="material-icons chevron_right" aria-hidden="true"></span></button></div>'
            : '<div is="emby-scroller" class="hssm-client-scroller padded-top-focusscale padded-bottom-focusscale" data-horizontal="true" data-centerfocus="true" data-scrollevent="true"><div is="emby-itemscontainer" class="focuscontainer-x itemsContainer scrollSlider animatedScrollX hssm-client-items">' + cards + '</div></div>';
        node.innerHTML = sectionTitleMarkup + scroller;
        return node;
    }

    function sectionTitleDestination(section) {
        var type = String(prop(section, 'Type', 'type', ''));
        var sources = (prop(section, 'SourceIds', 'sourceIds', []) || []).map(String).filter(Boolean);
        if (sources.length !== 1) return '';
        var source = sources[0];
        var split = source.indexOf('|');
        var prefix = split > 0 ? source.slice(0, split) : '';
        var id = split > 0 ? source.slice(split + 1) : source;
        var collection = prefix === 'collection' || ['individual-collection-content', 'multiple-collection-content', 'multiple-collections-in-a-row'].indexOf(type) >= 0;
        var library = prefix === 'library' || ['library-content', 'multiple-library-content', 'libraries-in-a-row'].indexOf(type) >= 0;
        if (collection && id) return breadcrumbDetailHref(id);
        if (!library || !id) return '';
        var view = (liveViewsCache || []).find(function (item) { return String(prop(item, 'Id', 'id', '')) === id; });
        var collectionType = String(prop(view, 'CollectionType', 'collectionType', '') || '').toLowerCase();
        var route = collectionType === 'tvshows' ? 'tv' : collectionType === 'music' ? 'music' : collectionType === 'books' ? 'books' : collectionType === 'movies' ? 'movies' : 'list';
        return breadcrumbLibraryHref(route, id);
    }

    function closeSectionListingPage() {
        var page = document.querySelector('.hssm-section-listing-page');
        if (page) page.remove();
        document.body.classList.remove('hssm-section-listing-open');
    }

    function sectionListingItems(section, state) {
        var type = String(prop(section, 'Type', 'type', ''));
        var ids = prop(section, 'ItemIds', 'itemIds', []).map(String).filter(Boolean);
        var total = sectionItemCount(section);
        if (ids.length) {
            var allIds = total > ids.length ? requestSectionIds(section, 0, total) : Promise.resolve(ids);
            return allIds.then(function (loadedIds) { return queryIds(loadedIds, sectionItemOptions(section)); });
        }
        if (type === 'my-list-content') return loadLikedItems(true);
        if (type === 'watch-again') return watchAgainItems(section);
        var dynamic = dynamicSectionItems(section, state && state.preferences || latestNativePreferences || {}, state && state.container || activeManagedSectionContainer() || document);
        if (dynamic) return dynamic;
        if (isRankedTopSectionType(type)) return loadTopItemsFromSources(section);
        return Promise.resolve(state && state.items ? state.items : []);
    }

    function openSectionListingPage(section, state) {
        closeSectionListingPage();
        var page = document.createElement('section');
        page.className = 'hssm-section-listing-page hssm-size-medium hssm-shape-poster';
        page.innerHTML = '<div class="hssm-section-listing-header"><button type="button" is="emby-button" class="raised hssm-section-listing-back"><span class="material-icons arrow_back" aria-hidden="true"></span> Back</button><h1>' + escapeHtml(prop(section, 'Name', 'name', 'Section')) + '</h1></div><div class="hssm-section-listing-controls"><div class="inputContainer"><label class="inputLabel inputLabelUnfocused">Filter</label><input is="emby-input" type="search" data-hssm-section-filter placeholder="Filter this section" /></div><div class="selectContainer"><label class="selectLabel">Media Type</label><select is="emby-select" data-hssm-section-type-filter><option value="">All Media Types</option><option value="Movie">Movies</option><option value="Series">Series</option><option value="Episode">Episodes</option><option value="Audio">Audio</option><option value="Book">Books</option></select></div><div class="selectContainer"><label class="selectLabel">Image Type</label><select is="emby-select" data-hssm-section-image-type><option value="automatic">Automatic</option><option value="primary">Primary</option><option value="art">Art</option><option value="backdrop">Backdrop</option><option value="banner">Banner</option><option value="logo">Logo</option><option value="thumb">Thumb</option><option value="disc">Disc</option><option value="box">Box</option><option value="box-rear">Box Rear</option><option value="screenshot">Screenshot</option><option value="menu">Menu</option><option value="chapter">Chapter</option></select></div><div class="selectContainer"><label class="selectLabel">Sort By</label><select is="emby-select" data-hssm-section-sort><option value="title">Title (A–Z)</option><option value="title-desc">Title (Z–A)</option><option value="year-desc">Year (Newest First)</option><option value="year-asc">Year (Oldest First)</option><option value="rating">Rating (Highest First)</option><option value="added">Recently Added</option></select></div></div><p class="hssm-section-listing-status">Loading section content…</p><div class="hssm-section-listing-grid"></div>';
        document.body.appendChild(page);
        document.body.classList.add('hssm-section-listing-open');
        page.querySelector('.hssm-section-listing-back').addEventListener('click', closeSectionListingPage);
        sectionListingItems(section, state).then(function (loaded) {
            var items = uniqueItems(loaded || []);
            var filter = page.querySelector('[data-hssm-section-filter]');
            var typeFilter = page.querySelector('[data-hssm-section-type-filter]');
            var imageType = page.querySelector('[data-hssm-section-image-type]');
            var sort = page.querySelector('[data-hssm-section-sort]');
            function paint() {
                var query = String(filter.value || '').trim().toLowerCase();
                var mediaType = typeFilter.value;
                var visible = items.filter(function (item) {
                    return (!query || String(prop(item, 'Name', 'name', '')).toLowerCase().indexOf(query) >= 0) && (!mediaType || String(prop(item, 'Type', 'type', '')) === mediaType);
                }).slice();
                visible.sort(function (left, right) {
                    var leftName = String(prop(left, 'SortName', 'sortName', prop(left, 'Name', 'name', ''))), rightName = String(prop(right, 'SortName', 'sortName', prop(right, 'Name', 'name', '')));
                    if (sort.value === 'title-desc') return rightName.localeCompare(leftName);
                    if (sort.value === 'year-desc') return Number(prop(right, 'ProductionYear', 'productionYear', 0)) - Number(prop(left, 'ProductionYear', 'productionYear', 0));
                    if (sort.value === 'year-asc') return Number(prop(left, 'ProductionYear', 'productionYear', 0)) - Number(prop(right, 'ProductionYear', 'productionYear', 0));
                    if (sort.value === 'rating') return Number(prop(right, 'CommunityRating', 'communityRating', 0)) - Number(prop(left, 'CommunityRating', 'communityRating', 0));
                    if (sort.value === 'added') return String(prop(right, 'DateCreated', 'dateCreated', '')).localeCompare(String(prop(left, 'DateCreated', 'dateCreated', '')));
                    return leftName.localeCompare(rightName);
                });
                page.querySelector('.hssm-section-listing-status').textContent = visible.length + (visible.length === 1 ? ' item' : ' items');
                var selectedImageType = String(imageType.value || 'automatic');
                var wideImage = ['art','backdrop','banner','thumb','screenshot'].indexOf(selectedImageType) >= 0;
                page.classList.toggle('hssm-shape-poster', !wideImage);
                page.classList.toggle('hssm-shape-wide', wideImage);
                var listingSection = Object.assign({}, section, { ArtSize:'medium', artSize:'medium', ArtType:selectedImageType, artType:selectedImageType, ArtShape:wideImage ? 'wide' : 'poster', artShape:wideImage ? 'wide' : 'poster', ShowText:true, showText:true });
                page.querySelector('.hssm-section-listing-grid').innerHTML = visible.map(function (item) { return card(item, listingSection, 0); }).join('');
                if (window.CustomElements && typeof window.CustomElements.upgradeSubtree === 'function') window.CustomElements.upgradeSubtree(page);
                observeCardArtwork(page.querySelector('.hssm-section-listing-grid'));
                if (setting(state && state.settings, 'EnableMyList', false)) Array.from(page.querySelectorAll('.card[data-id]')).forEach(addMyListButton);
            }
            filter.addEventListener('input', paint);
            typeFilter.addEventListener('change', paint);
            imageType.addEventListener('change', paint);
            sort.addEventListener('change', paint);
            page.addEventListener('click', function (event) { if (event.target.closest('.card a[href]')) window.setTimeout(closeSectionListingPage, 0); });
            paint();
        }).catch(function () { page.querySelector('.hssm-section-listing-status').textContent = 'This section could not be loaded right now.'; });
    }

    function upgradeSectionControls(node) {
        if (!node) return;
        observeCardArtwork(node);
        if (window.CustomElements && typeof window.CustomElements.upgradeSubtree === 'function') {
            window.CustomElements.upgradeSubtree(node);
        }
        if (node.dataset.hssmArrowFallbackBound !== 'true') {
            node.dataset.hssmArrowFallbackBound = 'true';
            node.addEventListener('click', function (event) {
                var button = event.target.closest('.emby-scrollbuttons-button');
                var scroller = node.querySelector('.hssm-client-scroller');
                if (!button || !scroller) return;
                var before = typeof scroller.getScrollPosition === 'function' ? Number(scroller.getScrollPosition()) || 0 : Number(scroller.scrollLeft) || 0;
                var direction = button.getAttribute('data-direction') === 'left' ? -1 : 1;
                window.setTimeout(function () {
                    if (!node.isConnected || !scroller.isConnected) return;
                    var after = typeof scroller.getScrollPosition === 'function' ? Number(scroller.getScrollPosition()) || 0 : Number(scroller.scrollLeft) || 0;
                    if (Math.abs(after - before) > 1) return;
                    var distance = Math.max(240, Math.round((scroller.clientWidth || node.clientWidth || 800) * 0.82));
                    var target = Math.max(0, before + direction * distance);
                    if (typeof scroller.scrollToPosition === 'function') scroller.scrollToPosition(target, false);
                    else if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ left:target, behavior:'smooth' });
                    else scroller.scrollLeft = target;
                }, 360);
            }, true);
        }
        var ownedScroller = node.querySelector('.hssm-owned-horizontal-scroll');
        if (ownedScroller && ownedScroller.dataset.hssmOwnedScrollBound !== 'true') {
            ownedScroller.dataset.hssmOwnedScrollBound = 'true';
            var shell = ownedScroller.closest('.hssm-owned-scroll-shell');
            var ownedItems = ownedScroller.querySelector('.hssm-client-items');
            var buttons = shell ? Array.from(shell.querySelectorAll('[data-hssm-scroll-direction]')) : [];
            var maximumOffset = function () {
                var trackWidth = ownedItems ? Math.max(ownedItems.scrollWidth || 0, ownedItems.getBoundingClientRect().width || 0) : ownedScroller.scrollWidth;
                return Math.max(0, trackWidth - ownedScroller.clientWidth);
            };
            var currentOffset = function () {
                return ownedScroller.dataset.hssmTranslated === 'true' ? Number(ownedScroller.dataset.hssmOwnedOffset || 0) : Number(ownedScroller.scrollLeft || 0);
            };
            var setOwnedOffset = function (value) {
                var target = Math.max(0, Math.min(maximumOffset(), Number(value) || 0));
                ownedScroller.scrollLeft = 0;
                if (target > 1 && ownedItems) {
                    ownedScroller.dataset.hssmTranslated = 'true';
                    ownedScroller.dataset.hssmOwnedOffset = String(target);
                    ownedItems.style.transform = 'translate3d(-' + target + 'px,0,0)';
                } else {
                    delete ownedScroller.dataset.hssmTranslated;
                    delete ownedScroller.dataset.hssmOwnedOffset;
                    if (ownedItems) ownedItems.style.transform = '';
                }
                ownedScroller.dispatchEvent(new Event('scroll'));
            };
            ownedScroller._hssmSetOwnedOffset = setOwnedOffset;
            var updateButtons = function () {
                var maximum = maximumOffset();
                var current = currentOffset();
                buttons.forEach(function (button) {
                    button.disabled = button.dataset.hssmScrollDirection === 'left' ? current <= 1 : maximum <= 1 || current >= maximum - 1;
                });
            };
            buttons.forEach(function (button) {
                button.addEventListener('click', function () {
                    var direction = button.dataset.hssmScrollDirection === 'left' ? -1 : 1;
                    var distance = Math.max(240, Math.round((ownedScroller.clientWidth || node.clientWidth || 800) * 0.82));
                    setOwnedOffset(currentOffset() + direction * distance);
                    updateButtons();
                });
            });
            ownedScroller.addEventListener('scroll', updateButtons, { passive:true });
            ownedScroller.addEventListener('wheel', function (event) {
                if (maximumOffset() <= 1) return;
                var horizontalGesture = Math.abs(event.deltaX) >= Math.abs(event.deltaY) && event.deltaX !== 0;
                var shiftedWheel = event.shiftKey && event.deltaY !== 0;
                if (!horizontalGesture && !shiftedWheel) return;
                var amount = horizontalGesture ? event.deltaX : event.deltaY;
                if (!amount) return;
                var before = currentOffset();
                setOwnedOffset(currentOffset() + amount);
                updateButtons();
                if (Math.abs(currentOffset() - before) > 0.5) event.preventDefault();
            }, { passive:false });
            var drag = null;
            var suppressClick = false;
            ownedScroller.addEventListener('pointerdown', function (event) {
                if (event.pointerType !== 'mouse' || event.button !== 0) return;
                drag = { id:event.pointerId, x:event.clientX, start:currentOffset(), moved:false };
            });
            ownedScroller.addEventListener('pointermove', function (event) {
                if (!drag || drag.id !== event.pointerId) return;
                var distance = event.clientX - drag.x;
                if (Math.abs(distance) < 4 && !drag.moved) return;
                drag.moved = true;
                suppressClick = true;
                if (typeof ownedScroller.setPointerCapture === 'function') ownedScroller.setPointerCapture(event.pointerId);
                setOwnedOffset(drag.start - distance);
                event.preventDefault();
            });
            function endDrag(event) {
                if (!drag || drag.id !== event.pointerId) return;
                if (typeof ownedScroller.releasePointerCapture === 'function' && ownedScroller.hasPointerCapture && ownedScroller.hasPointerCapture(event.pointerId)) ownedScroller.releasePointerCapture(event.pointerId);
                drag = null;
                updateButtons();
            }
            ownedScroller.addEventListener('pointerup', endDrag);
            ownedScroller.addEventListener('pointercancel', endDrag);
            ownedScroller.addEventListener('dragstart', function (event) { if (drag) event.preventDefault(); });
            ownedScroller.addEventListener('click', function (event) {
                if (!suppressClick) return;
                suppressClick = false;
                event.preventDefault();
                event.stopPropagation();
            }, true);
            if (typeof ResizeObserver === 'function') {
                var scrollResizeObserver = new ResizeObserver(updateButtons);
                scrollResizeObserver.observe(ownedScroller);
                if (ownedItems) scrollResizeObserver.observe(ownedItems);
            }
            window.setTimeout(updateButtons, 0);
        }
    }

    function nativePreferences() {
        var userId = currentUserId();
        var fallback = cacheRead('native-home-preferences', 24 * 60 * 60 * 1000) || latestNativePreferences || {};
        if (!userId || typeof ApiClient.getDisplayPreferences !== 'function') return Promise.resolve(fallback);
        return ApiClient.getDisplayPreferences('usersettings', userId, 'emby').then(function (result) {
            var preferences = prop(result, 'CustomPrefs', 'customPrefs', {});
            cacheWrite('native-home-preferences', preferences);
            return preferences;
        }, function () { return fallback; });
    }

    function nativeTypes(preferences) {
        var values = [];
        for (var index = 0; index < 10; index++) values.push(preferences['homesection' + index] || defaultSections[index] || 'none');
        return values;
    }

    function sectionOrderEntry(value) {
        var raw = String(value || '');
        var hidden = raw.indexOf('hidden:') === 0;
        return { id:hidden ? raw.slice(7) : raw, hidden:hidden };
    }

    function latestLibraryId(row) {
        if (!row) return '';
        if (row.dataset.hssmLatestLibraryId) return row.dataset.hssmLatestLibraryId;
        var link = row.querySelector('.sectionTitleTextButton[href], .sectionTitleContainer a[href], a.more[href]');
        var href = link ? String(link.getAttribute('href') || '') : '';
        var match = href.match(/[?&](?:topParentId|parentId|id)=([^&#]+)/i);
        if (!match) return '';
        try { return decodeURIComponent(match[1]); } catch (_) { return match[1]; }
    }

    function prepareNativeLatestRows(container, settings, preferences) {
        if (!container) return [];
        var latestIndex = nativeTypes(preferences).indexOf('latestmedia');
        var wrapper = latestIndex >= 0 ? container.querySelector(':scope > .section' + latestIndex) : null;
        var latestRows = [];
        if (wrapper) {
            wrapper.dataset.hssmLatestWrapper = 'true';
            latestRows = Array.from(wrapper.querySelectorAll(':scope > .verticalSection'));
            latestRows.forEach(function (row) {
                var id = latestLibraryId(row);
                if (!id) return;
                row.dataset.hssmLatestLibraryId = id;
                row.dataset.hssmLatestOrderId = 'jellyfin-latest-' + id;
            });
        }
        Array.from(container.querySelectorAll(':scope > [data-hssm-latest-wrapper="true"]')).forEach(function (candidate) {
            if (candidate !== wrapper) delete candidate.dataset.hssmLatestWrapper;
        });
        var hidden = {};
        prop(settings, 'SectionOrder', 'sectionOrder', []).forEach(function (value) {
            var entry = sectionOrderEntry(value);
            if (entry.hidden) hidden[entry.id] = true;
        });
        latestRows.forEach(function (row) {
            row.hidden = !!hidden[row.dataset.hssmLatestOrderId];
        });
        return latestRows;
    }

    function mediaBarTokenEligible(token) {
        return ['smalllibrarytiles', 'librarybuttons', 'latestmedia'].indexOf(String(token || '')) < 0;
    }

    function mediaBarNodeEligible(node, preferences) {
        if (!node || node.hidden) return false;
        if (node.dataset.hssmSectionId) return true;
        return mediaBarTokenEligible(nativeTokenForNode(node, preferences));
    }

    function nodesInOrder(container, settings, preferences) {
        var latestRows = prepareNativeLatestRows(container, settings, preferences);
        var sectionOrder = prop(settings, 'SectionOrder', 'sectionOrder', []).map(sectionOrderEntry);
        var native = nativeTypes(preferences);
        var desired = [];
        var used = new Set();
        function add(node) {
            if (node && !used.has(node)) {
                used.add(node);
                desired.push(node);
            }
        }
        sectionOrder.forEach(function (entry) {
            var id = entry.id;
            if (id.indexOf('jellyfin-latest-') === 0) {
                var latest = latestRows.find(function (row) { return row.dataset.hssmLatestOrderId === id; });
                if (latest) { latest.hidden = entry.hidden; add(latest); }
                return;
            }
            var manager = container.querySelector('[data-hssm-section-id="' + CSS.escape(id) + '"]');
            if (manager) {
                manager.hidden = entry.hidden;
                var mediaBar = container.querySelector(':scope > .hssm-section-media-bar[data-hssm-media-section-id="' + CSS.escape(id) + '"]');
                if (mediaBar) { mediaBar.hidden = entry.hidden; add(mediaBar); }
                add(manager);
                return;
            }
            var match = id.match(/^jellyfin-(\d+)-(.+)$/);
            if (match) {
                var currentIndex = native.indexOf(match[2]);
                if (currentIndex >= 0) {
                    var nativeNode = container.querySelector('.section' + currentIndex);
                    if (nativeNode) nativeNode.hidden = entry.hidden;
                    add(nativeNode);
                }
            }
        });
        Array.from(container.children).forEach(function (node) {
            if (node.dataset.hssmLatestWrapper === 'true') { latestRows.forEach(add); return; }
            add(node);
        });
        return desired;
    }

    function applyHybridOrder(container, settings, preferences) {
        var desired = nodesInOrder(container, settings, preferences);
        Array.from(container.children).forEach(function (node) {
            if (node.dataset.hssmLatestWrapper !== 'true') node.style.order = '';
        });
        var nextOrder = 1;
        desired.forEach(function (node) {
            if (node.parentNode !== container && !node.dataset.hssmLatestOrderId) return;
            node.style.order = String(nextOrder++);
        });
        applyNativeAppearanceOverrides(container, settings);
        applyNativeBookPresentation(container);
    }

    function applyNativeBookPresentation(container) {
        var native = nativeTypes(latestNativePreferences || {});
        var cards = Array.from(container.querySelectorAll(':scope > [class*="section"] .card[data-id]')).filter(function (cardNode) {
            var type = String(cardNode.dataset.type || cardNode.dataset.itemtype || '').toLowerCase();
            if (type === 'book' || type === 'audiobook') return true;
            var sectionNode = cardNode.closest('[class*="section"]');
            if (!sectionNode) return false;
            var sectionClass = Array.from(sectionNode.classList).find(function (name) { return /^section\d+$/.test(name); });
            var index = sectionClass ? Number(sectionClass.slice('section'.length)) : -1;
            return index >= 0 && native[index] === 'resumebook';
        });
        var ids = cards.map(function (node) { return String(node.dataset.id || ''); }).filter(Boolean);
        var signature = CLIENT_VERSION + ':' + ids.join(',');
        if (!ids.length || container.dataset.hssmBookPresentationSignature === signature) return;
        container.dataset.hssmBookPresentationSignature = signature;
        queryIds(ids, {
            Fields:'People,Artists,AlbumArtists,Album,AlbumId',
            EnableImageTypes:'Primary',
            ImageTypeLimit:1,
            EnableTotalRecordCount:false
        }).then(function (items) {
            if (!container.isConnected || container.dataset.hssmBookPresentationSignature !== signature) return;
            var byId = {};
            items.forEach(function (item) { byId[String(prop(item, 'Id', 'id', ''))] = item; });
            cards.forEach(function (cardNode) {
                var item = byId[String(cardNode.dataset.id || '')];
                var type = item && String(prop(item, 'Type', 'type', ''));
                if (type !== 'Book' && type !== 'AudioBook') return;
                var author = bookAuthor(item);
                var lines = Array.from(cardNode.querySelectorAll('.cardText'));
                if (lines[0]) {
                    var titleTarget = lines[0].querySelector('a, bdi') || lines[0];
                    titleTarget.textContent = String(prop(item, 'Name', 'name', ''));
                }
                if (author) {
                    var authorLine = lines[1];
                    if (!authorLine) {
                        authorLine = document.createElement('div');
                        authorLine.className = 'cardText cardText-secondary hssm-native-book-author';
                        var box = cardNode.querySelector('.cardBox');
                        if (box) box.appendChild(authorLine);
                    }
                    authorLine.textContent = author;
                } else if (lines[1] && lines[1].textContent.trim() === String(prop(item, 'Name', 'name', '')).trim()) lines[1].hidden = true;
            });
        }).catch(function () {});
    }

    function nativeOverrideNode(container, id) {
        if (id.indexOf('jellyfin-latest-') === 0) return container.querySelector('[data-hssm-latest-order-id="' + CSS.escape(id) + '"]');
        var match = id.match(/^jellyfin-(\d+)-/);
        return match ? container.querySelector('.section' + match[1]) : null;
    }

    function nativeOverrideSource(id) {
        if (id.indexOf('jellyfin-latest-') === 0) return { token:'latestmedia', libraryId:id.slice('jellyfin-latest-'.length) };
        var match = id.match(/^jellyfin-\d+-(.+)$/);
        return match ? { token:match[1], libraryId:'' } : null;
    }

    function extendNativeSection(node, definition, settings, container) {
        var id = String(prop(definition, 'Id', 'id', ''));
        var maximum = maximumSectionItems(definition);
        var extended = Array.from(node.querySelectorAll('.hssm-native-extended-card'));
        if (!Number.isFinite(maximum)) {
            extended.forEach(function (cardNode) { cardNode.remove(); });
            delete node.dataset.hssmNativeExtendSignature;
            return;
        }
        var cards = Array.from(node.querySelectorAll('.card[data-id]'));
        extended.forEach(function (cardNode) {
            var index = cards.indexOf(cardNode);
            if (index >= maximum) cardNode.remove();
        });
        cards = Array.from(node.querySelectorAll('.card[data-id]'));
        if (cards.length >= maximum) return;
        var source = nativeOverrideSource(id);
        if (!source) return;
        var requestSignature = JSON.stringify([id, maximum, source.token, source.libraryId]);
        if (node.dataset.hssmNativeExtendSignature === requestSignature) return;
        node.dataset.hssmNativeExtendSignature = requestSignature;
        nativeSectionItems(source.token, latestNativePreferences || {}, container, source.libraryId, maximum, true, sectionItemOptions(definition)).then(function (items) {
            if (!node.isConnected || node.dataset.hssmNativeExtendSignature !== requestSignature) return;
            var currentCards = Array.from(node.querySelectorAll('.card[data-id]'));
            var currentIds = {};
            currentCards.forEach(function (cardNode) { currentIds[String(cardNode.dataset.id || '')] = true; });
            var cardParent = currentCards[0] && currentCards[0].parentElement;
            if (!cardParent) cardParent = node.querySelector('.scrollSlider, .itemsContainer');
            if (!cardParent) return;
            (items || []).some(function (item) {
                if (currentCards.length >= maximum) return true;
                var itemId = String(prop(item, 'Id', 'id', ''));
                if (!itemId || currentIds[itemId]) return false;
                var holder = document.createElement('div');
                holder.innerHTML = card(item, definition);
                var cardNode = holder.firstElementChild;
                if (!cardNode) return false;
                cardNode.classList.add('hssm-native-extended-card');
                cardParent.appendChild(cardNode);
                currentIds[itemId] = true;
                currentCards.push(cardNode);
                return false;
            });
            if (window.CustomElements && typeof window.CustomElements.upgradeSubtree === 'function') window.CustomElements.upgradeSubtree(node);
            upgradeSectionControls(node);
            if (setting(settings, 'EnableMyList', false)) Array.from(node.querySelectorAll('.hssm-native-extended-card[data-id]')).forEach(addMyListButton);
        }).catch(function () {
            if (node.dataset.hssmNativeExtendSignature === requestSignature) delete node.dataset.hssmNativeExtendSignature;
        });
    }

    function restoreNativeAppearance(node) {
        if (!node) return;
        node.className = String(node.className || '').split(/\s+/).filter(function (name) {
            return name && name !== 'hssm-native-art-override' && name !== 'hssm-native-hide-text' && name !== 'hssm-native-hide-section-name' && name.indexOf('hssm-size-') !== 0 && name.indexOf('hssm-shape-') !== 0 && name.indexOf('hssm-art-') !== 0;
        }).join(' ');
        node.style.removeProperty('--hssm-card-width');
        delete node.dataset.hssmNativeOverrideId;
        delete node.dataset.hssmNativeOverrideSignature;
        delete node.dataset.hssmNativeExtendSignature;
        Array.from(node.querySelectorAll('.hssm-native-extended-card')).forEach(function (cardNode) { cardNode.remove(); });
        Array.from(node.querySelectorAll('.hssm-native-max-hidden')).forEach(function (cardNode) { cardNode.classList.remove('hssm-native-max-hidden'); });
        Array.from(node.querySelectorAll('.cardImageContainer[data-hssm-original-background]')).forEach(function (image) {
            var original = image.dataset.hssmOriginalBackground;
            image.style.backgroundImage = original === '__empty__' ? '' : original;
            delete image.dataset.hssmOriginalBackground;
        });
    }

    function applyNativeAppearanceOverrides(container, settings) {
        if (!container || pageIdForContainer(container) !== 'home') return;
        var definitions = prop(settings, 'Sections', 'sections', []).filter(function (section) {
            return String(prop(section, 'Id', 'id', '')).indexOf('jellyfin-') === 0 && prop(section, 'IsApplied', 'isApplied', true) !== false;
        });
        var active = {};
        definitions.forEach(function (definition) { active[String(prop(definition, 'Id', 'id', ''))] = definition; });
        Array.from(container.querySelectorAll('.hssm-native-art-override')).forEach(function (node) {
            if (!active[node.dataset.hssmNativeOverrideId]) restoreNativeAppearance(node);
        });
        definitions.forEach(function (definition) {
            var id = String(prop(definition, 'Id', 'id', ''));
            var node = nativeOverrideNode(container, id);
            if (!node) return;
            var cards = Array.from(node.querySelectorAll('.card[data-id]'));
            var cardIds = cards.map(function (cardNode) { return String(cardNode.dataset.id || ''); }).filter(Boolean);
            var artSize = String(prop(definition, 'ArtSize', 'artSize', 'medium'));
            var artShape = cardShape(definition).name;
            var artType = String(prop(definition, 'ArtType', 'artType', 'automatic'));
            var maximum = maximumSectionItems(definition);
            cards.forEach(function (cardNode, index) { cardNode.classList.toggle('hssm-native-max-hidden', Number.isFinite(maximum) && index >= maximum); });
            var signature = JSON.stringify([artSize, artShape, artType, maximum, prop(definition, 'ShowText', 'showText', true) !== false, prop(definition, 'ShowSectionName', 'showSectionName', true) !== false, cardIds]);
            if (node.dataset.hssmNativeOverrideId && node.dataset.hssmNativeOverrideId !== id) restoreNativeAppearance(node);
            node.className = String(node.className || '').split(/\s+/).filter(function (name) { return name && name.indexOf('hssm-size-') !== 0 && name.indexOf('hssm-shape-') !== 0 && name.indexOf('hssm-art-') !== 0; }).join(' ');
            node.classList.add('hssm-native-art-override', 'hssm-size-' + artSize, 'hssm-shape-' + artShape, 'hssm-art-' + artType);
            node.classList.toggle('hssm-native-hide-text', prop(definition, 'ShowText', 'showText', true) === false);
            node.classList.toggle('hssm-native-hide-section-name', prop(definition, 'ShowSectionName', 'showSectionName', true) === false);
            node.dataset.hssmNativeOverrideId = id;
            extendNativeSection(node, definition, settings, container);
            if (node.dataset.hssmNativeOverrideSignature === signature) return;
            node.dataset.hssmNativeOverrideSignature = signature;
            cards.forEach(function (cardNode) {
                var image = cardNode.querySelector('.cardImageContainer');
                if (image && image.dataset.hssmOriginalBackground === undefined) image.dataset.hssmOriginalBackground = image.style.backgroundImage || '__empty__';
            });
            if (artType === 'automatic') {
                cards.forEach(function (cardNode) {
                    var image = cardNode.querySelector('.cardImageContainer[data-hssm-original-background]');
                    if (image) image.style.backgroundImage = image.dataset.hssmOriginalBackground === '__empty__' ? '' : image.dataset.hssmOriginalBackground;
                });
                return;
            }
            queryIds(cardIds, sectionItemOptions(definition)).then(function (items) {
                if (!node.isConnected || node.dataset.hssmNativeOverrideSignature !== signature) return;
                var byId = {};
                items.forEach(function (item) { byId[String(prop(item, 'Id', 'id', ''))] = item; });
                cards.forEach(function (cardNode) {
                    var item = byId[String(cardNode.dataset.id || '')];
                    var image = cardNode.querySelector('.cardImageContainer');
                    var url = item && cardImage(item, definition);
                    if (image && url) image.style.backgroundImage = 'url("' + String(url).replace(/"/g, '%22') + '")';
                });
            }, function () {});
        });
    }

    function setting(settings, name, fallback) {
        return prop(settings, name, name.charAt(0).toLowerCase() + name.slice(1), fallback);
    }

    function requestClientSettings() {
        if (settingsRequest) return settingsRequest;
        settingsRequest = getJson('HomeScreenSectionsManager/client-settings', { _:Date.now() }).then(function (settings) {
            settingsCache = settings || {};
            settingsCacheAt = Date.now();
            cacheWrite('client-settings', settingsCache);
            return settingsCache;
        }).finally(function () { settingsRequest = null; });
        return settingsRequest;
    }

    function reconcileClientSettings(cached) {
        if (settingsReconcileQueued) return;
        settingsReconcileQueued = true;
        requestClientSettings().then(function (live) {
            settingsReconcileQueued = false;
            if (JSON.stringify(live) !== JSON.stringify(cached) && !isDashboardScreen() && !isPlaybackScreen()) routeRefresh(true);
        }, function () { settingsReconcileQueued = false; });
    }

    function getClientSettings(force) {
        if (force) return requestClientSettings();
        if (settingsCache && Date.now() - settingsCacheAt < 60000) return Promise.resolve(settingsCache);
        if (!settingsCache) {
            var cached = cacheRead('client-settings', 24 * 60 * 60 * 1000);
            if (cached) {
                settingsCache = cached;
                settingsCacheAt = Date.now();
                reconcileClientSettings(cached);
                return Promise.resolve(cached);
            }
        }
        return requestClientSettings();
    }

    function currentItemId() {
        var match = window.location.hash.match(/[?&]id=([^&]+)/i);
        return match ? decodeURIComponent(match[1]) : '';
    }

    function currentTopParentId() {
        var match = window.location.hash.match(/[?&](?:topParentId|parentId)=([^&]+)/i);
        return match ? decodeURIComponent(match[1]) : '';
    }

    function activePage() {
        var pages = Array.from(document.querySelectorAll('.libraryPage:not(.hide), .page:not(.hide)')).filter(function (page) { return page.getClientRects().length > 0; });
        return pages.find(function (page) { return page.id === 'indexPage' && isHomeRoute(); })
            || pages.find(function (page) { return !page.classList.contains('dashboardPage') && !page.closest('.dashboardPage'); })
            || pages[0]
            || document.querySelector('main.MuiBox-root > .skinBody:not(.mainAnimatedPages)')
            || null;
    }

    function isPlaybackScreen() {
        var hash = String(window.location.hash || '').toLowerCase();
        if (/^#\/(?:video|audio|nowplaying|livetvplayer)(?:[/?]|$)/.test(hash)) return true;
        return !!document.querySelector('#videoOsdPage:not(.hide), .videoOsdPage:not(.hide), #nowPlayingPage:not(.hide), .nowPlayingPage:not(.hide)');
    }

    function isDashboardScreen() {
        var hash = String(window.location.hash || '').toLowerCase();
        if (hash === "#/home" || hash === "#/home.html" || hash.indexOf("#/home?") === 0 || hash.indexOf("#/home.html?") === 0 || hash.indexOf("#/home/") === 0 || hash.indexOf("#/home.html/") === 0) return false;
        if (/(?:dashboard|configurationpage|plugins|scheduledtasks|serveractivity|networking|branding|users|libraries|metadata|transcoding)/.test(hash)) return true;
        var page = activePage();
        return !!(page && (page.closest('.dashboardPage') || page.classList.contains('dashboardPage') || page.querySelector('.dashboardSection')));
    }

    function isHomeScreen() {
        return !!activeHomeContainer() && !isDashboardScreen() && !isPlaybackScreen();
    }

    function isMediaView() {
        return !isDashboardScreen() && !isPlaybackScreen() && !!activePage();
    }

    function disconnectViewObserver() {
        window.clearTimeout(heartStatusTimer);
        heartStatusTimer = null;
        pendingHeartIds = {};
    }

    function applyLogo(settings) {
        var dataUrl = String(setting(settings, 'LogoImageDataUrl', '') || '');
        var header = headerContent();
        var modern = modernAppBar();
        var homeButton = modern ? Array.from(modern.querySelectorAll('.MuiToolbar-root a.MuiButton-root')).find(function (link) {
            var url = new URL(link.href, window.location.href);
            return url.origin === window.location.origin && (url.hash === '#/' || url.hash === '#/home');
        }) : document.querySelector('.skinHeader .headerHomeButton, .headerHomeButton');
        var logoLink = document.querySelector('.hssm-header-logo-link');
        if (logoLink) logoLink.classList.remove('hssm-native-home-hidden');
        var shouldShow = !!dataUrl && !!header && !isPlaybackScreen();

        if (!shouldShow) {
            if (logoLink) logoLink.remove();
            if (homeButton) homeButton.classList.remove('hssm-native-home-hidden');
            return;
        }

        if (homeButton) homeButton.classList.add('hssm-native-home-hidden');
        if (!logoLink || logoLink.parentNode !== header) {
            if (logoLink) logoLink.remove();
            logoLink = document.createElement('a');
            logoLink.className = 'hssm-header-logo-link';
            logoLink.href = '#/home';
            logoLink.setAttribute('aria-label', 'Home');
            logoLink.innerHTML = '<img class="hssm-header-logo" alt="Home" />';
            logoLink.addEventListener('click', function (event) {
                event.preventDefault();
                event.stopPropagation();
                event.stopImmediatePropagation();
                if (isHomeRoute() && visibleIndexPage() && homeTabsElement()) {
                    showOwnedHomePanel(0);
                } else {
                    initialHomeSelectionNormalized = false;
                    window.location.hash = '#/home';
                    queueRouteRefresh(true);
                }
            }, true);
            var drawer = header.querySelector('.mainDrawerButton');
            if (drawer && drawer.nextSibling) header.insertBefore(logoLink, drawer.nextSibling);
            else header.prepend(logoLink);
        }
        var image = logoLink.querySelector('img');
        if (image && image.src !== dataUrl) image.src = dataUrl;
    }

    function marqueeSpeed(name) {
        var speeds = {
            'extra-slow':{ pixelsPerSecond:14, minimumSeconds:6 },
            'slow':{ pixelsPerSecond:24, minimumSeconds:4 },
            'normal':{ pixelsPerSecond:54, minimumSeconds:2 },
            'fast':{ pixelsPerSecond:72, minimumSeconds:1.5 },
            'faster':{ pixelsPerSecond:96, minimumSeconds:1 }
        };
        return speeds[String(name || 'normal').toLowerCase()] || speeds.normal;
    }

    function measureTitleMarqueeHost(host, speed) {
        if (!host || !host.isConnected) return;
        var target = host.querySelector('bdi') || host.querySelector('a') || host.querySelector('[data-hssm-marquee-text]');
        if (!target && host.childNodes.length === 1 && host.firstChild.nodeType === Node.TEXT_NODE) {
            target = document.createElement('span');
            target.dataset.hssmMarqueeText = 'true';
            target.textContent = host.textContent;
            host.textContent = '';
            host.appendChild(target);
        }
        if (!target) return;
        target.classList.add('hssm-marquee-measuring');
        var available = host.clientWidth || host.getBoundingClientRect().width || 0;
        var rangeWidth = 0;
        try {
            var range = document.createRange();
            range.selectNodeContents(target);
            rangeWidth = range.getBoundingClientRect().width || 0;
        } catch (_) {}
        var full = Math.max(target.scrollWidth || 0, target.getBoundingClientRect().width || 0, rangeWidth);
        target.classList.remove('hssm-marquee-measuring');
        var overflow = Math.ceil(full - available);
        if (available > 0 && overflow > 2) {
            host.classList.add('hssm-marquee-title-host');
            target.classList.add('hssm-marquee-title');
            target.style.setProperty('--hssm-marquee-distance', '-' + (overflow + 8) + 'px');
            target.style.setProperty('--hssm-marquee-duration', Math.max(speed.minimumSeconds, (overflow + available) / speed.pixelsPerSecond).toFixed(2) + 's');
        } else {
            host.classList.remove('hssm-marquee-title-host');
            target.classList.remove('hssm-marquee-title');
            target.style.removeProperty('--hssm-marquee-distance');
            target.style.removeProperty('--hssm-marquee-duration');
        }
    }

    function measureHoveredCardTitles(node) {
        if (!document.body.classList.contains('hssm-title-marquee-enabled')) return;
        var card = node && node.closest ? node.closest('.card') : null;
        var directHost = node && node.closest ? node.closest('.cardText-first, .cardText-secondary, .hssm-card-title, .hssm-card-year, .hssm-card-author') : null;
        var hosts = card ? Array.from(card.querySelectorAll('.cardText')) : (directHost ? [directHost] : []);
        var speed = marqueeSpeed(document.body.dataset.hssmTitleMarqueeSpeed || 'normal');
        hosts.forEach(function (host) { measureTitleMarqueeHost(host, speed); });
    }

    function ensureTitleMarqueeHover() {
        if (titleMarqueeHoverBound) return;
        titleMarqueeHoverBound = true;
        document.addEventListener('pointerover', function (event) {
            measureHoveredCardTitles(event.target);
            // Jellyfin can fill a secondary line just after the card itself
            // appears. Remeasure the hovered card once that text settles.
            window.setTimeout(function () { measureHoveredCardTitles(event.target); }, 120);
        }, true);
    }

    function applyTitleMarquee(settings) {
        var enabled = setting(settings, 'EnableTitleMarquee', true) !== false;
        var speedName = String(setting(settings, 'TitleMarqueeSpeed', 'normal') || 'normal').toLowerCase();
        document.body.classList.toggle('hssm-title-marquee-enabled', enabled);
        document.body.dataset.hssmTitleMarqueeSpeed = speedName;
        if (!enabled) {
            Array.from(document.querySelectorAll('.hssm-marquee-title')).forEach(function (target) {
                target.classList.remove('hssm-marquee-title');
                target.style.removeProperty('--hssm-marquee-distance');
                target.style.removeProperty('--hssm-marquee-duration');
                var host = target.closest('.cardText');
                if (host) host.classList.remove('hssm-marquee-title-host');
            });
            return;
        }
        ensureTitleMarqueeHover();
    }

    function responseItems(response) {
        return prop(response, 'Items', 'items', []);
    }

    function libraryViewSnapshot(view) {
        return {
            Id:String(prop(view, 'Id', 'id', '')),
            Name:String(prop(view, 'Name', 'name', '')).trim(),
            CollectionType:String(prop(view, 'CollectionType', 'collectionType', '')).toLowerCase()
        };
    }

    function libraryAliases() {
        var value = cacheRead('library-id-aliases', 10 * 365 * 24 * 60 * 60 * 1000);
        return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    }

    function rememberLibraryAlias(oldId, newId) {
        oldId = String(oldId || '');
        newId = String(newId || '');
        if (!oldId || !newId || oldId === newId) return;
        var aliases = libraryAliases();
        aliases[oldId] = newId;
        cacheWrite('library-id-aliases', aliases);
    }

    function resolvedLibraryId(id) {
        var current = String(id || '');
        var aliases = libraryAliases();
        var visited = {};
        for (var index = 0; index < 8 && aliases[current] && !visited[current]; index++) {
            visited[current] = true;
            current = String(aliases[current]);
        }
        return current;
    }

    function reconcileLibraryViewSnapshots(views) {
        var current = (views || []).map(libraryViewSnapshot).filter(function (view) { return !!view.Id; });
        var previous = cacheRead('library-view-snapshots', 10 * 365 * 24 * 60 * 60 * 1000) || [];
        var currentIds = {};
        current.forEach(function (view) { currentIds[view.Id] = true; });
        previous.forEach(function (oldView) {
            oldView = libraryViewSnapshot(oldView);
            if (!oldView.Id || currentIds[oldView.Id]) return;
            var matches = current.filter(function (view) {
                return view.Name.toLowerCase() === oldView.Name.toLowerCase() && view.CollectionType === oldView.CollectionType;
            });
            if (matches.length === 1) rememberLibraryAlias(oldView.Id, matches[0].Id);
        });
        cacheWrite('library-view-snapshots', current);
    }

    function liveUserViews(force, signal) {
        if (!force && liveViewsCache && Date.now() - liveViewsCacheAt < 60000) return Promise.resolve(liveViewsCache);
        var userId = currentUserId();
        if (!userId) return Promise.resolve([]);
        if (signal) {
            return getJson('Users/' + encodeURIComponent(userId) + '/Views', {}, signal).then(function (result) {
                liveViewsCache = responseItems(result);
                liveViewsCacheAt = Date.now();
                reconcileLibraryViewSnapshots(liveViewsCache);
                return liveViewsCache;
            });
        }
        if (liveViewsRequest) return liveViewsRequest;
        var request = typeof ApiClient.getUserViews === 'function'
            ? ApiClient.getUserViews({}, userId)
            : getJson('Users/' + encodeURIComponent(userId) + '/Views');
        liveViewsRequest = Promise.resolve(request).then(function (result) {
            liveViewsCache = responseItems(result);
            liveViewsCacheAt = Date.now();
            reconcileLibraryViewSnapshots(liveViewsCache);
            return liveViewsCache;
        }).catch(function () { return liveViewsCache || []; }).finally(function () { liveViewsRequest = null; });
        return liveViewsRequest;
    }

    function nativeSectionItems(token, preferences, container, libraryId, requestedLimit, forceRemote, itemOptions, signal) {
        var native = nativeTypes(preferences);
        var index = native.indexOf(token);
        var row = !libraryId && index >= 0 ? container.querySelector('.section' + index) : null;
        var ids = row ? Array.from(row.querySelectorAll('.card[data-id], [data-id].card')).map(function (node) { return node.getAttribute('data-id'); }).filter(Boolean) : [];
        var limit = Math.max(1, Math.min(1000, Number(requestedLimit) || 30));
        var requestedItemOptions = itemOptions || sectionItemOptions({ IsMediaBar:true });
        if (ids.length && (!forceRemote || ids.length >= limit)) return queryIds(ids.slice(0, limit), requestedItemOptions, signal).then(function (items) {
            return items.map(function (item) { return Object.assign({}, item, { _source: token === 'resume' ? 'resume' : token }); });
        });
        var userId = currentUserId();
        if (token === 'resume' || token === 'resumeaudio' || token === 'resumebook') {
            var resumeOptions = Object.assign({}, requestedItemOptions, { Limit: limit, Recursive: true });
            if (token === 'resume') resumeOptions.MediaTypes = 'Video';
            if (token === 'resumeaudio') resumeOptions.MediaTypes = 'Audio';
            if (token === 'resumebook') resumeOptions.MediaTypes = 'Book';
            if (libraryId) resumeOptions.ParentId = resolvedLibraryId(libraryId);
            return getJson('Users/' + encodeURIComponent(userId) + '/Items/Resume', resumeOptions, signal).then(responseItems).then(function (items) {
                return items.map(function (item) { return Object.assign({}, item, { _source: 'resume' }); });
            });
        }
        if (token === 'nextup') return getJson('Shows/NextUp', Object.assign({}, requestedItemOptions, { UserId:userId, Limit:limit, EnableTotalRecordCount:false, DisableFirstEpisode:false, EnableResumable:false }), signal).then(responseItems).then(function (items) {
            return items.map(function (item) { return Object.assign({}, item, { _source: 'nextup' }); });
        });
        if (token === 'latestmedia') {
            var latestOptions = Object.assign({}, requestedItemOptions, { Recursive:true, SortBy:'DateCreated', SortOrder:'Descending', Limit:limit, EnableTotalRecordCount:false });
            if (libraryId) latestOptions.ParentId = resolvedLibraryId(libraryId);
            return queryItems(latestOptions, signal);
        }
        if (token === 'livetv') return getJson('LiveTv/Channels', { UserId: userId, Limit: limit, Fields: 'Overview,PrimaryImageAspectRatio,OfficialRating,CommunityRating' }).then(responseItems);
        if (token === 'smalllibrarytiles' || token === 'librarybuttons') {
            return liveUserViews(false);
        }
        return Promise.resolve([]);
    }

    function nativeTokenForNode(node, preferences) {
        if (!node) return '';
        if (node.dataset.hssmLatestLibraryId) return 'latestmedia';
        var types = nativeTypes(preferences);
        for (var index = 0; index < types.length; index++) {
            if (node.classList.contains('section' + index)) return types[index];
        }
        return '';
    }

    function isContinueSectionType(type) {
        return ['continue-watching','continue-listening','continue-reading','continue-watching-listening','continue-reading-listening'].indexOf(String(type || '')) >= 0;
    }

    function continueSectionItems(section, preferences, container, signal) {
        var type = String(prop(section, 'Type', 'type', ''));
        var tokens = type === 'continue-watching' ? ['resume']
            : type === 'continue-listening' ? ['resumeaudio']
            : type === 'continue-reading' ? ['resumebook']
            : type === 'continue-watching-listening' ? ['resume','resumeaudio']
            : ['resumebook','resumeaudio'];
        var libraries = prop(section, 'SourceIds', 'sourceIds', []).map(String).filter(Boolean);
        return liveUserViews(false, signal).then(function (views) {
            var available = (views || []).filter(function (view) {
                var collectionType = String(prop(view, 'CollectionType', 'collectionType', '') || '').toLowerCase();
                return collectionType !== 'livetv' && collectionType !== 'channels';
            }).map(function (view) { return normalizedTopRowItemId(prop(view, 'Id', 'id', '')); }).filter(Boolean);
            var selected = new Set(libraries.map(function (id) { return normalizedTopRowItemId(resolvedLibraryId(id)); }));
            var allLibrariesSelected = available.length > 0 && available.every(function (id) { return selected.has(id); });
            var availableSet = new Set(available);
            var liveLibraries = libraries.map(resolvedLibraryId).filter(function (id, index, values) {
                return availableSet.has(normalizedTopRowItemId(id)) && values.indexOf(id) === index;
            });
            // Never send known-stale ParentIds. They can leave Jellyfin doing
            // expensive failed ancestry work and previously made one removed
            // library hold every later custom row in the request lane.
            var scopes = !libraries.length || allLibrariesSelected ? [''] : liveLibraries;
            var requests = [];
            tokens.forEach(function (token) {
                scopes.forEach(function (libraryId) { requests.push({ token:token, libraryId:libraryId }); });
            });
            // Do not fan out one request per selected library at the same
            // instant. Older Continue sections defaulted to every library and
            // could otherwise launch dozens of Resume queries on a cold
            // remote account.
            return requests.reduce(function (work, request) {
                return work.then(function (groups) {
                    return nativeSectionItems(request.token, preferences || {}, container || document, request.libraryId || '', undefined, undefined, sectionItemOptions(section), signal).then(function (items) {
                        groups.push(items);
                        return groups;
                    });
                });
            }, Promise.resolve([]));
        }).then(function (groups) {
            return uniqueItems(groups.flat()).sort(function (left, right) { return dateValue(right, 'completed') - dateValue(left, 'completed'); });
        });
    }

    function recentListeningItems(type, section, signal) {
        var options = sectionItemOptions(section || {});
        var configuredMaximum = maximumSectionItems(section || {});
        var desiredItems = Number.isFinite(configuredMaximum) ? Math.min(100, configuredMaximum) : 40;
        var historyLimit = Math.max(40, Math.min(200, desiredItems * 3));
        return getJson('HomeScreenSectionsManager/recent-listening', { limit:historyLimit }, signal).then(function (result) {
            var ids = prop(result, 'ItemIds', 'itemIds', []).map(String).filter(Boolean);
            return queryIds(ids, options, signal).then(function (songs) {
                if (type === 'recently-listened-songs') return songs.map(function (item, index) { return Object.assign({}, item, { _hssmRecentListeningIndex:index }); });
                var derivedIds = [];
                songs.forEach(function (song) {
                    if (type === 'recently-listened-albums') {
                        var albumId = String(prop(song, 'AlbumId', 'albumId', ''));
                        if (albumId && derivedIds.indexOf(albumId) < 0) derivedIds.push(albumId);
                    } else {
                        (prop(song, 'ArtistItems', 'artistItems', []) || []).forEach(function (artist) {
                            var artistId = String(prop(artist, 'Id', 'id', ''));
                            if (artistId && derivedIds.indexOf(artistId) < 0) derivedIds.push(artistId);
                        });
                    }
                });
                return queryIds(derivedIds, options, signal).then(function (items) { return items.map(function (item, index) { return Object.assign({}, item, { _hssmRecentListeningIndex:index }); }); });
            });
        });
    }

    function dynamicSectionItems(section, preferences, container, signal) {
        var type = String(prop(section, 'Type', 'type', ''));
        if (isContinueSectionType(type)) return continueSectionItems(section, preferences, container, signal);
        if (type.indexOf('recently-listened-') === 0) return recentListeningItems(type, section, signal);
        if (type === 'recently-added-library') {
            var libraryId = String((prop(section, 'SourceIds', 'sourceIds', []) || [])[0] || '');
            return libraryId ? queryItems(Object.assign({}, sectionItemOptions(section), { ParentId:resolvedLibraryId(libraryId), Recursive:true, SortBy:'DateCreated', SortOrder:'Descending', Limit:30, EnableTotalRecordCount:false }), signal).then(withoutNavigationFolders) : Promise.resolve([]);
        }
        return null;
    }

    function mediaBarSectionItems(section) {
        var type = String(prop(section, 'Type', 'type', ''));
        var id = String(prop(section, 'Id', 'id', ''));
        var activeState = sectionRuntime[id];
        if (activeState && sectionStateIsCurrent(activeState)) {
            if (activeState.refreshPromise) return activeState.refreshPromise.then(function () { return orderItems(uniqueItems(activeState.items || []), section).slice(0, 30); });
            if (activeState.pagePromise) return activeState.pagePromise.then(function () { return orderItems(uniqueItems(activeState.items || []), section).slice(0, 30); });
            if (activeState.items && activeState.items.length) return Promise.resolve(orderItems(uniqueItems(activeState.items), section).slice(0, 30));
            // A visible Media Bar gets priority, but it must reuse the matching
            // row's request and cache instead of issuing a second metadata read.
            if (!activeState.complete) return startInitialSectionLoad(activeState).then(function () {
                return orderItems(uniqueItems(activeState.items || []), section).slice(0, 30);
            });
        }
        var dynamic = dynamicSectionItems(section, latestNativePreferences || {}, activeManagedSectionContainer() || document);
        if (dynamic) return dynamic.then(function (items) { return orderItems(uniqueItems(items), section).slice(0, 30); });
        if (type === 'watch-again') {
            return loadWatchAgainItems(0, 30, section).then(function (items) {
                return orderItems(uniqueItems(items), section).slice(0, 30);
            });
        }
        if (type === 'my-list-content') {
            return loadLikedItems(false).then(function (items) {
                items = orderItems(uniqueItems(items), section).slice(0, 30);
                var ids = items.map(function (item) { return String(prop(item, 'Id', 'id', '')); }).filter(Boolean);
                if (!ids.length) return [];
                return queryIds(ids, sectionItemOptions(Object.assign({}, section, { IsMediaBar:true }))).then(function (fresh) {
                    var freshById = {};
                    fresh.forEach(function (item) { freshById[String(prop(item, 'Id', 'id', ''))] = item; });
                    return items.map(function (item) { return freshById[String(prop(item, 'Id', 'id', ''))] || item; });
                }, function () { return items; });
            });
        }
        if (isRankedTopSectionType(type) && !prop(section, 'ItemIds', 'itemIds', []).length) {
            return loadTopItemsFromSources(section);
        }
        var ids = sectionPageIds(section, 0, 30);
        var cached = sectionCache(section);
        if (!ids.length) return Promise.resolve([]);
        return queryIds(ids, sectionItemOptions(Object.assign({}, section, { IsMediaBar:true }))).then(function (items) { return orderItems(uniqueItems(items), section).slice(0, 30); }, function () {
            if (!cached || !cached.items.length) return [];
            var allowed = {}; ids.forEach(function (id) { allowed[id] = true; });
            return orderItems(uniqueItems(cached.items.filter(function (item) { return allowed[String(prop(item, 'Id', 'id', ''))]; })), section).slice(0, 30);
        });
    }

    function resolveMediaBarLogos(items) {
        items = uniqueItems(items || []);
        var requestKey = items.map(function (item) { return String(prop(item, 'Id', 'id', '')); }).filter(Boolean).join('|');
        if (requestKey && mediaBarMetadataRequests[requestKey]) return mediaBarMetadataRequests[requestKey];
        var seriesIds = [];
        var musicParentIds = [];
        var artistSlideIds = [];
        items.forEach(function (item) {
            var tags = prop(item, 'ImageTags', 'imageTags', {}) || {};
            var parentTag = String(prop(item, 'ParentLogoImageTag', 'parentLogoImageTag', '') || '');
            var seriesId = String(prop(item, 'SeriesId', 'seriesId', '') || '');
            if (!tags.Logo && !tags.logo && !parentTag && seriesId && seriesIds.indexOf(seriesId) < 0) seriesIds.push(seriesId);
            var itemType = String(prop(item, 'Type', 'type', ''));
            if (itemType === 'Audio' || itemType === 'MusicAlbum') {
                var artist = (prop(item, 'ArtistItems', 'artistItems', []) || [])[0] || {};
                var artistId = String(prop(artist, 'Id', 'id', ''));
                var albumId = String(prop(item, 'AlbumId', 'albumId', ''));
                if (artistId && musicParentIds.indexOf(artistId) < 0) musicParentIds.push(artistId);
                if (albumId && musicParentIds.indexOf(albumId) < 0) musicParentIds.push(albumId);
            }
            if (itemType === 'MusicArtist') {
                var slideArtistId = String(prop(item, 'Id', 'id', ''));
                if (slideArtistId && artistSlideIds.indexOf(slideArtistId) < 0) artistSlideIds.push(slideArtistId);
            }
        });
        if (!seriesIds.length && !musicParentIds.length && !artistSlideIds.length) return Promise.resolve(items);
        var request = mediaBarMetadataLane(function () {
            return queryIds(seriesIds, sectionItemOptions({ IsMediaBar:true })).then(function (seriesItems) {
                return queryIds(musicParentIds, sectionItemOptions({ IsMediaBar:true })).then(function (musicParents) {
                    var artistAlbumLimit = Math.max(30, Math.min(300, artistSlideIds.length * 10));
                    var albumOptions = {
                        ArtistIds:artistSlideIds.join(','), IncludeItemTypes:'MusicAlbum', Recursive:true,
                        SortBy:'ProductionYear,SortName', SortOrder:'Descending', Limit:artistAlbumLimit,
                        Fields:'ProductionYear,SortName,AlbumArtists,ArtistItems,PrimaryImageAspectRatio',
                        EnableImageTypes:'Primary', ImageTypeLimit:1, EnableTotalRecordCount:false
                    };
                    return (artistSlideIds.length ? queryItems(albumOptions) : Promise.resolve([])).then(function (artistAlbums) {
                        return [seriesItems, musicParents, artistAlbums];
                    });
                });
            });
        }).then(function (groups) {
            var seriesItems = groups[0], musicParents = groups[1], artistAlbums = groups[2], musicById = {}, albumsByArtist = {};
            musicParents.forEach(function (parent) { musicById[String(prop(parent, 'Id', 'id', ''))] = parent; });
            artistAlbums.forEach(function (album) {
                var references = (prop(album, 'AlbumArtists', 'albumArtists', []) || []).concat(prop(album, 'ArtistItems', 'artistItems', []) || []);
                references.forEach(function (reference) {
                    var artistId = String(prop(reference, 'Id', 'id', ''));
                    if (!artistId) return;
                    if (!albumsByArtist[artistId]) albumsByArtist[artistId] = [];
                    if (!albumsByArtist[artistId].some(function (existing) { return String(prop(existing, 'Id', 'id', '')) === String(prop(album, 'Id', 'id', '')); })) albumsByArtist[artistId].push(album);
                });
            });
            var logos = {};
            seriesItems.forEach(function (series) {
                var id = String(prop(series, 'Id', 'id', '') || '');
                var tags = prop(series, 'ImageTags', 'imageTags', {}) || {};
                var tag = String(tags.Logo || tags.logo || '');
                if (id && tag) logos[id] = tag;
            });
            return items.map(function (item) {
                var tags = prop(item, 'ImageTags', 'imageTags', {}) || {};
                var parentTag = String(prop(item, 'ParentLogoImageTag', 'parentLogoImageTag', '') || '');
                var seriesId = String(prop(item, 'SeriesId', 'seriesId', '') || '');
                var enriched = item;
                if (!tags.Logo && !tags.logo && !parentTag && logos[seriesId]) enriched = Object.assign({}, enriched, { ParentLogoImageTag:logos[seriesId], ParentLogoItemId:seriesId });
                var itemType = String(prop(item, 'Type', 'type', ''));
                if (itemType === 'MusicArtist') {
                    var slideArtistId = String(prop(item, 'Id', 'id', ''));
                    var slideTags = prop(item, 'ImageTags', 'imageTags', {}) || {};
                    var slideBackdrops = prop(item, 'BackdropImageTags', 'backdropImageTags', []) || [];
                    var albums = albumsByArtist[slideArtistId] || [];
                    return Object.assign({}, enriched, {
                        _hssmMusicArtistId:slideArtistId,
                        _hssmMusicArtists:String(prop(item, 'Name', 'name', '')),
                        _hssmArtistBackdropItemId:slideArtistId,
                        _hssmArtistBackdropImageTag:String(slideBackdrops[0] || ''),
                        _hssmArtistLogoItemId:slideArtistId,
                        _hssmArtistLogoImageTag:String(slideTags.Logo || slideTags.logo || ''),
                        _hssmArtistAlbums:albums.slice(0, 6).map(function (album) { var albumTags = prop(album, 'ImageTags', 'imageTags', {}) || {}; return { Id:String(prop(album, 'Id', 'id', '')), Name:String(prop(album, 'Name', 'name', '')), PrimaryImageTag:String(albumTags.Primary || albumTags.primary || '') }; }),
                        _hssmArtistAlbumCount:albums.length
                    });
                }
                if (itemType !== 'Audio' && itemType !== 'MusicAlbum') return enriched;
                var artistReference = (prop(item, 'ArtistItems', 'artistItems', []) || [])[0] || {};
                var artistId = String(prop(artistReference, 'Id', 'id', ''));
                var artist = musicById[artistId] || {};
                var albumId = itemType === 'MusicAlbum' ? String(prop(item, 'Id', 'id', '')) : String(prop(item, 'AlbumId', 'albumId', ''));
                var album = itemType === 'MusicAlbum' ? item : musicById[albumId] || {};
                var artistTags = prop(artist, 'ImageTags', 'imageTags', {}) || {};
                var albumTags = prop(album, 'ImageTags', 'imageTags', {}) || {};
                var artistBackdrops = prop(artist, 'BackdropImageTags', 'backdropImageTags', []) || [];
                return Object.assign({}, enriched, {
                    _hssmMusicArtistId:artistId,
                    _hssmMusicArtists:personNames(prop(item, 'ArtistItems', 'artistItems', [])).concat(personNames(prop(item, 'Artists', 'artists', []))).filter(function (name, index, values) { return values.indexOf(name) === index; }).join(', '),
                    _hssmMusicAlbum:String(prop(album, 'Name', 'name', prop(item, 'Album', 'album', '')) || ''),
                    _hssmMusicYear:Number(prop(album, 'ProductionYear', 'productionYear', prop(item, 'ProductionYear', 'productionYear', 0))) || 0,
                    _hssmArtistBackdropItemId:artistId,
                    _hssmArtistBackdropImageTag:String(artistBackdrops[0] || ''),
                    _hssmArtistLogoItemId:artistId,
                    _hssmArtistLogoImageTag:String(artistTags.Logo || artistTags.logo || ''),
                    _hssmMusicPrimaryItemId:albumId || String(prop(item, 'PrimaryImageItemId', 'primaryImageItemId', prop(item, 'Id', 'id', ''))),
                    _hssmMusicPrimaryImageTag:String(albumTags.Primary || albumTags.primary || prop(item, 'PrimaryImageTag', 'primaryImageTag', ''))
                });
            });
        }, function () { return items; }).finally(function () {
            if (requestKey && mediaBarMetadataRequests[requestKey] === request) delete mediaBarMetadataRequests[requestKey];
        });
        if (requestKey) mediaBarMetadataRequests[requestKey] = request;
        return request;
    }

    function mediaBarSource(settings, preferences, container, sections) {
        var sectionOrder = prop(settings, 'SectionOrder', 'sectionOrder', []).map(sectionOrderEntry).filter(function (entry) { return !entry.hidden; }).map(function (entry) { return entry.id; });
        var native = nativeTypes(preferences);
        var orderedSource = null;
        sectionOrder.some(function (id) {
            var definition = (sections || []).find(function (section) { return String(prop(section, 'Id', 'id', '')) === id; });
            if (definition) { orderedSource = { managerId:id, definition:definition }; return true; }
            var match = id.match(/^jellyfin-\d+-(.+)$/);
            var token = match && native.indexOf(match[1]) >= 0 ? match[1] : '';
            if (token && mediaBarTokenEligible(token)) { orderedSource = { token:token }; return true; }
            return false;
        });
        if (orderedSource && orderedSource.managerId) return { key:orderedSource.managerId, items:mediaBarSectionItems(orderedSource.definition) };
        if (orderedSource && orderedSource.token) return { key:'jellyfin-' + orderedSource.token, items:nativeSectionItems(orderedSource.token, preferences, container) };
        var topNode = nodesInOrder(container, settings, preferences).find(function (node) { return mediaBarNodeEligible(node, preferences); }) || null;
        if (!topNode) return { key:'none', items:Promise.resolve([]) };
        var managerId = topNode.dataset.hssmSectionId || '';
        if (managerId) {
            var fallbackDefinition = (sections || []).find(function (section) { return String(prop(section, 'Id', 'id', '')) === managerId; });
            return { key:managerId, items:fallbackDefinition ? mediaBarSectionItems(fallbackDefinition) : Promise.resolve([]) };
        }
        var token = nativeTokenForNode(topNode, preferences);
        return { key:'jellyfin-' + token, items:nativeSectionItems(token, preferences, container) };
    }

    function configuredMediaBarKey(settings, preferences) {
        var sections = prop(settings, 'Sections', 'sections', []);
        var native = nativeTypes(preferences || {});
        var key = '';
        prop(settings, 'SectionOrder', 'sectionOrder', []).map(sectionOrderEntry).some(function (entry) {
            if (entry.hidden) return false;
            var id = entry.id;
            if (id.indexOf('jellyfin-latest-') === 0) return false;
            if (sections.some(function (section) { return String(prop(section, 'Id', 'id', '')) === id; })) {
                key = id;
                return true;
            }
            var match = id.match(/^jellyfin-\d+-(.+)$/);
            var token = match && native.indexOf(match[1]) >= 0 ? match[1] : '';
            if (!token || !mediaBarTokenEligible(token)) return false;
            key = 'jellyfin-' + token;
            return true;
        });
        return key;
    }

    function mediaBarUrls(frame, settings) {
        var cssUrl = new URL('ui/spotlight.css', document.baseURI).href;
        return { plugin:ApiClient.getUrl("HomeScreenSectionsManager/media-bar.html", { v:CLIENT_VERSION, abyssCss:cssUrl, intervalSeconds:Math.max(1, Math.min(300, Number(setting(settings || {}, 'MediaBarIntervalSeconds', 5)) || 5)), imageType:String(setting(settings || {}, 'MediaBarImageType', 'abyss-original')), slowZoom:setting(settings || {}, 'EnableMediaBarSlowZoom', true) !== false ? 'true' : 'false' }), css:cssUrl };
    }

    function mediaBarFrameForContainer(container) {
        var homeTab = container && container.closest('#homeTab');
        return homeTab ? homeTab.querySelector(':scope > .hssm-owned-media-bar') : null;
    }

    function suppressAbyssMediaBar(homeTab) {
        if (!homeTab) return;
        Array.from(homeTab.querySelectorAll(':scope > .featurediframe')).forEach(function (frame) {
            frame.dataset.hssmSuppressedAbyssSpotlight = 'true';
            frame.hidden = true;
            frame.style.setProperty('display', 'none', 'important');
            try { frame.contentWindow.postMessage({ type:'abyss-spotlight', action:'pause' }, window.location.origin); } catch (_) {}
        });
    }

    function observeAbyssMediaBar(homeTab) {
        if (!homeTab || (mediaBarOwnerHomeTab === homeTab && mediaBarOwnerObserver)) return;
        if (mediaBarOwnerObserver) mediaBarOwnerObserver.disconnect();
        mediaBarOwnerHomeTab = homeTab;
        mediaBarOwnerObserver = new MutationObserver(function (records) {
            if (records.some(function (record) { return Array.from(record.addedNodes || []).some(function (node) { return node.nodeType === 1 && node.classList && node.classList.contains('featurediframe'); }); })) {
                suppressAbyssMediaBar(homeTab);
            }
        });
        mediaBarOwnerObserver.observe(homeTab, { childList:true });
    }

    function ownedMediaBarIsActive(frame) {
        var indexPage = visibleIndexPage();
        var panel = frame && frame.closest('.pageTabContent');
        return !!(indexPage && panel && panel.classList.contains('is-active') && !document.hidden && isHomeRoute());
    }

    function syncOwnedMediaBarVisibility() {
        Array.from(document.querySelectorAll('.hssm-owned-media-bar')).forEach(function (frame) {
            var active = ownedMediaBarIsActive(frame);
            var activeState = active ? 'true' : 'false';
            var activityChanged = frame.dataset.hssmOwnedActive !== activeState;
            frame.dataset.hssmOwnedActive = activeState;
            frame.hidden = !active;
            frame.style.display = active ? 'block' : 'none';
            if (activityChanged) {
                try { frame.contentWindow.postMessage({ type:'abyss-spotlight', action:active ? 'resume' : 'pause' }, window.location.origin); } catch (_) {}
            }
            if (active && frame._hssmStartItemsLoad) queueExplicitMediaBarLoad(frame);
            if (activityChanged && active && frame._hssmPayload) sendMediaBarPayload(frame, true, frame._hssmPayload);
        });
    }

    function mediaBarPayloadKey(payload) {
        if (!payload) return '';
        return JSON.stringify([
            payload.intervalSeconds,
            payload.imageType,
            (payload.items || []).map(function (item) {
                return [
                    String(prop(item, 'Id', 'id', '')),
                    prop(item, 'ImageTags', 'imageTags', {}),
                    prop(item, 'BackdropImageTags', 'backdropImageTags', []),
                    String(prop(item, 'ParentLogoImageTag', 'parentLogoImageTag', '')),
                    String(prop(item, 'ParentLogoItemId', 'parentLogoItemId', ''))
                ];
            })
        ]);
    }

    function sendMediaBarPayload(frame, force, payload) {
        payload = payload || (frame && frame._hssmPayload) || mediaBarPayload;
        if (!frame || !frame.contentWindow || !payload) return;
        var key = mediaBarPayloadKey(payload) + ':' + String(payload.topGradient === true);
        if (!force && frame.dataset.hssmPayloadSignature === key) return;
        frame.dataset.hssmPayloadSignature = key;
        frame.contentWindow.postMessage(payload, window.location.origin);
    }

    function bindMediaBarMessages() {
        if (mediaBarMessageBound) return;
        mediaBarMessageBound = true;
        window.addEventListener('message', function (event) {
            if (event.origin !== window.location.origin || !event.data || event.data.type !== 'home-screen-manager-media-bar') return;
            var frame = Array.from(document.querySelectorAll('.hssm-owned-media-bar[data-hssm-media-bar="true"]')).find(function (candidate) {
                return event.source === candidate.contentWindow;
            });
            if (!frame || event.source !== frame.contentWindow) return;
            if (event.data.action === 'ready') sendMediaBarPayload(frame, true);
            if (event.data.action === "rendered") {
                var reportedInterval = String(event.data.intervalSeconds || '');
                var reportedImageType = String(event.data.imageType || '');
                var reportedSlowZoom = event.data.slowZoom === false ? 'false' : 'true';
                if ((frame.dataset.hssmExpectedIntervalSeconds && frame.dataset.hssmExpectedIntervalSeconds !== reportedInterval)
                    || (frame.dataset.hssmExpectedImageType && frame.dataset.hssmExpectedImageType !== reportedImageType)
                    || (frame.dataset.hssmExpectedSlowZoom && frame.dataset.hssmExpectedSlowZoom !== reportedSlowZoom)) return;
                frame.dataset.hssmMediaBarReady = "true";
                frame.dataset.hssmAppliedIntervalSeconds = reportedInterval;
                frame.dataset.hssmAppliedImageType = reportedImageType;
                frame.dataset.hssmAppliedSlowZoom = reportedSlowZoom;
                delete frame.dataset.hssmMediaBarPending;
            }
        });
    }

    function primeCachedMediaBar() {
        var container = activeHomeContainer();
        if (!container) return false;
        try {
            var cached = cacheRead('media-bar', 24 * 60 * 60 * 1000);
            var cachedSettings = cacheRead('client-settings', 24 * 60 * 60 * 1000);
            var cachedPreferences = cacheRead('native-home-preferences', 24 * 60 * 60 * 1000) || {};
            var expectedKey = cachedSettings ? configuredMediaBarKey(cachedSettings, cachedPreferences) : '';
            var expectedInterval = cachedSettings ? Math.max(1, Math.min(300, Number(setting(cachedSettings, 'MediaBarIntervalSeconds', 5)) || 5)) : 0;
            var expectedImageType = cachedSettings ? String(setting(cachedSettings, 'MediaBarImageType', 'abyss-original')) : '';
            var expectedSlowZoom = cachedSettings ? setting(cachedSettings, 'EnableMediaBarSlowZoom', true) !== false : true;
            if (!cached || !expectedKey || cached.key !== expectedKey || cached.intervalSeconds !== expectedInterval || cached.imageType !== expectedImageType || cached.slowZoom !== expectedSlowZoom || !Array.isArray(cached.items) || !cached.items.length) return false;
            mediaBarPayload = {
                type:'home-screen-manager-media-bar',
                action:'configure',
                items:cached.items,
                intervalSeconds:expectedInterval,
                imageType:expectedImageType,
                slowZoom:expectedSlowZoom,
                topGradient:true
            };
            sendMediaBarPayload(ensureMediaBarFrame(container, cachedSettings));
            return true;
        } catch (_) {
            return false;
        }
    }

    function ensureMediaBarFrame(container, settings) {
        var homeTab = container && container.closest('#homeTab');
        suppressAbyssMediaBar(homeTab);
        var bootMask = document.getElementById('hssm-media-bar-boot-mask');
        if (bootMask) bootMask.remove();
        observeAbyssMediaBar(homeTab);
        var frame = mediaBarFrameForContainer(container);
        if (!frame) {
            frame = document.createElement('iframe');
            frame.className = 'hssm-owned-media-bar';
            frame.title = 'Home Screen Manager Abyss media bar';
            (homeTab || container.parentNode).insertBefore(frame, container);
        }
        frame.dataset.hssmMediaBar = "true";
        frame.dataset.hssmClientVersion = CLIENT_VERSION;
        var expectedInterval = String(Math.max(1, Math.min(300, Number(setting(settings || {}, 'MediaBarIntervalSeconds', 5)) || 5)));
        var expectedImageType = String(setting(settings || {}, 'MediaBarImageType', 'abyss-original'));
        var expectedSlowZoom = setting(settings || {}, 'EnableMediaBarSlowZoom', true) === false ? 'false' : 'true';
        frame.dataset.hssmExpectedIntervalSeconds = expectedInterval;
        frame.dataset.hssmExpectedImageType = expectedImageType;
        frame.dataset.hssmExpectedSlowZoom = expectedSlowZoom;
        bindMediaBarMessages();
        var urls = mediaBarUrls(frame, settings);
        if (frame.src !== urls.plugin) {
            delete frame.dataset.hssmAppliedIntervalSeconds;
            delete frame.dataset.hssmAppliedImageType;
            delete frame.dataset.hssmAppliedSlowZoom;
            frame.addEventListener('load', function handleLoad() {
                frame.removeEventListener('load', handleLoad);
                frame.dataset.hssmAppliedIntervalSeconds = expectedInterval;
                frame.dataset.hssmAppliedImageType = expectedImageType;
                frame.dataset.hssmAppliedSlowZoom = expectedSlowZoom;
                sendMediaBarPayload(frame, true);
            });
            frame.src = urls.plugin;
        }
        syncOwnedMediaBarVisibility();
        return frame;
    }

    function clearMediaBar(container) {
        var bootMask = document.getElementById('hssm-media-bar-boot-mask');
        if (bootMask) bootMask.remove();
        window.clearInterval(mediaBarTimer);
        mediaBarTimer = null;
        mediaBarSourceKey = '';
        mediaBarPayload = null;
        Array.from(document.querySelectorAll('.hssm-media-bar')).forEach(function (node) { node.remove(); });
        Array.from(document.querySelectorAll('.hssm-owned-media-bar')).forEach(function (node) { node.remove(); });
        if (mediaBarOwnerObserver) mediaBarOwnerObserver.disconnect();
        mediaBarOwnerObserver = null;
        mediaBarOwnerHomeTab = null;
        var homeTab = container && container.closest('#homeTab');
        if (homeTab) Array.from(homeTab.querySelectorAll(':scope > .featurediframe[data-hssm-suppressed-abyss-spotlight="true"]')).forEach(function (frame) { frame.hidden = false; frame.style.removeProperty('display'); });
        if (container) Array.from(container.children).forEach(function (node) { node.classList.remove('hssm-media-source-section'); });
    }

    function renderMediaBar(settings, preferences, container, sections, sectionItemPromises) {
        var panel = container && container.closest('.pageTabContent');
        var loadSequence = ++mediaBarLoadSequence;
        var source = mediaBarSource(settings, preferences, container, sections, sectionItemPromises);
        var interval = Math.max(1, Math.min(300, Number(setting(settings, 'MediaBarIntervalSeconds', 5)) || 5));
        var requestedImage = String(setting(settings, 'MediaBarImageType', 'abyss-original'));
        var requestedSlowZoom = setting(settings, 'EnableMediaBarSlowZoom', true) !== false;
        var frame = ensureMediaBarFrame(container, settings);
        var matchingCachedPayload = null;
        try {
            var cached = cacheRead('media-bar', 24 * 60 * 60 * 1000);
            if (cached && cached.key === source.key && cached.intervalSeconds === interval && cached.imageType === requestedImage && cached.slowZoom === requestedSlowZoom && Array.isArray(cached.items) && cached.items.length) {
                matchingCachedPayload = { type:'home-screen-manager-media-bar', action:'configure', items:cached.items, intervalSeconds:interval, imageType:requestedImage, slowZoom:requestedSlowZoom, topGradient:true };
                mediaBarPayload = matchingCachedPayload;
                frame._hssmPayload = matchingCachedPayload;
                mediaBarSourceKey = JSON.stringify([source.key, interval, requestedImage, requestedSlowZoom, cached.items]);
            }
        } catch (_) {}
        if (matchingCachedPayload) sendMediaBarPayload(frame);
        else {
            mediaBarPayload = { type:'home-screen-manager-media-bar', action:'configure', items:[], loading:true, intervalSeconds:interval, imageType:requestedImage, slowZoom:requestedSlowZoom, topGradient:true };
            frame._hssmPayload = mediaBarPayload;
            mediaBarSourceKey = '';
            frame.dataset.hssmMediaBarPending = 'true';
            sendMediaBarPayload(frame, true);
        }
        return source.items.then(resolveMediaBarLogos).then(function (items) {
            if (loadSequence !== mediaBarLoadSequence || container !== activeHomeContainer()) return;
            var key = JSON.stringify([source.key, interval, requestedImage, requestedSlowZoom, items]);
            mediaBarPayload = {
                type: 'home-screen-manager-media-bar',
                action: 'configure',
                items: items,
                loading:false,
                intervalSeconds: interval,
                imageType: requestedImage,
                slowZoom: requestedSlowZoom,
                topGradient:true
            };
            frame._hssmPayload = mediaBarPayload;
            cacheWrite('media-bar', { key:source.key, intervalSeconds:interval, imageType:requestedImage, slowZoom:requestedSlowZoom, items:items });
            if (key !== mediaBarSourceKey) {
                mediaBarSourceKey = key;
                sendMediaBarPayload(frame);
            }
        }).catch(function (error) {
            if (loadSequence !== mediaBarLoadSequence || container !== activeHomeContainer()) return;
            console.warn('[Home Screen Manager] Could not load the selected media-bar source.', error);
            mediaBarPayload = { type: 'home-screen-manager-media-bar', action: 'configure', items: [], loading:false, intervalSeconds: 5, imageType: 'backdrop', slowZoom:requestedSlowZoom, topGradient:true };
            frame._hssmPayload = mediaBarPayload;
            sendMediaBarPayload(frame);
        });
    }

    function explicitMediaBarSections(sections) {
        return (sections || []).filter(function (section) { return prop(section, 'IsMediaBar', 'isMediaBar', false) === true && prop(section, 'IsVisible', 'isVisible', true) !== false; });
    }

    function ensureSectionMediaBarFrame(container, settings, section, sourceNode, firstOnPage) {
        var id = String(prop(section, 'Id', 'id', ''));
        var panel = container && container.closest('.pageTabContent');
        if (!container || !panel || !id) return null;
        var frame = panel.querySelector('.hssm-section-media-bar[data-hssm-media-section-id="' + CSS.escape(id) + '"]');
        if (!frame) {
            frame = document.createElement('iframe');
            frame.className = 'hssm-owned-media-bar hssm-section-media-bar';
            frame.title = 'Home Screen Manager media bar for ' + String(prop(section, 'Name', 'name', 'section'));
            frame.dataset.hssmMediaSectionId = id;
        }
        frame.classList.toggle('hssm-media-bar-not-first', !firstOnPage);
        frame.style.order = !firstOnPage && sourceNode ? sourceNode.style.order : '';
        frame.dataset.hssmMediaBar = 'true';
        frame.dataset.hssmClientVersion = CLIENT_VERSION;
        if (sourceNode && sourceNode.parentNode === container) {
            if (frame.parentNode !== container || frame.nextSibling !== sourceNode) container.insertBefore(frame, sourceNode);
        } else if (frame.parentNode !== container) container.appendChild(frame);
        bindMediaBarMessages();
        var urls = mediaBarUrls(frame, settings);
        if (frame.src !== urls.plugin) {
            frame._hssmPendingSrc = urls.plugin;
        }
        syncOwnedMediaBarVisibility();
        return frame;
    }

    function startExplicitMediaBarLoad(frame) {
        if (!frame || !frame.isConnected || !frame._hssmStartItemsLoad || frame._hssmItemsRequest) return;
        if (explicitMediaBarObserver) explicitMediaBarObserver.unobserve(frame);
        var start = frame._hssmStartItemsLoad;
        frame._hssmStartItemsLoad = null;
        if (frame._hssmPendingSrc) {
            var pendingSource = frame._hssmPendingSrc;
            frame._hssmPendingSrc = null;
            frame.addEventListener('load', function handleLoad() { frame.removeEventListener('load', handleLoad); sendMediaBarPayload(frame, true); });
            frame.src = pendingSource;
        }
        start();
    }

    function queueExplicitMediaBarLoad(frame) {
        if (!frame || !frame._hssmStartItemsLoad) return;
        if (typeof IntersectionObserver !== 'function') {
            startExplicitMediaBarLoad(frame);
            return;
        }
        var bounds = frame.getBoundingClientRect();
        var viewport = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 800);
        if (bounds.top <= viewport * 1.75 && bounds.bottom >= -viewport * 0.5) {
            startExplicitMediaBarLoad(frame);
            return;
        }
        if (!explicitMediaBarObserver) {
            explicitMediaBarObserver = new IntersectionObserver(function (entries) {
                entries.filter(function (entry) { return entry.isIntersecting; }).sort(function (left, right) {
                    return left.boundingClientRect.top - right.boundingClientRect.top;
                }).forEach(function (entry) { startExplicitMediaBarLoad(entry.target); });
            }, { root:null, rootMargin:'75% 0px 75% 0px', threshold:0.01 });
        }
        explicitMediaBarObserver.observe(frame);
    }

    function renderExplicitMediaBars(settings, container, sections, preferences) {
        var configured = explicitMediaBarSections(sections);
        var panel = container && container.closest('.pageTabContent');
        if (!panel) return;
        if (pageIdForContainer(container) === 'home') {
            var defaultKey = configuredMediaBarKey(settingsForPage(settings, 'home'), preferences || latestNativePreferences || {});
            configured = configured.filter(function (section) { return String(prop(section, 'Id', 'id', '')) !== defaultKey; });
        }
        Array.from(panel.querySelectorAll('.hssm-section-media-bar')).forEach(function (frame) {
            if (!configured.some(function (section) { return String(prop(section, 'Id', 'id', '')) === frame.dataset.hssmMediaSectionId; })) frame.remove();
        });
        if (!configured.length) return;
        if (pageIdForContainer(container) === 'home') {
            suppressAbyssMediaBar(panel);
            observeAbyssMediaBar(panel);
        }
        var scoped = settingsForPage(settings, pageIdForContainer(container));
        var visibleOrder = prop(scoped, 'SectionOrder', 'sectionOrder', []).map(sectionOrderEntry).filter(function (entry) { return !entry.hidden; }).map(function (entry) { return entry.id; });
        configured.forEach(function (section) {
            var id = String(prop(section, 'Id', 'id', ''));
            var sourceNode = container.querySelector(':scope > [data-hssm-section-id="' + CSS.escape(id) + '"]');
            var firstOnPage = visibleOrder.length ? visibleOrder[0] === id : configured[0] === section;
            var frame = ensureSectionMediaBarFrame(container, settings, section, sourceNode, firstOnPage);
            if (!frame) return;
            var requestSignature = sectionSignature(section);
            if (frame.dataset.hssmSectionRequestSignature === requestSignature && (frame._hssmStartItemsLoad || frame._hssmItemsRequest || (frame._hssmPayload && frame._hssmPayload.items && frame._hssmPayload.items.length))) {
                return;
            }
            frame.dataset.hssmSectionRequestSignature = requestSignature;
            var payload = { type:'home-screen-manager-media-bar', action:'configure', items:[], loading:true, intervalSeconds:Math.max(1,Math.min(300,Number(setting(settings,'MediaBarIntervalSeconds',5))||5)), imageType:String(setting(settings,'MediaBarImageType','abyss-original')), slowZoom:setting(settings,'EnableMediaBarSlowZoom',true)!==false, topGradient:true };
            frame._hssmPayload = payload;
            sendMediaBarPayload(frame, true, payload);
            frame._hssmStartItemsLoad = function () {
                frame._hssmItemsRequest = mediaBarSectionItems(section).then(resolveMediaBarLogos).then(function (items) { if(!frame.isConnected || frame.dataset.hssmSectionRequestSignature !== requestSignature)return; payload.items=items; payload.loading=false; frame._hssmPayload=payload; sendMediaBarPayload(frame,true,payload); }, function () { payload.loading=false; sendMediaBarPayload(frame,true,payload); }).finally(function () { frame._hssmItemsRequest = null; });
            };
            queueExplicitMediaBarLoad(frame);
        });
        applyHybridOrder(container, scoped, preferences || {});
    }

    function userDataPath(itemId) {
        return 'UserItems/' + encodeURIComponent(itemId) + '/UserData';
    }

    function dismissedNextUpKey() {
        var server = typeof ApiClient.serverId === 'function' ? ApiClient.serverId() : 'server';
        return 'hssm-dismissed-nextup-' + server + '-' + currentUserId();
    }

    function dismissedNextUp() {
        try { return JSON.parse(localStorage.getItem(dismissedNextUpKey()) || '[]'); } catch (_) { return []; }
    }

    function applyRemoveButtons(settings, scope, preferences) {
        scope = scope || activeHomeContainer();
        Array.from(document.querySelectorAll('.hssm-remove-row-button')).forEach(function (button) { if (!setting(settings, 'EnableRemoveContinueNextUp', false) || !scope || !scope.contains(button)) button.remove(); });
        if (!setting(settings, 'EnableRemoveContinueNextUp', false)) return;
        var dismissed = dismissedNextUp();
        if (!scope) return;
        Array.from(scope.querySelectorAll('.verticalSection, .section')).forEach(function (row) {
            var token = nativeTokenForNode(row, preferences || latestNativePreferences);
            var heading = row.querySelector('.sectionTitle, h2');
            var title = heading ? heading.textContent.trim().toLowerCase() : '';
            var isContinue = ['resume', 'resumeaudio', 'resumebook'].indexOf(token) >= 0 || title.indexOf('continue watching') >= 0;
            var isNext = token === 'nextup' || title.indexOf('next up') >= 0;
            if (!isContinue && !isNext) return;
            Array.from(row.querySelectorAll('.card[data-id]')).forEach(function (cardNode) {
                var id = cardNode.getAttribute('data-id');
                if (!id) return;
                if (isNext && dismissed.indexOf(id) >= 0) { cardNode.remove(); return; }
                if (cardNode.querySelector('.hssm-remove-row-button')) return;
                var holder = cardNode.querySelector('.cardScalable, .cardOverlayContainer') || cardNode;
                var button = document.createElement('button');
                button.type = 'button';
                button.className = 'hssm-remove-row-button emby-button';
                button.title = isNext ? 'Remove from Next Up' : 'Remove from Continue Watching';
                button.innerHTML = '<span class="material-icons close" aria-hidden="true"></span>';
                button.addEventListener('click', function (event) {
                    event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); button.disabled = true;
                    if (isNext && !cardNode.hasAttribute('data-positionticks')) {
                        var hidden = dismissedNextUp(); if (hidden.indexOf(id) < 0) hidden.push(id);
                        localStorage.setItem(dismissedNextUpKey(), JSON.stringify(hidden)); cardNode.remove(); return;
                    }
                    getJson(userDataPath(id)).then(function (userData) {
                        userData.PlayedPercentage = 0; userData.PlaybackPositionTicks = 0;
                        return postJson(userDataPath(id), userData);
                    }).then(function () { cardNode.remove(); }, function () { button.disabled = false; });
                });
                holder.appendChild(button);
            });
        });
    }

    function setMyListIcon(button, liked) {
        var icon = button.querySelector('.material-icons');
        if (!icon) return;
        icon.className = 'material-icons ' + (liked ? 'favorite' : 'favorite_border');
        icon.textContent = '';
    }

    function setMyListButtonState(button, liked) {
        button.dataset.liked = liked ? 'true' : 'false';
        button.title = liked ? 'Remove from My List' : 'Add to My List';
        setMyListIcon(button, liked);
    }

    function saveLikedItems(items) {
        likedItemsById = {};
        uniqueItems(items).forEach(function (item) { likedItemsById[String(prop(item, 'Id', 'id', ''))] = item; });
        likedItemsLoaded = true;
        cacheWrite('my-list', Object.keys(likedItemsById).map(function (id) { return likedItemsById[id]; }));
        Array.from(document.querySelectorAll('.libraryPage:not(.hide) .hssm-my-list-button, .page:not(.hide) .hssm-my-list-button')).forEach(function (button) {
            if (button.dataset.touched !== 'true') setMyListButtonState(button, !!likedItemsById[String(button.dataset.itemId || '')]);
        });
    }

    function loadLikedItems(force, signal) {
        if (!force && likedItemsLoaded) return Promise.resolve(Object.keys(likedItemsById).map(function (id) { return likedItemsById[id]; }));
        if (likedItemsRequest) return likedItemsRequest;
        if (!likedItemsLoaded) {
            var cached = cacheRead('my-list', 24 * 60 * 60 * 1000);
            if (Array.isArray(cached)) saveLikedItems(cached);
        }
        // Jellyfin's Likes filter is reliable when scoped to a live user view.
        // Resolve those stable view IDs at read time so library renames and
        // delete/recreate operations never leave My List with stale parents.
        likedItemsRequest = liveUserViews(false, signal).then(function (views) {
            return (views || []).filter(function (view) {
                var collectionType = String(prop(view, 'CollectionType', 'collectionType', '') || '').toLowerCase();
                return collectionType !== 'livetv' && collectionType !== 'channels';
            }).reduce(function (work, view) {
                return work.then(function (items) {
                    var parentId = String(prop(view, 'Id', 'id', ''));
                    if (!parentId) return items;
                    var options = {
                        ParentId: parentId,
                        Filters: 'Likes',
                        IncludeItemTypes: 'Movie,Series,Season,Episode,Video,BoxSet,Playlist,Audio,MusicAlbum,MusicArtist,Book,AudioBook',
                        Recursive: true,
                        Fields: 'PrimaryImageAspectRatio,DateCreated,PremiereDate,ProductionYear,CommunityRating,SortName,Tags,Overview,RunTimeTicks,ChildCount,RecursiveItemCount,ParentId,SeriesId,SeriesName,SeriesPrimaryImageTag,ParentLogoImageTag,ParentLogoItemId,UserData',
                        ImageTypeLimit: 1,
                        EnableImageTypes: 'Primary,Backdrop,Banner,Logo,Thumb',
                        EnableTotalRecordCount: false
                    };
                    return queryItems(options, signal).then(function (loaded) {
                        return items.concat(loaded);
                    }, function (error) {
                        if (error && error.name === 'AbortError') throw error;
                        console.warn('[Home Screen Manager] Could not read My List items from one current library.', error);
                        return items;
                    });
                });
            }, Promise.resolve([]));
        }).then(function (items) {
            saveLikedItems(items);
            return items;
        }).finally(function () { likedItemsRequest = null; });
        return likedItemsRequest;
    }

    function loadLikedItemsPage(start, limit, section, signal) {
        var offset = Math.max(0, Number(start) || 0);
        var count = Math.max(1, Math.min(100, Number(limit) || SECTION_PAGE_SIZE));
        return getJson('HomeScreenSectionsManager/my-list-item-ids', { startIndex:offset, limit:count }, signal).then(function (result) {
            var ids = prop(result, 'ItemIds', 'itemIds', []).map(String).filter(Boolean);
            var total = Math.max(ids.length, Number(prop(result, 'TotalRecordCount', 'totalRecordCount', ids.length)) || 0);
            return queryIds(ids, sectionItemOptions(section || {}), signal).then(function (items) {
                items.forEach(function (item) { likedItemsById[String(prop(item, 'Id', 'id', ''))] = item; });
                likedItemsLoaded = true;
                cacheWrite('my-list', Object.keys(likedItemsById).map(function (id) { return likedItemsById[id]; }));
                return { items:items, total:total };
            });
        });
    }

    function queueVisibleHeartStatus(scope) {
        if (!scope) return;
        Array.from(scope.querySelectorAll('.hssm-my-list-button')).forEach(function (button) {
            var id = String(button.dataset.itemId || '');
            if (id) pendingHeartIds[id] = true;
        });
        window.clearTimeout(heartStatusTimer);
        heartStatusTimer = window.setTimeout(function () {
            var ids = Object.keys(pendingHeartIds).slice(0, 100);
            ids.forEach(function (id) { delete pendingHeartIds[id]; });
            if (!ids.length || isDashboardScreen() || isPlaybackScreen()) return;
            heartRequestLane(function () { return queryUserDataIds(ids); }).then(function (items) {
                var returned = {};
                items.forEach(function (item) {
                    var id = String(prop(item, 'Id', 'id', ''));
                    returned[id] = true;
                    var liked = !!prop(prop(item, 'UserData', 'userData', {}), 'Likes', 'likes', false);
                    if (liked) likedItemsById[id] = item;
                    else delete likedItemsById[id];
                });
                Array.from(scope.querySelectorAll('.hssm-my-list-button')).forEach(function (button) {
                    var id = String(button.dataset.itemId || '');
                    if (returned[id] && button.dataset.touched !== 'true') setMyListButtonState(button, !!likedItemsById[id]);
                });
            }).catch(function () {});
        }, 1500);
    }

    function addMyListButton(cardNode) {
        if (!cardNode || cardNode.querySelector('.hssm-my-list-button')) return;
        var id = String(cardNode.getAttribute('data-id') || '');
        if (!id) return;
        var holder = cardNode.querySelector('.cardScalable, .cardOverlayContainer') || cardNode;
        var button = document.createElement('button');
        button.type = 'button';
        button.className = 'hssm-my-list-button emby-button';
        button.dataset.itemId = id;
        button.setAttribute('data-action', 'none');
        button.innerHTML = '<span class="material-icons favorite_border" aria-hidden="true"></span>';
        setMyListButtonState(button, !!likedItemsById[id]);
        button.addEventListener('click', function (event) {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            if (button.disabled) return;
            var previous = button.dataset.liked === 'true';
            var next = !previous;
            button.dataset.touched = 'true';
            setMyListButtonState(button, next);
            button.disabled = true;
            ApiClient.updateUserItemRating(currentUserId(), id, next).then(function () {
                return next ? ApiClient.getItem(currentUserId(), id).catch(function () { return null; }) : null;
            }).then(function (item) {
                if (next) likedItemsById[id] = item || likedItemsById[id] || { Id:id };
                else delete likedItemsById[id];
                cacheWrite('my-list', Object.keys(likedItemsById).map(function (itemId) { return likedItemsById[itemId]; }));
                myListRenderKey = '';
                myListRevision += 1;
                if (!next && cardNode.closest('.hssm-my-list-container')) cardNode.remove();
            }).catch(function (error) {
                setMyListButtonState(button, previous);
                console.warn('[Home Screen Manager] Could not update My List.', error);
            }).finally(function () {
                button.disabled = false;
                delete button.dataset.touched;
            });
        });
        holder.appendChild(button);
    }

    function paintMyList(container, items) {
        if (!container) return;
        items = uniqueItems(items);
        var definition = { Id: 'my-list', Name: 'Added to My List', ArtSize: 'medium', ArtType: 'automatic', ArtShape: 'poster', ShowText: true };
        var section = sectionNode(definition, items);
        section.hidden = false;
        container.innerHTML = '';
        if (items.length) {
            container.appendChild(section);
            upgradeSectionControls(section);
        }
        else {
            section.innerHTML = '<div class="sectionTitleContainer sectionTitleContainer-cards padded-left"><h2 class="sectionTitle sectionTitle-cards">Added to My List</h2></div><p class="hssm-empty-list padded-left">My List is empty.</p>';
            container.appendChild(section);
        }
        Array.from(container.querySelectorAll('.card[data-id]')).forEach(addMyListButton);
    }

    function renderMyList(container) {
        var key = currentUserId() + ':' + String(myListRevision);
        myListRenderKey = key;
        var cached = cacheRead('my-list', 24 * 60 * 60 * 1000);
        var hasCachedItems = Array.isArray(cached);
        container.dataset.hssmMyListState = 'loading';
        if (hasCachedItems) paintMyList(container, cached);
        else container.innerHTML = '<p class="hssm-loading">Loading My List…</p>';
        return loadLikedItems(true).then(function (items) {
            if (myListRenderKey === key && container.isConnected) {
                paintMyList(container, items);
                container.dataset.hssmMyListRevision = String(myListRevision);
                container.dataset.hssmMyListState = 'ready';
            }
        }).catch(function (error) {
            if (myListRenderKey !== key || !container.isConnected) return;
            container.dataset.hssmMyListState = hasCachedItems ? 'ready' : 'error';
            if (!hasCachedItems) container.innerHTML = '<p class="hssm-empty-list">My List could not be loaded. Please try opening it again.</p>';
            console.warn('[Home Screen Manager] Could not load My List.', error);
        });
    }

    function validHeartColor(value, fallback) {
        value = String(value || '');
        return /^#[0-9a-f]{6}$/i.test(value) ? value : fallback;
    }

    function applyMyListHeartColor(settings) {
        var style = document.getElementById('hssm-my-list-heart-style');
        if (!style) {
            style = document.createElement('style');
            style.id = 'hssm-my-list-heart-style';
            document.head.appendChild(style);
        }
        var mode = String(setting(settings, 'MyListHeartColorMode', 'solid'));
        var first = validHeartColor(setting(settings, 'MyListHeartColorOne', '#f5f5f7'), '#f5f5f7');
        var second = validHeartColor(setting(settings, 'MyListHeartColorTwo', first), first);
        var selector = 'body .hssm-my-list-button > .material-icons';
        if (mode === 'solid') {
            style.textContent = selector + ' { background-image:none !important; color:' + first + ' !important; -webkit-text-fill-color:' + first + ' !important; }';
            return;
        }
        var paint = mode === 'vertical-gradient' ? 'linear-gradient(to bottom,' + first + ',' + second + ')' : mode === 'horizontal-gradient' ? 'linear-gradient(to right,' + first + ',' + second + ')' : 'radial-gradient(circle at center,' + first + ' 0%,' + second + ' 100%)';
        style.textContent = selector + ' { background-color:transparent !important; background-image:' + paint + ' !important; background-clip:text !important; -webkit-background-clip:text !important; color:transparent !important; -webkit-text-fill-color:transparent !important; }';
    }

    function syncMyListView(settings) {
        var marker = myListPageMarker();
        var container = activeMyListContainer();
        if (!marker || !container) return;
        applyPageContextTitle(marker, marker.dataset.hssmPageTitle || 'My List');
        var revision = String(myListRevision);
        var state = String(container.dataset.hssmMyListState || '');
        if (container.dataset.hssmMyListRevision !== revision || (state !== 'loading' && state !== 'ready')) {
            renderMyList(container);
        }
    }

    function applyMyList(settings, scope) {
        var enabled = setting(settings, 'EnableMyList', false);
        scope = scope || activePage();
        Array.from(document.querySelectorAll('.hssm-my-list-button')).forEach(function (node) {
            if (!enabled || !scope || !scope.contains(node)) node.remove();
        });
        if (!enabled) {
            Array.from(document.querySelectorAll('.hssm-my-list-detail-button')).forEach(function (node) { node.remove(); });
            return;
        }
        if (scope && !scope.classList.contains('hssm-my-list-page')) Array.from(scope.querySelectorAll('.card[data-id]')).forEach(addMyListButton);
        queueVisibleHeartStatus(scope);
        var detailId = currentItemId();
        if (scope && detailId && !scope.querySelector('.hssm-my-list-detail-button')) {
            var buttons = scope.querySelector('.mainDetailButtons');
            if (buttons) {
                var shell = document.createElement('div');
                shell.className = 'hssm-my-list-detail-button card';
                shell.dataset.id = detailId;
                buttons.appendChild(shell);
                addMyListButton(shell);
            }
        }
    }

    function formatEndTime(ticks) {
        if (!ticks || ticks <= 0) return '';
        var end = new Date(Date.now() + ticks / 10000);
        var time = end.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
        var now = new Date();
        return now.toDateString() === end.toDateString() ? time : time + ' ' + end.toLocaleDateString([], { month: 'short', day: 'numeric' });
    }

    function applySeriesInfo(settings) {
        if (!setting(settings, 'EnableSeriesInfo', false)) { Array.from(document.querySelectorAll('.hssm-series-info')).forEach(function (node) { node.remove(); }); return; }
        var id = currentItemId(); if (!id || window.location.hash.indexOf('/details') < 0) return;
        var page = activePage(); if (!page || page.querySelector('.hssm-series-info') || detailWorkKey === id) return;
        var misc = page.querySelector('.itemMiscInfo'); if (!misc) return;
        detailWorkKey = id;
        ApiClient.getItem(currentUserId(), id).then(function (item) {
            var type = String(prop(item, 'Type', 'type', ''));
            if (type !== 'Series' && type !== 'Season') return [];
            return type === 'Season' ? queryItems({ ParentId: id, Recursive: false, IncludeItemTypes: 'Episode', Limit: 1000 }).then(function (episodes) { return [item, episodes]; }) : [item, []];
        }).then(function (values) {
            if (!values.length || !misc.isConnected || misc.querySelector('.hssm-series-info')) return;
            var item = values[0], episodes = values[1], type = String(prop(item, 'Type', 'type', ''));
            var seasons = Number(prop(item, 'ChildCount', 'childCount', 0)) || 0;
            var episodeCount = type === 'Season' ? episodes.length : Number(prop(item, 'RecursiveItemCount', 'recursiveItemCount', 0)) || 0;
            var runtime = type === 'Season' ? episodes.reduce(function (sum, episode) { return sum + (Number(prop(episode, 'RunTimeTicks', 'runTimeTicks', 0)) || 0); }, 0) : (Number(prop(item, 'RunTimeTicks', 'runTimeTicks', 0)) || 0) * episodeCount;
            var parts = [];
            if (type === 'Series' && seasons) parts.push(seasons + (seasons === 1 ? ' Season' : ' Seasons'));
            if (episodeCount) parts.push(episodeCount + (episodeCount === 1 ? ' Episode' : ' Episodes'));
            var end = formatEndTime(runtime); if (end) parts.push('Ends at: ' + end);
            if (parts.length) { var node = document.createElement('div'); node.className = 'hssm-series-info'; node.innerHTML = parts.map(function (part) { return '<div class="mediaInfoItem">' + escapeHtml(part) + '</div>'; }).join(''); misc.appendChild(node); misc.classList.remove('hide'); }
        }).finally(function () { detailWorkKey = ''; });
    }

    function applyCollections(settings) {
        if (!setting(settings, 'EnableCollectionsOnDetailPage', false)) {
            Array.from(document.querySelectorAll('.hssm-detail-collections')).forEach(function (node) { node.remove(); });
            Array.from(document.querySelectorAll('.hssm-native-collections-hidden')).forEach(function (node) { node.classList.remove('hssm-native-collections-hidden'); });
            return;
        }
        var id = currentItemId(); if (!id || window.location.hash.indexOf('/details') < 0) return;
        var page = activePage(); if (!page || page.querySelector('.hssm-detail-collections') || collectionsWorkKey === id) return;
        var nativeCollections = page.querySelector('#collectionsCollapsible');
        // Preserve the existing plugin renderer and its exact card styling.
        // Restore the native row whenever this optional enhancement is off.
        if (nativeCollections) nativeCollections.classList.add('hssm-native-collections-hidden');
        var content = page.querySelector('.detailPageContent, .detailPageSecondaryContainer'); if (!content) return;
        collectionsWorkKey = id;
        getJson('HomeScreenSectionsManager/items/' + encodeURIComponent(id) + '/collections').then(function (result) {
            return queryIds(prop(result, 'ItemIds', 'itemIds', []).map(String).filter(Boolean));
        }).then(function (collections) {
            if (!collections.length || !content.isConnected) return;
            var definition = { Id: 'detail-collections', Name: 'Also Part of These Collections', ArtSize: 'small', ArtType: 'primary', ArtShape: 'poster', ShowText: true };
            var node = sectionNode(definition, collections); node.classList.add('hssm-detail-collections'); node.hidden = false;
            var similar = content.querySelector('#similarCollapsible'); if (similar) content.insertBefore(node, similar); else content.appendChild(node);
            upgradeSectionControls(node);
        }).finally(function () { collectionsWorkKey = ''; });
    }

    function applyBookDetailAuthorLabel(scope) {
        var id = currentItemId();
        var requestKey = CLIENT_VERSION + ':' + id;
        if (!scope || !id || window.location.hash.indexOf('/details') < 0 || scope.dataset.hssmBookAuthorRequest === requestKey) return;
        scope.dataset.hssmBookAuthorRequest = requestKey;
        ApiClient.getItem(currentUserId(), id).then(function (item) {
            var type = String(prop(item, 'Type', 'type', ''));
            if (type !== 'Book' && type !== 'AudioBook') return;
            var authorNames = bookAuthor(item).split(', ').filter(Boolean);
            var remaining = 12;
            function replaceComposerRole() {
                if (!scope.isConnected || currentItemId() !== id) return;
                Array.from(scope.querySelectorAll('.cardText, .cardText-secondary, .personRole, .secondaryText')).forEach(function (node) {
                    var text = String(node.textContent || '').trim();
                    if (text === 'Composer') node.textContent = 'Author';
                    else if (text === 'Composers') node.textContent = 'Authors';
                });
                Array.from(scope.querySelectorAll('#castContent .card, .peopleItems .card')).forEach(function (cardNode) {
                    var lines = Array.from(cardNode.querySelectorAll('.cardText'));
                    var personName = lines[0] ? String(lines[0].textContent || '').trim() : '';
                    if (!personName || authorNames.indexOf(personName) < 0 || !lines[1]) return;
                    lines[1].textContent = authorNames.length === 1 ? 'Author' : 'Authors';
                });
                if (remaining-- > 0) window.setTimeout(replaceComposerRole, 250);
            }
            replaceComposerRole();
        }).catch(function () { delete scope.dataset.hssmBookAuthorRequest; });
    }

    function breadcrumbDetailHref(id) {
        var href = '#/details?id=' + encodeURIComponent(String(id || ''));
        var serverId = typeof ApiClient.serverId === 'function' ? ApiClient.serverId() : '';
        return serverId ? href + '&serverId=' + encodeURIComponent(serverId) : href;
    }

    function breadcrumbLibraryHref(route, topParentId) {
        var params = [];
        if (topParentId) params.push('topParentId=' + encodeURIComponent(topParentId));
        var serverId = typeof ApiClient.serverId === 'function' ? ApiClient.serverId() : '';
        if (serverId) params.push('serverId=' + encodeURIComponent(serverId));
        params.push('tab=0');
        return '#/' + route + '?' + params.join('&');
    }

    function breadcrumbTopParent(ancestors) {
        var folder = (ancestors || []).find(function (item) { return String(prop(item, 'Type', 'type', '')) === 'CollectionFolder'; });
        if (!folder) folder = (ancestors || []).find(function (item) { return String(prop(item, 'Type', 'type', '')) === 'UserRootFolder'; });
        return folder ? String(prop(folder, 'Id', 'id', '')) : '';
    }

    function breadcrumbItem(id) {
        return id ? ApiClient.getItem(currentUserId(), id).catch(function () { return null; }) : Promise.resolve(null);
    }

    function breadcrumbSiblingItems(options) {
        return queryItems(Object.assign({ Recursive: false, Limit: 500, SortBy: 'SortName', SortOrder: 'Ascending' }, options));
    }

    function closeBreadcrumbPopover() {
        var popover = document.querySelector('.hssm-breadcrumb-popover');
        if (popover) popover.remove();
    }

    function showBreadcrumbPopover(anchor, loadItems, currentId) {
        closeBreadcrumbPopover();
        var wrapper = anchor.closest('.hssm-breadcrumbs-wrapper');
        if (!wrapper) return;
        var popover = document.createElement('div');
        popover.className = 'hssm-breadcrumb-popover';
        popover.innerHTML = '<p>Loadingâ¦</p>';
        wrapper.appendChild(popover);
        loadItems().then(function (items) {
            if (!popover.isConnected) return;
            popover.innerHTML = items.length ? items.map(function (item) {
                var itemId = String(prop(item, 'Id', 'id', ''));
                var name = String(prop(item, 'Name', 'name', ''));
                return '<button type="button" data-hssm-breadcrumb-id="' + escapeHtml(itemId) + '"' + (itemId === String(currentId || '') ? ' class="selected"' : '') + '>' + escapeHtml(name) + '</button>';
            }).join('') : '<p>No related items are available.</p>';
            popover.addEventListener('click', function (event) {
                var itemButton = event.target.closest('[data-hssm-breadcrumb-id]');
                if (!itemButton) return;
                window.location.hash = breadcrumbDetailHref(itemButton.dataset.hssmBreadcrumbId).slice(1);
                closeBreadcrumbPopover();
            });
        }, function () {
            if (popover.isConnected) popover.innerHTML = '<p>Related items could not be loaded.</p>';
        });
    }

    function breadcrumbDefinitions(item, ancestors) {
        var type = String(prop(item, 'Type', 'type', ''));
        var itemId = String(prop(item, 'Id', 'id', ''));
        var parentId = String(prop(item, 'ParentId', 'parentId', ''));
        var seriesId = String(prop(item, 'SeriesId', 'seriesId', ''));
        var topParentId = breadcrumbTopParent(ancestors);
        var route = function (name) { return breadcrumbLibraryHref(name, topParentId); };
        var details = function (id) { return breadcrumbDetailHref(id); };
        var seasons = function (id) { return function () { return breadcrumbSiblingItems({ ParentId: id, IncludeItemTypes: 'Season' }); }; };
        var albums = function (artistId) { return function () { return breadcrumbSiblingItems({ ArtistIds: artistId, IncludeItemTypes: 'MusicAlbum', Recursive: true }); }; };
        var songs = function (albumId) { return function () { return breadcrumbSiblingItems({ ParentId: albumId, IncludeItemTypes: 'Audio' }); }; };
        if (type === 'Movie') return Promise.resolve([
            { text: 'Movies', href: route('movies') },
            { text: String(prop(item, 'Name', 'name', '')) }
        ]);
        if (type === 'Series') return Promise.resolve([
            { text: 'Shows', href: route('tv') },
            { text: String(prop(item, 'Name', 'name', '')) },
            { text: 'All Seasons', loadItems: seasons(itemId) }
        ]);
        if (type === 'Season') return breadcrumbItem(parentId).then(function (series) {
            return [
                { text: 'Shows', href: route('tv') },
                { text: series ? String(prop(series, 'Name', 'name', 'Unknown Series')) : 'Unknown Series', href: details(parentId) },
                { text: String(prop(item, 'Name', 'name', 'Season ' + prop(item, 'IndexNumber', 'indexNumber', ''))), loadItems: seasons(parentId), currentId: itemId }
            ];
        });
        if (type === 'Episode') return Promise.all([breadcrumbItem(seriesId), breadcrumbItem(parentId)]).then(function (values) {
            var series = values[0], season = values[1];
            var seasonName = season ? String(prop(season, 'Name', 'name', '')) : 'Season ' + String(prop(item, 'ParentIndexNumber', 'parentIndexNumber', ''));
            var episodeNumber = String(prop(item, 'IndexNumber', 'indexNumber', '')).padStart(2, '0');
            return [
                { text: 'Shows', href: route('tv') },
                { text: series ? String(prop(series, 'Name', 'name', 'Unknown Series')) : 'Unknown Series', href: details(seriesId) },
                { text: seasonName, loadItems: seasons(seriesId), currentId: parentId },
                { text: String(prop(item, 'ParentIndexNumber', 'parentIndexNumber', '')) + 'x' + episodeNumber + ' - ' + String(prop(item, 'Name', 'name', '')) }
            ];
        });
        if (type === 'MusicArtist') return Promise.resolve([
            { text: 'Music', href: route('music') },
            { text: String(prop(item, 'Name', 'name', '')) },
            { text: 'All Albums', loadItems: albums(itemId) }
        ]);
        if (type === 'MusicAlbum') {
            var albumArtists = prop(item, 'AlbumArtists', 'albumArtists', []) || [];
            var albumArtist = albumArtists[0] || null;
            var artistId = albumArtist ? String(prop(albumArtist, 'Id', 'id', '')) : parentId;
            var artistName = String(prop(item, 'AlbumArtist', 'albumArtist', 'Unknown Artist'));
            return Promise.resolve([
                { text: 'Music', href: route('music') },
                { text: artistName, href: artistId ? details(artistId) : '' },
                { text: String(prop(item, 'Name', 'name', '')), loadItems: albums(artistId), currentId: itemId },
                { text: 'All Songs', loadItems: songs(itemId) }
            ]);
        }
        if (type === 'Audio') return breadcrumbItem(parentId).then(function (album) {
            var albumArtists = album ? (prop(album, 'AlbumArtists', 'albumArtists', []) || []) : [];
            var artist = albumArtists[0] || null;
            var artistId = artist ? String(prop(artist, 'Id', 'id', '')) : '';
            var artistName = album ? String(prop(album, 'AlbumArtist', 'albumArtist', 'Unknown Artist')) : 'Unknown Artist';
            return [
                { text: 'Music', href: route('music') },
                { text: artistName, href: artistId ? details(artistId) : '' },
                { text: album ? String(prop(album, 'Name', 'name', 'Unknown Album')) : 'Unknown Album', loadItems: albums(artistId), currentId: parentId },
                { text: String(prop(item, 'Name', 'name', '')) }
            ];
        });
        return Promise.resolve([]);
    }

    function applyBreadcrumbs(settings) {
        var existing = document.querySelector('.hssm-breadcrumbs-wrapper');
        var id = currentItemId();
        if (!setting(settings, 'EnableBreadcrumbs', false) || !id || window.location.hash.indexOf('/details') < 0 || window.innerWidth < 768) {
            if (existing) existing.remove();
            closeBreadcrumbPopover();
            return;
        }
        if (existing && existing.dataset.hssmItemId === id) return;
        if (breadcrumbsWorkKey === id) return;
        breadcrumbsWorkKey = id;
        var target = headerContent();
        if (!target) { breadcrumbsWorkKey = ''; return; }
        Promise.all([
            ApiClient.getItem(currentUserId(), id),
            typeof ApiClient.getAncestorItems === 'function' ? ApiClient.getAncestorItems(id).catch(function () { return []; }) : Promise.resolve([])
        ]).then(function (values) {
            return breadcrumbDefinitions(values[0], values[1]);
        }).then(function (definitions) {
            if (!definitions.length || currentItemId() !== id || !target.isConnected) return;
            var old = document.querySelector('.hssm-breadcrumbs-wrapper');
            if (old) old.remove();
            var wrapper = document.createElement('div');
            wrapper.className = 'hssm-breadcrumbs-wrapper';
            wrapper.dataset.hssmItemId = id;
            var nav = document.createElement('nav');
            nav.className = 'hssm-breadcrumbs';
            nav.setAttribute('aria-label', 'Breadcrumb');
            definitions.forEach(function (definition, index) {
                if (index) {
                    var separator = document.createElement('span');
                    separator.className = 'hssm-breadcrumb-separator';
                    separator.textContent = ' / ';
                    nav.appendChild(separator);
                }
                var element;
                if (definition.href) {
                    element = document.createElement('a');
                    element.href = definition.href;
                } else if (definition.loadItems) {
                    element = document.createElement('button');
                    element.type = 'button';
                    element.addEventListener('click', function (event) {
                        event.stopPropagation();
                        showBreadcrumbPopover(element, definition.loadItems, definition.currentId);
                    });
                } else {
                    element = document.createElement('span');
                }
                element.className = 'hssm-breadcrumb-element';
                element.textContent = definition.text;
                nav.appendChild(element);
            });
            wrapper.appendChild(nav);
            var modernControls = modernAppBar() && target.querySelector(':scope > .MuiBox-root');
            target.insertBefore(wrapper, modernControls || null);
        }).catch(function (error) {
            console.warn('[Home Screen Manager] Could not build Jellyfin breadcrumbs.', error);
        }).finally(function () {
            if (breadcrumbsWorkKey === id) breadcrumbsWorkKey = '';
        });
    }

    function applyInfiniteScroll(settings) {
        var ids = setting(settings, 'InfiniteScrollLibraryIds', []).map(resolvedLibraryId);
        var nextKey = ids.indexOf(currentTopParentId()) >= 0 ? currentTopParentId() : '';
        if (infiniteLibraryKey !== nextKey) clearModernInfinitePages();
        infiniteLibraryKey = nextKey;
        document.body.classList.toggle('hssm-infinite-scroll-active', !!infiniteLibraryKey);
        if (infiniteLibraryKey && modernAppBar()) watchModernInfinitePage(activePage());
    }

    function watchModernInfinitePage(page) {
        if (!page || modernInfiniteReadyPage === page || typeof ResizeObserver !== 'function') return;
        if (modernInfiniteReadyObserver) modernInfiniteReadyObserver.disconnect();
        modernInfiniteReadyPage = page;
        modernInfiniteReadyObserver = new ResizeObserver(function () { window.requestAnimationFrame(tryInfiniteScroll); });
        modernInfiniteReadyObserver.observe(page);
    }

    function clearModernInfinitePages() {
        if (modernInfiniteObserver) modernInfiniteObserver.disconnect();
        modernInfiniteObserver = null;
        modernInfiniteContainer = null;
        if (modernInfiniteReadyObserver) modernInfiniteReadyObserver.disconnect();
        modernInfiniteReadyObserver = null;
        modernInfiniteReadyPage = null;
        window.clearInterval(modernInfinitePoll);
        modernInfinitePoll = null;
        infiniteLoading = false;
        Array.from(document.querySelectorAll('.hssm-infinite-previous-pages')).forEach(function (node) { node.remove(); });
    }

    function observeModernInfiniteContainer(container, page) {
        if (modernInfiniteObserver) modernInfiniteObserver.disconnect();
        modernInfiniteContainer = container;
        function itemSignature() { return Array.from(container.querySelectorAll(':scope > [data-id]')).map(function (node) { return node.getAttribute('data-id'); }).join('|'); }
        var previousSignature = itemSignature();
        modernInfiniteObserver = new MutationObserver(function () {
            var currentSignature = itemSignature();
            if (!infiniteLoading && (!container.isConnected || currentSignature !== previousSignature)) Array.from(page.querySelectorAll('.hssm-infinite-previous-pages')).forEach(function (node) { node.remove(); });
            previousSignature = currentSignature;
        });
        modernInfiniteObserver.observe(container, { childList:true });
        // A native filter can replace the container with an empty/short page,
        // leaving no enabled Next button to trigger the next scrolling pass.
        modernInfiniteObserver.observe(container.parentNode, { childList:true });
    }

    function bindModernCopiedControls(copy) {
        // React's Favorite/Played handlers do not survive cloneNode. Delegate
        // those two controls to Jellyfin's registered equivalents while keeping
        // the original visible button, SVG, styling and localized title.
        Array.from(copy.querySelectorAll('button[data-action="none"]')).forEach(function (button) {
            var path = button.querySelector('svg path');
            var shape = path && path.getAttribute('d');
            var favorite = shape === 'm12 21.35-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54z';
            var played = shape === 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z';
            if (!favorite && !played) return;
            button.addEventListener('click', function (event) {
                event.preventDefault(); event.stopPropagation();
                if (button.disabled) return;
                button.disabled = true;
                ApiClient.getItem(currentUserId(), copy.getAttribute('data-id')).then(function (item) {
                    var native = document.createElement('button', favorite ? 'emby-ratingbutton' : 'emby-playstatebutton');
                    native.hidden = true;
                    document.body.appendChild(native);
                    native.setItem(item);
                    var observer = new MutationObserver(function () {
                        var active = native.getAttribute(favorite ? 'data-isfavorite' : 'data-played') === 'true';
                        var svg = button.querySelector('svg');
                        svg.classList.toggle('MuiSvgIcon-colorError', active);
                        svg.style.color = active ? 'var(--jf-palette-error-main, #f44336)' : 'inherit';
                        button.title = native.title;
                        button.disabled = false;
                    });
                    observer.observe(native, { attributes:true });
                    native.click();
                    window.setTimeout(function () { observer.disconnect(); native.remove(); button.disabled = false; }, 5000);
                }).catch(function (error) {
                    button.disabled = false;
                    console.warn('[Home Screen Manager] Could not update the copied Jellyfin control.', error);
                });
            });
        });
    }

    function tryModernInfiniteScroll(page) {
        var header = modernAppBar();
        // MUI omits data-testid in production. The second selector pins the
        // native Next icon shipped by Jellyfin Web 12.4, independent of locale.
        var icon = header && header.querySelector('button:not(:disabled) svg[data-testid="NavigateNextIcon"], button:not(:disabled) svg path[d="M10 6 8.59 7.41 13.17 12l-4.58 4.59L10 18l6-6z"]');
        var next = icon && icon.closest('button');
        var container = page.querySelector('.itemsContainer.vertical-wrap:not(.hssm-infinite-previous-pages), .itemsContainer.vertical-list:not(.hssm-infinite-previous-pages)');
        if (!next || !container || !container.querySelector('[data-id]')) return;
        if (modernInfiniteContainer !== container) {
            clearModernInfinitePages();
            watchModernInfinitePage(page);
            // React retains ownership of its current page. Older pages live in
            // a separate plugin-owned container, cleared on a native refresh,
            // sort/filter change, or replacement of the current container.
            observeModernInfiniteContainer(container, page);
        }
        var key = infiniteLibraryKey;
        var hash = window.location.hash;
        var scrollY = window.scrollY;
        var previous = Array.from(container.querySelectorAll(':scope > .card[data-id], :scope > .listItem[data-id]')).map(function (node) {
            var copy = node.cloneNode(true);
            // Clones do not retain event listeners. Recreate plugin controls
            // after mounting instead of keeping inert copies of their buttons.
            Array.from(copy.querySelectorAll('.hssm-my-list-button')).forEach(function (button) { button.remove(); });
            bindModernCopiedControls(copy);
            return copy;
        });
        if (!previous.length) return;
        var firstId = container.querySelector('[data-id]').getAttribute('data-id');
        infiniteLoading = true;
        next.click(); // Native paging preserves the current sort, filters and view.
        var attempts = 0;
        modernInfinitePoll = window.setInterval(function () {
            if (!page.isConnected || key !== infiniteLibraryKey || hash !== window.location.hash || attempts++ > 80) {
                clearModernInfinitePages();
                return;
            }
            // React can unmount the old ItemsContainer while the next page is
            // pending. Resolve its replacement without dropping the snapshot.
            var current = page.querySelector('.itemsContainer.vertical-wrap:not(.hssm-infinite-previous-pages), .itemsContainer.vertical-list:not(.hssm-infinite-previous-pages)');
            if (!current) return;
            if (container !== current) { container = current; observeModernInfiniteContainer(container, page); }
            var first = container.querySelector('[data-id]');
            if (!first || first.getAttribute('data-id') === firstId) return;
            window.clearInterval(modernInfinitePoll);
            modernInfinitePoll = null;
            var older = container.parentNode.querySelector(':scope > .hssm-infinite-previous-pages');
            if (!older) {
                older = document.createElement('div');
                older.setAttribute('is', 'emby-itemscontainer');
                older.className = 'itemsContainer hssm-infinite-previous-pages padded-left padded-right ' + (container.classList.contains('vertical-list') ? 'vertical-list' : 'vertical-wrap');
                container.parentNode.insertBefore(older, container);
                if (window.CustomElements && typeof window.CustomElements.upgradeSubtree === 'function') window.CustomElements.upgradeSubtree(older);
            }
            var seen = new Set(Array.from(older.querySelectorAll('[data-id]')).map(function (node) { return node.getAttribute('data-id'); }));
            previous.forEach(function (node) {
                var id = node.getAttribute('data-id');
                if (!seen.has(id)) { seen.add(id); older.appendChild(node); }
            });
            if (window.CustomElements && typeof window.CustomElements.upgradeSubtree === 'function') window.CustomElements.upgradeSubtree(older);
            applyMyList(settingsCache || {}, page);
            window.scrollTo(0, scrollY);
            infiniteLoading = false;
        }, 100);
    }

    function tryInfiniteScroll() {
        if (!infiniteLibraryKey || infiniteLoading || window.innerHeight + window.scrollY < document.documentElement.scrollHeight - 900) return;
        var page = activePage(); if (!page) return;
        if (modernAppBar()) { tryModernInfiniteScroll(page); return; }
        var next = page.querySelector('.btnNextPage:not([disabled])');
        var container = page.querySelector('.tabContent.is-active .itemsContainer, .itemsContainer');
        if (!next || !container || !container.children.length) return;
        infiniteLoading = true;
        var scrollY = window.scrollY;
        var previous = Array.from(container.children).map(function (node) { return node.cloneNode(true); });
        var previousFirst = container.querySelector('[data-id]') ? container.querySelector('[data-id]').getAttribute('data-id') : '';
        next.click();
        var attempts = 0;
        var poll = window.setInterval(function () {
            attempts += 1;
            var first = container.querySelector('[data-id]');
            if ((first && first.getAttribute('data-id') !== previousFirst) || attempts > 80) {
                window.clearInterval(poll);
                if (attempts <= 80) {
                    var currentIds = new Set(Array.from(container.querySelectorAll('[data-id]')).map(function (node) { return node.getAttribute('data-id'); }));
                    var fragment = document.createDocumentFragment(); previous.forEach(function (node) { var id = node.getAttribute && node.getAttribute('data-id'); if (!id || !currentIds.has(id)) fragment.appendChild(node); });
                    container.insertBefore(fragment, container.firstChild); window.scrollTo(0, scrollY);
                }
                infiniteLoading = false;
            }
        }, 100);
    }

    function runEnhancedSearch(page, term, mode) {
        var resultHost = page.querySelector('.hssm-search-results'); if (!resultHost) return;
        if (!term.trim()) { resultHost.innerHTML = ''; page.classList.remove('hssm-search-showing'); return; }
        page.classList.add('hssm-search-showing'); resultHost.innerHTML = '<p class="hssm-loading">Searching Jellyfin…</p>';
        var types = mode === 'music' ? 'Audio,MusicAlbum,MusicArtist,MusicVideo' : mode === 'books' ? 'Book,AudioBook' : mode === 'all' ? 'Movie,Series,Season,Episode,Video,BoxSet,Playlist,Audio,MusicAlbum,MusicArtist,MusicVideo,Book,AudioBook' : 'Movie,Series,Season,Episode,Video';
        var definition = { ArtSize: 'medium', ArtType: 'automatic', ArtShape: mode === 'books' ? 'book' : 'poster', ShowText: true };
        queryItems(Object.assign({}, sectionItemOptions(definition), { SearchTerm: term.trim(), IncludeItemTypes: types, Recursive: true, Limit: 100 })).then(function (items) {
            if (!resultHost.isConnected) return;
            resultHost.innerHTML = '<p class="hssm-search-count">' + items.length + (items.length === 1 ? ' result' : ' results') + '</p><div class="hssm-search-grid">' + uniqueItems(items).map(function (item) { return card(item, definition); }).join('') + '</div>';
            observeCardArtwork(resultHost);
            Array.from(resultHost.querySelectorAll('.card[data-id]')).forEach(addMyListButton);
        }, function () { resultHost.innerHTML = '<p>Jellyfin search could not be completed.</p>'; });
    }

    function applyEnhancedSearch(settings) {
        var enabled = setting(settings, 'EnableEnhancedSearch', false);
        var page = document.getElementById('searchPage') || (window.location.hash.indexOf('/search') >= 0 ? activePage() : null);
        if (!enabled) { Array.from(document.querySelectorAll('.hssm-search-controls, .hssm-search-results')).forEach(function (node) { node.remove(); }); if (page) page.classList.remove('hssm-search-showing'); return; }
        if (!page) return;
        var input = page.querySelector('#searchTextInput'); if (!input || page.querySelector('.hssm-search-controls')) return;
        var controls = document.createElement('div'); controls.className = 'hssm-search-controls';
        controls.innerHTML = [['all','All'],['core','Movies & TV'],['music','Music'],['books','Books']].map(function (entry) { return '<button type="button" class="emby-button ' + (entry[0] === searchMode ? 'raised button-submit' : '') + '" data-hssm-search-mode="' + entry[0] + '">' + entry[1] + '</button>'; }).join('');
        var results = document.createElement('div'); results.className = 'hssm-search-results';
        var inputContainer = input.closest('.inputContainer, .searchfields') || input; inputContainer.parentNode.insertBefore(controls, inputContainer.nextSibling); controls.parentNode.insertBefore(results, controls.nextSibling);
        function search() { window.clearTimeout(searchTimer); searchTimer = window.setTimeout(function () { runEnhancedSearch(page, input.value, searchMode); }, 250); }
        input.addEventListener('input', search);
        controls.addEventListener('click', function (event) { var button = event.target.closest('[data-hssm-search-mode]'); if (!button) return; searchMode = button.dataset.hssmSearchMode; Array.from(controls.querySelectorAll('button')).forEach(function (entry) { entry.classList.toggle('raised', entry === button); entry.classList.toggle('button-submit', entry === button); }); search(); });
        if (input.value) search();
    }
    function sectionPageIds(section, cursor, limit) {
        var ids = (section._hssmAllItemIds || prop(section, 'ItemIds', 'itemIds', [])).map(String).filter(Boolean);
        if (String(prop(section, 'ContentOrder', 'contentOrder', '')) === 'random') {
            var randomSourceKey = ids.join('|');
            if (!section._hssmRandomIds || section._hssmRandomSourceKey !== randomSourceKey) {
                section._hssmRandomSourceKey = randomSourceKey;
                section._hssmRandomIds = ids.slice();
                for (var randomIndex = section._hssmRandomIds.length - 1; randomIndex > 0; randomIndex--) {
                    var swapIndex = Math.floor(Math.random() * (randomIndex + 1));
                    var swap = section._hssmRandomIds[randomIndex];
                    section._hssmRandomIds[randomIndex] = section._hssmRandomIds[swapIndex];
                    section._hssmRandomIds[swapIndex] = swap;
                }
            }
            ids = section._hssmRandomIds;
        }
        if (isRankedTopSectionType(String(prop(section, 'Type', 'type', '')))) {
            ids = ids.slice(0, Math.max(5, Math.min(100, Number(prop(section, 'DisplayTopCount', 'displayTopCount', 10)) || 10)));
        }
        return ids.slice(cursor, cursor + limit);
    }

    function sectionItemCount(section) {
        var ids = prop(section, 'ItemIds', 'itemIds', []).map(String).filter(Boolean);
        return Math.max(ids.length, Number(prop(section, 'ItemCount', 'itemCount', ids.length)) || 0);
    }

    function requestSectionIds(section, start, limit, signal) {
        var id = String(prop(section, 'Id', 'id', ''));
        if (!id) return Promise.resolve([]);
        return getJson('HomeScreenSectionsManager/sections/' + encodeURIComponent(id) + '/item-ids', {
            startIndex:Math.max(0, Number(start) || 0),
            limit:Math.max(1, Math.min(10000, Number(limit) || SECTION_PAGE_SIZE))
        }, signal).then(function (result) {
            return prop(result, 'ItemIds', 'itemIds', []).map(String).filter(Boolean);
        });
    }

    function loadSectionPageIds(section, cursor, limit, signal) {
        var local = sectionPageIds(section, cursor, limit);
        var total = sectionItemCount(section);
        if (String(prop(section, 'ContentOrder', 'contentOrder', '')) === 'random'
            && total > (section._hssmAllItemIds || prop(section, 'ItemIds', 'itemIds', [])).length) {
            return requestSectionIds(section, 0, total, signal).then(function (ids) {
                section._hssmAllItemIds = ids;
                delete section._hssmRandomIds;
                delete section._hssmRandomSourceKey;
                return sectionPageIds(section, cursor, limit);
            });
        }
        if (local.length >= limit || cursor + local.length >= total) return Promise.resolve(local);
        return requestSectionIds(section, cursor, limit, signal);
    }

    function attachSectionPaging(state) {
        if (!state || !state.node || !state.node.isConnected) return;
        var scroller = state.node.querySelector(".hssm-client-scroller");
        if (!scroller || scroller.dataset.hssmPagingBound === "true") return;
        scroller.dataset.hssmPagingBound = "true";
        var onSectionScroll = function () {
            var current = typeof scroller.getScrollPosition === 'function'
                ? Number(scroller.getScrollPosition()) || 0
                : Number(scroller.dataset.hssmOwnedOffset || scroller.scrollLeft || 0);
            var items = scroller.querySelector('.hssm-client-items');
            var total = typeof scroller.getScrollSize === 'function'
                ? Number(scroller.getScrollSize()) || 0
                : items ? Math.max(items.scrollWidth || 0, items.getBoundingClientRect().width || 0) : scroller.scrollWidth;
            var viewport = Math.max(1, scroller.clientWidth || state.node.clientWidth || 1);
            var prefetchDistance = Math.max(320, Math.min(640, Math.round(viewport * 0.5)));
            if (current + viewport < total - prefetchDistance) return;
            if (state.dynamicLoader) loadDynamicPage(state);
            else loadSectionPage(state);
        };
        // Jellyfin 10.11.11 can use transform-based horizontal scrolling on
        // desktop. Its emby-scroller exposes the correct event/position API;
        // our owned browser scroller deliberately falls back to native scroll.
        if (typeof scroller.addScrollEventListener === 'function') {
            scroller.addScrollEventListener(onSectionScroll, { passive:true });
        } else {
            scroller.addEventListener("scroll", onSectionScroll, { passive:true });
        }
    }

    function loadDynamicPage(state) {
        if (!state || !state.dynamicLoader || state.loading || state.complete || !sectionStateIsCurrent(state)) return Promise.resolve();
        var maximum = maximumSectionItems(state.section);
        if (state.cursor >= maximum) { state.complete = true; return Promise.resolve(); }
        state.loading = true;
        var start = state.cursor;
        var pageSize = Math.min(SECTION_PAGE_SIZE, maximum - start);
        var wasSkipped = false;
        var pageRequest = queueVisibleSectionRequest(state, function (signal) { return state.dynamicLoader(start, pageSize, signal); });
        state.pagePromise = pageRequest;
        return pageRequest.then(function (items) {
            if (items === skippedSectionRequest) { wasSkipped = true; return; }
            if (!sectionStateIsCurrent(state) || !state.container.isConnected) return;
            items = uniqueItems(items || []);
            state.items = uniqueItems(state.items.concat(items));
            state.cursor = start + items.length;
            state.complete = state.cursor >= maximum || (Number.isFinite(state.dynamicTotal) ? state.cursor >= state.dynamicTotal : items.length < pageSize);
            saveSectionCache(state.section, state.items, state.cursor);
            paintSectionState(state, false);
        }).catch(function (error) {
            if (error && error.name === 'AbortError') { wasSkipped = true; return; }
            console.warn("[Home Screen Manager] A dynamic section page could not load.", error);
        }).finally(function () {
            state.loading = false;
            if (state.pagePromise === pageRequest) state.pagePromise = null;
            if (wasSkipped && managedSectionContainerIsActive(state.container)) window.setTimeout(function () { loadDynamicPage(state); }, 0);
        });
    }

    function sectionStateIsCurrent(state) {
        if (!state) return false;
        var id = String(prop(state.section, 'Id', 'id', ''));
        return !!id && sectionRuntime[id] === state && state.container && state.container._hssmRuntimeGeneration === state.generation;
    }

    function paintSectionState(state, loading) {
        if (!state || !sectionStateIsCurrent(state) || !state.container.isConnected) return;
        var oldNode = state.node;
        var oldScroller = oldNode && oldNode.querySelector('.hssm-client-scroller');
        var oldScrollLeft = oldScroller
            ? typeof oldScroller.getScrollPosition === 'function'
                ? Number(oldScroller.getScrollPosition()) || 0
                : Number(oldScroller.dataset.hssmOwnedOffset || oldScroller.scrollLeft || 0)
            : 0;
        var ordered = orderItems(uniqueItems(state.items), state.section).slice(0, maximumSectionItems(state.section));
        var nextNode = sectionNode(state.section, ordered, loading, !!state.container.closest('.hssm-owned-custom-page'));
        if (oldNode && oldNode.isConnected) oldNode.replaceWith(nextNode);
        else state.container.appendChild(nextNode);
        state.node = nextNode;
        upgradeSectionControls(nextNode);
        applyTitleMarquee(state.settings, nextNode);
        var nextScroller = nextNode.querySelector('.hssm-client-scroller');
        if (nextScroller && oldScrollLeft) {
            if (typeof nextScroller._hssmSetOwnedOffset === 'function') nextScroller._hssmSetOwnedOffset(oldScrollLeft);
            else if (typeof nextScroller.scrollToPosition === 'function') nextScroller.scrollToPosition(oldScrollLeft, true);
            else nextScroller.scrollLeft = oldScrollLeft;
        }
        attachSectionPaging(state);
        if (setting(state.settings, 'EnableMyList', false)) Array.from(nextNode.querySelectorAll('.card[data-id]')).forEach(addMyListButton);
        applyHybridOrder(state.container, state.settings, state.preferences);
    }

    function loadSectionPage(state) {
        if (!state || state.loading || state.complete || !sectionStateIsCurrent(state)) return state && state.pagePromise ? state.pagePromise : Promise.resolve();
        var maximum = maximumSectionItems(state.section);
        var total = sectionItemCount(state.section);
        var effectiveMaximum = Number.isFinite(maximum) ? Math.min(maximum, total) : total;
        if (state.cursor >= effectiveMaximum) {
            state.complete = true;
            if (!state.items.length) paintSectionState(state, false);
            return Promise.resolve();
        }
        var pageSize = Math.min(SECTION_PAGE_SIZE, effectiveMaximum - state.cursor);
        var pageIds = [];
        state.loading = true;
        var wasSkipped = false;
        var pageRequest = queueVisibleSectionRequest(state, function (signal) {
            return loadSectionPageIds(state.section, state.cursor, pageSize, signal).then(function (ids) {
                pageIds = ids;
                return ids.length ? queryIds(ids, sectionItemOptions(state.section), signal) : [];
            });
        });
        state.pagePromise = pageRequest;
        return pageRequest.then(function (items) {
            if (items === skippedSectionRequest) { wasSkipped = true; return; }
            if (!sectionStateIsCurrent(state) || !state.container.isConnected) return;
            if (['library-content','multiple-library-content'].indexOf(String(prop(state.section, 'Type', 'type', ''))) >= 0) items = withoutNavigationFolders(items);
            state.items = uniqueItems(state.items.concat(items));
            state.cursor += pageIds.length;
            state.complete = !pageIds.length || state.cursor >= effectiveMaximum;
            saveSectionCache(state.section, state.items, state.cursor);
            paintSectionState(state, false);
        }).catch(function (error) {
            if (error && error.name === 'AbortError') { wasSkipped = true; return; }
            if (sectionStateIsCurrent(state)) {
                lastError = String(error && (error.message || error.statusText) || error || 'Section loading failed');
                console.warn('[Home Screen Manager] A section page could not be loaded.', error);
                paintSectionState(state, false);
            }
        }).finally(function () {
            state.loading = false;
            if (state.pagePromise === pageRequest) state.pagePromise = null;
            if (wasSkipped && managedSectionContainerIsActive(state.container)) window.setTimeout(function () { loadSectionPage(state); }, 0);
        });
    }

    function loadDynamicSection(state, signal) {
        var type = String(prop(state.section, "Type", "type", ""));
        var request = null;
        state.dynamicLoader = null;
        state.dynamicTotal = null;
        var automaticRequest = type === 'recently-added-library' ? null : dynamicSectionItems(state.section, state.preferences, state.container, signal);
        if (automaticRequest) {
            request = automaticRequest.then(function (items) { state.dynamicTotal = items.length; return items; });
        } else if (type === 'recently-added-library') {
            var recentLibraryId = String((prop(state.section, 'SourceIds', 'sourceIds', []) || [])[0] || '');
            state.dynamicLoader = function (start, limit, requestSignal) { return queryItems(Object.assign({}, sectionItemOptions(state.section), { ParentId:resolvedLibraryId(recentLibraryId), Recursive:true, SortBy:'DateCreated', SortOrder:'Descending', StartIndex:start, Limit:limit, EnableTotalRecordCount:false }), requestSignal).then(withoutNavigationFolders); };
            request = recentLibraryId ? state.dynamicLoader(0, Math.min(SECTION_PAGE_SIZE, maximumSectionItems(state.section)), signal) : Promise.resolve([]);
        } else if (type === "my-list-content") {
            state.dynamicLoader = function (start, limit, requestSignal) {
                return loadLikedItemsPage(start, limit, state.section, requestSignal).then(function (page) {
                    state.dynamicTotal = page.total;
                    return page.items;
                });
            };
            request = state.dynamicLoader(0, SECTION_PAGE_SIZE, signal);
        } else if (type === "watch-again") {
            state.dynamicLoader = function (start, limit, requestSignal) { return loadWatchAgainItems(start, limit, state.section, requestSignal); };
            request = state.dynamicLoader(0, SECTION_PAGE_SIZE, signal);
        } else if (isRankedTopSectionType(type) && !prop(state.section, 'ItemIds', 'itemIds', []).length) {
            request = loadTopItemsFromSources(state.section, signal).then(function (items) {
                state.dynamicTotal = items.length;
                state.dynamicLoader = function (start, limit) { return Promise.resolve(items.slice(start, start + limit)); };
                return state.dynamicLoader(0, SECTION_PAGE_SIZE);
            });
        } else if (type === "other-users-activity") {
            var maximum = Math.max(1, Math.min(100, Number(prop(state.section, "ActivityMaxItems", "activityMaxItems", 20)) || 20));
            request = getJson("HomeScreenSectionsManager/other-users-items", {
                mediaType:prop(state.section, "ActivityMediaType", "activityMediaType", "movies"),
                limit:maximum
            }, signal).then(function (result) {
                var ids = prop(result, "ItemIds", "itemIds", []).map(String).filter(Boolean).slice(0, maximum);
                state.dynamicTotal = ids.length;
                state.dynamicLoader = function (start, limit, requestSignal) { return queryIds(ids.slice(start, start + limit), sectionItemOptions(state.section), requestSignal); };
                return state.dynamicLoader(0, SECTION_PAGE_SIZE, signal);
            });
        } else if (type === "rotating-sections" || type === "seasonal-sections") {
            var draft = activeSectionDraft(state.section);
            if (!draft) return;
            var sourceType = String(prop(draft, "SourceType", "sourceType", ""));
            var sourceId = String(prop(draft, "SourceId", "sourceId", ""));
            if (sourceType === "collection" || sourceType === "library") {
                var parentId = sourceType === "library" ? resolvedLibraryId(sourceId) : sourceId;
                state.dynamicLoader = function (start, limit, requestSignal) {
                    return queryItems(Object.assign({}, sectionItemOptions(state.section), { ParentId:parentId, Recursive:true, StartIndex:start, Limit:limit, EnableTotalRecordCount:false }), requestSignal).then(function (items) {
                        return sourceType === 'library' ? withoutNavigationFolders(items) : items;
                    });
                };
                request = state.dynamicLoader(0, SECTION_PAGE_SIZE, signal);
            }
            if (sourceType === "tag") {
                request = postJson("CollectionManager/individual-collection-drafts/preview", tagSource(sourceId, prop(state.section, "Name", "name", ""))).then(function (preview) {
                    var ids = prop(preview, "Items", "items", []).map(function (item) { return String(prop(item, "Id", "id", "")); }).filter(Boolean);
                    state.dynamicTotal = ids.length;
                    state.dynamicLoader = function (start, limit, requestSignal) { return queryIds(ids.slice(start, start + limit), sectionItemOptions(state.section), requestSignal); };
                    return state.dynamicLoader(0, SECTION_PAGE_SIZE, signal);
                });
            }
        }
        if (!request) return;
        return Promise.resolve(request).then(function (items) {
            if (!sectionStateIsCurrent(state) || !state.container.isConnected) return;
            state.items = uniqueItems(items || []).slice(0, maximumSectionItems(state.section));
            state.cursor = state.items.length;
            state.complete = Number.isFinite(state.dynamicTotal) ? state.cursor >= state.dynamicTotal : state.items.length < SECTION_PAGE_SIZE;
            saveSectionCache(state.section, state.items, state.cursor);
            paintSectionState(state, false);
        }).catch(function (error) {
            if (error && error.name === 'AbortError') return skippedSectionRequest;
            console.warn("[Home Screen Manager] A dynamic section could not refresh; its saved content remains visible.", error);
        });
    }

    function queueInitialDynamicSection(state) {
        if (!state || state.initialLoadComplete || !sectionStateIsCurrent(state)) return Promise.resolve();
        if (state.refreshPromise) return state.refreshPromise;
        var wasSkipped = false;
        state.refreshPromise = queueVisibleSectionRequest(state, function (signal) { return loadDynamicSection(state, signal); }).then(function (result) {
            wasSkipped = result === skippedSectionRequest;
            if (!wasSkipped) state.initialLoadComplete = true;
        }).finally(function () {
            state.refreshPromise = null;
            if (wasSkipped && managedSectionContainerIsActive(state.container)) window.setTimeout(function () { queueInitialDynamicSection(state); }, 0);
        });
        return state.refreshPromise;
    }

    function startInitialSectionLoad(state) {
        if (!state || !sectionStateIsCurrent(state) || !managedSectionContainerIsActive(state.container)) return Promise.resolve();
        state.waitingForViewport = false;
        if (sectionVisibilityObserver && state.node) sectionVisibilityObserver.unobserve(state.node);
        if (state.initialDynamic) return queueInitialDynamicSection(state);
        if (!state.loading && !state.complete && !state.items.length) return loadSectionPage(state);
        return state.pagePromise || Promise.resolve();
    }

    function queueSectionLoadWhenNear(state) {
        if (!state || !sectionStateIsCurrent(state)) return;
        if (state.initialDynamic && state.initialLoadComplete) return;
        if (!state.initialDynamic && (state.loading || state.complete || state.items.length)) return;
        if (state.waitingForViewport) return;
        if (typeof IntersectionObserver !== 'function') {
            startInitialSectionLoad(state);
            return;
        }
        var bounds = state.node && state.node.getBoundingClientRect();
        var viewport = Math.max(1, window.innerHeight || document.documentElement.clientHeight || 800);
        if (bounds && bounds.top <= viewport * 1.75 && bounds.bottom >= -viewport * 0.5) {
            startInitialSectionLoad(state);
            return;
        }
        if (!sectionVisibilityObserver) {
            sectionVisibilityObserver = new IntersectionObserver(function (entries) {
                entries.filter(function (entry) { return entry.isIntersecting; }).sort(function (left, right) {
                    return left.boundingClientRect.top - right.boundingClientRect.top;
                }).forEach(function (entry) {
                    sectionVisibilityObserver.unobserve(entry.target);
                    var queuedState = entry.target._hssmSectionState;
                    if (queuedState) startInitialSectionLoad(queuedState);
                });
            }, { root:null, rootMargin:'75% 0px 75% 0px', threshold:0.01 });
        }
        state.waitingForViewport = true;
        state.node._hssmSectionState = state;
        sectionVisibilityObserver.observe(state.node);
    }

    function resumeContainerSectionLoads(container) {
        if (!container || !managedSectionContainerIsActive(container)) return;
        Object.keys(sectionRuntime).forEach(function (id) {
            var state = sectionRuntime[id];
            if (!state || state.container !== container || !sectionStateIsCurrent(state)) return;
            queueSectionLoadWhenNear(state);
        });
    }

    function initializeSection(section, container, settings, preferences, generation) {
        var id = String(prop(section, 'Id', 'id', ''));
        var cached = sectionCache(section);
        var state = {
            section:section,
            container:container,
            settings:settings,
            preferences:preferences,
            generation:generation,
            items:cached ? cached.items : [],
            cursor:cached ? Math.max(0, Number(cached.cursor) || cached.items.length) : 0,
            complete:false,
            loading:false,
            dynamicLoader:null,
            dynamicTotal:null,
            node:null,
            initialDynamic:false,
            initialLoadComplete:false,
            refreshPromise:null,
            pagePromise:null,
            waitingForViewport:false
        };
        sectionRuntime[id] = state;
        paintSectionState(state, !cached);
        var type = String(prop(section, 'Type', 'type', ''));
        var recoversTop = isRankedTopSectionType(type) && !prop(section, 'ItemIds', 'itemIds', []).length;
        var isAutomatic = isContinueSectionType(type) || type.indexOf('recently-listened-') === 0 || type === 'recently-added-library';
        if (type === 'my-list-content' || type === 'watch-again' || recoversTop || isAutomatic) state.complete = false;
        else if (!cached || !cached.items.length) state.complete = false;
        else {
            var savedMaximum = maximumSectionItems(section);
            var savedTotal = sectionItemCount(section);
            state.complete = state.cursor >= (Number.isFinite(savedMaximum) ? Math.min(savedMaximum, savedTotal) : savedTotal);
        }
        if (type === 'my-list-content' || type === 'watch-again' || recoversTop || isAutomatic || type === 'other-users-activity' || type === 'rotating-sections' || type === 'seasonal-sections') {
            state.initialDynamic = true;
        }
        queueSectionLoadWhenNear(state);
        return state;
    }

    function clearPageContextTitle() {
        Array.from(document.querySelectorAll(".hssm-page-context-title")).forEach(function (node) { node.remove(); });
        Array.from(document.querySelectorAll(".pageTitle.hssm-page-context-source")).forEach(function (node) { node.classList.remove("hssm-page-context-source"); });
    }

    function queueLibraryPageContextTitle(scope, libraryId) {
        var key = String(window.location.hash || '') + ':' + String(libraryId || '');
        if (!scope || !libraryId || pageContextWorkKey === key) return;
        pageContextWorkKey = key;
        ApiClient.getItem(currentUserId(), libraryId).then(function (item) {
            if (pageContextWorkKey !== key || !scope.isConnected || currentTopParentId() !== libraryId) return;
            var name = String(prop(item, 'Name', 'name', '') || '').trim();
            if (name) applyPageContextTitle(scope, name);
        }).catch(function () {});
    }

    function placePageContextTitleAfterTopChrome(target, heading) {
        if (!target || !heading) return;
        var chromeNodes = Array.from(target.children).filter(function (node) {
            return node !== heading && node.classList && (
                node.classList.contains('hssm-top-row-message') ||
                node.classList.contains('hssm-top-row') ||
                node.classList.contains('hssm-top-row-message-spacer') ||
                node.classList.contains('hssm-top-row-row-spacer')
            );
        });
        var anchor = chromeNodes.length ? chromeNodes[chromeNodes.length - 1] : null;
        var destination = anchor ? anchor.nextSibling : target.firstChild;
        if (destination !== heading) target.insertBefore(heading, destination);
    }

    function applyPageContextTitle(scope, explicitTitle) {
        if (!scope) { clearPageContextTitle(); return; }
        var headerTabs = document.querySelector(".headerTabs.sectionTabs");
        var hasVisibleTabs = headerTabs && !headerTabs.classList.contains("hide") && headerTabs.querySelector(".emby-tab-button");
        var libraryId = explicitTitle ? '' : currentTopParentId();
        if (libraryId) hasVisibleTabs = true;
        if (explicitTitle) hasVisibleTabs = true;
        if (!explicitTitle && !hasVisibleTabs) { clearPageContextTitle(); return; }
        var source = document.querySelector(".skinHeader .pageTitle, .headerTop .pageTitle, .pageTitle");
        var title = String(explicitTitle || (source && source.textContent) || "").replace(/\s+/g, " ").trim();
        if (!title && libraryId) {
            var currentView = (liveViewsCache || []).find(function (view) { return String(prop(view, 'Id', 'id', '')) === libraryId; });
            title = String(prop(currentView, 'Name', 'name', '') || '').trim();
        }
        if (!title && libraryId) {
            queueLibraryPageContextTitle(scope, libraryId);
            return;
        }
        if (!title) { clearPageContextTitle(); return; }
        var target = scope;
        if (!explicitTitle && headerTabs) {
            var activeButton = headerTabs.querySelector(".emby-tab-button-active");
            var activeIndex = activeButton && activeButton.getAttribute("data-index");
            target = activeIndex !== null && activeIndex !== undefined ? scope.querySelector(".pageTabContent[data-index=\"" + CSS.escape(String(activeIndex)) + "\"]") || scope : scope;
        }
        Array.from(document.querySelectorAll(".hssm-page-context-title")).forEach(function (node) {
            if (node.parentNode !== target) node.remove();
        });
        var heading = Array.from(target.children).find(function (node) { return node.classList && node.classList.contains("hssm-page-context-title"); });
        if (!heading) {
            heading = document.createElement("h1");
            heading.className = "hssm-page-context-title";
        }
        placePageContextTitleAfterTopChrome(target, heading);
        heading.textContent = title;
        Array.from(document.querySelectorAll(".pageTitle.hssm-page-context-source")).forEach(function (node) {
            if (node !== source) node.classList.remove("hssm-page-context-source");
        });
        if (source) source.classList.add("hssm-page-context-source");
        if (libraryId) queueLibraryPageContextTitle(scope, libraryId);
    }

    function removeTopRow() {
        topRowLoadSequence += 1;
        topRowRenderKey = '';
        var row = document.querySelector('.hssm-top-row');
        if (row && row._hssmArtworkObserver) row._hssmArtworkObserver.disconnect();
        if (row && row._hssmGeometryResizeHandler) window.removeEventListener('resize', row._hssmGeometryResizeHandler);
        if (row && row._hssmHeaderScrollHandler) window.removeEventListener('scroll', row._hssmHeaderScrollHandler);
        if (row) row.remove();
        clearTopChromeSpacer('row');
        document.body.classList.remove('hssm-top-row-enabled');
        document.body.classList.remove('hssm-top-row-shape-wide', 'hssm-top-row-shape-square', 'hssm-top-row-shape-circle');
        document.body.style.removeProperty('--hssm-top-row-height');
        syncTopChromeHeaderOffset();
    }

    function removeTopRowMessage() {
        topRowMessageRenderKey = '';
        var message = document.querySelector('.hssm-top-row-message');
        if (message && message._hssmResizeHandler) window.removeEventListener('resize', message._hssmResizeHandler);
        if (message) message.remove();
        clearTopChromeSpacer('message');
        var fontStyle = document.getElementById('hssm-top-row-message-font');
        if (fontStyle) fontStyle.remove();
        syncTopChromeHeaderOffset();
    }

    function clearTopChromeSpacer(kind) {
        Array.from(document.querySelectorAll('.hssm-top-row-' + kind + '-spacer')).forEach(function (spacer) { spacer.remove(); });
    }

    function syncTopChromeFlowInset(flowHost) {
        if (!flowHost) return;
        var nodes = Array.from(flowHost.children).filter(function (node) {
            return node.classList && (
                node.classList.contains('hssm-top-row-message') ||
                node.classList.contains('hssm-top-row') ||
                node.classList.contains('hssm-top-row-message-spacer') ||
                node.classList.contains('hssm-top-row-row-spacer')
            );
        });
        nodes.forEach(function (node) { node.style.removeProperty('margin-top'); node.style.removeProperty('margin-bottom'); });
        var modern = modernAppBar();
        if (nodes.length && modern) {
            // Modern's native AppBar has a measured spacer before <main>.
            // Lift only the plugin chrome above it and retain the same space
            // after the chrome, preserving the original row -> header order.
            var headerHeight = modern.getBoundingClientRect().height;
            var pageInset = Math.max(0, parseFloat(getComputedStyle(flowHost).paddingTop) || 0);
            nodes[0].style.marginTop = (-(headerHeight + pageInset)).toFixed(2) + 'px';
            nodes[nodes.length - 1].style.marginBottom = headerHeight.toFixed(2) + 'px';
            return;
        }
        if (!nodes.length || flowHost.id === 'indexPage' || flowHost.classList.contains('itemDetailPage')) return;
        // Jellyfin's ordinary library/list pages already include a large top
        // padding for their native header. The plugin chrome is intentionally
        // above that header, so pull only its first flow placeholder/element
        // through the pre-existing inset and leave the page content untouched.
        var nativeInset = Math.max(0, parseFloat(getComputedStyle(flowHost).paddingTop) || 0);
        if (nativeInset > 0) nodes[0].style.setProperty('margin-top', (-nativeInset).toFixed(2) + 'px');
    }

    function placeTopChromeElement(element, flowHost, persistent, kind) {
        if (!element || !flowHost) return;
        element._hssmFlowHost = flowHost;
        clearTopChromeSpacer(kind);
        if (persistent) {
            // Ordinary pages need a flow placeholder for a fixed Top Row
            // element; otherwise their first heading can occupy the same
            // vertical slot and appear between the row and message. Jellyfin
            // detail pages already settle their own content beneath the
            // shifted header and intentionally keep their native layout.
            if (modernAppBar() || !flowHost.classList.contains('itemDetailPage')) {
                var spacer = document.createElement('div');
                spacer.className = 'hssm-top-row-' + kind + '-spacer';
                spacer.setAttribute('aria-hidden', 'true');
                spacer.style.height = Math.max(0, element.getBoundingClientRect().height) + 'px';
                if (kind === 'message') flowHost.insertBefore(spacer, flowHost.firstChild);
                else {
                    var messageSpacer = flowHost.querySelector(':scope > .hssm-top-row-message-spacer');
                    var flowMessage = flowHost.querySelector(':scope > .hssm-top-row-message');
                    var anchor = messageSpacer || flowMessage;
                    flowHost.insertBefore(spacer, anchor ? anchor.nextSibling : flowHost.firstChild);
                }
            }
            if (element.parentNode !== document.body) document.body.appendChild(element);
            syncTopChromeFlowInset(flowHost);
            return;
        }
        if (kind === 'message') flowHost.insertBefore(element, flowHost.firstChild);
        else {
            var message = flowHost.querySelector(':scope > .hssm-top-row-message');
            var messageGap = flowHost.querySelector(':scope > .hssm-top-row-message-spacer');
            var after = message || messageGap;
            flowHost.insertBefore(element, after ? after.nextSibling : flowHost.firstChild);
        }
        syncTopChromeFlowInset(flowHost);
    }

    function clearTopChromeContentOffsets(except) {
        Array.from(document.querySelectorAll('.hssm-top-chrome-content-offset')).forEach(function (page) {
            if (page === except) return;
            if (page._hssmOriginalPaddingTop) page.style.setProperty('padding-top', page._hssmOriginalPaddingTop.value, page._hssmOriginalPaddingTop.priority);
            else page.style.removeProperty('padding-top');
            page.classList.remove('hssm-top-chrome-content-offset');
            page.style.removeProperty('--hssm-persistent-top-chrome-height');
            delete page._hssmOriginalPaddingTop;
            delete page._hssmBasePaddingTop;
        });
    }

    function applyTopChromeContentOffset(offset) {
        var page = activePage();
        if (!page || page.id === 'indexPage' || isHomeRoute() || offset <= 0 || isPlaybackScreen() || isDashboardScreen()) {
            clearTopChromeContentOffsets(null);
            return;
        }
        if (page.querySelector(':scope > .hssm-top-row-message-spacer, :scope > .hssm-top-row-row-spacer')) {
            clearTopChromeContentOffsets(null);
            return;
        }
        // Jellyfin settles detail content beneath its own header. Applying a
        // second offset here makes the poster and metadata visibly jump.
        if (page.classList.contains('itemDetailPage')) {
            clearTopChromeContentOffsets(null);
            return;
        }
        clearTopChromeContentOffsets(page);
        if (!page.classList.contains('hssm-top-chrome-content-offset')) {
            page._hssmOriginalPaddingTop = {
                value:page.style.getPropertyValue('padding-top'),
                priority:page.style.getPropertyPriority('padding-top')
            };
            page._hssmBasePaddingTop = Math.max(0, parseFloat(getComputedStyle(page).paddingTop) || 0);
            page.classList.add('hssm-top-chrome-content-offset');
        }
        page.style.setProperty('--hssm-persistent-top-chrome-height', offset.toFixed(2) + 'px');
        page.style.setProperty('padding-top', 'calc(' + page._hssmBasePaddingTop.toFixed(2) + 'px + ' + offset.toFixed(2) + 'px)', 'important');
    }

    function syncTopChromeFlowHosts() {
        if (isPlaybackScreen() || isDashboardScreen()) return;
        var host = topChromeHost(true);
        if (!host) return;
        [
            { selector:'.hssm-top-row-message[data-hssm-always-show="true"]', kind:'message' },
            { selector:'.hssm-top-row[data-hssm-always-show="true"]', kind:'row' }
        ].forEach(function (entry) {
            var element = document.querySelector(entry.selector);
            var persistentClass = entry.kind === 'message' ? 'hssm-top-row-message-persistent' : 'hssm-top-row-persistent';
            if (element && element._hssmFlowHost !== host) placeTopChromeElement(element, host, element.classList.contains(persistentClass), entry.kind);
        });
    }

    function syncTopChromeHeaderOffset() {
        var header = visibleHeader();
        if (!header) return;
        syncTopChromeFlowHosts();
        var activeHost = topChromeHost(true);
        if (activeHost) syncTopChromeFlowInset(activeHost);
        var message = document.querySelector('.hssm-top-row-message');
        var row = document.querySelector('.hssm-top-row');
        var persistentOffset = 0;
        var persistentHeight = 0;
        var flowOffset = 0;
        if (message && message.isConnected) {
            var messageBox = message.getBoundingClientRect();
            if (message.classList.contains('hssm-top-row-message-persistent')) {
                message.style.top = persistentOffset.toFixed(2) + 'px';
                persistentOffset += messageBox.height;
                persistentHeight += messageBox.height;
            } else flowOffset = Math.max(flowOffset, Math.max(0, messageBox.bottom));
            var messageSpacer = document.querySelector('.hssm-top-row-message-spacer');
            if (messageSpacer) messageSpacer.style.height = messageBox.height.toFixed(2) + 'px';
        }
        if (row && row.isConnected) {
            var rowBox = row.getBoundingClientRect();
            if (row.classList.contains('hssm-top-row-persistent')) {
                var fixedTop = persistentOffset || flowOffset;
                row.style.top = fixedTop.toFixed(2) + 'px';
                persistentOffset = fixedTop + rowBox.height;
                persistentHeight += rowBox.height;
            } else flowOffset = Math.max(flowOffset, Math.max(0, rowBox.bottom));
            var rowSpacer = document.querySelector('.hssm-top-row-row-spacer');
            if (rowSpacer) rowSpacer.style.height = rowBox.height.toFixed(2) + 'px';
        }
        var offset = Math.max(persistentOffset, flowOffset);
        if (message || row) {
            header.classList.add('hssm-top-row-host');
            header.style.setProperty('--hssm-top-row-header-offset', offset.toFixed(2) + 'px');
        } else {
            header.classList.remove('hssm-top-row-host');
            header.style.removeProperty('--hssm-top-row-header-offset');
        }
        applyTopChromeContentOffset(persistentHeight);
    }

    function ensureTopChromeSync() {
        if (topChromeSyncBound) return;
        topChromeSyncBound = true;
        window.addEventListener('scroll', syncTopChromeHeaderOffset, { passive:true });
        window.addEventListener('resize', syncTopChromeHeaderOffset, { passive:true });
        topChromeMutationObserver = new MutationObserver(function () {
            if (topChromeSyncFrame) return;
            topChromeSyncFrame = window.requestAnimationFrame(function () {
                topChromeSyncFrame = 0;
                syncTopChromeHeaderOffset();
            });
        });
        // Route/view hooks already resync the chrome. Watching every class and
        // hidden-state mutation beneath the entire Jellyfin document made
        // large native library pages pay for a layout pass on nearly every
        // card inserted. Only direct body children matter to fixed chrome.
        topChromeMutationObserver.observe(document.body, { childList:true });
    }

    function topChromeHost(alwaysShow) {
        if (isHomeRoute()) return document.querySelector('#indexPage');
        if (!alwaysShow || isPlaybackScreen()) return null;
        var current = activePage();
        if (current) return current;
        var existing = document.querySelector('.hssm-top-row, .hssm-top-row-message');
        return existing && existing._hssmFlowHost && existing._hssmFlowHost.isConnected ? existing._hssmFlowHost : null;
    }

    function topChromeVisible(enabled, alwaysShow, pageIds) {
        if (!enabled || isPlaybackScreen() || isDashboardScreen()) return false;
        if (alwaysShow) return true;
        return isHomeRoute() && (pageIds || ['home']).map(String).indexOf(activeTopRowPageId()) >= 0;
    }

    function hexShadowFilter(color) {
        var match = /^#([0-9a-f]{6})$/i.exec(String(color || ''));
        if (!match) return 'none';
        var value = parseInt(match[1], 16);
        var rgb = ((value >> 16) & 255) + ',' + ((value >> 8) & 255) + ',' + (value & 255);
        return 'drop-shadow(0 1px 1.5px rgba(' + rgb + ',.38)) drop-shadow(0 0 2.5px rgba(' + rgb + ',.20))';
    }

    function colorPaint(mode, first, second) {
        if (mode === 'vertical-gradient') return 'linear-gradient(to bottom,' + first + ',' + second + ')';
        if (mode === 'horizontal-gradient') return 'linear-gradient(to right,' + first + ',' + second + ')';
        if (mode === 'center-gradient') return 'radial-gradient(circle at center,' + first + ' 0%,' + second + ' 100%)';
        return first;
    }

    function renderTopRowMessage(settings) {
        ensureTopChromeSync();
        var enabled = setting(settings, 'EnableTopRowMessage', false) === true;
        var alwaysShow = setting(settings, 'TopRowMessageAlwaysShow', false) === true;
        var pageIds = setting(settings, 'TopRowMessagePageIds', ['home']) || ['home'];
        var text = String(setting(settings, 'TopRowMessageText', '') || '').trim();
        var visible = topChromeVisible(enabled && !!text, alwaysShow, pageIds);
        var host = topChromeHost(alwaysShow);
        if (!visible) { removeTopRowMessage(); return; }
        var existing = document.querySelector('.hssm-top-row-message');
        if (!host && alwaysShow && existing) {
            syncTopChromeHeaderOffset();
            return;
        }
        if (!host) { removeTopRowMessage(); return; }
        var persistent = setting(settings, 'TopRowMessagePersistent', false) === true;
        var colorMode = String(setting(settings, 'TopRowMessageBarColorMode', 'solid'));
        var barColorOne = String(setting(settings, 'TopRowMessageBarColorOne', '#000000'));
        var barColorTwo = String(setting(settings, 'TopRowMessageBarColorTwo', '#333333'));
        var fontColor = String(setting(settings, 'TopRowMessageFontColor', '#ffffff'));
        var shadow = String(setting(settings, 'TopRowMessageFontShadowColor', '') || '');
        var speed = String(setting(settings, 'TopRowMessageMarqueeSpeed', 'normal'));
        var fontData = String(setting(settings, 'TopRowMessageFontDataUrl', '') || '');
        var signature = JSON.stringify([persistent, alwaysShow, text, colorMode, barColorOne, barColorTwo, fontColor, shadow, speed, fontData]);
        if (existing && topRowMessageRenderKey === signature) {
            existing.dataset.hssmAlwaysShow = alwaysShow ? 'true' : 'false';
            placeTopChromeElement(existing, host, persistent, 'message');
            syncTopChromeHeaderOffset();
            return;
        }
        var message = existing || document.createElement('aside');
        topRowMessageRenderKey = signature;
        message.className = 'hssm-top-row-message' + (persistent ? ' hssm-top-row-message-persistent' : '');
        message.dataset.hssmAlwaysShow = alwaysShow ? 'true' : 'false';
        message.style.background = colorPaint(colorMode, barColorOne, barColorTwo);
        message.style.color = fontColor;
        message.style.textShadow = /^#[0-9a-f]{6}$/i.test(shadow) ? '0 1px 3px ' + shadow : 'none';
        message.style.setProperty('--hssm-message-marquee-duration', ({ 'extra-slow':'34s', slow:'26s', normal:'18s', fast:'12s', faster:'8s' })[speed] || '18s');
        var fontStyle = document.getElementById('hssm-top-row-message-font');
        if (fontData) {
            if (!fontStyle) { fontStyle = document.createElement('style'); fontStyle.id = 'hssm-top-row-message-font'; document.head.appendChild(fontStyle); }
            fontStyle.textContent = '@font-face{font-family:"HSSMTopRowMessage";src:url("' + fontData.replace(/"/g, '') + '")}';
            message.style.fontFamily = 'HSSMTopRowMessage, inherit';
        } else {
            if (fontStyle) fontStyle.remove();
            message.style.fontFamily = '';
        }
        message.innerHTML = '<div class="hssm-top-row-message-viewport"><span class="hssm-top-row-message-text">' + escapeHtml(text) + '</span></div>';
        placeTopChromeElement(message, host, persistent, 'message');
        var updateMarquee = function () {
            if (!message.isConnected) return;
            var viewport = message.querySelector('.hssm-top-row-message-viewport');
            var content = message.querySelector('.hssm-top-row-message-text');
            message.classList.toggle('hssm-top-row-message-marquee', !!viewport && !!content);
            syncTopChromeHeaderOffset();
        };
        window.requestAnimationFrame(updateMarquee);
        if (!message._hssmResizeHandler) {
            message._hssmResizeHandler = updateMarquee;
            window.addEventListener('resize', message._hssmResizeHandler, { passive:true });
        }
    }

    function activeTopRowPageId() {
        var container = activeManagedSectionContainer();
        return pageIdForContainer(container) || 'home';
    }

    function normalizedTopRowItemId(value) {
        return String(value || '').replace(/-/g, '').toLowerCase();
    }

    function topRowDefinitions(settings) {
        var rows = setting(settings, 'TopRows', []) || [];
        if (rows.length) return rows;
        return [{
            Id:'main-top-row', Name:'Main Top Row', IsMain:true,
            EnableTopRow:setting(settings, 'EnableTopRow', false) === true,
            Persistent:setting(settings, 'TopRowPersistent', false) === true,
            LogoShadowColor:String(setting(settings, 'TopRowLogoShadowColor', '#ffffff') || ''),
            Section:setting(settings, 'TopRowSection', null)
        }];
    }

    function topRowTargetMatches(left, right) {
        return normalizedTopRowItemId(resolvedLibraryId(left)) === normalizedTopRowItemId(resolvedLibraryId(right));
    }

    function routeLibraryId(settings) {
        var routeKey = String(window.location.hash || '');
        if (topRowLibraryRouteKey === routeKey) return topRowLibraryId;
        var topParent = routeKey.match(/[?&]topParentId=([^&]+)/i);
        if (topParent) {
            topRowLibraryRouteKey = routeKey;
            topRowLibraryId = decodeURIComponent(topParent[1]);
            return topRowLibraryId;
        }
        var itemId = currentItemId();
        if (!itemId) {
            topRowLibraryRouteKey = routeKey;
            topRowLibraryId = '';
            return '';
        }
        if (!window.ApiClient || typeof ApiClient.getAncestorItems !== 'function') return '';
        if (topRowLibraryRequestKey !== routeKey) {
            topRowLibraryRequestKey = routeKey;
            ApiClient.getAncestorItems(itemId).then(function (ancestors) {
                if (String(window.location.hash || '') !== routeKey) return;
                topRowLibraryRouteKey = routeKey;
                topRowLibraryId = breadcrumbTopParent(ancestors || []);
                topRowLibraryRequestKey = '';
                renderTopRow(settings);
            }).catch(function () {
                if (String(window.location.hash || '') === routeKey) {
                    topRowLibraryRouteKey = routeKey;
                    topRowLibraryId = '';
                }
                topRowLibraryRequestKey = '';
            });
        }
        return '';
    }

    function effectiveTopRow(settings) {
        var rows = topRowDefinitions(settings);
        var main = rows.find(function (row) { return prop(row, 'IsMain', 'isMain', false) === true || String(prop(row, 'Id', 'id', '')) === 'main-top-row'; }) || rows[0] || null;
        var libraryId = routeLibraryId(settings);
        var pageId = activeTopRowPageId();
        var override = rows.find(function (row) {
            if (row === main || prop(row, 'OverrideMainTopRow', 'overrideMainTopRow', false) !== true || prop(row, 'EnableTopRow', 'enableTopRow', false) !== true) return false;
            var type = String(prop(row, 'TargetType', 'targetType', 'page'));
            var target = String(prop(row, 'TargetId', 'targetId', ''));
            if (type === 'library') return !!libraryId && topRowTargetMatches(target, libraryId);
            return !libraryId && isHomeRoute() && type === 'page' && target === pageId;
        });
        return override || main;
    }

    function topRowCard(item, section, logoCollectionIds) {
        var id = String(prop(item, 'Id', 'id', ''));
        var name = String(prop(item, 'Name', 'name', ''));
        var type = String(prop(item, 'Type', 'type', ''));
        var serverId = typeof ApiClient.serverId === 'function' ? ApiClient.serverId() : '';
        var href = '#/details?id=' + encodeURIComponent(id) + (serverId ? '&serverId=' + encodeURIComponent(serverId) : '');
        if (type === 'Genre') {
            var targetLibraryId = String(prop(section, '_hssmTargetLibraryId', '_hssmTargetLibraryId', ''));
            href = '#/list?genreIds=' + encodeURIComponent(id) + (targetLibraryId ? '&topParentId=' + encodeURIComponent(targetLibraryId) : '') + (serverId ? '&serverId=' + encodeURIComponent(serverId) : '');
        }
        var logosOnly = prop(section, 'DisplayLogosOnly', 'displayLogosOnly', false) === true;
        if (logosOnly && !logoCollectionIds.has(normalizedTopRowItemId(id))) return '';
        var logoOptions = { v:CLIENT_VERSION };
        if (typeof ApiClient.accessToken === 'function' && ApiClient.accessToken()) logoOptions.ApiKey = ApiClient.accessToken();
        var logoUrl = logosOnly ? ApiClient.getUrl('HomeScreenSectionsManager/top-row-logo/' + encodeURIComponent(id), logoOptions) : '';
        var imageUrl = logosOnly ? '' : cardImage(item, section);
        var imageSource = imageUrl ? ' data-hssm-top-row-image="' + escapeHtml(imageUrl) + '"' : '';
        var shape = logosOnly ? cardShape({ ArtShape:'wide' }) : cardShape(section);
        if (logosOnly) {
            return '<a is="emby-linkbutton" href="' + escapeHtml(href) + '" data-action="link" class="itemAction hssm-top-row-card hssm-top-row-logo-card" data-id="' + escapeHtml(id) + '" aria-label="' + escapeHtml(name) + '"><img class="hssm-top-row-logo-image" data-hssm-top-row-image="' + escapeHtml(logoUrl) + '" alt="" decoding="async" fetchpriority="low" /></a>';
        }
        var art = '<a is="emby-linkbutton" href="' + escapeHtml(href) + '" data-action="link" class="cardImageContainer coveredImage cardContent itemAction hssm-top-row-art" aria-label="' + escapeHtml(name) + '"' + imageSource + '><span class="hssm-top-row-hover"></span></a>';
        return '<div class="card ' + shape.card + ' card-hoverable hssm-client-card hssm-top-row-card" data-id="' + escapeHtml(id) + '"><div class="cardBox"><div class="cardScalable"><div class="cardPadder ' + shape.padder + '"></div>' + art + '</div></div></div>';
    }

    function bindTopRowArtwork(row) {
        var track = row && row.querySelector('.hssm-top-row-track');
        if (!track || track.dataset.hssmArtworkBound === 'true') return;
        track.dataset.hssmArtworkBound = 'true';
        var queued = new Set();
        var waiting = [];
        var active = 0;
        function next() {
            while (active < 2 && waiting.length) {
                let target = waiting.shift();
                if (!target.isConnected || target.dataset.hssmTopRowImageLoaded === 'true') continue;
                let source = String(target.dataset.hssmTopRowImage || '');
                if (!source) continue;
                active += 1;
                target.dataset.hssmTopRowImageLoaded = 'true';
                if (target.tagName === 'IMG') {
                    var done = function () { active -= 1; next(); };
                    target.addEventListener('load', done, { once:true });
                    target.addEventListener('error', done, { once:true });
                    target.src = source;
                } else {
                    var loader = new Image();
                    loader.onload = function () {
                        if (target.isConnected) target.style.backgroundImage = 'url("' + source.replace(/"/g, '%22') + '")';
                        active -= 1;
                        next();
                    };
                    loader.onerror = function () { active -= 1; next(); };
                    loader.src = source;
                }
            }
        }
        function enqueue(target) {
            if (!target || queued.has(target)) return;
            queued.add(target);
            waiting.push(target);
            next();
        }
        var targets = Array.from(track.querySelectorAll('[data-hssm-top-row-image]'));
        if (targets.length) enqueue(targets[0]);
        if ('IntersectionObserver' in window) {
            row._hssmArtworkObserver = new IntersectionObserver(function (entries) {
                entries.forEach(function (entry) {
                    if (entry.isIntersecting) {
                        enqueue(entry.target);
                        row._hssmArtworkObserver.unobserve(entry.target);
                    }
                });
            }, { root:track, rootMargin:'0px 320px 0px 320px' });
            targets.slice(1).forEach(function (target) { row._hssmArtworkObserver.observe(target); });
        } else {
            targets.slice(1).forEach(enqueue);
        }
    }

    function syncTopRowCardGeometry(row, section) {
        if (!row || !row.isConnected) return;
        var shapeName = prop(section, 'DisplayLogosOnly', 'displayLogosOnly', false) === true ? 'wide' : cardShape(section).name;
        var selector = '.hssm-client-section.hssm-size-extra-small.hssm-shape-' + shapeName + ' .hssm-client-card';
        var source = Array.from(document.querySelectorAll(selector)).find(function (card) {
            return !card.closest('.hssm-top-row') && card.getBoundingClientRect().width > 0;
        });
        var probe = null;
        if (!source) {
            probe = document.createElement('div');
            probe.className = 'hssm-client-section hssm-size-extra-small hssm-shape-' + shapeName;
            probe.style.cssText = 'position:absolute;left:-10000px;top:0;visibility:hidden;pointer-events:none;';
            probe.innerHTML = '<div class="card card-hoverable hssm-client-card"><div class="cardBox"><div class="cardScalable"><div class="cardPadder ' + cardShape({ ArtShape:shapeName }).padder + '"></div><span class="cardImageContainer cardContent"></span></div></div></div>';
            document.body.appendChild(probe);
            source = probe.querySelector('.hssm-client-card');
        }
        var sourceBox = source.getBoundingClientRect();
        var sourceScalable = source.querySelector('.cardScalable');
        var scalableBox = sourceScalable ? sourceScalable.getBoundingClientRect() : sourceBox;
        var sourceArt = source.querySelector('.cardImageContainer');
        var radius = sourceArt ? getComputedStyle(sourceArt).borderRadius : '';
        var scale = 0.72;
        if (sourceBox.width > 0) row.style.setProperty('--hssm-top-row-card-width', (sourceBox.width * scale).toFixed(2) + 'px');
        if (scalableBox.height > 0) row.style.setProperty('--hssm-top-row-card-height', (scalableBox.height * scale).toFixed(2) + 'px');
        if (radius) {
            var radiusValue = parseFloat(radius);
            row.style.setProperty('--hssm-top-row-card-radius', Number.isFinite(radiusValue) && radius.indexOf('px') >= 0 ? (radiusValue * scale).toFixed(2) + 'px' : radius);
        }
        if (scalableBox.height > 0) document.body.style.setProperty('--hssm-top-row-height', Math.ceil((scalableBox.height * scale) + 10) + 'px');
        if (probe) probe.remove();
        syncTopRowHeaderOffset(row);
    }

    function syncTopRowHeaderOffset(row) {
        if (!row || !row.isConnected) return;
        syncTopChromeHeaderOffset();
    }

    function bindTopRowScroller(row) {
        var track = row && row.querySelector('.hssm-top-row-track');
        if (!track || track.dataset.hssmTopRowScrollBound === 'true') return;
        track.dataset.hssmTopRowScrollBound = 'true';
        track.addEventListener('wheel', function (event) {
            var horizontalGesture = Math.abs(event.deltaX) >= Math.abs(event.deltaY) && event.deltaX !== 0;
            var shiftedWheel = event.shiftKey && event.deltaY !== 0;
            if (!horizontalGesture && !shiftedWheel) return;
            var amount = horizontalGesture ? event.deltaX : event.deltaY;
            if (!amount || track.scrollWidth <= track.clientWidth + 1) return;
            var before = track.scrollLeft;
            track.scrollLeft += amount;
            if (Math.abs(track.scrollLeft - before) > 0.5) event.preventDefault();
        }, { passive:false });
        var drag = null;
        track.addEventListener('pointerdown', function (event) {
            if (event.pointerType !== 'mouse' || event.button !== 0) return;
            drag = { id:event.pointerId, x:event.clientX, start:track.scrollLeft, moved:false };
        });
        track.addEventListener('pointermove', function (event) {
            if (!drag || drag.id !== event.pointerId) return;
            var distance = event.clientX - drag.x;
            if (Math.abs(distance) > 4) drag.moved = true;
            if (!drag.moved) return;
            track.scrollLeft = drag.start - distance;
            event.preventDefault();
        });
        function endDrag(event) {
            if (!drag || drag.id !== event.pointerId) return;
            if (drag.moved) row.dataset.hssmSuppressTopRowClick = 'true';
            drag = null;
        }
        track.addEventListener('pointerup', endDrag);
        track.addEventListener('pointercancel', endDrag);
        row.addEventListener('click', function (event) {
            if (row.dataset.hssmSuppressTopRowClick !== 'true') return;
            delete row.dataset.hssmSuppressTopRowClick;
            event.preventDefault();
            event.stopPropagation();
        }, true);
    }

    function renderTopRow(settings) {
        ensureTopChromeSync();
        var definition = effectiveTopRow(settings);
        var enabled = definition && prop(definition, 'EnableTopRow', 'enableTopRow', false) === true;
        var alwaysShow = true;
        var section = definition ? prop(definition, 'Section', 'section', null) : null;
        if (section) section._hssmTargetLibraryId = String(prop(definition, 'TargetType', 'targetType', '')) === 'library' ? String(prop(definition, 'TargetId', 'targetId', '')) : '';
        var pageId = activeTopRowPageId();
        var itemIds = (prop(section, 'ItemIds', 'itemIds', []) || []).map(String).filter(Boolean);
        var sourceIds = itemIds.concat((prop(section, 'SourceIds', 'sourceIds', []) || []).map(String).filter(function (id) { return id && itemIds.indexOf(id) < 0; }));
        var logoCollectionIds = new Set((setting(settings, 'TopRowLogoCollectionIds', []) || []).map(normalizedTopRowItemId));
        var visible = enabled && !isPlaybackScreen() && !isDashboardScreen() && section && sourceIds.length;
        var header = visibleHeader();
        var topRowHost = topChromeHost(alwaysShow);
        if (!visible || !header) {
            removeTopRow();
            return;
        }
        var logosOnly = prop(section, 'DisplayLogosOnly', 'displayLogosOnly', false) === true;
        var persistent = prop(definition, 'Persistent', 'persistent', false) === true;
        var logoShadow = String(prop(definition, 'LogoShadowColor', 'logoShadowColor', '#ffffff') || '');
        var definitionId = String(prop(definition, 'Id', 'id', 'main-top-row'));
        // The definition id already identifies the effective Main/override
        // row. Do not include the active custom-page id: doing so discarded
        // and rebuilt an unchanged Main Top Row on every page switch.
        var signature = JSON.stringify([definitionId, persistent, sourceIds, prop(section, 'ContentOrder', 'contentOrder', 'manual'), prop(section, 'ArtType', 'artType', 'automatic'), prop(section, 'ArtShape', 'artShape', 'wide'), logosOnly, logoShadow, Array.from(logoCollectionIds)]);
        var existing = document.querySelector('.hssm-top-row');
        if (!topRowHost && alwaysShow && existing && topRowRenderKey === signature) {
            syncTopChromeHeaderOffset();
            return;
        }
        if (!topRowHost) {
            removeTopRow();
            return;
        }
        header.classList.add('hssm-top-row-host');
        document.body.classList.add('hssm-top-row-enabled');
        var rowShape = logosOnly ? 'wide' : cardShape(section).name;
        document.body.classList.remove('hssm-top-row-shape-wide', 'hssm-top-row-shape-square', 'hssm-top-row-shape-circle');
        document.body.classList.add('hssm-top-row-shape-' + rowShape);
        if (existing && topRowRenderKey === signature) {
            existing.dataset.hssmAlwaysShow = alwaysShow ? 'true' : 'false';
            placeTopChromeElement(existing, topRowHost, persistent, 'row');
            syncTopChromeHeaderOffset();
            return;
        }
        if (existing) existing.remove();
        topRowRenderKey = signature;
        var loadSequence = ++topRowLoadSequence;
        var row = document.createElement('nav');
        row.className = 'hssm-top-row hssm-size-extra-small hssm-shape-' + rowShape + ' hssm-art-' + String(prop(section, 'ArtType', 'artType', 'automatic')) + (logosOnly ? ' hssm-top-row-logos-only' : '') + (persistent ? ' hssm-top-row-persistent' : '');
        row.dataset.hssmAlwaysShow = alwaysShow ? 'true' : 'false';
        row.style.setProperty('--hssm-top-row-logo-shadow', hexShadowFilter(logoShadow));
        row.dataset.hssmTopRowId = definitionId;
        row.setAttribute('aria-label', String(prop(definition, 'Name', 'name', 'Top Row')));
        row.innerHTML = '<div class="hssm-top-row-track" aria-busy="true"></div>';
        placeTopChromeElement(row, topRowHost, persistent, 'row');
        function paintTopRow(items) {
            if (loadSequence !== topRowLoadSequence || !row.isConnected || topRowRenderKey !== signature) return;
            var ordered = orderItems(items, section);
            var track = row.querySelector('.hssm-top-row-track');
            var cards = ordered.map(function (item) { return topRowCard(item, section, logoCollectionIds); }).filter(Boolean);
            track.innerHTML = cards.join('');
            track.setAttribute('aria-busy', 'false');
            if (!cards.length) {
                removeTopRow();
                return;
            }
            bindTopRowScroller(row);
            Array.from(track.querySelectorAll('.hssm-top-row-logo-image')).forEach(function (image) {
                image.addEventListener('error', function () {
                    var card = image.closest('.hssm-top-row-card');
                    if (card) card.remove();
                }, { once:true });
            });
            bindTopRowArtwork(row);
            if (window.CustomElements && typeof window.CustomElements.upgradeSubtree === 'function') window.CustomElements.upgradeSubtree(row);
            window.requestAnimationFrame(function () { syncTopRowCardGeometry(row, section); });
            row._hssmGeometryResizeHandler = function () { syncTopRowCardGeometry(row, section); };
            row._hssmHeaderScrollHandler = function () { syncTopRowHeaderOffset(row); };
            window.addEventListener('resize', row._hssmGeometryResizeHandler, { passive:true });
            window.addEventListener('scroll', row._hssmHeaderScrollHandler, { passive:true });
        }
        var cachedTopRow = cacheRead('top-row-items', 60 * 60 * 1000);
        var cacheMatches = cachedTopRow && JSON.stringify(cachedTopRow.ids || []) === JSON.stringify(sourceIds);
        if (cacheMatches) paintTopRow(cachedTopRow.items || []);
        else queryIds(sourceIds, topRowItemOptions(section)).then(function (items) {
            cacheWrite('top-row-items', { ids:sourceIds, items:items });
            paintTopRow(items);
        }).catch(function () {
            if (loadSequence === topRowLoadSequence) removeTopRow();
        });
    }

    function applyRouteFeatures(settings, scope, home, preferences) {
        document.body.classList.add('hssm-client-enabled');
        applyLogo(settings);
        renderTopRowMessage(settings);
        renderTopRow(settings);
        applyTitleMarquee(settings, scope);
        applyMyListHeartColor(settings);
        applyMyList(settings, scope);
        if (home) {
            clearPageContextTitle();
            closeBreadcrumbPopover();
            var staleBreadcrumbs = document.querySelector(".hssm-breadcrumbs-wrapper");
            if (staleBreadcrumbs) staleBreadcrumbs.remove();
            breadcrumbsWorkKey = "";
            document.body.classList.remove("hssm-infinite-scroll-active");
            infiniteLibraryKey = "";
            applyRemoveButtons(settings, scope, preferences);
            return;
        }
        if (activeMyListContainer()) {
            clearPageContextTitle();
            return;
        }
        applyPageContextTitle(scope, "");
        applySeriesInfo(settings);
        applyCollections(settings);
        applyBookDetailAuthorLabel(scope);
        applyBreadcrumbs(settings);
        applyInfiniteScroll(settings);
        applyEnhancedSearch(settings);
    }
    function signature(settings, pageId) {
        return JSON.stringify({
            pageId: pageId || 'home',
            sections: sectionsForPage(settings, pageId || 'home'),
            order: pageLayoutOrder(settings, pageId || 'home')
        });
    }

    function renderHomeRows(settings, preferences, generation, container) {
        container = container || activeHomeContainer();
        if (!container || generation !== runtimeGeneration) return false;
        var pageId = pageIdForContainer(container) || 'home';
        var sections = sectionsForPage(settings, pageId);
        var scopedSettings = settingsForPage(settings, pageId);
        Object.keys(sectionRuntime).forEach(function (id) {
            if (sectionRuntime[id] && sectionRuntime[id].container === container) {
                if (sectionRuntime[id]._hssmRequestController) sectionRuntime[id]._hssmRequestController.abort();
                delete sectionRuntime[id];
            }
        });
        Array.from(container.querySelectorAll(":scope > [data-hssm-section-id]")).forEach(function (node) { node.remove(); });
        container._hssmRuntimeGeneration = generation;
        sections.forEach(function (section) {
            var id = String(prop(section, 'Id', 'id', ''));
            var existing = id ? container.querySelector(':scope > [data-hssm-section-id="' + CSS.escape(id) + '"]') : null;
            if (existing) existing.remove();
            initializeSection(section, container, scopedSettings, pageId === 'home' ? preferences : {}, generation);
        });
        lastContainer = container;
        container.dataset.hssmClientVersion = CLIENT_VERSION;
        lastSignature = signature(settings, pageId);
        container.dataset.hssmSectionSignature = lastSignature;
        lastError = '';
        renderedSectionCount = sections.length;
        applyHybridOrder(container, scopedSettings, pageId === 'home' ? preferences : {});
        var customPanel = container.closest('.hssm-owned-custom-page');
        applyRouteFeatures(settings, container.closest('.libraryPage, .page') || container, pageId === 'home' || !!customPanel, pageId === 'home' ? preferences : {});
        if (customPanel) clearPageContextTitle();
        return true;
    }

    function homeContainerNeedsMount(container, sections, settings) {
        if (!container || (pageIdForContainer(container) === 'home' && !container.querySelector(':scope > .section0'))) return false;
        var pageId = pageIdForContainer(container) || 'home';
        if (signature(settings, pageId) !== String(container.dataset.hssmSectionSignature || '')) return true;
        if (container.dataset.hssmClientVersion !== CLIENT_VERSION) return true;
        return sections.some(function (section) {
            var id = String(prop(section, 'Id', 'id', ''));
            return id && !container.querySelector(':scope > [data-hssm-section-id="' + CSS.escape(id) + '"]');
        });
    }

    function renderActiveManagedPage(settings) {
        var container = activeManagedSectionContainer();
        if (!container || container === activeHomeContainer()) return false;
        var pageId = pageIdForContainer(container);
        var sections = sectionsForPage(settings, pageId);
        if (homeContainerNeedsMount(container, sections, settings)) renderHomeRows(settings, {}, ++runtimeGeneration, container);
        else {
            applyHybridOrder(container, settingsForPage(settings, pageId), {});
            applyRouteFeatures(settings, container.closest('.libraryPage, .page') || container, !!container.closest('.hssm-owned-custom-page'), {});
        }
        var customPanel = container.closest('.hssm-owned-custom-page');
        if (customPanel) clearPageContextTitle();
        resumeContainerSectionLoads(container);
        renderExplicitMediaBars(settings, container, sections);
        return true;
    }

    function bindHomeSettingsChange(container) {
        if (!container || homeSettingsListenerContainer === container) return;
        if (homeSettingsListenerContainer) homeSettingsListenerContainer.removeEventListener('settingschange', handleHomeSettingsChange);
        homeSettingsListenerContainer = container;
        container.addEventListener('settingschange', handleHomeSettingsChange);
    }

    function handleHomeSettingsChange() {
        cacheRemove('native-home-preferences');
        queueRouteRefresh(true);
    }

    function installViewShowHook() {
        if (!window.Emby || !Emby.Page || typeof Emby.Page.onViewShow !== "function") return false;
        if (Emby.Page.onViewShow === viewShowHook) return true;
        var original = Emby.Page.onViewShow;
        viewShowHook = function () {
            var result = original.apply(this, arguments);
            queueRouteRefresh(false);
            return result;
        };
        viewShowHook.hssmOriginal = original;
        Emby.Page.onViewShow = viewShowHook;
        return true;
    }

    function bindHomeTabs() {
        var slider = document.querySelector("#indexPage .emby-tabs-slider, .emby-tabs-slider");
        var tabs = slider ? slider.closest("[is=\"emby-tabs\"]") : document.querySelector(".headerTabs[is=\"emby-tabs\"]");
        if (!tabs || tabs === homeTabsListener) return;
        if (homeTabsListener) homeTabsListener.removeEventListener("tabchange", handleHomeTabChange);
        homeTabsListener = tabs;
        homeTabsListener.addEventListener("tabchange", handleHomeTabChange);
    }

    function handleNativeMultiSelectOutsideClick(event) {
        var commands = document.querySelector('.selectionCommandsPanel');
        var page = visibleIndexPage();
        if (!commands || !page || !isHomeRoute() || isDashboardScreen() || isPlaybackScreen()) return;
        var target = event.target && event.target.closest ? event.target : null;
        if (!target || target.closest('.card, .selectionCommandsPanel, .actionSheet, .dialog, .popup, .toast, [role="dialog"], [role="menu"]')) return;
        var close = commands.querySelector('.btnCloseSelectionPanel');
        if (close && !close.disabled) close.click();
    }

    function handleHomeTabChange() {
        window.setTimeout(function () {
            lastFeatureScope = null;
            lastFeatureRoute = "";
            queueRouteRefresh(false);
        }, 0);
    }

    function currentFeatureScope() {
        var home = activeHomeContainer();
        if (home) return home;
        var custom = activeCustomPagePanel();
        if (custom) return custom;
        var myList = activeMyListContainer();
        if (myList) return myListPageMarker() || myList;
        var favorites = activeFavoritesPanel();
        if (favorites) return favorites;
        var page = activePage();
        return page ? page.querySelector(".pageTabContent.is-active") || page : null;
    }

    function routeRefresh(force) {
        installViewShowHook();
        syncModernHomeTabs();
        if (isHomeRoute() || isDashboardScreen() || isPlaybackScreen()) clearModernInfinitePages();
        bindHomeTabs();
        var featureScope = currentFeatureScope();
        var featureRoute = String(window.location.hash || "#/home");
        abortInactiveSectionRequests();
        if (!force && window.ApiClient && currentUserId() && featureScope && featureScope === lastFeatureScope && featureRoute === lastFeatureRoute) {
            var immediateSettings = settingsCache || cacheRead("client-settings", 24 * 60 * 60 * 1000);
            if (immediateSettings) {
                ensureOwnedPages(immediateSettings);
                var immediateHome = activeHomeContainer();
                if (immediateHome) {
                    var immediatePreferences = cacheRead("native-home-preferences", 24 * 60 * 60 * 1000) || latestNativePreferences || {};
                    applyHybridOrder(immediateHome, immediateSettings, immediatePreferences);
                    applyRouteFeatures(immediateSettings, immediateHome.closest(".libraryPage, .page") || immediateHome, true, immediatePreferences);
                    sendMediaBarPayload(mediaBarFrameForContainer(immediateHome));
                } else {
                    applyRouteFeatures(immediateSettings, featureScope, false, {});
                }
            }
            return;
        }
        lastFeatureScope = featureScope;
        lastFeatureRoute = featureRoute;
        window.clearTimeout(homeRetryTimer);
        homeRetryTimer = null;
        var generation = ++routeGeneration;
        disconnectViewObserver();
        if (!window.ApiClient || !currentUserId()) {
            if (!isDashboardScreen() && !isPlaybackScreen() && clientReadyAttempts < 100) {
                window.clearTimeout(clientReadyTimer);
                clientReadyAttempts += 1;
                clientReadyTimer = window.setTimeout(function () { routeRefresh(false); }, 100);
            }
            applyLogo(isPlaybackScreen() ? {} : (settingsCache || cacheRead('client-settings', 24 * 60 * 60 * 1000) || {}));
            var retainedSettings = settingsCache || cacheRead('client-settings', 24 * 60 * 60 * 1000) || {};
            if (setting(retainedSettings, 'TopRowAlwaysShow', false) !== true) removeTopRow();
            if (setting(retainedSettings, 'TopRowMessageAlwaysShow', false) !== true) removeTopRowMessage();
            return;
        }
        clientReadyAttempts = 0;
        window.clearTimeout(clientReadyTimer);
        clientReadyTimer = null;
        if (isDashboardScreen() || isPlaybackScreen()) {
            applyLogo(isPlaybackScreen() ? {} : (settingsCache || cacheRead('client-settings', 24 * 60 * 60 * 1000) || {}));
            removeTopRow();
            removeTopRowMessage();
            return;
        }
        liveUserViews(false);
        getClientSettings(!!force).then(function (settings) {
            if (generation !== routeGeneration || isDashboardScreen() || isPlaybackScreen()) return;
            syncModernHomeTabs();
            applyLogo(settings);
            ensureOwnedPages(settings);
            renderTopRowMessage(settings);
            renderTopRow(settings);
            if (normalizeInitialHomeSelection()) return;
            bindHomeTabs();
            var attempts = 0;
            function enterView() {
                if (generation !== routeGeneration || isDashboardScreen() || isPlaybackScreen()) return;
                syncModernHomeTabs();
                var customPage = activeCustomPagePanel();
                if (customPage) {
                    renderActiveManagedPage(settings);
                    return;
                }
                var myListContainer = activeMyListContainer();
                if (myListContainer) {
                    applyRouteFeatures(settings, myListPageMarker(), false, {});
                    renderActiveManagedPage(settings);
                    return;
                }
                var favorites = activeFavoritesPanel();
                if (favorites) {
                    applyRouteFeatures(settings, favorites, false, {});
                    renderActiveManagedPage(settings);
                    return;
                }
                var homeContainer = activeHomeContainer();
                if (homeContainer && !homeContainer.querySelector(":scope > .section0")) {
                    if (attempts++ < 100) homeRetryTimer = window.setTimeout(enterView, 100);
                    return;
                }
                if (homeContainer) {
                    var cachedPreferences = cacheRead('native-home-preferences', 24 * 60 * 60 * 1000) || {};
                    var sections = sectionsForPage(settings, 'home');
                    bindHomeSettingsChange(homeContainer);
                    if (homeContainerNeedsMount(homeContainer, sections, settings)) renderHomeRows(settings, cachedPreferences, ++runtimeGeneration, homeContainer);
                    else {
                        applyHybridOrder(homeContainer, settings, cachedPreferences);
                        applyRouteFeatures(settings, homeContainer.closest('.libraryPage, .page') || homeContainer, true, cachedPreferences);
                        resumeContainerSectionLoads(homeContainer);
                    }
                    renderMediaBar(settings, cachedPreferences, homeContainer, sections);
                    renderExplicitMediaBars(settings, homeContainer, sections, cachedPreferences);
                    nativePreferences().then(function (preferences) {
                        if (generation !== routeGeneration || homeContainer !== activeHomeContainer()) return;
                        preferences = preferences || cachedPreferences;
                        latestNativePreferences = preferences;
                        applyHybridOrder(homeContainer, settings, preferences);
                        applyRemoveButtons(settings, homeContainer.closest('.libraryPage, .page') || homeContainer, preferences);
                        renderMediaBar(settings, preferences, homeContainer, sections);
                        renderExplicitMediaBars(settings, homeContainer, sections, preferences);
                    });
                    return;
                }
                if (isHomeRoute() && attempts++ < 100) {
                    homeRetryTimer = window.setTimeout(enterView, 100);
                    return;
                }
                var scope = activePage();
                if (!scope && attempts++ < 100) {
                    homeRetryTimer = window.setTimeout(enterView, 100);
                    return;
                }
                if (scope) applyRouteFeatures(settings, scope, false, {});
            }
            enterView();
        }).catch(function (error) {
            if (generation === routeGeneration) console.warn('[Home Screen Manager] Could not initialize the active Jellyfin view.', error);
        });
    }

    function queueRouteRefresh(force) {
        window.clearTimeout(routeEventTimer);
        routeEventTimer = window.setTimeout(function () { routeRefresh(!!force); }, force ? 0 : 60);
    }

    function playNativeItem(item) {
        if (!item || !prop(item, 'Id', 'id', '') || !currentUserId()) throw new Error('A signed-in Jellyfin item is required for playback.');
        // The Modern client does not export its playback-manager module.
        // Use its registered item-action control, just like the existing card
        // Play buttons, without session commands or clicking another page.
        var host = document.createElement('div', 'emby-itemscontainer');
        host.setAttribute('is', 'emby-itemscontainer');
        host.className = 'itemsContainer hssm-native-playback';
        host.hidden = true;
        host.innerHTML = card(item, { ArtSize:'medium', ArtType:'automatic', ArtShape:'poster', ShowText:false });
        document.body.appendChild(host);
        if (window.CustomElements && typeof window.CustomElements.upgradeSubtree === 'function') window.CustomElements.upgradeSubtree(host);
        var play = host.querySelector('[data-action="resume"]');
        if (!play) { host.remove(); throw new Error('Jellyfin playback control is unavailable.'); }
        return new Promise(function (resolve) {
            // The v0 custom-element shim attaches its native click handler
            // after connection; match Jellyfin's own next-turn upgrade delay.
            window.setTimeout(function () {
                play.click();
                window.setTimeout(function () { host.remove(); }, 1000);
                resolve(true);
            }, 0);
        });
    }

    window.addEventListener('hashchange', function () { syncModernHomeTabs(); queueRouteRefresh(false); });
    document.addEventListener('click', handleNativeMultiSelectOutsideClick, true);
    document.addEventListener('click', function (event) {
        var myListTitle = event.target.closest('.hssm-section-title-link[data-hssm-open-my-list="true"]');
        if (myListTitle) {
            event.preventDefault();
            var marker = myListPageMarker();
            var panel = marker && marker.closest('.pageTabContent[data-index]');
            showOwnedHomePanel(panel ? Number(panel.dataset.index) : ownedMyListTabIndex);
            return;
        }
        var title = event.target.closest('.hssm-section-title-link[data-hssm-open-section]');
        if (!title) return;
        event.preventDefault();
        var state = sectionRuntime[String(title.dataset.hssmOpenSection || '')];
        if (state) openSectionListingPage(state.section, state);
    });
    document.addEventListener('viewshow', function () { queueRouteRefresh(false); }, true);
    document.addEventListener('visibilitychange', function () { syncOwnedMediaBarVisibility(); });
    window.addEventListener('home-screen-manager-refresh', function () { routeRefresh(true); });
    window.addEventListener('home-screen-manager-settings-changed', function () {
        settingsCache = null;
        settingsCacheAt = 0;
        cacheRemove('client-settings');
        cacheRemove('media-bar');
        clearSectionCaches();
        if (!isDashboardScreen() && !isPlaybackScreen()) routeRefresh(true);
    });
    window.addEventListener('scroll', tryInfiniteScroll, { passive: true });
    window.HomeScreenManagerClient = {
        version: CLIENT_VERSION,
        playItem: playNativeItem,
        refresh: function () { routeRefresh(!settingsCache && !cacheRead('client-settings', 24 * 60 * 60 * 1000)); },
        invalidate: function () {
            settingsCache = null;
            settingsCacheAt = 0;
            cacheRemove('client-settings');
            cacheRemove('media-bar');
            clearSectionCaches();
        },
        status: function () {
            return {
                containerFound: !!activeHomeContainer(),
                renderedSectionCount: renderedSectionCount,
                lastError: lastError
            };
        }
    };
    routeRefresh(false);
}());
