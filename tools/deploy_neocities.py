#!/usr/bin/env python3
"""
Deploy dist-neocities/ to Neocities using NEOCITIES_API_KEY.
Usage:
  NEOCITIES_API_KEY="your_key" python3 tools/deploy_neocities.py
"""
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DIST_DIR = ROOT / "dist-neocities"
BATCH_SIZE = 20


def main() -> None:
    api_key = os.environ.get("NEOCITIES_API_KEY", "").strip()
    if not api_key:
        print("Set NEOCITIES_API_KEY in your environment first.", file=sys.stderr)
        sys.exit(1)
    if not DIST_DIR.is_dir():
        print("dist-neocities/ not found. Run: python3 tools/build_neocities.py", file=sys.stderr)
        sys.exit(1)

    files = sorted(p for p in DIST_DIR.rglob("*") if p.is_file())
    print(f"Uploading {len(files)} files to Neocities in batches of {BATCH_SIZE}...")

    for i in range(0, len(files), BATCH_SIZE):
        batch = files[i : i + BATCH_SIZE]
        cmd = [
            "curl",
            "-sS",
            "-H",
            f"Authorization: Bearer {api_key}",
        ]
        for f in batch:
            rel = f.relative_to(DIST_DIR).as_posix()
            cmd.extend(["-F", f"{rel}=@{f}"])
        cmd.append("https://neocities.org/api/upload")
        res = subprocess.run(cmd, capture_output=True, text=True)
        try:
            resp = json.loads(res.stdout)
        except json.JSONDecodeError:
            raise RuntimeError(f"Neocities upload HTTP error (exit {res.returncode}): {res.stdout or res.stderr}")
        if resp.get("result") != "success":
            raise RuntimeError(f"Neocities upload failed: {resp}")
        print(f"  Uploaded {min(i + BATCH_SIZE, len(files))}/{len(files)}")

    print("Deployment complete!")


if __name__ == "__main__":
    main()
