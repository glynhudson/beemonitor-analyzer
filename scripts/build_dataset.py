#!/usr/bin/env python3
"""
Step 3: Download the full 2012-2026 hourly archive for all 5 BeeMonitor feeds
and compute rich seasonal analytics datasets + classified >36°C swarm/heatwave events.
"""

import concurrent.futures
import datetime
import json
import math
import statistics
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
    "battery": 554,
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
    st = int(meta["start_time"])
    en = int(meta["end_time"])
    interval = 3600
    # 60,000 hours = ~6.8 years per chunk -> only 3 chunks!
    chunk_span = 60000 * interval
    chunks = []
    t = st
    while t < en:
        t_next = min(t + chunk_span, en)
        chunks.append((feed_id, t, t_next))
        t = t_next

    pts = {}
    for fid, s, e in chunks:
        url = (
            f"{BASE_URL}/data.json?id={fid}"
            f"&start={s * 1000}&end={e * 1000}"
            f"&interval={interval}&average=1&skipmissing=1&limitinterval=0&apikey={API_KEY}"
        )
        data = fetch_json(url)
        if not isinstance(data, list):
            raise RuntimeError(f"Hourly fetch failed for {name}: {data}")
        for ts_ms, val in data:
            if val is not None and math.isfinite(val):
                v = float(val)
                # Filter obvious hardware spikes (-40..60 for temp, 0..20 for battery)
                if name == "battery":
                    if 0.0 <= v <= 20.0:
                        pts[ts_ms // 1000] = round(v, 3)
                else:
                    if -30.0 <= v <= 55.0:
                        pts[ts_ms // 1000] = round(v, 2)
    return name, meta, pts


def percentile(sorted_vals, p):
    if not sorted_vals:
        return None
    k = (len(sorted_vals) - 1) * p
    f = math.floor(k)
    c = math.ceil(k)
    if f == c:
        return round(sorted_vals[int(k)], 2)
    return round(sorted_vals[f] * (c - k) + sorted_vals[c] * (k - f), 2)


def classify_event_day(runs_on_day, daily_row):
    """
    Classify a >=5-min >36°C event date into:
      - sensor_frozen: held identical value for >= 30 min (2014-07-18/19)
      - likely_heatwave: high ambient (>=28.5°C peak or >=27.5°C mean) AND high crown (>=34°C),
                         OR very hot ambient (>=30°C)
      - warm_day_ambiguous: warm ambient (25.0–28.5°C) where either heat stress or warm-day swarm is possible
      - likely_swarm: moderate/cool ambient (<25.0°C) or sharp localized cluster spike well above crown/ambient
    """
    if any(r.get("is_frozen") for r in runs_on_day):
        return "sensor_frozen", "Cluster 2 held exact 36.75°C for ~24h including overnight (15.6°C ambient)"

    amb_max = max((r["amb_max"] for r in runs_on_day if r["amb_max"] is not None), default=None)
    amb_mean = max((r["amb_mean"] for r in runs_on_day if r["amb_mean"] is not None), default=None)
    crown_max = max((r["crown_max"] for r in runs_on_day if r["crown_max"] is not None), default=None)
    total_dur = sum(r["duration_min"] for r in runs_on_day)
    max_temp = max(r["max_temp"] for r in runs_on_day)
    # Also check daily ambient max from hourly data
    day_amb_max = daily_row.get("amb_max") if daily_row else None
    eff_amb = max(v for v in [amb_max, day_amb_max] if v is not None) if (amb_max or day_amb_max) else 20.0

    # Strong heatwave signature: very hot ambient (>=29°C) or hot ambient (>=27.5°C) with very hot crown (>=34°C)
    if (amb_mean is not None and amb_mean >= 28.0) or (eff_amb >= 30.0 and (crown_max or 0) >= 34.0):
        reason = f"Hot ambient ({amb_mean:.1f}°C avg / {eff_amb:.1f}°C peak)"
        if crown_max and crown_max >= 34.0:
            reason += f" & hot crown ({crown_max:.1f}°C)"
        return "likely_heatwave", reason

    # Classic swarm signature: cool/mild ambient (<25.0°C) and crown noticeably cooler than cluster
    if (amb_mean is not None and amb_mean < 24.5) and (crown_max is None or crown_max < 31.0):
        reason = f"Mild ambient ({amb_mean:.1f}°C) & cool crown ({crown_max:.1f}°C) — strong swarm thermal spike"
        return "likely_swarm", reason

    # Check sharp transient swarm spike even on a warm afternoon (duration < 60m & crown < 34°C & amb < 27.5°C)
    if (amb_mean is not None and amb_mean < 27.5) and total_dur <= 60 and (crown_max is None or crown_max < 34.0):
        reason = f"Brief localized spike ({total_dur:.0f} min) on warm day (amb {amb_mean:.1f}°C, crown {crown_max:.1f}°C)"
        return "warm_day_possible_swarm", reason

    reason = f"Warm/hot conditions (amb {amb_mean:.1f}°C avg / {eff_amb:.1f}°C peak, crown {crown_max:.1f}°C)"
    return "warm_day_possible_heat", reason


def main():
    t0 = time.time()
    print("Downloading full 2012-2026 hourly archive for 5 feeds...")
    hourly = {}
    metas = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
        futs = [ex.submit(fetch_hourly_feed, name, fid) for name, fid in FEEDS.items()]
        for fut in concurrent.futures.as_completed(futs):
            name, meta, pts = fut.result()
            hourly[name] = pts
            metas[name] = meta
            print(f"  {name:12s}: {len(pts):,} hourly points")
    print(f"Downloaded all 5 hourly feeds in {time.time()-t0:.1f}s")

    # Group by UTC date (YYYY-MM-DD)
    all_ts = sorted(set().union(*(d.keys() for d in hourly.values())))
    by_day = defaultdict(lambda: {k: [] for k in FEEDS})
    # For diurnal profiles by season (DJF=Winter, MAM=Spring, JJA=Summer, SON=Autumn) & month
    diurnal_month = defaultdict(lambda: defaultdict(lambda: {k: [] for k in FEEDS}))

    for ts in all_ts:
        dt = datetime.datetime.fromtimestamp(ts, datetime.timezone.utc)
        dstr = dt.strftime("%Y-%m-%d")
        m = dt.month
        h = dt.hour
        for k in FEEDS:
            v = hourly[k].get(ts)
            if v is not None:
                by_day[dstr][k].append(v)
                diurnal_month[m][h][k].append(v)

    # Build daily records
    daily_records = []
    daily_by_date = {}
    # For DOY climatology (1..366)
    doy_buckets = defaultdict(lambda: defaultdict(list))
    # For monthly aggregates per year
    ym_buckets = defaultdict(lambda: defaultdict(list))
    # For yearly metrics
    year_days = defaultdict(list)

    for dstr in sorted(by_day.keys()):
        dt = datetime.datetime.strptime(dstr, "%Y-%m-%d")
        year = dt.year
        month = dt.month
        doy = dt.timetuple().tm_yday
        bucket = by_day[dstr]

        def stats(arr):
            if not arr:
                return None, None, None
            return round(min(arr), 2), round(sum(arr) / len(arr), 2), round(max(arr), 2)

        c1_min, c1_avg, c1_max = stats(bucket["cluster1"])
        c2_min, c2_avg, c2_max = stats(bucket["cluster2"])
        cr_min, cr_avg, cr_max = stats(bucket["below_crown"])
        am_min, am_avg, am_max = stats(bucket["ambient"])
        bt_min, bt_avg, bt_max = stats(bucket["battery"])

        # Core cluster temp = max of available cluster1 & cluster2 daily averages
        cluster_avgs = [x for x in (c1_avg, c2_avg) if x is not None]
        core_avg = round(max(cluster_avgs), 2) if cluster_avgs else None
        # Heating effort = core_avg - am_avg
        delta_t = round(core_avg - am_avg, 2) if (core_avg is not None and am_avg is not None) else None
        # Cluster stability (daily swing of whichever cluster is warmer)
        if c1_avg is not None and (c2_avg is None or c1_avg >= c2_avg):
            core_range = round(c1_max - c1_min, 2) if (c1_max is not None and c1_min is not None) else None
        elif c2_avg is not None:
            core_range = round(c2_max - c2_min, 2) if (c2_max is not None and c2_min is not None) else None
        else:
            core_range = None

        rec = {
            "d": dstr,
            "y": year,
            "m": month,
            "doy": doy,
            "c1": c1_avg,
            "c1_min": c1_min,
            "c1_max": c1_max,
            "c2": c2_avg,
            "c2_min": c2_min,
            "c2_max": c2_max,
            "cr": cr_avg,
            "cr_max": cr_max,
            "amb": am_avg,
            "amb_min": am_min,
            "amb_max": am_max,
            "bat": bt_avg,
            "core": core_avg,
            "dt": delta_t,
            "rng": core_range,
        }
        daily_records.append(rec)
        daily_by_date[dstr] = rec
        year_days[year].append(rec)

        for key, val in [
            ("c1", c1_avg),
            ("c2", c2_avg),
            ("cr", cr_avg),
            ("amb", am_avg),
            ("bat", bt_avg),
            ("core", core_avg),
            ("dt", delta_t),
        ]:
            if val is not None:
                doy_buckets[doy][key].append(val)
                ym_buckets[f"{year}-{month:02d}"][key].append(val)

    # Build 366-day climatology (p10, p25, mean, p75, p90)
    climatology = []
    for doy in range(1, 367):
        row = {"doy": doy}
        for key in ["c1", "c2", "cr", "amb", "bat", "core", "dt"]:
            vals = sorted(doy_buckets[doy][key])
            if vals:
                row[f"{key}_mean"] = round(sum(vals) / len(vals), 2)
                row[f"{key}_p10"] = percentile(vals, 0.10)
                row[f"{key}_p25"] = percentile(vals, 0.25)
                row[f"{key}_p75"] = percentile(vals, 0.75)
                row[f"{key}_p90"] = percentile(vals, 0.90)
            else:
                for sfx in ("mean", "p10", "p25", "p75", "p90"):
                    row[f"{key}_{sfx}"] = None
        climatology.append(row)

    # Build diurnal profiles by season & month
    seasons_def = {
        "winter": [12, 1, 2],
        "spring": [3, 4, 5],
        "summer": [6, 7, 8],
        "autumn": [9, 10, 11],
    }
    diurnal_seasons = {}
    for sname, months in seasons_def.items():
        hours_out = []
        for h in range(24):
            row = {"hour": h}
            for k in ["cluster1", "cluster2", "below_crown", "ambient", "battery"]:
                vals = []
                for m in months:
                    vals.extend(diurnal_month[m][h][k])
                row[k] = round(sum(vals) / len(vals), 2) if vals else None
            hours_out.append(row)
        diurnal_seasons[sname] = hours_out

    diurnal_by_month = {}
    for m in range(1, 13):
        hours_out = []
        for h in range(24):
            row = {"hour": h}
            for k in ["cluster1", "cluster2", "below_crown", "ambient", "battery"]:
                vals = diurnal_month[m][h][k]
                row[k] = round(sum(vals) / len(vals), 2) if vals else None
            hours_out.append(row)
        diurnal_by_month[str(m)] = hours_out

    # Monthly matrix for heatmap & multi-year trend
    monthly_summary = []
    for ym in sorted(ym_buckets.keys()):
        y, m = map(int, ym.split("-"))
        row = {"ym": ym, "y": y, "m": m}
        for key in ["c1", "c2", "cr", "amb", "bat", "core", "dt"]:
            vals = ym_buckets[ym][key]
            row[key] = round(sum(vals) / len(vals), 2) if vals else None
        monthly_summary.append(row)

    # Brood-rearing phenology & yearly summary
    # Brood rearing: sustained (at least 5 consecutive days) with core_avg >= 32.0°C
    yearly_phenology = []
    for y in sorted(year_days.keys()):
        days = sorted(year_days[y], key=lambda r: r["doy"])
        brood_days = [r for r in days if r["core"] is not None and r["core"] >= 32.0]

        # Find first and last 5-day streak of core >= 32.0°C
        streak = 0
        onset = None
        last_streak_end = None
        for r in days:
            if r["core"] is not None and r["core"] >= 32.0:
                streak += 1
                if streak == 5 and onset is None:
                    # onset is 4 days earlier
                    onset_idx = days.index(r) - 4
                    onset = days[max(0, onset_idx)]["d"]
                if streak >= 5:
                    last_streak_end = r["d"]
            else:
                streak = 0

        core_vals = [r["core"] for r in days if r["core"] is not None]
        amb_vals = [r["amb"] for r in days if r["amb"] is not None]
        amb_maxs = [r["amb_max"] for r in days if r["amb_max"] is not None]
        amb_mins = [r["amb_min"] for r in days if r["amb_min"] is not None]
        c1_mins = [r["c1_min"] for r in days if r["c1_min"] is not None]
        c2_mins = [r["c2_min"] for r in days if r["c2_min"] is not None]
        dt_vals = [r["dt"] for r in days if r["dt"] is not None]
        hot_days = sum(1 for r in days if r["amb_max"] is not None and r["amb_max"] >= 28.0)

        yearly_phenology.append(
            {
                "year": y,
                "days_recorded": len(days),
                "brood_days": len(brood_days),
                "brood_onset": onset,
                "brood_end": last_streak_end,
                "core_mean": round(sum(core_vals) / len(core_vals), 2) if core_vals else None,
                "core_min": round(min(core_vals), 2) if core_vals else None,
                "core_max": round(max(core_vals), 2) if core_vals else None,
                "amb_mean": round(sum(amb_vals) / len(amb_vals), 2) if amb_vals else None,
                "amb_min": round(min(amb_mins), 2) if amb_mins else None,
                "amb_max": round(max(amb_maxs), 2) if amb_maxs else None,
                "delta_t_mean": round(sum(dt_vals) / len(dt_vals), 2) if dt_vals else None,
                "hot_days_28c": hot_days,
            }
        )

    # Process & classify all verified >= 5 minute >36°C events!
    with open(DATA_DIR / "verified_runs_v2.json") as f:
        raw_runs = json.load(f)
    runs_5m = [r for r in raw_runs if r["span_s"] >= 300]

    by_event_date = defaultdict(list)
    for r in runs_5m:
        by_event_date[r["date_utc"]].append(r)

    event_dates = []
    for dstr in sorted(by_event_date.keys()):
        druns = sorted(by_event_date[dstr], key=lambda x: x["start_ts"])
        daily_row = daily_by_date.get(dstr)
        cat, reason = classify_event_day(druns, daily_row)

        sensors = sorted(set(r["sensor"] for r in druns))
        # Total unique time covered across runs (merge overlapping c1/c2 intervals)
        intervals = sorted((r["start_ts"], r["end_ts"]) for r in druns)
        merged_iv = []
        for s, e in intervals:
            if merged_iv and s <= merged_iv[-1][1]:
                merged_iv[-1] = (merged_iv[-1][0], max(merged_iv[-1][1], e))
            else:
                merged_iv.append((s, e))
        total_union_min = round(sum(e - s for s, e in merged_iv) / 60.0, 1)
        longest_run_min = max(r["duration_min"] for r in druns)

        c1_runs_d = [r for r in druns if r["sensor"] == "cluster1"]
        c2_runs_d = [r for r in druns if r["sensor"] == "cluster2"]
        c1_peak = max((r["max_temp"] for r in c1_runs_d), default=None)
        c2_peak = max((r["max_temp"] for r in c2_runs_d), default=None)
        overall_peak = max(r["max_temp"] for r in druns)
        amb_means = [r["amb_mean"] for r in druns if r["amb_mean"] is not None]
        amb_maxs = [r["amb_max"] for r in druns if r["amb_max"] is not None]
        crown_maxs = [r["crown_max"] for r in druns if r["crown_max"] is not None]

        first_start = druns[0]["start_iso"][11:16]
        last_end = max(druns, key=lambda x: x["end_ts"])["end_iso"][11:16]
        spans_next_day = any(r["end_date_utc"] != dstr for r in druns)

        event_dates.append(
            {
                "date": dstr,
                "year": int(dstr[:4]),
                "month": int(dstr[5:7]),
                "window_idx": druns[0]["window_idx"],
                "sensors": sensors,
                "sensors_label": "Both (C1 & C2)" if len(sensors) == 2 else ("Cluster 1" if sensors[0] == "cluster1" else "Cluster 2"),
                "start_utc": first_start,
                "end_utc": last_end + (" (+1d)" if spans_next_day else ""),
                "longest_run_min": longest_run_min,
                "total_above_36_min": total_union_min,
                "n_episodes": len(merged_iv),
                "peak_temp": overall_peak,
                "c1_peak": c1_peak,
                "c2_peak": c2_peak,
                "amb_mean": round(sum(amb_means) / len(amb_means), 1) if amb_means else None,
                "amb_max": max(amb_maxs) if amb_maxs else None,
                "day_amb_max": daily_row["amb_max"] if daily_row else None,
                "crown_max": max(crown_maxs) if crown_maxs else None,
                "category": cat,
                "reason": reason,
                "is_frozen": any(r.get("is_frozen") for r in druns),
                "runs": [
                    {
                        "sensor": r["sensor"],
                        "start": r["start_iso"][11:16],
                        "end": r["end_iso"][11:16],
                        "duration_min": r["duration_min"],
                        "max_temp": r["max_temp"],
                        "amb_mean": r["amb_mean"],
                        "crown_max": r["crown_max"],
                    }
                    for r in druns
                ],
            }
        )

    # Save structured datasets
    summary_payload = {
        "generated_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "archive_start": daily_records[0]["d"],
        "archive_end": daily_records[-1]["d"],
        "total_days": len(daily_records),
        "feeds": {
            k: {
                "id": FEEDS[k],
                "start_time": metas[k]["start_time"],
                "end_time": metas[k]["end_time"],
                "npoints": metas[k]["npoints"],
                "interval": metas[k]["interval"],
            }
            for k in FEEDS
        },
        "climatology": climatology,
        "diurnal_seasons": diurnal_seasons,
        "diurnal_by_month": diurnal_by_month,
        "monthly_summary": monthly_summary,
        "yearly_phenology": yearly_phenology,
        "swarm_events": event_dates,
    }

    atomic_write_json(DATA_DIR / "seasonal_summary.json", summary_payload)
    atomic_write_json(DATA_DIR / "daily_series.json", daily_records)

    print(f"\nSaved seasonal_summary.json and daily_series.json ({len(daily_records)} days)")
    print(f"\n=== CLASSIFIED >36°C EVENT DATES ({len(event_dates)} dates) ===")
    counts = defaultdict(int)
    for ev in event_dates:
        counts[ev["category"]] += 1
        print(
            f"  {ev['date']} | {ev['start_utc']}-{ev['end_utc']:11s} | {ev['total_above_36_min']:6.1f}m "
            f"| {ev['sensors_label']:14s} | peak={ev['peak_temp']:5.2f}°C | amb={str(ev['amb_mean']):>4s}/{str(ev['amb_max']):>5s}°C "
            f"| crown={str(ev['crown_max']):>5s}°C | {ev['category']}"
        )
    print("\nCategory counts:", dict(counts))
    print("\n=== YEARLY BROOD PHENOLOGY ===")
    for yp in yearly_phenology:
        print(
            f"  {yp['year']}: days={yp['days_recorded']:3d}, brood_days={yp['brood_days']:3d} "
            f"({str(yp['brood_onset']):10s} -> {str(yp['brood_end']):10s}) "
            f"| core={str(yp['core_mean']):>5s}°C | amb={str(yp['amb_mean']):>5s}°C (min {str(yp['amb_min']):>5s}, max {str(yp['amb_max']):>5s}) "
            f"| ΔT={str(yp['delta_t_mean']):>5s}°C | hot>=28°C={yp['hot_days_28c']:2d}"
        )


if __name__ == "__main__":
    main()
