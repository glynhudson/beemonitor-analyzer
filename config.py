"""
Shared zero-dependency configuration loader for BeeMonitor Observatory.
Reads EMONCMS_API_KEY (and optional EMONCMS_BASE, PORT, HOST) from process
environment variables or a local .env file in the project root.
"""

import os
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
DATA_DIR = ROOT_DIR / "data"
PUBLIC_DIR = ROOT_DIR / "public"

FEEDS = {
    "below_crown": 550,
    "ambient": 551,
    "cluster2": 552,
    "cluster1": 553,
    "battery": 554,
}


def load_dotenv(env_path=None):
    path = Path(env_path) if env_path else (ROOT_DIR / ".env")
    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = val


def get_api_key(required=True):
    load_dotenv()
    key = os.environ.get("EMONCMS_API_KEY", "").strip()
    if required and not key:
        raise RuntimeError(
            "EMONCMS_API_KEY is not set. Create a .env file (see .env.example) "
            "or export EMONCMS_API_KEY=<your_emoncms_read_api_key>."
        )
    return key


def get_emoncms_base():
    load_dotenv()
    return os.environ.get("EMONCMS_BASE", "https://emoncms.org/feed").rstrip("/")


def atomic_write_json(path, obj, **json_kwargs):
    """Write JSON atomically so live readers never observe partial files."""
    import json

    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = path.with_suffix(path.suffix + ".tmp")
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(obj, f, **json_kwargs)
    os.replace(tmp_path, path)
