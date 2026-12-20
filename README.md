# BeeMonitor Observatory · 15-Year Hive Thermal & Seasonal Analytics

Interactive web application for analyzing 15 years (April 2012 – present) of 30-second honeybee hive telemetry from [beemonitor.org](https://beemonitor.org/) stored in [emoncms.org](https://emoncms.org) (Feeds `550`–`554`).

Zero third-party Python or Node dependencies — runs on standard Python 3.9+ with locally bundled Apache ECharts.

## Features

- **Seasonal Trends**: 15-year day-of-year climatology (10th–90th & 25th–75th percentile bands + mean) with multi-year overlays, 15-year weekly thermal matrix heatmap, 24-hour diurnal seasonal profiles, and colony thermoregulation vs. ambient scatter.
- **Swarm & >36°C Event Analyzer**: Full-archive scan and 30-second verification of all dates where Cluster 1 or Cluster 2 exceeded 36.0°C for ≥5 minutes, classified into Likely Swarm, Warm-Day Possible Swarm, Likely Heatwave, Warm-Day Heat Stress, and Sensor Freeze — with an interactive 30-second waveform inspector and CSV export.
- **Cold & ≤10°C Event Explorer**: 15-winter analysis (Jul–Jun winter seasons) of every episode where Cluster 1, Cluster 2, or both dropped to 10.0°C or below — with automatic hardware zero-read/reboot glitch flagging, winter-by-winter severity bars, temperature-band breakdown (`≤0°C`, `0–2°C`, `2–5°C`, `5–8°C`, `8–10°C`), thermal margin vs. ambient scatter, interactive episode waveforms, and one-click jump to the Live 30s Explorer.
- **15-Year Timeline & Live 30s Explorer**: Zoomable full-archive daily timeline plus a live EmonCMS proxy that queries arbitrary date windows directly from `emoncms.org` down to raw 30-second resolution.
- **Brood Phenology & Annual Trends**: Year-by-year brood-rearing season window (`≥32°C` sustained) Gantt chart, annual hot-day (`≥28°C` ambient) trend, solar battery voltage health, and annual summary export.

---

## Local Quick Start

```bash
git clone https://github.com/glynhudson/beemonitor-analyzer.git
cd beemonitor-analyzer

# Configure your EmonCMS read-only API key (never use a read/write key!)
cp .env.example .env
nano .env   # set EMONCMS_API_KEY=<your_read_only_api_key>

# Build the cached 15-year datasets (~45 seconds)
./scripts/refresh_all.sh

# Start the web server
python3 server.py
```

Open `http://127.0.0.1:8050`.

---

## Deploying on a Linux Server with Apache & Auto Data Refresh

These steps assume Debian/Ubuntu with Apache 2.4 and `systemd` (adjust `www-data` / `apache2` if on RHEL/Fedora).

### 1. Clone and configure the app

```bash
sudo git clone https://github.com/glynhudson/beemonitor-analyzer.git /opt/beemonitor-analyzer
cd /opt/beemonitor-analyzer

sudo cp .env.example .env
sudo nano .env
# Set: EMONCMS_API_KEY=<your_emoncms_READ_ONLY_api_key>

# Lock down .env permissions and hand ownership to www-data
sudo chown -R www-data:www-data /opt/beemonitor-analyzer
sudo chmod 600 /opt/beemonitor-analyzer/.env
```

### 2. Run the initial data build

```bash
sudo -u www-data /opt/beemonitor-analyzer/scripts/refresh_all.sh
```

This scans EmonCMS and atomically writes the cached JSON datasets into `/opt/beemonitor-analyzer/data/` (~45 seconds total).

### 3. Install and enable the `systemd` web service + auto-refresh timer

```bash
sudo cp /opt/beemonitor-analyzer/deploy/beemonitor.service /etc/systemd/system/
sudo cp /opt/beemonitor-analyzer/deploy/beemonitor-refresh.service /etc/systemd/system/
sudo cp /opt/beemonitor-analyzer/deploy/beemonitor-refresh.timer /etc/systemd/system/

sudo systemctl daemon-reload
sudo systemctl enable --now beemonitor.service
sudo systemctl enable --now beemonitor-refresh.timer
```

Verify both are active:

```bash
sudo systemctl status beemonitor.service
sudo systemctl list-timers beemonitor-refresh.timer
curl -s http://127.0.0.1:8050/api/health
```

- The live telemetry header and Live 30s Explorer are always real-time via EmonCMS.
- `beemonitor-refresh.timer` automatically refreshes all 15-year seasonal, swarm, and cold datasets **daily at 03:15 UTC** (uses `flock` + atomic file replacement so users never experience downtime or partial reads).
- View refresh logs anytime with `journalctl -u beemonitor-refresh.service -n 50`.

*(Prefer `cron` instead of a systemd timer? Skip copying the `.timer`/refresh `.service` and add `15 3 * * * /opt/beemonitor-analyzer/scripts/refresh_all.sh >> /var/log/beemonitor-refresh.log 2>&1` to `sudo crontab -u www-data -e`.)*

### 4. Configure Apache Reverse Proxy + HTTPS

Enable the required Apache modules:

```bash
sudo a2enmod proxy proxy_http headers deflate
```

**Option A — Dedicated subdomain (recommended, e.g. `analytics.beemonitor.org`):**

```bash
sudo cp /opt/beemonitor-analyzer/deploy/apache-subdomain.conf /etc/apache2/sites-available/beemonitor.conf
# Edit ServerName if using a different hostname
sudo nano /etc/apache2/sites-available/beemonitor.conf

sudo a2ensite beemonitor.conf
sudo apache2ctl configtest && sudo systemctl reload apache2

# Provision free HTTPS certificate
sudo certbot --apache -d analytics.beemonitor.org
```

**Option B — Mount at a subpath on an existing VirtualHost (e.g. `/beemonitor/`):**

Include the snippet in [deploy/apache-subpath.conf](deploy/apache-subpath.conf) inside your existing SSL `<VirtualHost *:443>` block, then run `sudo apache2ctl configtest && sudo systemctl reload apache2`. All frontend URLs are relative (`./styles.css`, `./api/live`, `./data/...`), so subpath mounting works out of the box.

### 5. Embed in `beemonitor.org` WordPress

The Apache config already includes a `Content-Security-Policy: frame-ancestors` header permitting `https://beemonitor.org`. You can either link directly to `https://analytics.beemonitor.org/` in your WordPress menu or embed it in any WordPress page via a **Custom HTML** block:

```html
<iframe
  src="https://analytics.beemonitor.org/"
  style="width: 100%; height: 1450px; border: 0; border-radius: 12px;"
  loading="lazy"
  title="BeeMonitor 15-Year Hive Analytics">
</iframe>
```
