#!/usr/bin/env python3
"""
Build a Neocities-ready distribution of Lunamix OS + Cinny in dist-neocities/.
Excludes large/forbidden extensions (.wasm, .smc, .glsl, .tflite, .toml, .map)
and offloads games/, webretro/, and JSON datasets to raw.githubusercontent.com.
"""
import os
import shutil
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "dist-neocities"
ZIP_PATH = ROOT / "dist-neocities.zip"
CINNY_DIST = ROOT.parent / "cinny" / "dist"

FORBIDDEN_EXTS = {".wasm", ".tflite", ".toml", ".smc", ".glsl", ".map", ".ipa", ".dmg", ".xcf", ".jfif", ".avif", ".ogg", ".mp3"}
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
    "relay-tester.html",
    "github-hub.html",
    "robots.txt",
]

CINNY_WASM_SHIM = """<script>
(function () {
  var origFetch = window.fetch;
  var wasmBase = "https://raw.githubusercontent.com/skiingbeast2025/lunamix/main/assets/cinny-wasm/";
  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    if (url.indexOf(".wasm") !== -1 && url.indexOf("raw.githubusercontent.com") === -1) {
      var name = url.split("?")[0].split("/").pop();
      return origFetch.call(window, wasmBase + name, init);
    }
    return origFetch.apply(window, arguments);
  };
})();
</script>
"""


def copy_safe_tree(src: Path, dst: Path) -> tuple[int, int]:
    files_copied = 0
    bytes_copied = 0
    for dirpath, _, filenames in os.walk(src):
        rel_dir = Path(dirpath).relative_to(src)
        target_dir = dst / rel_dir
        target_dir.mkdir(parents=True, exist_ok=True)
        for fn in filenames:
            src_file = Path(dirpath) / fn
            if src_file.suffix.lower() in FORBIDDEN_EXTS:
                continue
            dst_file = target_dir / fn
            shutil.copy2(src_file, dst_file)
            files_copied += 1
            bytes_copied += dst_file.stat().st_size
    return files_copied, bytes_copied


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
                c, b = copy_safe_tree(sub, OUT_DIR / "assets" / sub.name)
                total_files += c
                total_bytes += b
            elif sub.is_file() and sub.suffix.lower() not in FORBIDDEN_EXTS:
                dst = OUT_DIR / "assets" / sub.name
                dst.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(sub, dst)
                total_files += 1
                total_bytes += dst.stat().st_size

    if CINNY_DIST.is_dir():
        c, b = copy_safe_tree(CINNY_DIST, OUT_DIR / "cinny")
        total_files += c
        total_bytes += b
        cinny_index = OUT_DIR / "cinny" / "index.html"
        if cinny_index.is_file():
            html = cinny_index.read_text(encoding="utf-8")
            if "assets/cinny-wasm/" not in html and "<head>" in html:
                html = html.replace("<head>", "<head>\n" + CINNY_WASM_SHIM, 1)
                cinny_index.write_text(html, encoding="utf-8")
        # Ensure matrix_sdk_crypto wasm is staged in assets/cinny-wasm/ for GitHub raw hosting
        cinny_wasm_dir = ROOT / "assets" / "cinny-wasm"
        cinny_wasm_dir.mkdir(parents=True, exist_ok=True)
        for wasm_file in (CINNY_DIST / "assets").glob("*.wasm"):
            shutil.copy2(wasm_file, cinny_wasm_dir / wasm_file.name)
    else:
        print(f"Warning: {CINNY_DIST} not found; skipping /cinny/ bundle.")

    # Verify no forbidden extensions exist in OUT_DIR
    bad = [
        str(p.relative_to(OUT_DIR))
        for p in OUT_DIR.rglob("*")
        if p.is_file() and p.suffix.lower() in FORBIDDEN_EXTS
    ]
    if bad:
        raise RuntimeError(f"Forbidden Neocities extensions found: {bad}")

    if ZIP_PATH.exists():
        ZIP_PATH.unlink()
    with zipfile.ZipFile(ZIP_PATH, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for p in sorted(OUT_DIR.rglob("*")):
            if p.is_file():
                zf.write(p, p.relative_to(OUT_DIR))

    mb = total_bytes / (1024 * 1024)
    print(f"Built {OUT_DIR} ({total_files} files, {mb:.2f} MB)")
    print(f"Created {ZIP_PATH} ({ZIP_PATH.stat().st_size / (1024 * 1024):.2f} MB)")


if __name__ == "__main__":
    main()
