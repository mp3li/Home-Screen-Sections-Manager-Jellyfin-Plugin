# Jellyfin 12.4 compatibility audit

Checked 2026-12-22. Catalog version: **0.1.0.70**.
Target: **Jellyfin Server and Web 12.4, Modern interface, .NET 10**.

## Scope and preservation

The update retains the plugin GUID, settings filename, existing configuration
classes, server controllers, source-selection rules, saved media IDs, section
and page ordering, section/card renderers, dashboard controls and media-bar
markup/styles. No feature or setting was removed. No configuration migration or
automatic switch to Legacy is introduced.

The framework changes from net9.0 to net10.0 and the Controller/Model references
from 10.11.11 to 12.4.0. Runtime assets remain excluded: Jellyfin supplies them.
Assembly and browser versions both change to 0.1.0.70.

Modern requires actual Web integration changes, beyond a version bump:

| Existing capability | Jellyfin 12.4 adaptation |
| --- | --- |
| Home, Favorites, My List and custom-page tabs | Move the existing initialized native tab node into the visible Modern AppBar, preserving listeners; return it to its owner when leaving Home. |
| Uploaded logo and breadcrumbs | Use the visible Modern toolbar and keep the original plugin controls. |
| Marquee Message and Top Rows | Account for Modern's measured AppBar spacer, preserving message → Top Row → header → content ordering, including persistent controls. |
| Detail collections | Locate the new detail content host; retain the original plugin row and hide the duplicate native row only while the enhancement is enabled. |
| Library infinite scrolling | Advance the native pager, retain earlier cards in a separate plugin-owned container, and follow React's replacement of the current page. Preserve native actions and recreate My List handlers on copied cards. |
| Media-bar Play | Delegate to Jellyfin's registered native item-action control because Modern does not export the former global playback manager. |
| Customization | Extend existing color and optional font overrides to Modern controls; preserve unrelated Branding CSS. |
| Page detection | Ignore hidden cached views when selecting the active page. |

Existing native preferences fallback, 16-item plugin paging, image-density
selection, lazy loading and saved-source semantics remain in place. Existing
Abyss license notices are retained.

## Companion compatibility

Read the finished companion sources and copied their existing Release DLLs into
this plugin's disposable test server. Neither companion project was edited or
built. Tested together:

- Home Screen Manager **0.1.0.70**
- Collection Manager **0.1.0.83**
- Media Tagging Manager **1.0.0.6**
- JavaScript Injector **4.2.0.0**
- File Transformation **3.0.3.0**
- Abyss **1.2.3**

Real API and browser checks cover Tagging logo upload/normalization → Collection
Manager logo assignment → Home Top Row rendering, native collection membership,
metadata-tag previews and rotating rows, the three dashboards, persisted saved
order, and unchanged companion configuration during Home saves. No companion
change was required by these checks. The harness records the exact DLL SHA-256
values used in each run.

## Verification

- Release build using SDK **10.0.405**: zero warnings/errors.
- `tests/compatibility/Compatibility.csproj`: existing-format XML, all 80 saved
  IDs through appearance save/reload, hybrid/page order, theme/media-bar
  preservation, startup/tail paging, identity/asset versions, user-scoped My
  List, real 12.4 linked-child collection resolution and persisted private
  listening history. All 18 checks passed. Uses real 12.4 assemblies with
  stubbed server services.
- `tests/browser_contract.py` and `tests/dashboard_contract.py`: existing
  rendering, controls, navigation, row ordering, preference failure recovery,
  image density, paging, previews and unchanged-save regressions.
- `tests/performance_contract.py`: existing bounded-loading contracts.
- `tests/compare_visuals.py`: original commit **f97e848** versus updated source;
  regular-row, ranked-row and dashboard-tab PNG captures match byte for byte.
  Both versions use the same browser, viewport, fixture data and dependencies.
- `tests/server_integration/check_combined.py`: actual disposable 12.4 server
  and production Web build, synthetic local media, automatic Injector loading,
  real companion APIs and actual headless Chromium navigation; no mocked API
  responses or DOM. Repeats checks after a real server restart and stops the
  server in `finally`. Tests playback reaching a playing video, persistent
  chrome while scrolling, custom pages, logos, breadcrumbs, enhanced search,
  My List, infinite paging, native filter resets and copied-card actions.
  Includes 390px navigation. All **100 checks passed**, including the repeated
  browser workflow after restart. The synthetic video files stayed byte-identical.

The visual comparison proves the captured plugin components match the original;
it is not a full-screen pixel comparison of Jellyfin 10 and 12. Modern's native
server navigation is supplied by Jellyfin and the installed theme. The real
server test uses synthetic movies, not the owner's full library, every media
format, every browser or a migrated production database. Existing source-type
implementations remain present, but a universal 100% installed-behavior
guarantee would exceed the evidence.

## Isolation and publication boundary

The combined test server, configuration, database, copied Web/theme/plugin
files and synthetic media live under `/private/tmp/hssm-modern-12.4-test`.
It binds to localhost, disables discovery/UPnP/remote access, refuses an
occupied port or an unmarked nonempty runtime directory, and guards the saved
server ID before mutations. Test authentication is confined to disposable state.
The source checkout's normal build output is generated locally; the original
tracked baseline remains available through Git.

The live server and original media were never used or changed. The 0.1.0.70
catalog entry targets 12.4; the older 0.1.0.69 / 10.11.11 entry and its release
archives are retained. The release ZIP contains only the plugin DLL and LICENSE.
Developer checkout paths in debug metadata are mapped to a neutral build path.
The exact packaged release binary passed all 100 isolated combined checks
again before publication. Publishing the catalog does not install or upgrade anything
on the live server. The net10.0 build is only for the intended new server.

A production Jellyfin database upgrade and validation using the owner's actual
configuration remain a separate deployment step. Preserve a full pre-upgrade
server backup for that step; this test did not migrate production data.
