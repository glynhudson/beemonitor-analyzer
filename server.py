#!/usr/bin/env python3
"""
BeeMonitor Analytics Web Server
Serves the interactive frontend, precomputed 15-year datasets, and live EmonCMS proxy endpoints.
"""

import concurrent.futures
import gzip
import json
import mimetypes
import os
import sys
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from config import DATA_DIR, FEEDS, PUBLIC_DIR, get_api_key, get_emoncms_base, load_dotenv

load_dotenv()
EMONCMS_BASE = get_emoncms_base()


def emoncms_get(path_and_query, timeout=30):
    url = f"{EMONCMS_BASE}/{path_and_query}"
    req = urllib.request.Request(url, headers={"User-Agent": "BeeMonitorAnalyzer/1.0"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


class BeeMonitorHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        sys.stderr.write(f"[BeeMonitor] {self.address_string()} - {format % args}\n")

    def send_json(self, obj, status=200, cache_seconds=0):
        raw = json.dumps(obj).encode("utf-8")
        self._send_bytes(raw, "application/json; charset=utf-8", status=status, cache_seconds=cache_seconds)

    def _send_bytes(self, raw, content_type, status=200, cache_seconds=0):
        accept_enc = self.headers.get("Accept-Encoding", "")
        use_gzip = "gzip" in accept_enc and len(raw) > 1024
        body = gzip.compress(raw, compresslevel=5) if use_gzip else raw

        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
        if cache_seconds > 0:
            self.send_header("Cache-Control", f"public, max-age={cache_seconds}")
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path
        qs = urllib.parse.parse_qs(parsed.query)

        if path == "/api/health":
            return self.send_json({"ok": True})

        if path == "/api/live":
            return self.handle_live(qs)

        if path == "/api/range":
            return self.handle_range(qs)

        if path.startswith("/data/"):
            fname = os.path.basename(path[len("/data/"):])
            allowed = {
                "seasonal_summary.json",
                "daily_series.json",
                "event_waveforms.json",
                "cold_analysis.json",
                "cold_waveforms.json",
            }
            if fname not in allowed:
                return self.send_json({"error": "Not found"}, status=404)
            fpath = DATA_DIR / fname
            if not fpath.exists():
                return self.send_json({"error": f"{fname} not generated yet"}, status=404)
            return self._send_bytes(
                fpath.read_bytes(),
                "application/json; charset=utf-8",
                status=200,
                cache_seconds=300,
            )

        # Static files from public/
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        fpath = (PUBLIC_DIR / rel).resolve()
        if not str(fpath).startswith(str(PUBLIC_DIR.resolve())) or not fpath.is_file():
            return self.send_json({"error": "Not found"}, status=404)

        ctype, _ = mimetypes.guess_type(str(fpath))
        if not ctype:
            ctype = "application/octet-stream"
        if ctype.startswith("text/") or ctype == "application/javascript":
            ctype += "; charset=utf-8"
        cache_s = 3600 if "/vendor/" in path else 0
        return self._send_bytes(fpath.read_bytes(), ctype, status=200, cache_seconds=cache_s)

    def handle_live(self, qs):
        try:
            api_key = get_api_key(required=True)
            feeds = emoncms_get(f"list.json?apikey={urllib.parse.quote(api_key)}", timeout=15)
            by_id = {str(f["id"]): f for f in feeds}
            out = {}
            for name, fid in FEEDS.items():
                f = by_id.get(str(fid))
                if f:
                    out[name] = {
                        "id": fid,
                        "name": f.get("name"),
                        "value": float(f["value"]) if f.get("value") is not None else None,
                        "time": int(f["time"]) if f.get("time") is not None else None,
                        "unit": f.get("unit", "V" if name == "battery" else "°C"),
                    }
            return self.send_json({"ok": True, "feeds": out})
        except Exception as e:
            return self.send_json({"ok": False, "error": str(e)}, status=502)

    def handle_range(self, qs):
        try:
            api_key = get_api_key(required=True)
        except Exception as e:
            return self.send_json({"ok": False, "error": str(e)}, status=500)
        try:
            start_s = int(qs["start"][0])
            end_s = int(qs["end"][0])
            interval = int(qs.get("interval", ["60"])[0])
            average = int(qs.get("average", ["1"])[0])
        except Exception:
            return self.send_json({"error": "Required params: start, end (unix seconds)"}, status=400)

        if end_s <= start_s:
            return self.send_json({"error": "end must be greater than start"}, status=400)

        # Enforce EmonCMS 70,000 point cap safely by adjusting interval if needed
        span = end_s - start_s
        min_interval = max(30, int(span / 55000) + 1)
        if interval < min_interval:
            interval = min_interval
        if interval == 30:
            average = 0

        def fetch_one(item):
            name, fid = item
            url = (
                f"data.json?id={fid}&start={start_s * 1000}&end={end_s * 1000}"
                f"&interval={interval}&average={average}&skipmissing=1&limitinterval=0"
                f"&apikey={urllib.parse.quote(api_key)}"
            )
            data = emoncms_get(url, timeout=30)
            if not isinstance(data, list):
                raise RuntimeError(f"EmonCMS error for {name}: {data}")
            cleaned = []
            for ts_ms, val in data:
                if val is not None:
                    v = float(val)
                    if name == "battery" and 0 <= v <= 20:
                        cleaned.append([ts_ms, round(v, 3)])
                    elif name != "battery" and -30 <= v <= 55:
                        cleaned.append([ts_ms, round(v, 2)])
            return name, cleaned

        try:
            series = {}
            with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
                for name, pts in ex.map(fetch_one, FEEDS.items()):
                    series[name] = pts
            return self.send_json(
                {
                    "ok": True,
                    "start": start_s,
                    "end": end_s,
                    "interval": interval,
                    "average": average,
                    "series": series,
                }
            )
        except Exception as e:
            return self.send_json({"ok": False, "error": str(e)}, status=502)


def main():
    port = int(os.environ.get("PORT", "8050"))
    host = os.environ.get("HOST", "127.0.0.1")
    server = ThreadingHTTPServer((host, port), BeeMonitorHandler)
    print(f"BeeMonitor Analytics server running at http://{host}:{port}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.", flush=True)
        server.server_close()


if __name__ == "__main__":
    main()
