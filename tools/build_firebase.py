#!/usr/bin/env python3
"""
Build a Firebase Hosting-ready distribution of Lunamix OS + Cinny + self-hosted games
in dist-firebase/.

Includes native .wasm support for Cinny (/cinny/), WebRetro (/webretro/), and
all self-hosted workspace games, while excluding sensitive/dev files and
filtering blocked *.github.io entries from staged game catalogs.
"""
import json
import os
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "dist-firebase"
CINNY_DIST = (ROOT / "vendor" / "cinny") if (ROOT / "vendor" / "cinny").is_dir() else (ROOT.parent / "cinny" / "dist")

ROOT_FILES = [
    "index.html",
    "dashboard.html",
    "games.html",
    "play.html",
    "emulator.html",
    "eaglercraft.html",
    "eaglercraft-test.html",
    "gust.html",
    "proxy-tester.html",
    "github-hub.html",
    "robots.txt",
    "wasm-relays.json",
    "scramjet-proxies.json",
]

SELF_HOSTED_GAME_DIRS = [
    "webretro",
    "PolyTrack-0.6.3-Ranked",
    "geometry-dash-web-full-main",
    "Subway-Surfers",
    "GeoDash",
    "sand-game-js",
    "ovo",
    "geometry-dash-wasm-main",
    "games/g/geodash",
    "games/g/geometry-dash-scratch",
]

EXCLUDED_DIR_NAMES = {
    ".git",
    ".vscode",
    "__pycache__",
    "node_modules",
    "GX-Launcher",
    "dist-neocities",
    "dist-firebase",
}

EXCLUDED_EXTS = {
    ".py",
    ".pyc",
    ".ipa",
    ".dmg",
    ".xcf",
}

EXCLUDED_FILENAMES = {
    "anonkey.txt",
    "chat_messages.json",
    "banned_accounts.csv",
    ".DS_Store",
}

EXCLUDED_PREFIXES = (
    "._",
    "created_lunamix_accounts.",
    "firebase-",
)


def is_excluded_file(path: Path) -> bool:
    name = path.name
    if name in EXCLUDED_FILENAMES:
        return True
    if any(name.startswith(prefix) for prefix in EXCLUDED_PREFIXES):
        return True
    if path.suffix.lower() in EXCLUDED_EXTS:
        return True
    return False


def copy_clean_tree(src: Path, dst: Path) -> tuple[int, int]:
    files_copied = 0
    bytes_copied = 0
    for dirpath, dirnames, filenames in os.walk(src):
        dirnames[:] = [d for d in dirnames if d not in EXCLUDED_DIR_NAMES]
        rel_dir = Path(dirpath).relative_to(src)
        target_dir = dst / rel_dir
        target_dir.mkdir(parents=True, exist_ok=True)
        for fn in filenames:
            src_file = Path(dirpath) / fn
            if is_excluded_file(src_file):
                continue
            dst_file = target_dir / fn
            shutil.copy2(src_file, dst_file)
            files_copied += 1
            bytes_copied += dst_file.stat().st_size
    return files_copied, bytes_copied


def is_blocked_github_io(val: object) -> bool:
    return "github.io" in str(val or "").lower()


