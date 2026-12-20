#!/usr/bin/env python3
"""
Complete, mathematically airtight detection of all periods where Cluster 1 (553)
or Cluster 2 (552) exceeds 36.0°C for at least 5 minutes across the full EmonCMS archive.

Phase 1: Scan full archive at interval=150s with average=1 (bucket mean).
         Any contiguous >= 300s run > 36.0°C MUST completely contain at least one 150s bucket
         whose average is > 36.0°C (we use > 35.8°C as candidate threshold for extra safety).
Phase 2: Fetch full 30-second raw readings (skipmissing=1) for all 4 temperature sensors
         around every candidate window (±3 hours) and compute exact event boundaries,
         durations, ambient context, pre/post temperature deltas, and frozen-sensor checks.
"""

import concurrent.futures
import datetime
import json
import sys
import time
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from config import DATA_DIR, atomic_write_json, get_api_key, get_emoncms_base

API_KEY = get_api_key(required=True)
BASE_URL = get_emoncms_base()
DATA_DIR.mkdir(parents=True, exist_ok=True)

FEEDS = {
    "below_crown": 550,
    "ambient": 551,
    "cluster2": 552,
    "cluster1": 553,
}


def fetch_json(url, retries=5):
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "BeeMonitorAnalyzer/1.0"})
            with urllib.request.urlopen(req, timeout=45) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except Exception:
            if attempt == retries - 1:
                raise
            time.sleep(1.5 * (attempt + 1))


def get_meta(feed_id):
    return fetch_json(f"{BASE_URL}/getmeta.json?id={feed_id}&apikey={API_KEY}")


