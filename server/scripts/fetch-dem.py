#!/usr/bin/env python3
"""下载 GMT 全球 1 弧分地形（earth_relief_01m_g，SRTM15+）并拼成单个 int16 网格。

用法：
    python3 scripts/fetch-dem.py [--workers 4] [--cache /tmp/gmt-dem-tiles]

产物：
    src/data/dem/earth_relief_01m.bin   21601 x 10801 int16（小端），行 0 = 北纬 90°
    src/data/dem/meta.json              网格元数据

数据单位：源 JP2 为 uint16，解码公式 elevation(m) = (raw - 32768) * 0.5。
二进制里存 raw - 32768（int16，单位 0.5 米），Node 端读取后 * 0.5 即得米。
"""
import argparse
import concurrent.futures
import json
import os
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = ROOT / "src" / "data" / "dem"
OUT_BIN = OUT_DIR / "earth_relief_01m.bin"
OUT_META = OUT_DIR / "meta.json"

BASE_URL = "https://oceania.generic-mapping-tools.org/server/earth/earth_relief/earth_relief_01m_g"
UA = "Mozilla/5.0 (compatible; gx-gis-dem-builder/1.0)"

RES_MIN = 1  # 1 arc-minute
LON0, LON1 = -180.0, 180.0
LAT0, LAT1 = -90.0, 90.0
WIDTH = int((LON1 - LON0) * 60) + 1   # 21601
HEIGHT = int((LAT1 - LAT0) * 60) + 1  # 10801
TILE_DEG = 30
TILE_SIZE = TILE_DEG * 60 + 1         # 1801


def tile_name(lon0: int, lat0: int) -> str:
    ns = "N" if lat0 >= 0 else "S"
    ew = "E" if lon0 >= 0 else "W"
    return f"{ns}{abs(lat0):02d}{ew}{abs(lon0):03d}"


def lon_tiles():
    return list(range(-180, 180, TILE_DEG))


def lat_tiles():
    return list(range(-90, 90, TILE_DEG))


def download_one(cache: Path, lon0: int, lat0: int) -> Path:
    name = tile_name(lon0, lat0)
    fn = f"{name}.earth_relief_01m_g.jp2"
    dest = cache / fn
    if dest.exists() and dest.stat().st_size > 100_000:
        return dest
    url = f"{BASE_URL}/{fn}"
    last = None
    for attempt in range(1, 5):
        try:
            tmp = dest.with_suffix(".jp2.part")
            # 用 curl 而不是 urllib：服务端对 Python 并发连接容易挂起，curl 稳定且能自动 IPv4/IPv6 回退
            res = subprocess.run(
                [
                    "curl", "-sS", "--fail", "--max-time", "120",
                    "-A", UA, "-o", str(tmp), url,
                ],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=130,
            )
            if res.returncode != 0:
                raise RuntimeError(res.stderr.decode("utf-8", "replace").strip()[:200])
            if not tmp.exists() or tmp.stat().st_size < 100_000:
                raise RuntimeError(f"tile too small: {tmp.stat().st_size if tmp.exists() else 0}")
            tmp.replace(dest)
            return dest
        except Exception as e:  # noqa: BLE001
            last = e
            time.sleep(1.5 * attempt)
    raise RuntimeError(f"download failed {fn}: {last}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--workers", type=int, default=4)
    ap.add_argument("--cache", default="/tmp/gmt-dem-tiles")
    args = ap.parse_args()

    cache = Path(args.cache)
    cache.mkdir(parents=True, exist_ok=True)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    tasks = [(lo, la) for la in lat_tiles() for lo in lon_tiles()]
    print(f"[dem] {len(tasks)} tiles, {TILE_SIZE}x{TILE_SIZE}, grid {WIDTH}x{HEIGHT}", flush=True)

    # 1) 并行下载
    t0 = time.time()
    with concurrent.futures.ThreadPoolExecutor(max_workers=args.workers) as pool:
        futs = {pool.submit(download_one, cache, lo, la): (lo, la) for lo, la in tasks}
        done = 0
        for fut in concurrent.futures.as_completed(futs):
            lo, la = futs[fut]
            fut.result()
            done += 1
            if done % 6 == 0 or done == len(tasks):
                print(f"[dem] downloaded {done}/{len(tasks)} ({time.time() - t0:.0f}s)", flush=True)

    # 2) 拼接（先写临时文件，成功后原子替换）
    tmp_bin = OUT_BIN.with_suffix(".bin.part")
    grid = np.memmap(tmp_bin, dtype="<i2", mode="w+", shape=(HEIGHT, WIDTH))
    t1 = time.time()
    for idx, (lo, la) in enumerate(tasks, 1):
        fn = cache / f"{tile_name(lo, la)}.earth_relief_01m_g.jp2"
        with Image.open(fn) as im:
            a = np.array(im, dtype=np.int32)
        if a.shape != (TILE_SIZE, TILE_SIZE):
            raise RuntimeError(f"unexpected tile shape {a.shape} for {fn.name}")
        # raw uint16 -> signed int16 (elevation * 2)
        a = (a - 32768).astype("<i2")
        # 瓦片覆盖 lon0..lon0+30, lat0..lat0+30；JP2 行 0 = 北
        col0 = int((lo - LON0) * 60)
        top_lat = la + TILE_DEG
        row0 = int((LAT1 - top_lat) * 60)
        grid[row0:row0 + TILE_SIZE, col0:col0 + TILE_SIZE] = a
        if idx % 12 == 0 or idx == len(tasks):
            grid.flush()
            print(f"[dem] stitched {idx}/{len(tasks)} ({time.time() - t1:.0f}s)", flush=True)
    grid.flush()
    del grid
    os.replace(tmp_bin, OUT_BIN)

    meta = {
        "source": "GMT earth_relief_01m_g (SRTM15+ v2.7, 1 arc-minute)",
        "license": "GMT remote data; SRTM15+ (Tozer et al., 2019)",
        "width": WIDTH,
        "height": HEIGHT,
        "west": LON0,
        "east": LON1,
        "north": LAT1,
        "south": LAT0,
        "stepDeg": 1 / 60,
        "row0": "north",
        "dtype": "int16-le",
        "elevationScale": 0.5,
        "bytes": OUT_BIN.stat().st_size,
        "builtAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    OUT_META.write_text(json.dumps(meta, ensure_ascii=False, indent=2))
    print(f"[dem] done: {OUT_BIN} ({OUT_BIN.stat().st_size / 1048576:.1f} MiB)", flush=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:  # noqa: BLE001
        print(f"[dem] FAILED: {exc}", file=sys.stderr)
        sys.exit(1)