HU_ARCHIVE_BASE = "https://raw.githubusercontent.com/QuiteAFancyEmerald/HU-Archive/main/g"
HU_ARCHIVE_GAMES = [
    ("2048", "2048 (HU Archive)", "puzzle"),
    ("adarkroom", "A Dark Room", "rpg"),
    ("asteroids", "Asteroids", "action"),
    ("astray", "Astray", "puzzle"),
    ("backcountry", "Backcountry", "action"),
    ("bounceback", "Bounce Back", "action"),
    ("breaklock", "BreakLock", "puzzle"),
    ("breakout", "Breakout", "action"),
    ("candybox", "Candy Box", "rpg"),
    ("celeste-pico", "Celeste Pico-8", "platformer"),
    ("chess", "Chess", "board"),
    ("chromaincident", "Chroma Incident", "action"),
    ("connect3", "Connect 3", "puzzle"),
    ("cookieclicker", "Cookie Clicker", "idle"),
    ("cubefield", "Cubefield", "racing"),
    ("dino", "Chrome Dino", "runner"),
    ("doodle-jump", "Doodle Jump", "platformer"),
    ("ducklife", "Duck Life", "simulation"),
    ("evilglitch", "Evil Glitch", "action"),
    ("factoryballsforever", "Factory Balls Forever", "puzzle"),
    ("firewater", "Fireboy & Watergirl", "puzzle"),
    ("flappybird", "Flappy Bird", "action"),
    ("friendlyfire", "Friendly Fire", "shooter"),
    ("geometrydash", "Geometry Dash (HU Archive)", "platformer"),
    ("gopher", "Gopher Kart", "racing"),
    ("halflife", "Half-Life", "shooter"),
    ("hextris", "Hextris", "puzzle"),
    ("house", "The House", "horror"),
    ("househorror", "House of Horrors", "horror"),
    ("konnekt", "Konnekt", "puzzle"),
    ("linuxvm", "Linux VM (v86)", "tools"),
    ("martianmayhem", "Martian Mayhem", "shooter"),
    ("mcjava1122", "Minecraft 1.12.2 (HU Archive)", "sandbox"),
    ("mcjava188", "Minecraft 1.8.8 (HU Archive)", "sandbox"),
    ("mcjs", "Minecraft JS", "sandbox"),
    ("nsshaft", "NS-Shaft", "platformer"),
    ("pacman", "Pac-Man", "action"),
    ("particle-clicker", "Particle Clicker", "idle"),
    ("pond", "Pond", "puzzle"),
    ("pushback", "Push Back", "puzzle"),
    ("quake3", "Quake 3", "shooter"),
    ("racer", "Racer", "racing"),
    ("radiusraid", "Radius Raid", "shooter"),
    ("redvsblue", "Red vs Blue", "action"),
    ("retrohaunt", "RetroHaunt", "puzzle"),
    ("roadblocks", "Roadblocks", "puzzle"),
    ("run3", "Run 3", "runner"),
    ("sleepingbeauty", "Sleeping Beauty", "rpg"),
    ("slope", "Slope (HU Archive)", "runner"),
    ("sm64", "Super Mario 64 (HU Archive)", "platformer"),
    ("snake", "Snake", "action"),
    ("spacecompany", "Space Company", "idle"),
    ("terraria", "Terraria (Scratch)", "sandbox"),
    ("tetris", "Tetris", "puzzle"),
    ("there-is-no-game", "There Is No Game", "puzzle"),
    ("towermaster", "Tower Master", "puzzle"),
    ("underrun", "Underrun", "shooter"),
    ("vex3", "Vex 3", "platformer"),
    ("vex4", "Vex 4", "platformer"),
    ("vex5", "Vex 5", "platformer"),
    ("webleste", "Webleste", "platformer"),
    ("xx142-b2exe", "xx142-b2.exe", "puzzle"),
]