def scan_chunk_avg(args):
    feed_id, start_s, end_s, interval = args
    url = (
        f"{BASE_URL}/data.json?id={feed_id}"
        f"&start={start_s * 1000}&end={end_s * 1000}"
        f"&interval={interval}&average=1&skipmissing=1&limitinterval=0&apikey={API_KEY}"
    )
    data = fetch_json(url)
    if not isinstance(data, list):
        raise RuntimeError(f"Unexpected response feed {feed_id} [{start_s},{end_s}]: {data}")
    hits = []
    for ts_ms, val in data:
        if val is not None and val > 35.8:
            hits.append((ts_ms // 1000, float(val)))
    return hits, len(data)


def coarse_scan_avg(feed_name, feed_id, interval=150):
    meta = get_meta(feed_id)
    start_t = int(meta["start_time"])
    end_t = int(meta["end_time"])
    chunk_span = 60000 * interval  # ~104 days per chunk
    chunks = []
    t = start_t
    while t < end_t:
        t_next = min(t + chunk_span, end_t)
        chunks.append((feed_id, t, t_next, interval))
        t = t_next

    print(f"[{feed_name}] Scanning {len(chunks)} chunks (interval={interval}s, average=1)...")
    t0 = time.time()
    all_hits = []
    total_pts = 0
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        for hits, n in ex.map(scan_chunk_avg, chunks):
            all_hits.extend(hits)
            total_pts += n
    dedup = sorted(set(all_hits), key=lambda x: x[0])
    print(f"[{feed_name}] Done in {time.time()-t0:.1f}s: {total_pts:,} buckets, {len(dedup):,} >35.8°C")
    return dedup, meta


def merge_windows(timestamps, gap_s=7200, pad_s=10800):
    if not timestamps:
        return []
    ts_sorted = sorted(set(timestamps))
    windows = []
    w_start = ts_sorted[0] - pad_s
    w_end = ts_sorted[0] + pad_s
    for ts in ts_sorted[1:]:
        if ts - pad_s <= w_end + gap_s:
            w_end = max(w_end, ts + pad_s)
        else:
            windows.append((w_start, w_end))
            w_start = ts - pad_s
            w_end = ts + pad_s
    windows.append((w_start, w_end))
    return windows


def fetch_30s_nonnull(feed_id, start_s, end_s):
    """Fetch full 30-second raw readings (skipmissing=1) as sorted list of (ts_s, val)."""
    chunk_span = 50000 * 30
    by_ts = {}
    t = start_s
    while t < end_s:
        t_next = min(t + chunk_span, end_s)
        url = (
            f"{BASE_URL}/data.json?id={feed_id}"
            f"&start={t * 1000}&end={t_next * 1000}"
            f"&interval=30&skipmissing=1&limitinterval=0&apikey={API_KEY}"
        )
        data = fetch_json(url)
        if not isinstance(data, list):
            raise RuntimeError(f"30s fetch error feed {feed_id}: {data}")
        for ts_ms, val in data:
            if val is not None:
                by_ts[ts_ms // 1000] = round(float(val), 2)
        t = t_next
    return sorted(by_ts.items())


def fetch_window(args):
    idx, ws, we = args
    series = {}
    for name, fid in FEEDS.items():
        series[name] = fetch_30s_nonnull(fid, ws, we)
    return idx, ws, we, series


def find_runs_from_nonnull(points, threshold=36.0, max_gap_s=180):
    """
    Given sorted non-null [(ts_s, val), ...], find contiguous runs where val > threshold
    and consecutive reading timestamps are <= max_gap_s apart (normal cadence is 30-120s).
    """
    runs = []
    cur = []
    for ts, v in points:
        if v > threshold:
            if cur and (ts - cur[-1][0] > max_gap_s):
                runs.append(cur)
                cur = [(ts, v)]
            else:
                cur.append((ts, v))
        else:
            if cur:
                runs.append(cur)
                cur = []
    if cur:
        runs.append(cur)

    # Compute typical sample step for estimating covered duration vs fencepost span
    out = []
    for run in runs:
        t0 = run[0][0]
        t1 = run[-1][0]
        span_s = t1 - t0
        vals = [v for _, v in run]
        uniq_vals = sorted(set(vals))
        diffs = [run[i][0] - run[i - 1][0] for i in range(1, len(run))]
        med_step = sorted(diffs)[len(diffs) // 2] if diffs else 60
        max_step = max(diffs) if diffs else 0
        # Check if sensor value is completely frozen/stuck (1 unique value for >= 30 min)
        is_frozen = (len(uniq_vals) == 1 and span_s >= 1800)
        out.append(
            {
                "start_ts": t0,
                "end_ts": t1,
                "start_iso": datetime.datetime.fromtimestamp(t0, datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
                "end_iso": datetime.datetime.fromtimestamp(t1, datetime.timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
                "span_s": span_s,
                "duration_min": round(span_s / 60.0, 1),
                "n_points": len(run),
                "med_step_s": med_step,
                "max_step_s": max_step,
                "min_temp": min(vals),
                "max_temp": max(vals),
                "mean_temp": round(sum(vals) / len(vals), 2),
                "unique_vals": len(uniq_vals),
                "is_frozen": is_frozen,
            }
        )
    return out


def vals_in_range(pts, t_start, t_end):
    return [v for t, v in pts if t_start <= t <= t_end]


def main():
    c1_hits, c1_meta = coarse_scan_avg("cluster1", FEEDS["cluster1"], interval=150)
    c2_hits, c2_meta = coarse_scan_avg("cluster2", FEEDS["cluster2"], interval=150)

    all_ts = [ts for ts, _ in c1_hits] + [ts for ts, _ in c2_hits]
    windows = merge_windows(all_ts, gap_s=7200, pad_s=10800)
    print(f"\nTotal candidate windows (>35.8°C in 150s avg): {len(windows)}")

    t0 = time.time()
    tasks = [(i, ws, we) for i, (ws, we) in enumerate(windows)]
    window_data = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
        for res in ex.map(fetch_window, tasks):
            window_data.append(res)
    window_data.sort(key=lambda x: x[0])
    print(f"Fetched 30s non-null series for {len(windows)} windows in {time.time()-t0:.1f}s\n")

    all_runs = []
    waveforms = {}

    for idx, ws, we, series in window_data:
        c1_runs = find_runs_from_nonnull(series["cluster1"], threshold=36.0, max_gap_s=180)
        c2_runs = find_runs_from_nonnull(series["cluster2"], threshold=36.0, max_gap_s=180)

        window_has_5m = False
        for sensor, runs in [("cluster1", c1_runs), ("cluster2", c2_runs)]:
            for r in runs:
                if r["span_s"] >= 240:  # >= 4 min so we see any borderline 4-5m cases
                    if r["span_s"] >= 300:
                        window_has_5m = True
                    amb_dur = vals_in_range(series["ambient"], r["start_ts"] - 60, r["end_ts"] + 60)
                    crown_dur = vals_in_range(series["below_crown"], r["start_ts"] - 60, r["end_ts"] + 60)
                    c1_dur = vals_in_range(series["cluster1"], r["start_ts"] - 60, r["end_ts"] + 60)
                    c2_dur = vals_in_range(series["cluster2"], r["start_ts"] - 60, r["end_ts"] + 60)
                    amb_win = [v for _, v in series["ambient"]]

                    # Baseline 60-30 min before
                    pre_s = vals_in_range(series[sensor], r["start_ts"] - 3600, r["start_ts"] - 1800)
                    # Post 30-90 min after
                    post_s = vals_in_range(series[sensor], r["end_ts"] + 1800, r["end_ts"] + 5400)

                    # Also check if the sensor was frozen across the window (e.g. 2014-07-18)
                    pre_mean = round(sum(pre_s) / len(pre_s), 2) if pre_s else None
                    post_mean = round(sum(post_s) / len(post_s), 2) if post_s else None
                    amb_mean = round(sum(amb_dur) / len(amb_dur), 2) if amb_dur else None
                    amb_max = max(amb_dur) if amb_dur else None
                    crown_max = max(crown_dur) if crown_dur else None

                    # Check if ambient was ALSO frozen!
                    amb_uniq = len(set(amb_dur)) if amb_dur else 0

                    all_runs.append(
                        {
                            **r,
                            "window_idx": idx,
                            "sensor": sensor,
                            "date_utc": r["start_iso"][:10],
                            "end_date_utc": r["end_iso"][:10],
                            "c1_max": max(c1_dur) if c1_dur else None,
                            "c2_max": max(c2_dur) if c2_dur else None,
                            "crown_max": crown_max,
                            "amb_mean": amb_mean,
                            "amb_max": amb_max,
                            "amb_win_max": max(amb_win) if amb_win else None,
                            "amb_uniq": amb_uniq,
                            "pre_mean": pre_mean,
                            "post_mean": post_mean,
                            "rise_from_pre": round(r["max_temp"] - pre_mean, 2) if pre_mean is not None else None,
                            "drop_to_post": round(r["max_temp"] - post_mean, 2) if post_mean is not None else None,
                        }
                    )

        if window_has_5m:
            # Build unified timestamp list for charting (downsample to 1-min only if window > 12h, else keep raw)
            span_h = (we - ws) / 3600.0
            c1_map = dict(series["cluster1"])
            c2_map = dict(series["cluster2"])
            amb_map = dict(series["ambient"])
            cr_map = dict(series["below_crown"])
            all_t = sorted(set(c1_map) | set(c2_map) | set(amb_map) | set(cr_map))
            if span_h > 16:
                # Keep every 2nd point for very long windows (>16h) to stay compact
                all_t = all_t[::2]
            waveforms[str(idx)] = {
                "window_idx": idx,
                "start_ts": ws,
                "end_ts": we,
                "points": [
                    [t, cr_map.get(t), amb_map.get(t), c2_map.get(t), c1_map.get(t)]
                    for t in all_t
                ],
            }

    all_runs.sort(key=lambda r: (r["start_ts"], r["sensor"]))

    print("=== ALL CONTIGUOUS RUNS >= 4 MINUTES (span_s >= 240s) ===")
    for r in all_runs:
        tag = ">=5m" if r["span_s"] >= 300 else "4-5m"
        frz = " [FROZEN]" if r["is_frozen"] else ""
        print(
            f"[{tag}] {r['start_iso']} -> {r['end_iso'][11:]} ({r['duration_min']:6.1f}m, n={r['n_points']:4d}, step={r['med_step_s']:2d}s) "
            f"| {r['sensor']:8s} | max={r['max_temp']:5.2f}°C "
            f"| amb={str(r['amb_mean']):>5s}/{str(r['amb_max']):>5s}°C "
            f"| crown={str(r['crown_max']):>5s}°C "
            f"| pre={str(r['pre_mean']):>5s} post={str(r['post_mean']):>5s}{frz}"
        )

    runs_5m = [r for r in all_runs if r["span_s"] >= 300]
    borderline = [r for r in all_runs if 240 <= r["span_s"] < 300]
    dates_5m = sorted(set(r["date_utc"] for r in runs_5m))
    # Also check end_date_utc in case an event spans midnight!
    end_dates_extra = sorted(set(r["end_date_utc"] for r in runs_5m) - set(dates_5m))

    print(f"\nTotal runs >= 5 min (span_s >= 300s): {len(runs_5m)}")
    print(f"Borderline runs (4-5 min, 240 <= span_s < 300): {len(borderline)}")
    print(f"Unique start dates (>= 5 min): {len(dates_5m)}")
    print(f"Additional end dates spanning midnight: {end_dates_extra}")
    print("Dates:", dates_5m)

    atomic_write_json(DATA_DIR / "verified_runs_v2.json", all_runs, indent=2)
    atomic_write_json(DATA_DIR / "event_waveforms.json", waveforms)
    print(f"\nSaved verified_runs_v2.json and event_waveforms.json ({len(waveforms)} waveforms)")


if __name__ == "__main__":
    main()
