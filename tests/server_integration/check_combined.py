"""Real Jellyfin 12.4 / three-plugin test. Uses disposable data and synthetic media only."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
import zipfile

REPO = Path(__file__).resolve().parents[2]
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--server-dir", type=Path, required=True)
parser.add_argument("--web-dir", type=Path, required=True)
parser.add_argument("--dotnet", type=Path, required=True)
parser.add_argument("--injector-zip", type=Path, required=True)
parser.add_argument("--transformation-zip", type=Path, required=True)
parser.add_argument("--abyss-dir", type=Path, required=True)
parser.add_argument("--fixture-video", type=Path, required=True)
parser.add_argument("--fixture-image", type=Path, required=True)
parser.add_argument("--runtime-root", type=Path)
parser.add_argument("--port", type=int, default=18985)
parser.add_argument("--layout", choices=["desktop-legacy", "desktop"], default="desktop")
parser.add_argument("--refresh-home-build", action="store_true")
parser.add_argument("--refresh-theme", action="store_true")
parser.add_argument("--refresh-companion-builds", action="store_true")
args = parser.parse_args()
root = args.runtime_root or Path(tempfile.mkdtemp(prefix="hssm-combined-12.4-"))
root = root.resolve()
assert any(root.is_relative_to(path) and root != path for path in [Path(tempfile.gettempdir()).resolve(), Path('/private/tmp')]), "Runtime must be temporary"
base = "http://127.0.0.1:" + str(args.port)
with socket.socket() as probe:
    probe.bind(("127.0.0.1", args.port))  # Refuse a port already serving another instance.
root.mkdir(parents=True, exist_ok=True)
marker = root / "hssm-disposable-instance"
if not marker.exists():
    assert not any(root.iterdir()), "Refusing a directory without our disposable-instance marker"
    marker.write_text("Synthetic integration test only\n")
    shutil.copytree(args.server_dir, root / "server")
    shutil.copytree(args.web_dir, root / "web")
    for name in ["config", "data", "cache", "log"]:
        (root / name).mkdir()
    (root / "config/network.xml").write_text("""<NetworkConfiguration><AutoDiscovery>false</AutoDiscovery><InternalHttpPort>PORT</InternalHttpPort>