def filter_and_write_catalog(src: Path, dst: Path) -> tuple[int, int, int]:
    if not src.is_file():
        return 0, 0, 0
    with src.open("r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, list):
        return 0, 0, 0

    kept = []
    seen_slugs = set()
    for item in data:
        if not isinstance(item, dict):
            continue
        if (
            is_blocked_github_io(item.get("playableUrl"))
            or is_blocked_github_io(item.get("entrypoint"))
            or is_blocked_github_io(item.get("targetUrl"))
            or is_blocked_github_io(item.get("url"))
        ):
            continue
        # Exclude Slope stub since it loads Unity assets from iloveshorty.github.io
        if item.get("slug") == "slope":
            continue
        cleaned = dict(item)
        if is_blocked_github_io(cleaned.get("logoUrl")):
            cleaned.pop("logoUrl", None)
        if is_blocked_github_io(cleaned.get("remoteIcon")):
            cleaned.pop("remoteIcon", None)
        if cleaned.get("slug"):
            seen_slugs.add(cleaned["slug"].lower())
        kept.append(cleaned)

    if src.name == "games-data.json":
        next_id = 9000
        for slug, name, category in HU_ARCHIVE_GAMES:
            if f"hu-{slug}" in seen_slugs:
                continue
            kept.append({
                "id": next_id,
                "slug": f"hu-{slug}",
                "name": name,
                "category": category,
                "playableUrl": f"{HU_ARCHIVE_BASE}/{slug}/index.html",
                "aspectRatio": "16:9",
                "source": "QuiteAFancyEmerald/HU-Archive"
            })
            next_id += 1

    dst.parent.mkdir(parents=True, exist_ok=True)
    raw = json.dumps(kept, indent=2)
    dst.write_text(raw, encoding="utf-8")
    return len(data), len(kept), dst.stat().st_size


def main() -> None:
    if OUT_DIR.exists():
        shutil.rmtree(OUT_DIR)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    total_files = 0
    total_bytes = 0

    for rel in ROOT_FILES:
        src = ROOT / rel
        if src.is_file():
            dst = OUT_DIR / rel
            shutil.copy2(src, dst)
            total_files += 1
            total_bytes += dst.stat().st_size

    assets_src = ROOT / "assets"
    if assets_src.is_dir():
        for sub in assets_src.iterdir():
            if sub.name == "cinny-wasm":
                continue
            if sub.is_dir():
                c, b = copy_clean_tree(sub, OUT_DIR / "assets" / sub.name)
                total_files += c
                total_bytes += b
            elif sub.is_file() and not is_excluded_file(sub):
                dst = OUT_DIR / "assets" / sub.name
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(sub, dst)
                total_files += 1
                total_bytes += dst.stat().st_size

    for game_rel in SELF_HOSTED_GAME_DIRS:
        src = ROOT / game_rel
        if src.is_dir():
            c, b = copy_clean_tree(src, OUT_DIR / game_rel)
            total_files += c
            total_bytes += b
        else:
            print(f"Warning: self-hosted game dir not found: {src}")

    # Curate JSON catalogs so blocked *.github.io entries are not shipped
    for catalog_rel in ("games-data.json", "games/registry.json"):
        orig_n, kept_n, sz = filter_and_write_catalog(ROOT / catalog_rel, OUT_DIR / catalog_rel)
        if orig_n:
            total_files += 1
            total_bytes += sz
            print(f"Curated {catalog_rel}: kept {kept_n}/{orig_n} entries")

    # Stage Cinny with native WASM support and fixed manifest path
    if CINNY_DIST.is_dir():
        c, b = copy_clean_tree(CINNY_DIST, OUT_DIR / "cinny")
        total_files += c
        total_bytes += b
        cinny_index = OUT_DIR / "cinny" / "index.html"
        if cinny_index.is_file():
            html = cinny_index.read_text(encoding="utf-8")
            html = html.replace('href="/manifest.json"', 'href="/cinny/manifest.json"')
            cinny_index.write_text(html, encoding="utf-8")
    else:
        print(f"Warning: {CINNY_DIST} not found; skipping /cinny/ bundle.")

    # Verify Evil Milo assets are intact
    for milo_rel in ("assets/logos/evil-milo.svg", "assets/logos/evil-milo-wallpaper.svg"):
        if not (OUT_DIR / milo_rel).is_file():
            raise RuntimeError(f"Missing required Evil Milo asset in {OUT_DIR}: {milo_rel}")

    # Verify no excluded/sensitive files leaked into OUT_DIR
    leaked = []
    for p in OUT_DIR.rglob("*"):
        if p.is_dir() and p.name in EXCLUDED_DIR_NAMES:
            leaked.append(str(p.relative_to(OUT_DIR)))
        elif p.is_file() and is_excluded_file(p):
            leaked.append(str(p.relative_to(OUT_DIR)))
    if leaked:
        raise RuntimeError(f"Sensitive/excluded files leaked into {OUT_DIR}: {leaked[:10]}")

    mb = total_bytes / (1024 * 1024)
    print(f"Built {OUT_DIR} ({total_files} files, {mb:.2f} MB)")


if __name__ == "__main__":
    main()
