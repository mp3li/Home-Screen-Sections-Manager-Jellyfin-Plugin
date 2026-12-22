"""Browser checks against a real disposable server; no API or DOM mocks."""
import json
from urllib.parse import urlencode
from playwright.sync_api import sync_playwright


def browser_checks(root, base, state, check, phase, layout):
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        context = browser.new_context(viewport={"width": 1440, "height": 1100}, device_scale_factor=2)
        page = context.new_page()
        errors = []
        responses = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("response", lambda response: responses.append((response.url.split("?")[0], response.status)))
        authorization = 'MediaBrowser Client="Combined isolated test", Device="Disposable browser", DeviceId="hssm-combined", Version="0.1.0.70", Token="' + state["token"] + '"'
        me = context.request.get(base + "/Users/Me", headers={"Authorization": authorization}).json()
        context.add_init_script("""(() => {
            const fixture = FIXTURE;
            localStorage.setItem('layout', fixture.layout);
            localStorage.setItem(fixture.userId + '-libraryPageSize', '2');
            localStorage.setItem('jellyfin_credentials', JSON.stringify({Servers:[{
                Id:fixture.state.server_id, Name:'Disposable combined test', ManualAddress:fixture.base,
                LocalAddress:fixture.base, AccessToken:fixture.state.token, UserId:fixture.userId,
                LastConnectionMode:2, DateLastAccessed:Date.now()
            }]}));
        })();""".replace("FIXTURE", json.dumps({"base": base, "state": state, "userId": me["Id"], "layout": layout})))
        try:
            for name, element in [("Collection Manager", "collectionManagerPage"), ("Media Tagging Manager", "mediaTaggingManagerPage"), ("Home Screen Manager", "homeScreenSectionsManagerPage")]:
                page.goto(base + "/web/#/configurationpage?" + urlencode({"name": name}), wait_until="domcontentloaded")
                page.locator("#" + element).wait_for(state="visible", timeout=60000)
                check(True, "real Web dashboard opens: " + name + " (" + phase + ")")
            page.wait_for_function("typeof window.HSSMEnsureJavaScriptInjectorLoader === 'function'")
            page.evaluate("() => window.HSSMEnsureJavaScriptInjectorLoader()")
            response = context.request.get(base + "/Plugins/" + state["injector_id"] + "/Configuration", headers={"Authorization": authorization})
            scripts = response.json()["CustomJavaScripts"]
            check(any(all(script.get(key) == value for key, value in state["sentinel"].items()) for script in scripts) and len([s for s in scripts if s["Name"] == "Home-Screen-Manager-Loader"]) == 1, "dashboard configures one real loader and preserves unrelated Injector script")
            for tab in ["main-settings", "customization-settings", "marquee-message", "top-row-settings", "create-sections", "create-pages"]:
                page.locator('#homeScreenSectionsManagerPage [data-tab="' + tab + '"]').click()
                page.locator('#homeScreenSectionsManagerPage [data-panel="' + tab + '"]').first.wait_for(state="visible")
            check(True, "all existing Home dashboard tabs work")
            page.locator('#homeScreenSectionsManagerPage [data-tab="create-sections"]').click()
            page.locator('#hssmSectionList [data-section-id="manager-combined-collection"]').click()
            page.locator('#hssmEditSectionButton').click()
            page.locator('[data-hssm-collection="' + state['collection_id'] + '"]').wait_for(state='attached', timeout=30000)
            check(page.locator('[data-hssm-collection="' + state['collection_id'] + '"]').is_checked(), 'saved collection picker opens against actual companion catalogs')
            page.locator('#homeScreenSectionsManagerPage [data-tab="customization-settings"]').click()
            page.locator('#hssmAbyssFontFamily').fill('monospace')
            with page.expect_response(lambda response: '/System/Configuration/Branding' in response.url and response.request.method == 'POST') as saved_css:
                page.locator('#hssmSaveCustomizationButton').click()
            check(saved_css.value.status in (200, 204), 'existing customization save writes Branding through the real dashboard')
            branding_url = base + '/Branding/Configuration'
            branding_settings = context.request.get(branding_url, headers={'Authorization': authorization}).json()
            css = branding_settings['CustomCss']
            check(all(selector in css for selector in ['MuiTab-root.Mui-selected', 'MuiLinearProgress-bar', 'MuiDrawer-paper .MuiListItemIcon-root', '--abyss-accent-channel']) and 'combined-test-unrelated-css' in css, 'customization covers Modern controls and preserves unrelated CSS')
            # Keep the test's theme dependency local and pinned after verifying
            # the unmodified production generator's output.
            branding_settings['CustomCss'] = css.replace('https://cdn.jsdelivr.net/gh/AumGupta/abyss-jellyfin@main/abyss.css', base + '/web/abyss/abyss.css')
            context.request.post(base + '/System/Configuration/Branding', headers={'Authorization': authorization}, data=branding_settings)
            page.screenshot(path=str(root / ("dashboard-" + phase + ".png")), full_page=True)

            # Full navigation reload: the real Injector and File Transformation
            # must load the plugin. Do not inject its script from the test.
            page.goto(base + "/web/?hssm-isolated=" + phase + "#/home.html", wait_until="domcontentloaded")
            page.wait_for_function("window.HomeScreenManagerClient?.version === '0.1.0.70'", timeout=60000)
            check(page.locator('header.MuiAppBar-root .MuiToolbar-root').evaluate("node => getComputedStyle(node).fontFamily.includes('monospace')"), 'existing custom-font setting applies to Modern toolbar')
            check(page.evaluate("window.__combinedUnrelatedScript === true"), "actual Injector automatically loads Home and the unrelated script")
            page.locator('#homeTab [data-hssm-section-id="manager-combined-collection"] .card').first.wait_for(state="visible", timeout=30000)
            page.locator('#homeTab [data-hssm-section-id="manager-combined-tags"]').evaluate("node => node.scrollIntoView({block:'center'})")
            page.locator('#homeTab [data-hssm-section-id="manager-combined-tags"] .card').first.wait_for(state="visible", timeout=30000)
            for section in ["manager-combined-collection", "manager-combined-tags"]:
                cards = page.locator('#homeTab [data-hssm-section-id="' + section + '"] .card')
                ids = cards.evaluate_all("nodes => nodes.map(node => node.dataset.id).sort()")
                check(ids == sorted([state["movies"]["Combined A"], state["movies"]["Combined B"]]), "Home renders exact companion media: " + section)
            check(any("/CollectionManager/individual-collection-drafts/preview" in url and status == 200 for url, status in responses), "browser resolves rotating metadata row through actual Collection Manager preview")
            page.evaluate("window.scrollTo(0,0)")
            logo = page.locator('.hssm-top-row-logo-image').first
            logo.wait_for(state="visible", timeout=30000)
            page.wait_for_function("() => {const img=document.querySelector('.hssm-top-row-logo-image'); return img?.complete && img.naturalWidth > 0;}")
            check(True, "Tagging logo selected by Collection Manager renders in Home Top Row")
            frame = page.frame_locator('#homeTab > .hssm-owned-media-bar')
            frame.locator('#title').wait_for(state="visible", timeout=30000)
            page.wait_for_function("() => document.querySelector('#homeTab > .hssm-owned-media-bar')?.contentDocument?.querySelector('#title')?.textContent?.includes('Combined')")
            check(True, "real Abyss media bar receives companion collection items")
            page.wait_for_function("() => {const row=document.querySelector('.hssm-top-row'),header=document.querySelector('header.MuiAppBar-root'); return row && header && Math.abs(row.getBoundingClientRect().top) < 2 && header.getBoundingClientRect().top >= row.getBoundingClientRect().bottom - 1;}")
            check(True, 'original Top Row then header ordering is preserved on Modern')
            page.screenshot(path=str(root / ("home-" + phase + ".png")))
            (root / ("home-dom-" + phase + ".json")).write_text(json.dumps(page.evaluate("""() => {
                const summary = node => {const r=node.getBoundingClientRect(),s=getComputedStyle(node);return {tag:node.tagName,id:node.id,cls:node.className,rect:{x:r.x,y:r.y,width:r.width,height:r.height},display:s.display,visibility:s.visibility,opacity:s.opacity,overflow:s.overflow,transform:s.transform,position:s.position};};
                let tab=document.querySelector('.hssm-custom-page-tab'),ancestors=[];
                for(let node=tab;node;node=node.parentElement) ancestors.push(summary(node));
                return {ancestors,sections:[...document.querySelectorAll('[data-hssm-section-id]')].map(summary),bodyClass:document.body.className};
            }"""), indent=2))

            page.locator('.hssm-custom-page-tab[data-hssm-page-id="manager-combined-page"]').click()
            page.locator('.hssm-owned-custom-page.is-active [data-hssm-section-id="manager-combined-page"] .card').first.wait_for(state="visible", timeout=30000)
            check(True, "custom page navigation renders saved collection content")
            page.screenshot(path=str(root / ("custom-page-" + phase + ".png")), full_page=True)
            header_logo = page.locator('header.MuiAppBar-root .hssm-header-logo-link')
            header_logo.click()
            page.locator('#homeTab.is-active').wait_for(state='visible')
            check(header_logo.is_visible(), 'uploaded logo is visible in Modern toolbar and returns Home')

            item_id = state['movies']['Combined A']
            card = page.locator('#homeTab [data-hssm-section-id="manager-combined-collection"] .card[data-id="' + item_id + '"]')
            card.scroll_into_view_if_needed()
            card.hover()
            heart = card.locator('.hssm-my-list-button')
            heart.wait_for(state='visible')
            if heart.get_attribute('data-liked') != 'true':
                heart.click()
                page.wait_for_function("id => document.querySelector('#homeTab .card[data-id=\"' + id + '\"] .hssm-my-list-button')?.getAttribute('data-liked') === 'true'", arg=item_id)
            page.locator('.hssm-my-list-tab').click()
            page.locator('.hssm-owned-my-list-page.is-active .card[data-id="' + item_id + '"]').wait_for(state='visible', timeout=30000)
            check(True, 'native Likes and My List work through the Modern tab bar')

            page.evaluate("hash => location.hash = hash", '#/details?id=' + item_id)
            page.locator('.hssm-detail-collections').wait_for(state='visible', timeout=30000)
            page.locator('header.MuiAppBar-root .hssm-breadcrumbs-wrapper').wait_for(state='visible', timeout=30000)
            check(True, 'detail-page collection links and breadcrumbs work in the Modern toolbar')

            page.evaluate("hash => location.hash = hash", '#/search')
            page.locator('.hssm-search-controls').wait_for(state='visible', timeout=30000)
            page.locator('#searchTextInput').fill('Combined A')
            page.locator('.hssm-search-results .card[data-id="' + item_id + '"]').wait_for(state='visible', timeout=30000)
            check(True, 'enhanced Jellyfin-only search returns actual library media')

            page.evaluate("hash => location.hash = hash", '#/movies?topParentId=' + state['library_id'])
            page.locator('main .itemsContainer.vertical-wrap .card').first.wait_for(state='visible', timeout=30000)
            page.wait_for_function("document.querySelectorAll('main .itemsContainer.vertical-wrap .card').length >= 2")
            page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)')
            page.wait_for_function("document.querySelectorAll('.hssm-infinite-previous-pages .card').length === 2", timeout=30000)
            ids = page.locator('.hssm-infinite-previous-pages').evaluate('node => [...node.parentElement.querySelectorAll(":scope > .itemsContainer .card[data-id]")].map(card => card.dataset.id)')
            check(len(ids) == len(set(ids)) == 3, 'Modern infinite scrolling appends all pages without duplicate media')
            check(page.locator('.hssm-infinite-previous-pages .card .hssm-my-list-button').count() == 2, 'appended library cards retain My List controls')
            older_card = page.locator('.hssm-infinite-previous-pages .card').first
            older_card.hover()
            older_heart = older_card.locator('.hssm-my-list-button')
            expected = 'false' if older_heart.get_attribute('data-liked') == 'true' else 'true'
            older_heart.click()
            page.wait_for_function('args => document.querySelector(".hssm-infinite-previous-pages .card .hssm-my-list-button")?.dataset.liked === args', arg=expected)
            check(True, 'My List buttons on appended pages keep working event handlers')
            page.screenshot(path=str(root / ('library-' + phase + '.png')))
            older_id = older_card.get_attribute('data-id')
            for icon, field, label in [('m12 21.35', 'IsFavorite', 'Favorite'), ('M9 16.17', 'Played', 'Played')]:
                before = context.request.get(base + '/Users/' + me['Id'] + '/Items/' + older_id, headers={'Authorization': authorization}).json()['UserData'].get(field, False)
                older_card.hover()
                older_card.locator('button[data-action="none"]').filter(has=page.locator('svg path[d^="' + icon + '"]')).click()
                page.wait_for_function('async args => (await ApiClient.getItem(ApiClient.getCurrentUserId(), args.id)).UserData[args.field] === args.expected', arg={'id': older_id, 'field': field, 'expected': not before})
                check(True, 'appended cards retain native ' + label + ' actions')
            page.get_by_role('button', name='Filter', exact=True).click()
            status_header = page.locator('#filtersStatus-header')
            if status_header.get_attribute('aria-expanded') != 'true':
                status_header.click()
            # Native handler prevents the checkbox's browser default, then
            # commits React state; wait for that commit after the real click.
            page.locator('input[value="IsResumable"]').click()
            page.locator('input[value="IsResumable"]:checked').wait_for(state='attached')
            expected_items = context.request.get(base + '/Items?' + urlencode({'ParentId': state['library_id'], 'Recursive': 'true', 'IncludeItemTypes': 'Movie', 'Filters': 'IsResumable', 'UserId': me['Id']}), headers={'Authorization': authorization}).json()['Items']
            expected_ids = sorted(item['Id'] for item in expected_items)
            page.wait_for_function('ids => JSON.stringify([...document.querySelectorAll("#moviesPage .itemsContainer .card[data-id]")].map(card=>card.dataset.id).sort()) === JSON.stringify(ids)', arg=expected_ids)
            check(True, 'native filtering clears previously appended pages without stale cards')
            page.locator('input[value="IsResumable"]').click()
            page.locator('input[value="IsResumable"]:not(:checked)').wait_for(state='attached')
            page.keyboard.press('Escape')
            page.wait_for_function('document.querySelectorAll("#moviesPage .itemsContainer .card[data-id]").length >= 2')
            page.evaluate('window.scrollTo(0, document.documentElement.scrollHeight)')
            page.wait_for_function("document.querySelectorAll('.hssm-infinite-previous-pages .card').length === 2", timeout=30000)
            older_id = older_card.get_attribute('data-id')
            older_card.locator('a[href*="/details"]').first.click(position={'x': 8, 'y': 8})
            page.wait_for_function('id => location.hash.includes("/details") && location.hash.includes(id)', arg=older_id)
            check(True, 'appended library cards retain native detail navigation')

            # Leave and re-enter Home to exercise native cached tab ownership.
            header_logo.click()
            page.locator('.hssm-custom-page-tab[data-hssm-page-id="manager-combined-page"]').click()
            page.locator('.hssm-owned-custom-page.is-active .card').first.wait_for(state='visible')
            check(True, 'Modern navigation survives detail/search/library round trips')
            header_logo.click()
            page.set_viewport_size({'width': 390, 'height': 844})
            page.locator('.hssm-custom-page-tab[data-hssm-page-id="manager-combined-page"]').click()
            page.locator('.hssm-owned-custom-page.is-active .card').first.wait_for(state='visible')
            page.screenshot(path=str(root / ('mobile-custom-page-' + phase + '.png')))
            header_logo.click()
            page.locator('#homeTab > .hssm-owned-media-bar').wait_for(state='visible')
            check(True, 'custom pages and logo navigation remain usable at 390px')
            page.set_viewport_size({'width': 1440, 'height': 1100})
            top_url = base + '/HomeScreenSectionsManager/top-row-settings'
            original_top = context.request.get(top_url, headers={'Authorization': authorization}).json()
            pinned = json.loads(json.dumps(original_top))
            pinned['TopRows'][0]['Persistent'] = True
            pinned.update(EnableTopRowMessage=True, TopRowMessageAlwaysShow=True, TopRowMessagePersistent=True, TopRowMessageText='Original marquee controls')
            context.request.post(top_url, headers={'Authorization': authorization}, data=pinned)
            page.evaluate('() => { HomeScreenManagerClient.invalidate(); HomeScreenManagerClient.refresh(); }')
            page.locator('.hssm-top-row-message-persistent').wait_for(state='visible')
            page.locator('.hssm-top-row-persistent').wait_for(state='visible')
            page.evaluate('window.scrollTo(0, 350)')
            page.wait_for_function("() => {const m=document.querySelector('.hssm-top-row-message'),r=document.querySelector('.hssm-top-row'),h=document.querySelector('header.MuiAppBar-root');return Math.abs(m.getBoundingClientRect().top)<2 && r.getBoundingClientRect().top >= m.getBoundingClientRect().bottom-1 && h.getBoundingClientRect().top >= r.getBoundingClientRect().bottom-1;}")
            check(True, 'persistent marquee and Top Row retain original ordering while scrolling')
            context.request.post(top_url, headers={'Authorization': authorization}, data=original_top)
            page.evaluate('() => { HomeScreenManagerClient.invalidate(); HomeScreenManagerClient.refresh(); window.scrollTo(0,0); }')
            page.locator('.hssm-top-row-message-persistent').wait_for(state='detached')
            page.frame_locator('#homeTab > .hssm-owned-media-bar').locator('.btn-play').click()
            page.wait_for_function("[...document.querySelectorAll('video')].some(video => !video.paused && video.currentTime > 0)", timeout=30000)
            check(True, 'media-bar Play starts the actual Jellyfin video player')
            page.screenshot(path=str(root / ('playback-' + phase + '.png')))
            branding = context.request.get(base + "/Branding/Configuration", headers={"Authorization": authorization}).json()
            check("combined-test-unrelated-css" in branding["CustomCss"], "unrelated Branding CSS remains intact")
            failures = [(url, status) for url, status in responses if status >= 400 and any(part in url for part in ["/HomeScreenSectionsManager/", "/CollectionManager/", "/MediaTaggingManager/"])]
            check(not failures, "no failed three-plugin browser API responses")
            check(not errors, "no uncaught browser JavaScript errors")
        except Exception:
            page.screenshot(path=str(root / ("browser-failure-" + phase + ".png")), full_page=True)
            dom = page.evaluate("""() => ({bodyClass:document.body.className,hash:location.hash,pages:[...document.querySelectorAll('.page,.libraryPage,main > .skinBody')].map(node=>({id:node.id,cls:node.className,height:node.getBoundingClientRect().height,visible:node.getClientRects().length})),buttons:[...document.querySelectorAll('header.MuiAppBar-root .MuiButtonGroup-root button')].map(node=>({title:node.title,disabled:node.disabled,svg:node.querySelector('path')?.getAttribute('d')})),containers:[...document.querySelectorAll('.itemsContainer.vertical-wrap')].map(node=>({cls:node.className,cards:node.querySelectorAll('.card').length,children:[...node.children].map(child=>child.className)}))})""")
            (root / ("browser-errors-" + phase + ".json")).write_text(json.dumps({"errors": errors, "responses": responses, "dom": dom}, indent=2))
            raise
        finally:
            context.close()
            browser.close()