<EnableIPv4>true</EnableIPv4><EnableIPv6>false</EnableIPv6><EnableHttps>false</EnableHttps>
<EnableUPnP>false</EnableUPnP><EnableRemoteAccess>false</EnableRemoteAccess>
<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses></NetworkConfiguration>
""".replace("PORT", str(args.port)))
    sources = [
        (REPO / "Home Screen Sections Manager/bin/Release/net10.0/Jellyfin.Plugin.HomeScreenSectionsManager.dll", "Home Screen Manager_0.1.0.70"),
        (REPO.parent / "Collection Manager Jellyfin Plugin/Collection Manager/bin/Release/net10.0/Jellyfin.Plugin.CollectionManager.dll", "Collection Manager_0.1.0.83"),
        (REPO.parent / "Media Tagging Manager Jellyfin Plugin/Media Tagging Manager/bin/Release/net10.0/Jellyfin.Plugin.MediaTaggingManager.dll", "Media Tagging Manager_1.0.0.6"),
    ]
    hashes = {}
    for source, folder in sources:
        target = root / "data/plugins" / folder
        target.mkdir(parents=True)
        shutil.copyfile(source, target / source.name)
        hashes[source.name] = hashlib.sha256(source.read_bytes()).hexdigest()
    (root / "plugin-sha256.json").write_text(json.dumps(hashes, indent=2))
    for archive, folder in [(args.injector_zip, "JavaScript Injector_4.2.0.0"), (args.transformation_zip, "File Transformation_3.0.3.0")]:
        target = root / "data/plugins" / folder
        target.mkdir()
        with zipfile.ZipFile(archive) as bundle:
            for entry in bundle.infolist():
                assert not entry.is_dir() and Path(entry.filename).name == entry.filename
                (target / entry.filename).write_bytes(bundle.read(entry))
    # Install the real, pinned theme assets only into the disposable Web copy.
    shutil.copytree(args.abyss_dir, root / "web/abyss", ignore=shutil.ignore_patterns(".git"))
    spotlight = list(args.abyss_dir.rglob("spotlight.css"))
    assert len(spotlight) == 1, "Expected the upstream Spotlight stylesheet"
    (root / "web/ui").mkdir(exist_ok=True)
    shutil.copyfile(spotlight[0], root / "web/ui/spotlight.css")
    shutil.copyfile(args.fixture_image, root / "fixture.png")
    library = root / "media"
    for title, tags in [("Combined A", ["Provider: Example", "Network: Example Network"]), ("Combined B", ["Provider: Example"]), ("Combined C", ["Provider: Other"])]:
        folder = library / (title + " (2020)")
        folder.mkdir(parents=True)
        shutil.copyfile(args.fixture_video, folder / (title + " (2020).mkv"))
        (folder / "movie.nfo").write_text("<movie><title>" + title + "</title><year>2020</year><genre>Drama</genre>" + "".join("<tag>" + tag + "</tag>" for tag in tags) + "</movie>")

if args.refresh_home_build:
    source = REPO / "Home Screen Sections Manager/bin/Release/net10.0/Jellyfin.Plugin.HomeScreenSectionsManager.dll"
    target = root / "data/plugins/Home Screen Manager_0.1.0.70" / source.name
    shutil.copyfile(source, target)
    hashes = json.loads((root / "plugin-sha256.json").read_text())
    hashes[source.name] = hashlib.sha256(source.read_bytes()).hexdigest()
    (root / "plugin-sha256.json").write_text(json.dumps(hashes, indent=2))
if args.refresh_theme:
    shutil.copytree(args.abyss_dir, root / "web/abyss", dirs_exist_ok=True, ignore=shutil.ignore_patterns(".git"))
    spotlight = list(args.abyss_dir.rglob("spotlight.css"))
    assert len(spotlight) == 1
    shutil.copyfile(spotlight[0], root / "web/ui/spotlight.css")
if args.refresh_companion_builds:
    hashes = json.loads((root / "plugin-sha256.json").read_text())
    for source, folder in [
        (REPO.parent / "Collection Manager Jellyfin Plugin/Collection Manager/bin/Release/net10.0/Jellyfin.Plugin.CollectionManager.dll", "Collection Manager_0.1.0.83"),
        (REPO.parent / "Media Tagging Manager Jellyfin Plugin/Media Tagging Manager/bin/Release/net10.0/Jellyfin.Plugin.MediaTaggingManager.dll", "Media Tagging Manager_1.0.0.6"),
    ]:
        shutil.copyfile(source, root / "data/plugins" / folder / source.name)
        hashes[source.name] = hashlib.sha256(source.read_bytes()).hexdigest()
    (root / "plugin-sha256.json").write_text(json.dumps(hashes, indent=2))

# A failed rerun must never leave an earlier success looking current.
(root / "result.json").unlink(missing_ok=True)
media_before = {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in (root / "media").rglob("*.mkv")}
state_file = root / "http-state.json"
state = json.loads(state_file.read_text()) if state_file.exists() else {}
token = state.get("token", "")
auth = 'MediaBrowser Client="Combined isolated test", Device="Disposable browser", DeviceId="hssm-combined", Version="0.1.0.70"'
checks = 0
passed = []
process = None


def check(value, label):
    global checks
    assert value, label
    checks += 1
    passed.append(label)
    (root / 'checks.json').write_text(json.dumps(passed, indent=2))
    print("PASS:", label, flush=True)


def save_state():
    state_file.write_text(json.dumps(state))
    state_file.chmod(0o600)


def request(path, method="GET", body=None, anonymous=False, headers=None):
    headers = dict(headers or {})
    if not anonymous:
        headers["Authorization"] = auth + (', Token="' + token + '"' if token else "")
    if isinstance(body, (dict, list)):
        body = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    try:
        with urlopen(Request(base + path, data=body, headers=headers, method=method), timeout=40) as response:
            return response.status, response.read()
    except HTTPError as error:
        return error.code, error.read()


def api(path, method="GET", body=None):
    status, raw = request(path, method, body)
    assert status in (200, 202, 204), (path.split("?")[0], status, raw[:400])
    return json.loads(raw) if raw else None


def wait(read, ready, label, timeout=90):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = read()
        if ready(result):
            return result
        time.sleep(0.3)
    raise AssertionError("Timed out: " + label)


def stop():
    global process
    if process is not None and process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=30)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=10)
    process = None


def start(phase):
    global process
    log = (root / ("console-" + phase + ".log")).open("w")
    command = [str(args.dotnet), str(root / "server/jellyfin.dll")]
    for option, folder in [("datadir", "data"), ("configdir", "config"), ("cachedir", "cache"), ("logdir", "log"), ("webdir", "web")]:
        command += ["--" + option, str(root / folder)]
    command += ["--ffmpeg", "/usr/local/bin/ffmpeg"]
    env = dict(os.environ, DOTNET_ROOT=str(args.dotnet.parent), DOTNET_CLI_HOME=str(root / "cli"), DOTNET_CLI_TELEMETRY_OPTOUT="1")
    process = subprocess.Popen(command, env=env, stdout=log, stderr=subprocess.STDOUT)
    log.close()
    deadline = time.monotonic() + 90
    while time.monotonic() < deadline:
        assert process.poll() is None, "Server exited: see console log in " + str(root)
        try:
            status, raw = request("/System/Info/Public")
            info = json.loads(raw) if status == 200 else {}
            if info.get("Version") == "12.4.0":
                assert not state or state["server_id"] == info["Id"], "Refusing an unexpected server"
                return info
        except (OSError, HTTPError):
            pass
        time.sleep(0.3)
    raise AssertionError("Server did not become ready")


def multipart(path, field, fields=None):
    boundary = "hssm-" + secrets.token_hex(8)
    body = b""
    for key, value in (fields or {}).items():
        body += f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n'.encode()
    body += f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"; filename="fixture.png"\r\nContent-Type: image/png\r\n\r\n'.encode() + (root / "fixture.png").read_bytes() + f"\r\n--{boundary}--\r\n".encode()
    status, raw = request(path, "POST", body, headers={"Content-Type": "multipart/form-data; boundary=" + boundary})
    assert status in (200, 204), (status, raw[:300])
    return json.loads(raw) if raw else None


def verify_shared():
    plugins = api("/Plugins")
    for name, version in [("Home Screen Manager", "0.1.0.70"), ("Collection Manager", "0.1.0.83"), ("Media Tagging Manager", "1.0.0.6"), ("JavaScript Injector", "4.2.0.0"), ("File Transformation", "3.0.3.0")]:
        check(any(p["Name"].startswith(name) and p["Version"] == version and p["Status"] == "Active" for p in plugins), name + " " + version + " is Active together")
    for path in ["/HomeScreenSectionsManager/client-settings", "/CollectionManager/settings/main", "/MediaTaggingManager/settings"]:
        check(request(path, anonymous=True)[0] == 401, "anonymous access rejected: " + path)
    settings = api("/HomeScreenSectionsManager/client-settings")
    check(state["collection_id"] in settings["TopRowLogoCollectionIds"], "Home reads Collection Manager's selected-logo IDs")
    for path in ["/MediaTaggingManager/logos/provider/Disney%2B", "/HomeScreenSectionsManager/top-row-logo/" + state["collection_id"]]:
        status, raw = request(path + "?" + urlencode({"ApiKey": token}), anonymous=True)
        check(status == 200 and raw == (root / "fixture.png").read_bytes(), "exact Tagging logo bytes reach " + path.split("/")[1])
    ids = api("/HomeScreenSectionsManager/items/" + state["movies"]["Combined A"] + "/collections")["ItemIds"]
    check(state["collection_id"] in ids, "Home resolves real native Collection Manager membership")
    preview = api("/CollectionManager/individual-collection-drafts/preview", "POST", state["tag_source"])
    check(preview["MatchingItems"] == 2, "Collection metadata-tag preview still returns exact matches")
    check(api("/HomeScreenSectionsManager/section-settings")["SectionOrder"] == state["section_order"], "saved hybrid section order remains exact")


try:
    print("Disposable instance:", root, flush=True)
    info = start("initial")
    if not state:
        assert not info["StartupWizardCompleted"], "Refusing to set up a configured server"
        api("/Startup/User")
        password = secrets.token_urlsafe(24)
        api("/Startup/User", "POST", {"Name": "CombinedFixtureAdmin", "Password": password})
        api("/Startup/Complete", "POST", b"")
        token = api("/Users/AuthenticateByName", "POST", {"Username": "CombinedFixtureAdmin", "Pw": password})["AccessToken"]
        state.update(server_id=info["Id"], token=token)
        save_state()
    if "movies" not in state:
        folders = api("/Library/VirtualFolders")
        if not folders:
            api("/Library/VirtualFolders?" + urlencode({"name": "Combined fixture movies", "collectionType": "movies", "paths": str(root / "media"), "refreshLibrary": "false"}), "POST", {"LibraryOptions": {"EnableRealtimeMonitor": False, "EnableInternetProviders": False, "MetadataSavers": [], "TypeOptions": [{"Type": "Movie", "MetadataFetchers": [], "ImageFetchers": []}]}})
        library = next(f for f in api("/Library/VirtualFolders") if f["Name"] == "Combined fixture movies")["ItemId"]
        api("/Library/Refresh", "POST", b"")
        movies = wait(lambda: api("/Items?" + urlencode({"ParentId": library, "Recursive": "true", "IncludeItemTypes": "Movie", "Fields": "Tags"}))["Items"], lambda items: len(items) == 3 and all(i.get("Tags") for i in items), "synthetic library scan")
        wait(lambda: api("/ScheduledTasks"), lambda tasks: all(t["State"] not in ["Running", "Cancelling"] for t in tasks if t["Key"] in ["RefreshLibrary", "RefreshMediaLibrary"]), "library scan completion")
        state.update(library_id=library, movies={m["Name"]: m["Id"] for m in movies})
        save_state()
    if "collection_id" not in state:
        api("/CollectionManager/settings/libraries", "POST", {"LibraryIds": [state["library_id"]]})
        api("/CollectionManager/metadata-catalog/scan", "POST", b"")
        wait(lambda: api("/CollectionManager/metadata-catalog/last-available-scan"), lambda s: bool(s.get("LastCompletedUtc")), "metadata catalog scan")
        tag = {"SourceLibraryId": state["library_id"], "MetadataType": "Providers", "MetadataValue": "Example", "CollectionTitle": "Combined provider collection"}
        collection = api("/CollectionManager/individual-collection-drafts/create", "POST", tag)
        state.update(collection_id=collection["CollectionId"], tag_source=tag)
        save_state()
        time.sleep(1)
    multipart("/MediaTaggingManager/unknown-tags/provider/Disney%20Plus/logo", "logo")
    api("/CollectionManager/art/logo-selections", "POST", {"CollectionId": state["collection_id"], "LogoKind": "Provider", "LogoName": "Disney+"})
    before_cm = api("/CollectionManager/settings/main")
    before_mtm = api("/MediaTaggingManager/settings")
    if not state.get("extended_features"):
        main = api("/HomeScreenSectionsManager/main-settings")
        main.update(EnableMyList=True, EnableRemoveContinueNextUp=True, EnableSeriesInfo=True, EnableCollectionsOnDetailPage=True, EnableEnhancedSearch=True, EnableBreadcrumbs=True, InfiniteScrollLibraryIds=[state["library_id"]])
        api("/HomeScreenSectionsManager/main-settings", "POST", main)
        customization = api("/HomeScreenSectionsManager/customization-settings")
        customization["LogoImageDataUrl"] = "data:image/png;base64," + base64.b64encode((root / "fixture.png").read_bytes()).decode()
        api("/HomeScreenSectionsManager/customization-settings", "POST", customization)
        for item_id in state["movies"].values():
            status, _ = request("/Items/" + item_id + "/Images/Primary", "POST", base64.b64encode((root / "fixture.png").read_bytes()), headers={"Content-Type": "image/png"})
            assert status in (200, 204)
        state["extended_features"] = True
        save_state()
    if "section_order" not in state:
        movie_ids = [state["movies"]["Combined A"], state["movies"]["Combined B"]]
        sections = [
            {"Id": "manager-combined-collection", "Name": "Combined Collection Picks", "PageId": "home", "Type": "individual-collection-content", "SourceIds": [state["collection_id"]], "ItemIds": movie_ids, "IsApplied": True, "IsVisible": True, "IsMediaBar": True},
            {"Id": "manager-combined-tags", "Name": "Combined Tag Picks", "PageId": "home", "Type": "rotating-sections", "Drafts": [{"Id": "tag-draft", "Name": "Example provider", "SourceType": "tag", "SourceId": state["library_id"] + "|Providers|Example"}], "ItemIds": [], "IsApplied": True, "IsVisible": True},
            {"Id": "manager-combined-page", "Name": "Custom Page Picks", "PageId": "manager-combined-page", "Type": "individual-collection-content", "SourceIds": [state["collection_id"]], "ItemIds": movie_ids, "IsApplied": True, "IsVisible": True},
        ]
        order = ["manager-combined-collection", "jellyfin-0-smalllibrarytiles", "manager-combined-tags", "jellyfin-1-resume", "jellyfin-2-resumeaudio", "jellyfin-3-resumebook", "jellyfin-4-livetv", "jellyfin-5-nextup", "jellyfin-latest-" + state["library_id"]]
        api("/HomeScreenSectionsManager/section-settings", "POST", {"Sections": sections, "Pages": [{"Id": "manager-combined-page", "Name": "Combined Page"}], "PageOrder": ["home", "favorites", "my-list", "manager-combined-page"], "SectionOrder": order, "PageLayouts": [{"PageId": "home", "SectionOrder": order}, {"PageId": "manager-combined-page", "SectionOrder": ["manager-combined-page"]}]})
        main = api("/HomeScreenSectionsManager/main-settings")
        main["EnableMyList"] = True
        api("/HomeScreenSectionsManager/main-settings", "POST", main)
        branding = api("/Branding/Configuration")
        branding["CustomCss"] = "@import url('/web/abyss/abyss.css');\n/* combined-test-unrelated-css */"
        api("/System/Configuration/Branding", "POST", branding)
        injector = next(p for p in api("/Plugins") if p["Name"] == "JavaScript Injector")
        injector_config = api("/Plugins/" + injector["Id"] + "/Configuration")
        sentinel = {"Name": "Combined-Test-Unrelated", "Script": "window.__combinedUnrelatedScript = true;", "Enabled": True, "RequiresAuthentication": True}
        injector_config["CustomJavaScripts"] = [sentinel]
        api("/Plugins/" + injector["Id"] + "/Configuration", "POST", injector_config)
        state.update(section_order=order, injector_id=injector["Id"], sentinel=sentinel)
        save_state()
    top = api("/HomeScreenSectionsManager/top-row-settings")
    if not any(row["EnableTopRow"] and row["Section"].get("DisplayLogosOnly") for row in top["TopRows"]):
        section = {"Id": "top-row", "Name": "Combined Logos", "PageId": "home", "Type": "multiple-collections-in-a-row", "SourceIds": [state["collection_id"]], "ItemIds": [state["collection_id"]], "ContentOrder": "manual", "DisplayLogosOnly": True, "IsApplied": True, "IsVisible": True}
        top.update(EnableTopRow=True, TopRows=[{"Id": "main-top-row", "Name": "Main Top Row", "IsMain": True, "EnableTopRow": True, "TargetType": "main", "Section": section}])
        api("/HomeScreenSectionsManager/top-row-settings", "POST", top)
    check(api("/CollectionManager/settings/main") == before_cm and api("/MediaTaggingManager/settings") == before_mtm, "Home settings leave both companions' configuration unchanged")
    verify_shared()
    from browser_combined import browser_checks
    browser_checks(root, base, state, check, "initial", args.layout)
    # Restart the actual server and prove persisted integrations, not in-memory state.
    stop()
    start("restart")
    verify_shared()
    browser_checks(root, base, state, check, "restart", args.layout)
    media_hashes = {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in (root / "media").rglob("*") if p.is_file()}
    check(all(media_hashes.get(path) == digest for path, digest in media_before.items()), "synthetic source video files remain byte-identical")
    (root / "media-sha256.json").write_text(json.dumps(media_hashes, indent=2))
    (root / "result.json").write_text(json.dumps({"server": "12.4.0", "layout": args.layout, "checks": checks, "passed": passed, "plugin_sha256": json.loads((root / "plugin-sha256.json").read_text())}, indent=2))
    print(str(checks) + " combined real-server/browser checks passed.", flush=True)
finally:
    stop()
    print("Disposable Jellyfin server stopped.", flush=True)
