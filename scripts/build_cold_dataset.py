#!/usr/bin/env python3
"""
Build the Cold Temperatures (<= 10.0°C) analysis dataset from the full 2012-2026
hourly EmonCMS archive for Cluster 1 (553), Cluster 2 (552), Below Crown (550),
and Ambient (551).

Produces:
  - data/cold_analysis.json   (winter season summaries, temp bands, categorized episodes)
  - data/cold_waveforms.json  (hourly waveforms ±24h around each episode for instant charting)
"""

import concurrent.futures
import datetime
import json
import math
import sys
import time
import urllib.request
from collections import defaultdict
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


def fetch_hourly_feed(name, feed_id):
    meta = fetch_json(f"{BASE_URL}/getmeta.json?id={feed_id}&apikey={API_KEY}")
    # Align start/end to exact UTC hour boundaries so all 4 feeds share identical timestamps!
    st = (int(meta["start_time"]) // 3600) * 3600
    en = ((int(meta["end_time"]) // 3600) + 1) * 3600
    interval = 3600
    chunk_span = 60000 * interval
    pts = {}
    t = st
    while t < en:
        t_next = min(t + chunk_span, en)
        url = (
            f"{BASE_URL}/data.json?id={feed_id}&start={t * 1000}&end={t_next * 1000}"
            f"&interval={interval}&average=1&skipmissing=1&limitinterval=0&apikey={API_KEY}"
        )
        data = fetch_json(url)
        if not isinstance(data, list):
            raise RuntimeError(f"Hourly fetch failed for {name}: {data}")
        for ts_ms, val in data:
            if val is not None and math.isfinite(val):
                v = float(val)
                if -30.0 <= v <= 55.0:
                    ts_h = (ts_ms // 3600000) * 3600
                    pts[ts_h] = round(v, 2)
        t = t_next
    return name, pts


def winter_season_label(ts):
    """Map a UTC timestamp to winter season 'YYYY-YY' (Jul-Jun cycle, e.g. Nov 2022 & Feb 2023 -> '2022-23')."""
    dt = datetime.datetime.fromtimestamp(ts, datetime.timezone.utc)
    if dt.month >= 7:
        return f"{dt.year}-{str(dt.year + 1)[2:]}"
    return f"{dt.year - 1}-{str(dt.year)[2:]}"


def is_glitch_hour(val, amb, other_cluster, prev_val, next_val):
    """
    Detect obvious hardware/sensor fault hours when cluster reading <= 10°C:
      1. Exact 0.0°C fault: DS18B20 zero-read / unconnected bus fault (all sensors 0.0 or amb > 2.0°C)
      2. Simultaneous microcontroller reboot floor (~1.1-1.2°C across cluster & ambient together)
      3. Reading significantly colder than ambient (val < amb - 3.0°C)
      4. Impossible thermal drop (< -5°C inside hive when ambient > -4°C)
      5. Single-hour isolated cliff drop (>= 12°C drop from both neighbors)
    """
    if val is None:
        return False
    if val <= -5.0 and (amb is None or amb > -4.0):
        return True
    if abs(val) < 0.02 and (amb is None or amb > 1.5 or abs(amb) < 0.02 or (other_cluster is not None and abs(other_cluster) < 0.02)):
        return True
    if (
        1.05 <= val <= 1.28
        and amb is not None and 1.05 <= amb <= 1.28
        and (other_cluster is None or 1.05 <= other_cluster <= 1.28)
    ):
        return True
    if amb is not None and val < amb - 3.0:
        return True
    if prev_val is not None and next_val is not None:
        if prev_val - val >= 12.0 and next_val - val >= 12.0:
            return True
    return False


def extract_episodes(hourly, all_ts, mode, threshold=10.0, merge_gap_h=6):
    """
    Extract contiguous cold episodes at hourly resolution.
    mode: 'both' (c1<=10 and c2<=10), 'cluster1' (c1<=10), 'cluster2' (c2<=10)
    Merges brief warm blips <= merge_gap_h hours so multi-day cold spells stay clean episodes,
    while recording exact hours <= threshold inside the episode.
    """
    c1_map = hourly["cluster1"]
    c2_map = hourly["cluster2"]
    cr_map = hourly["below_crown"]
    amb_map = hourly["ambient"]

    # Build index for neighbor lookup
    n = len(all_ts)
    hit_hours = []
    for i, ts in enumerate(all_ts):
        v1 = c1_map.get(ts)
        v2 = c2_map.get(ts)
        va = amb_map.get(ts)

        prev1 = c1_map.get(all_ts[i - 1]) if i > 0 and all_ts[i] - all_ts[i - 1] <= 7200 else None
        next1 = c1_map.get(all_ts[i + 1]) if i + 1 < n and all_ts[i + 1] - all_ts[i] <= 7200 else None
        prev2 = c2_map.get(all_ts[i - 1]) if i > 0 and all_ts[i] - all_ts[i - 1] <= 7200 else None
        next2 = c2_map.get(all_ts[i + 1]) if i + 1 < n and all_ts[i + 1] - all_ts[i] <= 7200 else None

        g1 = is_glitch_hour(v1, va, v2, prev1, next1) if v1 is not None and v1 <= threshold else False
        g2 = is_glitch_hour(v2, va, v1, prev2, next2) if v2 is not None and v2 <= threshold else False

        if mode == "both":
            if v1 is not None and v2 is not None and v1 <= threshold and v2 <= threshold:
                hit_hours.append((ts, g1 or g2))
        elif mode == "cluster1":
            if v1 is not None and v1 <= threshold:
                hit_hours.append((ts, g1))
        elif mode == "cluster2":
            if v2 is not None and v2 <= threshold:
                hit_hours.append((ts, g2))

    # Group into episodes with gap <= merge_gap_h hours
    groups = []
    for ts, is_g in hit_hours:
        if groups and (ts - groups[-1][-1][0]) <= merge_gap_h * 3600:
            groups[-1].append((ts, is_g))
        else:
            groups.append([(ts, is_g)])

    episodes = []
    for idx, grp in enumerate(groups):
        t_start = grp[0][0]
        t_end = grp[-1][0]
        hours_le10 = len(grp)
        glitch_hours = sum(1 for _, g in grp if g)
        valid_hours = hours_le10 - glitch_hours

        # Gather all sensor readings across the episode's hit hours
        c1_vals = [c1_map[t] for t, g in grp if t in c1_map]
        c2_vals = [c2_map[t] for t, g in grp if t in c2_map]
        cr_vals = [cr_map[t] for t, _ in grp if t in cr_map]
        amb_vals = [amb_map[t] for t, _ in grp if t in amb_map]

        # Also clean values excluding glitch hours
        c1_clean = [c1_map[t] for t, g in grp if not g and t in c1_map]
        c2_clean = [c2_map[t] for t, g in grp if not g and t in c2_map]
        amb_clean = [amb_map[t] for t, g in grp if not g and t in amb_map]

        # Determine if whole episode is a sensor glitch
        is_glitch = (valid_hours == 0) or (glitch_hours / hours_le10 >= 0.7)

        # Compute min/mean using clean values if available, else raw
        use_c1 = c1_clean if c1_clean else c1_vals
        use_c2 = c2_clean if c2_clean else c2_vals
        use_amb = amb_clean if amb_clean else amb_vals

        min_c1 = min(use_c1) if use_c1 else None
        mean_c1 = round(sum(use_c1) / len(use_c1), 2) if use_c1 else None
        min_c2 = min(use_c2) if use_c2 else None
        mean_c2 = round(sum(use_c2) / len(use_c2), 2) if use_c2 else None
        min_amb = min(use_amb) if use_amb else None
        mean_amb = round(sum(use_amb) / len(use_amb), 2) if use_amb else None
        min_cr = min(cr_vals) if cr_vals else None

        # Core temp = max(c1, c2) at each hour
        core_vals = []
        dt_vals = []
        for t, g in grp:
            if not is_glitch and g:
                continue
            v1, v2, va = c1_map.get(t), c2_map.get(t), amb_map.get(t)
            cands = [v for v in (v1, v2) if v is not None]
            if cands:
                core = max(cands)
                core_vals.append(core)
                if va is not None:
                    dt_vals.append(core - va)

        min_core = min(core_vals) if core_vals else None
        mean_core = round(sum(core_vals) / len(core_vals), 2) if core_vals else None
        mean_dt = round(sum(dt_vals) / len(dt_vals), 2) if dt_vals else None

        # Other sensor warmth (for single-sensor modes)
        other_vals = use_c2 if mode == "cluster1" else (use_c1 if mode == "cluster2" else [])
        other_mean = round(sum(other_vals) / len(other_vals), 2) if other_vals else None

        # Classify episode
        start_dt = datetime.datetime.fromtimestamp(t_start, datetime.timezone.utc)
        end_dt = datetime.datetime.fromtimestamp(t_end, datetime.timezone.utc)
        month = start_dt.month

        dt_str = f"{mean_dt:+.1f}°C" if mean_dt is not None else "N/A"
        amb_str = f"{min_amb:.1f}°C" if min_amb is not None else "N/A"
        core_str = f"{min_core:.1f}°C" if min_core is not None else "N/A"

        if is_glitch:
            category = "sensor_glitch"
            note = "Zero-read (0.0°C), reboot drop (1.1–1.2°C), or reading below ambient"
        elif mode != "both" and other_mean is not None and other_mean >= 13.0:
            category = "cluster_shifted"
            other_name = "Cluster 2" if mode == "cluster1" else "Cluster 1"
            cur_min = min(use_c1 if mode == "cluster1" else use_c2)
            note = f"Cluster active on {other_name} (avg {other_mean:.1f}°C) while this probe chilled to {cur_min:.1f}°C"
        elif min_core is not None and (min_core <= 2.0 or (mean_dt is not None and mean_dt < 2.5)):
            category = "deep_chill_low_heat"
            note = f"Both probes near ambient (min core {core_str}, ΔT {dt_str}) — severe cold or cluster off both sensors"
        elif min_core is not None and min_core <= 6.0:
            category = "severe_cold_snap"
            note = f"Cold snap pushed core to {core_str} (ambient min {amb_str}, ΔT {dt_str})"
        else:
            category = "moderate_cold_dip"
            note = f"Cluster dipped to {core_str} (ambient min {amb_str}, ΔT {dt_str})"

        span_h = round((t_end - t_start) / 3600.0 + 1.0, 1)
        ep_id = f"{mode}_{t_start}"

        episodes.append(
            {
                "id": ep_id,
                "mode": mode,
                "winter": winter_season_label(t_start),
                "start_ts": t_start,
                "end_ts": t_end,
                "start_date": start_dt.strftime("%Y-%m-%d"),
                "end_date": end_dt.strftime("%Y-%m-%d"),
                "start_iso": start_dt.strftime("%Y-%m-%d %H:%M"),
                "end_iso": end_dt.strftime("%Y-%m-%d %H:%M"),
                "month": month,
                "hours_le10": hours_le10,
                "valid_hours": valid_hours,
                "span_hours": span_h,
                "min_c1": min_c1,
                "mean_c1": mean_c1,
                "min_c2": min_c2,
                "mean_c2": mean_c2,
                "min_core": min_core,
                "mean_core": mean_core,
                "min_amb": min_amb,
                "mean_amb": mean_amb,
                "min_crown": min_cr,
                "mean_dt": mean_dt,
                "is_glitch": is_glitch,
                "category": category,
                "note": note,
            }
        )
    return episodes


def main():
    t0 = time.time()
    print("Fetching hourly archive for Cold Temperature analysis...")
    hourly = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:
        futs = [ex.submit(fetch_hourly_feed, name, fid) for name, fid in FEEDS.items()]
        for fut in concurrent.futures.as_completed(futs):
            name, pts = fut.result()
            hourly[name] = pts
    print(f"Fetched 4 feeds in {time.time() - t0:.1f}s")

    all_ts = sorted(set().union(*(d.keys() for d in hourly.values())))
    c1_map = hourly["cluster1"]
    c2_map = hourly["cluster2"]
    cr_map = hourly["below_crown"]
    amb_map = hourly["ambient"]

    # Build winter season summaries & temperature distribution bands (excluding glitches)
    n = len(all_ts)
    winter_stats = defaultdict(
        lambda: {
            "total_hours": 0,
            "both_le10_h": 0,
            "both_le5_h": 0,
            "both_le0_h": 0,
            "c1_only_le10_h": 0,
            "c2_only_le10_h": 0,
            "c1_le10_h": 0,
            "c2_le10_h": 0,
            "glitch_h": 0,
            "min_c1": None,
            "min_c2": None,
            "min_core": None,
            "min_amb": None,
            "min_core_date": None,
            "min_amb_date": None,
        }
    )

    bands = {
        "both": {"8_10": 0, "5_8": 0, "2_5": 0, "0_2": 0, "le_0": 0},
        "cluster1": {"8_10": 0, "5_8": 0, "2_5": 0, "0_2": 0, "le_0": 0},
        "cluster2": {"8_10": 0, "5_8": 0, "2_5": 0, "0_2": 0, "le_0": 0},
    }

    def add_band(bucket, v):
        if v <= 0.0:
            bucket["le_0"] += 1
        elif v <= 2.0:
            bucket["0_2"] += 1
        elif v <= 5.0:
            bucket["2_5"] += 1
        elif v <= 8.0:
            bucket["5_8"] += 1
        elif v <= 10.0:
            bucket["8_10"] += 1

    # Daily cold scatter points (valid days where min core <= 14°C)
    daily_cold = defaultdict(lambda: {"core_min": 99.0, "amb_at_min": None, "dt_sum": 0.0, "dt_n": 0, "c1_min": 99.0, "c2_min": 99.0})

    coldest_valid_c1 = (99.0, None)
    coldest_valid_c2 = (99.0, None)
    coldest_valid_core = (99.0, None)
    coldest_valid_amb = (99.0, None)

    for i, ts in enumerate(all_ts):
        v1 = c1_map.get(ts)
        v2 = c2_map.get(ts)
        va = amb_map.get(ts)
        w = winter_season_label(ts)
        ws = winter_stats[w]
        ws["total_hours"] += 1

        prev1 = c1_map.get(all_ts[i - 1]) if i > 0 and all_ts[i] - all_ts[i - 1] <= 7200 else None
        next1 = c1_map.get(all_ts[i + 1]) if i + 1 < n and all_ts[i + 1] - all_ts[i] <= 7200 else None
        prev2 = c2_map.get(all_ts[i - 1]) if i > 0 and all_ts[i] - all_ts[i - 1] <= 7200 else None
        next2 = c2_map.get(all_ts[i + 1]) if i + 1 < n and all_ts[i + 1] - all_ts[i] <= 7200 else None

        g1 = is_glitch_hour(v1, va, v2, prev1, next1) if v1 is not None and v1 <= 10.0 else False
        g2 = is_glitch_hour(v2, va, v1, prev2, next2) if v2 is not None and v2 <= 10.0 else False
        if g1 or g2:
            ws["glitch_h"] += 1

        dstr = datetime.datetime.fromtimestamp(ts, datetime.timezone.utc).strftime("%Y-%m-%d")

        if va is not None and va > -20.0 and not ((g1 or g2) and (abs(va) < 0.02 or 1.05 <= va <= 1.28)):
            if ws["min_amb"] is None or va < ws["min_amb"]:
                ws["min_amb"] = va
                ws["min_amb_date"] = dstr
            if va < coldest_valid_amb[0]:
                coldest_valid_amb = (va, dstr)

        c1_ok = v1 is not None and not g1
        c2_ok = v2 is not None and not g2

        if c1_ok:
            if ws["min_c1"] is None or v1 < ws["min_c1"]:
                ws["min_c1"] = v1
            if v1 < coldest_valid_c1[0]:
                coldest_valid_c1 = (v1, dstr)
            if v1 <= 10.0:
                ws["c1_le10_h"] += 1
                add_band(bands["cluster1"], v1)

        if c2_ok:
            if ws["min_c2"] is None or v2 < ws["min_c2"]:
                ws["min_c2"] = v2
            if v2 < coldest_valid_c2[0]:
                coldest_valid_c2 = (v2, dstr)
            if v2 <= 10.0:
                ws["c2_le10_h"] += 1
                add_band(bands["cluster2"], v2)

        if c1_ok and c2_ok:
            core = max(v1, v2)
            if ws["min_core"] is None or core < ws["min_core"]:
                ws["min_core"] = core
                ws["min_core_date"] = dstr
            if core < coldest_valid_core[0]:
                coldest_valid_core = (core, dstr)

            if v1 <= 10.0 and v2 <= 10.0:
                ws["both_le10_h"] += 1
                add_band(bands["both"], core)
                if core <= 5.0:
                    ws["both_le5_h"] += 1
                if core <= 0.0:
                    ws["both_le0_h"] += 1
            elif v1 <= 10.0:
                ws["c1_only_le10_h"] += 1
            elif v2 <= 10.0:
                ws["c2_only_le10_h"] += 1

            if core <= 14.0 and va is not None:
                dc = daily_cold[dstr]
                if core < dc["core_min"]:
                    dc["core_min"] = core
                    dc["amb_at_min"] = va
                dc["c1_min"] = min(dc["c1_min"], v1)
                dc["c2_min"] = min(dc["c2_min"], v2)
                dc["dt_sum"] += core - va
                dc["dt_n"] += 1

    # Extract episodes for all three modes
    ep_both = extract_episodes(hourly, all_ts, "both", threshold=10.0, merge_gap_h=6)
    ep_c1 = extract_episodes(hourly, all_ts, "cluster1", threshold=10.0, merge_gap_h=6)
    ep_c2 = extract_episodes(hourly, all_ts, "cluster2", threshold=10.0, merge_gap_h=6)

    print(f"Episodes extracted: both={len(ep_both)} (valid={sum(not e['is_glitch'] for e in ep_both)}), "
          f"cluster1={len(ep_c1)} (valid={sum(not e['is_glitch'] for e in ep_c1)}), "
          f"cluster2={len(ep_c2)} (valid={sum(not e['is_glitch'] for e in ep_c2)})")

    # Build waveforms for episodes (keep all 'both' episodes + top/significant single-sensor episodes >= 6h or glitch-free)
    # To keep cold_waveforms.json compact (<1.5MB), store hourly arrays for all 'both' episodes
    # AND for single-sensor episodes, store 2-hour or hourly arrays if <= 14 days (or daily/3h if huge).
    # Actually, let's check how many unique hours are needed across all episodes!
    waveforms = {}
    all_eps_for_wf = ep_both + [e for e in ep_c1 if e["hours_le10"] >= 4 or e["is_glitch"]] + [e for e in ep_c2 if e["hours_le10"] >= 6]
    # Also keep every episode id so clicking ANY row works — for short ones, ±24h is tiny (~50 pts)
    for ep in ep_both + ep_c1 + ep_c2:
        pad_s = 24 * 3600
        ws_t = ep["start_ts"] - pad_s
        we_t = ep["end_ts"] + pad_s
        span_h = (we_t - ws_t) / 3600.0
        # Subsample step for very long multi-week episodes so payload stays trim
        step_s = 3600 if span_h <= 240 else (7200 if span_h <= 600 else 10800)
        pts = []
        t = ws_t - (ws_t % step_s)
        while t <= we_t:
            v1 = c1_map.get(t)
            v2 = c2_map.get(t)
            vc = cr_map.get(t)
            va = amb_map.get(t)
            if v1 is not None or v2 is not None or va is not None:
                pts.append([t, vc, va, v2, v1])
            t += step_s
        waveforms[ep["id"]] = pts

    # Winter seasons sorted chronologically
    winters_list = []
    for w in sorted(winter_stats.keys()):
        row = {"winter": w, **winter_stats[w]}
        winters_list.append(row)

    # Cold scatter points
    cold_scatter = []
    for dstr in sorted(daily_cold.keys()):
        dc = daily_cold[dstr]
        if dc["dt_n"] > 0 and dc["amb_at_min"] is not None:
            cold_scatter.append([
                round(dc["amb_at_min"], 2),
                round(dc["core_min"], 2),
                round(dc["dt_sum"] / dc["dt_n"], 2),
                dstr,
                winter_season_label(int(datetime.datetime.strptime(dstr, "%Y-%m-%d").replace(tzinfo=datetime.timezone.utc).timestamp())),
            ])

    valid_both = [e for e in ep_both if not e["is_glitch"]]
    longest_both = max(valid_both, key=lambda e: e["valid_hours"], default=None)

    summary = {
        "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "threshold_c": 10.0,
        "totals": {
            "both_episodes_valid": len(valid_both),
            "both_episodes_glitch": sum(1 for e in ep_both if e["is_glitch"]),
            "c1_episodes_valid": sum(1 for e in ep_c1 if not e["is_glitch"]),
            "c2_episodes_valid": sum(1 for e in ep_c2 if not e["is_glitch"]),
            "both_hours_le10": sum(w["both_le10_h"] for w in winters_list),
            "both_hours_le5": sum(w["both_le5_h"] for w in winters_list),
            "both_hours_le0": sum(w["both_le0_h"] for w in winters_list),
            "c1_hours_le10": sum(w["c1_le10_h"] for w in winters_list),
            "c2_hours_le10": sum(w["c2_le10_h"] for w in winters_list),
            "coldest_c1": {"temp": coldest_valid_c1[0], "date": coldest_valid_c1[1]},
            "coldest_c2": {"temp": coldest_valid_c2[0], "date": coldest_valid_c2[1]},
            "coldest_core": {"temp": coldest_valid_core[0], "date": coldest_valid_core[1]},
            "coldest_amb": {"temp": coldest_valid_amb[0], "date": coldest_valid_amb[1]},
            "longest_both_spell": {
                "start": longest_both["start_date"],
                "end": longest_both["end_date"],
                "hours": longest_both["valid_hours"],
                "min_core": longest_both["min_core"],
            } if longest_both else None,
        },
        "winters": winters_list,
        "bands": bands,
        "cold_scatter": cold_scatter,
        "episodes": {
            "both": ep_both,
            "cluster1": ep_c1,
            "cluster2": ep_c2,
        },
    }

    atomic_write_json(DATA_DIR / "cold_analysis.json", summary)
    atomic_write_json(DATA_DIR / "cold_waveforms.json", waveforms)

    print("\n=== WINTER SEASON SUMMARY (VALID HOURS <= 10°C) ===")
    for w in winters_list:
        print(
            f"  {w['winter']}: Both<=10={w['both_le10_h']:4d}h (<=5:{w['both_le5_h']:3d}h, <=0:{w['both_le0_h']:2d}h) "
            f"| C1-only={w['c1_only_le10_h']:3d}h | C2-only={w['c2_only_le10_h']:4d}h "
            f"| minCore={str(w['min_core']):>5s}°C ({str(w['min_core_date']):10s}) "
            f"| minAmb={str(w['min_amb']):>5s}°C | glitches={w['glitch_h']:3d}h"
        )

    print("\n=== TOP 20 LONGEST VALID 'BOTH <= 10°C' EPISODES ===")
    for e in sorted(valid_both, key=lambda x: -x["valid_hours"])[:20]:
        dts = f"{e['mean_dt']:+5.1f}" if e["mean_dt"] is not None else "  N/A"
        print(
            f"  {e['start_iso']} -> {e['end_iso']} ({e['valid_hours']:4d}h) "
            f"| minC1={e['min_c1']:5.1f} minC2={e['min_c2']:5.1f} minCore={e['min_core']:5.1f} "
            f"| minAmb={str(e['min_amb']):>5s} ΔT={dts}°C | {e['category']}"
        )


if __name__ == "__main__":
    main()
