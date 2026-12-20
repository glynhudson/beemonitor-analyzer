/* BeeMonitor Observatory · 15-Year Honeybee Hive Analytics */

(function () {
  "use strict";

  const COLORS = {
    c1: "#d97706",      // Cluster 1 (amber)
    c2: "#ea580c",      // Cluster 2 (terracotta)
    cr: "#0f766e",      // Below Crown (sage/teal)
    amb: "#2563eb",     // Ambient (blue)
    bat: "#7c3aed",     // Battery (plum)
    core: "#b45309",    // Core cluster
    dt: "#0d9488",      // Heating effort ΔT
    danger: "#dc2626",  // >36°C threshold / heatwave
    swarm: "#d97706",
    warmSwarm: "#ea580c",
    warmHeat: "#db2777",
    frozen: "#64748b",
  };

  const YEAR_PALETTE = [
    "#b45309", "#2563eb", "#0f766e", "#dc2626", "#7c3aed",
    "#059669", "#db2777", "#0284c7", "#ca8a04", "#9333ea",
  ];

  const CATEGORY_META = {
    likely_swarm: { label: "Likely Swarm", color: COLORS.swarm },
    warm_day_possible_swarm: { label: "Warm-Day Possible Swarm", color: COLORS.warmSwarm },
    likely_heatwave: { label: "Likely Heatwave", color: COLORS.danger },
    warm_day_possible_heat: { label: "Warm-Day Heat Stress", color: COLORS.warmHeat },
    sensor_frozen: { label: "Sensor Freeze", color: COLORS.frozen },
  };

  const COLD_CATEGORY_META = {
    deep_chill_low_heat: { label: "Deep Chill / Low Heat", color: "#1d4ed8" },
    severe_cold_snap: { label: "Severe Cold Snap", color: "#0284c7" },
    moderate_cold_dip: { label: "Moderate Cold Dip", color: "#38bdf8" },
    cluster_shifted: { label: "Cluster Shifted", color: "#059669" },
    sensor_glitch: { label: "Sensor Glitch", color: "#64748b" },
  };

  const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const MONTH_START_DOY = [1, 32, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335];

  const state = {
    summary: null,
    daily: null,
    waveforms: null,
    cold: null,
    coldWaveforms: null,
    activeTab: "seasonal",
    overlayYears: new Set([2019, 2023, 2026]),
    selectedEventDate: null,
    swarmFilterCat: "all",
    swarmFilterYear: "all",
    swarmFilterSensor: "all",
    coldMode: "both",
    coldFilterWinter: "all",
    coldFilterCategory: "all",
    coldMinHours: 6,
    coldExcludeGlitches: true,
    selectedColdId: null,
    charts: {},
    renderedTabs: new Set(),
  };

  /* ---------- Utilities ---------- */
  function fmtNum(v, digits = 1, unit = "") {
    if (v === null || v === undefined || Number.isNaN(v)) return "—";
    return `${Number(v).toFixed(digits)}${unit}`;
  }

  function doyToLabel(doy) {
    const dt = new Date(Date.UTC(2024, 0, doy)); // 2024 is leap year
    return `${MONTH_NAMES[dt.getUTCMonth()]} ${dt.getUTCDate()}`;
  }

  function dateStrToDoy(dstr) {
    if (!dstr) return null;
    const [y, m, d] = dstr.split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    const start = new Date(Date.UTC(y, 0, 1));
    return Math.floor((dt - start) / 86400000) + 1;
  }

  function rollingMean(arr, windowSize) {
    if (windowSize <= 1) return arr.slice();
    const half = Math.floor(windowSize / 2);
    return arr.map((_, i) => {
      let sum = 0;
      let count = 0;
      for (let j = i - half; j <= i + half; j++) {
        if (j >= 0 && j < arr.length && arr[j] !== null && arr[j] !== undefined) {
          sum += arr[j];
          count++;
        }
      }
      return count > 0 ? +(sum / count).toFixed(2) : null;
    });
  }

  function getChart(id) {
    const el = document.getElementById(id);
    if (!el) return null;
    if (!state.charts[id]) {
      state.charts[id] = echarts.init(el);
    }
    return state.charts[id];
  }

  function resizeVisibleCharts() {
    Object.values(state.charts).forEach((ch) => {
      try { ch.resize(); } catch (_) {}
    });
  }

  function downloadCSV(filename, headers, rows) {
    const esc = (v) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [headers.map(esc).join(","), ...rows.map((r) => r.map(esc).join(","))];
    const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  /* ---------- Live EmonCMS Readings ---------- */
  async function loadLiveReadings() {
    const btn = document.getElementById("btn-refresh-live");
    const dot = document.getElementById("live-dot");
    const status = document.getElementById("live-status");
    btn.classList.add("spinning");
    try {
      const res = await fetch("./api/live");
      const json = await res.json();
      if (!json.ok || !json.feeds) throw new Error(json.error || "Live fetch failed");
      const f = json.feeds;
      document.getElementById("lv-c1").textContent = fmtNum(f.cluster1?.value, 2, "°C");
      document.getElementById("lv-c2").textContent = fmtNum(f.cluster2?.value, 2, "°C");
      document.getElementById("lv-cr").textContent = fmtNum(f.below_crown?.value, 2, "°C");
      document.getElementById("lv-amb").textContent = fmtNum(f.ambient?.value, 2, "°C");
      document.getElementById("lv-bat").textContent = fmtNum(f.battery?.value, 2, "V");

      const ts = f.cluster1?.time || f.ambient?.time;
      if (ts) {
        const dt = new Date(ts * 1000);
        status.textContent = `Live · ${dt.toISOString().slice(11, 16)} UTC`;
      } else {
        status.textContent = "Live";
      }
      dot.classList.remove("offline");
    } catch (err) {
      status.textContent = "Offline";
      dot.classList.add("offline");
      console.warn("Live telemetry unavailable:", err);
    } finally {
      btn.classList.remove("spinning");
    }
  }

  /* ---------- TAB 1: SEASONAL TRENDS ---------- */
  function renderSeasonalKPIs() {
    const s = state.summary;
    const yp = s.yearly_phenology;
    const avgBrood = yp.reduce((acc, r) => acc + (r.brood_days || 0), 0) / yp.length;
    const summerClim = s.climatology.filter((c) => c.doy >= 152 && c.doy <= 243);
    const winterClim = s.climatology.filter((c) => c.doy >= 335 || c.doy <= 59);
    const avgSummerCore = summerClim.reduce((a, c) => a + (c.core_mean || 0), 0) / summerClim.length;
    const avgWinterCore = winterClim.reduce((a, c) => a + (c.core_mean || 0), 0) / winterClim.length;
    const avgWinterDt = winterClim.reduce((a, c) => a + (c.dt_mean || 0), 0) / winterClim.length;
    const swarmCount = s.swarm_events.filter((e) => e.category === "likely_swarm" || e.category === "warm_day_possible_swarm").length;
    const heatCount = s.swarm_events.filter((e) => e.category === "likely_heatwave" || e.category === "warm_day_possible_heat").length;

    const kpis = [
      {
        label: "Archive Coverage",
        value: `${s.total_days.toLocaleString()} days`,
        sub: `${s.archive_start} → ${s.archive_end} (15 yrs)`,
        cls: "",
      },
      {
        label: "Avg Brood Season",
        value: `${Math.round(avgBrood)} days/yr`,
        sub: "Core cluster ≥ 32°C sustained",
        cls: "accent-amber",
      },
      {
        label: "Summer Core Mean",
        value: `${avgSummerCore.toFixed(1)}°C`,
        sub: `Winter core avg: ${avgWinterCore.toFixed(1)}°C`,
        cls: "accent-amber",
      },
      {
        label: "Winter Heating ΔT",
        value: `+${avgWinterDt.toFixed(1)}°C`,
        sub: "Avg cluster warmth above ambient (Dec–Feb)",
        cls: "accent-sage",
      },
      {
        label: ">36°C Events (≥5m)",
        value: `${s.swarm_events.length} dates`,
        sub: `${swarmCount} swarm-like · ${heatCount} heatwave · 1 frozen`,
        cls: "accent-red",
      },
    ];

    document.getElementById("seasonal-kpis").innerHTML = kpis
      .map(
        (k) => `
      <div class="kpi-card">
        <div class="kpi-label">${k.label}</div>
        <div class="kpi-value ${k.cls}">${k.value}</div>
        <div class="kpi-sub">${k.sub}</div>
      </div>`
      )
      .join("");
  }

  function buildYearChips() {
    const years = state.summary.yearly_phenology.map((r) => r.year);
    const wrap = document.getElementById("clim-year-chips");
    wrap.innerHTML = "";
    years.forEach((y, idx) => {
      const btn = document.createElement("button");
      btn.className = "year-chip" + (state.overlayYears.has(y) ? " active" : "");
      btn.textContent = y;
      btn.dataset.year = y;
      const color = YEAR_PALETTE[idx % YEAR_PALETTE.length];
      if (state.overlayYears.has(y)) {
        btn.style.background = color;
      }
      btn.addEventListener("click", () => {
        if (state.overlayYears.has(y)) {
          state.overlayYears.delete(y);
          btn.classList.remove("active");
          btn.style.background = "";
        } else {
          state.overlayYears.add(y);
          btn.classList.add("active");
          btn.style.background = color;
        }
        renderClimatologyChart();
      });
      wrap.appendChild(btn);
    });
  }

  function renderClimatologyChart() {
    const metric = document.getElementById("clim-metric").value;
    const smooth = Number(document.getElementById("clim-smooth").value);
    const clim = state.summary.climatology;
    const unit = metric === "bat" ? "V" : "°C";

    const labels = clim.map((c) => doyToLabel(c.doy));
    const rawP10 = clim.map((c) => c[`${metric}_p10`]);
    const rawP25 = clim.map((c) => c[`${metric}_p25`]);
    const rawMean = clim.map((c) => c[`${metric}_mean`]);
    const rawP75 = clim.map((c) => c[`${metric}_p75`]);
    const rawP90 = clim.map((c) => c[`${metric}_p90`]);

    const p10 = rollingMean(rawP10, smooth);
    const p25 = rollingMean(rawP25, smooth);
    const mean = rollingMean(rawMean, smooth);
    const p75 = rollingMean(rawP75, smooth);
    const p90 = rollingMean(rawP90, smooth);

    const band90Diff = p90.map((v, i) => (v !== null && p10[i] !== null ? +(v - p10[i]).toFixed(2) : null));
    const band75Diff = p75.map((v, i) => (v !== null && p25[i] !== null ? +(v - p25[i]).toFixed(2) : null));

    const series = [
      {
        name: "p10-base",
        type: "line",
        data: p10,
        stack: "outer",
        lineStyle: { opacity: 0 },
        symbol: "none",
        silent: true,
        tooltip: { show: false },
      },
      {
        name: "10th–90th percentile",
        type: "line",
        data: band90Diff,
        stack: "outer",
        lineStyle: { opacity: 0 },
        areaStyle: { color: "rgba(217, 119, 6, 0.11)" },
        symbol: "none",
        silent: true,
        tooltip: { show: false },
      },
      {
        name: "p25-base",
        type: "line",
        data: p25,
        stack: "inner",
        lineStyle: { opacity: 0 },
        symbol: "none",
        silent: true,
        tooltip: { show: false },
      },
      {
        name: "25th–75th percentile",
        type: "line",
        data: band75Diff,
        stack: "inner",
        lineStyle: { opacity: 0 },
        areaStyle: { color: "rgba(217, 119, 6, 0.22)" },
        symbol: "none",
        silent: true,
        tooltip: { show: false },
      },
      {
        name: "15-Year Mean",
        type: "line",
        data: mean,
        symbol: "none",
        lineStyle: { width: 2.6, color: "#1f1b16", type: "dashed" },
        z: 5,
      },
    ];

    // Add selected overlay years
    const allYears = state.summary.yearly_phenology.map((r) => r.year);
    const byYear = {};
    state.daily.forEach((d) => {
      if (state.overlayYears.has(d.y)) {
        if (!byYear[d.y]) byYear[d.y] = new Array(366).fill(null);
        byYear[d.y][d.doy - 1] = d[metric];
      }
    });

    Array.from(state.overlayYears)
      .sort((a, b) => a - b)
      .forEach((y) => {
        const idx = allYears.indexOf(y);
        const color = YEAR_PALETTE[idx % YEAR_PALETTE.length];
        const smoothed = rollingMean(byYear[y] || new Array(366).fill(null), smooth);
        series.push({
          name: String(y),
          type: "line",
          data: smoothed,
          symbol: "none",
          connectNulls: false,
          lineStyle: { width: 2, color },
          itemStyle: { color },
          z: 8,
        });
      });

    // Reference lines for temperature metrics
    if (metric === "core" || metric === "c1" || metric === "c2") {
      series[4].markLine = {
        silent: true,
        symbol: "none",
        label: { formatter: "{b}", position: "insideEndTop", fontSize: 11 },
        data: [
          { yAxis: 36, name: "36°C Swarm threshold", lineStyle: { color: COLORS.danger, type: "dotted", width: 1.5 } },
          { yAxis: 32, name: "32°C Brood threshold", lineStyle: { color: COLORS.sage, type: "dotted", width: 1.2 } },
        ],
      };
    }

    const ch = getChart("chart-climatology");
    ch.setOption(
      {
        animationDuration: 350,
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
          formatter(params) {
            if (!params || !params.length) return "";
            const idx = params[0].dataIndex;
            let html = `<div style="font-weight:700;margin-bottom:4px">${labels[idx]}</div>`;
            html += `<div style="color:#665e52;font-size:11.5px;margin-bottom:4px">15-yr range: ${fmtNum(p10[idx], 1, unit)} – ${fmtNum(p90[idx], 1, unit)} (IQR ${fmtNum(p25[idx], 1)}–${fmtNum(p75[idx], 1)})</div>`;
            params.forEach((p) => {
              if (p.seriesName.includes("base") || p.seriesName.includes("percentile")) return;
              if (p.value === null || p.value === undefined) return;
              html += `<div><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${p.color};margin-right:6px"></span>${p.seriesName}: <strong style="font-family:monospace">${Number(p.value).toFixed(2)}${unit}</strong></div>`;
            });
            return html;
          },
        },
        legend: {
          top: 0,
          data: ["15-Year Mean", ...Array.from(state.overlayYears).sort((a, b) => a - b).map(String)],
          textStyle: { color: "#665e52", fontSize: 12 },
        },
        grid: { left: 52, right: 24, top: 38, bottom: 32 },
        xAxis: {
          type: "category",
          data: labels,
          axisLine: { lineStyle: { color: "#d5cab6" } },
          axisLabel: {
            color: "#665e52",
            interval: (index) => MONTH_START_DOY.includes(index + 1),
            formatter: (val) => val.split(" ")[0],
          },
          splitLine: { show: true, lineStyle: { color: "#f1ece2" } },
        },
        yAxis: {
          type: "value",
          scale: metric === "bat",
          name: unit,
          nameTextStyle: { color: "#8c8273" },
          axisLabel: { color: "#665e52", formatter: `{value}${unit}` },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        series,
      },
      true
    );
  }

  function renderHeatmapChart() {
    const metric = document.getElementById("heatmap-metric").value;
    const years = state.summary.yearly_phenology.map((r) => r.year);
    const weeks = Array.from({ length: 52 }, (_, i) => i + 1);

    // Aggregate daily records into (yearIdx, weekIdx)
    const buckets = new Map();
    state.daily.forEach((d) => {
      const val = d[metric];
      if (val === null || val === undefined) return;
      const w = Math.min(51, Math.floor((d.doy - 1) / 7));
      const key = `${d.y}_${w}`;
      if (!buckets.has(key)) buckets.set(key, [0, 0]);
      const b = buckets.get(key);
      b[0] += val;
      b[1] += 1;
    });

    const data = [];
    let minV = Infinity;
    let maxV = -Infinity;
    years.forEach((y, yIdx) => {
      for (let w = 0; w < 52; w++) {
        const b = buckets.get(`${y}_${w}`);
        if (b && b[1] > 0) {
          const avg = +(b[0] / b[1]).toFixed(1);
          data.push([w, yIdx, avg]);
          if (avg < minV) minV = avg;
          if (avg > maxV) maxV = avg;
        }
      }
    });

    const ranges = {
      core: { min: 10, max: 36, colors: ["#1d4ed8", "#38bdf8", "#a7f3d0", "#fde047", "#f97316", "#b91c1c"] },
      c1: { min: 8, max: 36, colors: ["#1d4ed8", "#38bdf8", "#a7f3d0", "#fde047", "#f97316", "#b91c1c"] },
      c2: { min: 8, max: 36, colors: ["#1d4ed8", "#38bdf8", "#a7f3d0", "#fde047", "#f97316", "#b91c1c"] },
      cr: { min: 4, max: 32, colors: ["#1e40af", "#60a5fa", "#bae6fd", "#fef08a", "#fb923c", "#dc2626"] },
      amb: { min: 0, max: 24, colors: ["#1e3a8a", "#3b82f6", "#93c5fd", "#d9f99d", "#facc15", "#ea580c"] },
      dt: { min: 0, max: 28, colors: ["#f1f5f9", "#ccfbf1", "#5eead4", "#14b8a6", "#0f766e", "#115e59"] },
    };
    const cfg = ranges[metric] || { min: minV, max: maxV, colors: ["#3b82f6", "#fde047", "#dc2626"] };

    // Map week index -> approximate month label
    const weekMonthLabels = weeks.map((w) => {
      const doy = (w - 1) * 7 + 1;
      const mIdx = MONTH_START_DOY.findIndex((mDoy) => Math.abs(mDoy - doy) <= 3);
      return mIdx >= 0 ? MONTH_NAMES[mIdx] : "";
    });

    const ch = getChart("chart-heatmap");
    ch.setOption(
      {
        animationDuration: 300,
        tooltip: {
          position: "top",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
          formatter(p) {
            const w = p.data[0];
            const y = years[p.data[1]];
            const val = p.data[2];
            const startDoy = w * 7 + 1;
            const endDoy = Math.min(365, startDoy + 6);
            return `<strong>${y} · Week ${w + 1}</strong> (${doyToLabel(startDoy)}–${doyToLabel(endDoy)})<br/>Weekly mean: <strong style="font-family:monospace">${val.toFixed(1)}°C</strong>`;
          },
        },
        grid: { left: 54, right: 78, top: 12, bottom: 32 },
        xAxis: {
          type: "category",
          data: weeks.map((w) => `W${w}`),
          axisTick: { show: false },
          axisLine: { lineStyle: { color: "#d5cab6" } },
          axisLabel: {
            interval: 0,
            color: "#665e52",
            formatter: (_, idx) => weekMonthLabels[idx],
          },
        },
        yAxis: {
          type: "category",
          data: years.map(String),
          inverse: true,
          axisLine: { lineStyle: { color: "#d5cab6" } },
          axisLabel: { color: "#1f1b16", fontFamily: "monospace", fontSize: 11.5 },
        },
        visualMap: {
          min: cfg.min,
          max: cfg.max,
          calculable: true,
          orient: "vertical",
          right: 8,
          top: "center",
          itemHeight: 220,
          textStyle: { color: "#665e52", fontSize: 11 },
          inRange: { color: cfg.colors },
          formatter: (v) => `${Math.round(v)}°C`,
        },
        series: [
          {
            name: metric,
            type: "heatmap",
            data,
            itemStyle: { borderColor: "#ffffff", borderWidth: 1 },
            emphasis: { itemStyle: { borderColor: "#1f1b16", borderWidth: 1.5 } },
          },
        ],
      },
      true
    );
  }

  function renderDiurnalChart() {
    const sel = document.getElementById("diurnal-period").value;
    const rows = sel.startsWith("m")
      ? state.summary.diurnal_by_month[sel.slice(1)]
      : state.summary.diurnal_seasons[sel];

    const hours = rows.map((r) => `${String(r.hour).padStart(2, "0")}:00`);
    const ch = getChart("chart-diurnal");
    ch.setOption(
      {
        animationDuration: 300,
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
          valueFormatter: (v) => (v !== null && v !== undefined ? `${v.toFixed(2)}°C` : "—"),
        },
        legend: { top: 0, textStyle: { color: "#665e52", fontSize: 11.5 } },
        grid: { left: 48, right: 16, top: 36, bottom: 28 },
        xAxis: {
          type: "category",
          data: hours,
          axisLine: { lineStyle: { color: "#d5cab6" } },
          axisLabel: { color: "#665e52", interval: 2 },
        },
        yAxis: {
          type: "value",
          scale: true,
          axisLabel: { color: "#665e52", formatter: "{value}°C" },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        series: [
          { name: "Cluster 1", type: "line", smooth: true, symbol: "none", data: rows.map((r) => r.cluster1), lineStyle: { width: 2.5, color: COLORS.c1 }, itemStyle: { color: COLORS.c1 } },
          { name: "Cluster 2", type: "line", smooth: true, symbol: "none", data: rows.map((r) => r.cluster2), lineStyle: { width: 2.2, color: COLORS.c2 }, itemStyle: { color: COLORS.c2 } },
          { name: "Below Crown", type: "line", smooth: true, symbol: "none", data: rows.map((r) => r.below_crown), lineStyle: { width: 2, color: COLORS.cr }, itemStyle: { color: COLORS.cr } },
          { name: "Ambient", type: "line", smooth: true, symbol: "none", data: rows.map((r) => r.ambient), lineStyle: { width: 2, color: COLORS.amb, type: "dashed" }, itemStyle: { color: COLORS.amb } },
        ],
      },
      true
    );
  }

  function renderThermoregChart() {
    const seasonBuckets = {
      Winter: { color: "rgba(37, 99, 235, 0.35)", pts: [] },
      Spring: { color: "rgba(15, 118, 110, 0.35)", pts: [] },
      Summer: { color: "rgba(217, 119, 6, 0.42)", pts: [] },
      Autumn: { color: "rgba(180, 83, 9, 0.32)", pts: [] },
    };

    state.daily.forEach((d) => {
      if (d.amb === null || d.core === null) return;
      const m = d.m;
      const s = m === 12 || m <= 2 ? "Winter" : m <= 5 ? "Spring" : m <= 8 ? "Summer" : "Autumn";
      seasonBuckets[s].pts.push([d.amb, d.core, d.d]);
    });

    const ch = getChart("chart-thermoreg");
    ch.setOption(
      {
        animation: false,
        tooltip: {
          trigger: "item",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
          formatter(p) {
            return `<strong>${p.data[2]}</strong> (${p.seriesName})<br/>Ambient: <strong>${p.data[0].toFixed(1)}°C</strong> · Core: <strong>${p.data[1].toFixed(1)}°C</strong><br/>ΔT: <strong>+${(p.data[1] - p.data[0]).toFixed(1)}°C</strong>`;
          },
        },
        legend: { top: 0, textStyle: { color: "#665e52", fontSize: 11.5 } },
        grid: { left: 50, right: 18, top: 36, bottom: 38 },
        xAxis: {
          type: "value",
          name: "Daily Mean Ambient (°C)",
          nameLocation: "middle",
          nameGap: 24,
          nameTextStyle: { color: "#665e52", fontSize: 11.5 },
          axisLabel: { color: "#665e52" },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        yAxis: {
          type: "value",
          name: "Core (°C)",
          min: 5,
          max: 38,
          axisLabel: { color: "#665e52", formatter: "{value}°C" },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        series: Object.entries(seasonBuckets).map(([name, b]) => ({
          name,
          type: "scatter",
          symbolSize: 4,
          data: b.pts,
          itemStyle: { color: b.color },
          markLine:
            name === "Summer"
              ? {
                  silent: true,
                  symbol: "none",
                  data: [
                    { yAxis: 34.5, lineStyle: { color: "#b45309", type: "dashed", width: 1.2 }, label: { formatter: "Brood ~34.5°C", position: "insideStartTop", fontSize: 10.5 } },
                    { yAxis: 36, lineStyle: { color: COLORS.danger, type: "dotted", width: 1.2 }, label: { formatter: "36°C", position: "insideEndTop", fontSize: 10.5 } },
                  ],
                }
              : undefined,
        })),
      },
      true
    );
  }

  /* ---------- TAB 2: SWARM & >36°C EVENTS ---------- */
  function renderSwarmKPIs() {
    const evs = state.summary.swarm_events;
    const countCat = (c) => evs.filter((e) => e.category === c).length;
    const maxPeak = Math.max(...evs.map((e) => e.peak_temp));
    const maxPeakEv = evs.find((e) => e.peak_temp === maxPeak);

    const kpis = [
      { label: "Total Verified Dates", value: String(evs.length), sub: "Cluster 1 or 2 >36°C for ≥5 min", cls: "" },
      { label: "Likely Swarms", value: String(countCat("likely_swarm")), sub: "Mild/cool ambient (<24.5°C) + cool crown", cls: "accent-amber" },
      { label: "Warm-Day Possible Swarms", value: String(countCat("warm_day_possible_swarm")), sub: "Brief spike (≤60m) on warm day", cls: "accent-amber" },
      { label: "Likely Heatwaves", value: String(countCat("likely_heatwave")), sub: `+ ${countCat("warm_day_possible_heat")} warm-day heat stress`, cls: "accent-red" },
      { label: "Peak Cluster Temp", value: `${maxPeak.toFixed(2)}°C`, sub: `${maxPeakEv.date} (${maxPeakEv.sensors_label})`, cls: "accent-red" },
      { label: "Sensor Freeze Flag", value: String(countCat("sensor_frozen")), sub: "2014-07-18/19 (C2 stuck at 36.75°C)", cls: "" },
    ];
    document.getElementById("swarm-kpis").innerHTML = kpis
      .map(
        (k) => `
      <div class="kpi-card">
        <div class="kpi-label">${k.label}</div>
        <div class="kpi-value ${k.cls}">${k.value}</div>
        <div class="kpi-sub">${k.sub}</div>
      </div>`
      )
      .join("");
  }

  function populateSwarmFilters() {
    const years = Array.from(new Set(state.summary.swarm_events.map((e) => e.year))).sort();
    const sel = document.getElementById("swarm-year-filter");
    sel.innerHTML = `<option value="all">All Years (${years.length})</option>` + years.map((y) => `<option value="${y}">${y}</option>`).join("");

    // Update pill counts
    const evs = state.summary.swarm_events;
    document.querySelectorAll("#swarm-category-pills .pill").forEach((btn) => {
      const cat = btn.dataset.cat;
      const n = cat === "all" ? evs.length : evs.filter((e) => e.category === cat).length;
      const baseText = cat === "all" ? "All" : CATEGORY_META[cat].label;
      btn.textContent = `${baseText} (${n})`;
    });
  }

  function getFilteredSwarmEvents() {
    return state.summary.swarm_events.filter((e) => {
      if (state.swarmFilterCat !== "all" && e.category !== state.swarmFilterCat) return false;
      if (state.swarmFilterYear !== "all" && String(e.year) !== state.swarmFilterYear) return false;
      if (state.swarmFilterSensor === "cluster1" && !e.sensors.includes("cluster1")) return false;
      if (state.swarmFilterSensor === "cluster2" && !e.sensors.includes("cluster2")) return false;
      if (state.swarmFilterSensor === "both" && e.sensors.length < 2) return false;
      return true;
    });
  }

  function renderSwarmTable() {
    const rows = getFilteredSwarmEvents();
    const tbody = document.getElementById("swarm-tbody");
    tbody.innerHTML = rows
      .map((e) => {
        const meta = CATEGORY_META[e.category];
        const selCls = e.date === state.selectedEventDate ? "selected" : "";
        return `
        <tr class="clickable ${selCls}" data-date="${e.date}">
          <td class="mono"><strong>${e.date}</strong></td>
          <td class="mono">${e.start_utc}–${e.end_utc}</td>
          <td class="mono">${e.total_above_36_min.toFixed(1)} min</td>
          <td>${e.sensors_label}</td>
          <td class="mono"><strong>${e.peak_temp.toFixed(2)}°C</strong></td>
          <td class="mono">${fmtNum(e.amb_mean, 1)} / ${fmtNum(e.amb_max, 1)}°C</td>
          <td class="mono">${fmtNum(e.crown_max, 1, "°C")}</td>
          <td><span class="badge badge-${e.category}">${meta.label}</span></td>
          <td class="notes-cell">${e.reason}</td>
        </tr>`;
      })
      .join("");

    tbody.querySelectorAll("tr").forEach((tr) => {
      tr.addEventListener("click", () => {
        selectSwarmEvent(tr.dataset.date);
      });
    });
  }

  function selectSwarmEvent(dateStr) {
    const ev = state.summary.swarm_events.find((e) => e.date === dateStr);
    if (!ev) return;
    state.selectedEventDate = dateStr;

    // Highlight table row
    document.querySelectorAll("#swarm-tbody tr").forEach((tr) => {
      tr.classList.toggle("selected", tr.dataset.date === dateStr);
    });

    const meta = CATEGORY_META[ev.category];
    document.getElementById("wf-title").textContent = `${ev.date} · ${ev.sensors_label} (>36°C for ${ev.total_above_36_min.toFixed(1)} min)`;
    document.getElementById("wf-subtitle").textContent = ev.reason;
    const badge = document.getElementById("wf-badge");
    badge.className = `badge badge-${ev.category}`;
    badge.textContent = meta.label;

    document.getElementById("wf-meta-strip").innerHTML = `
      <div class="wf-meta-item"><span>Window (UTC)</span><strong>${ev.start_utc} – ${ev.end_utc}</strong></div>
      <div class="wf-meta-item"><span>Peak Temp</span><strong>${ev.peak_temp.toFixed(2)}°C</strong></div>
      <div class="wf-meta-item"><span>Duration &gt;36°C</span><strong>${ev.total_above_36_min.toFixed(1)} min</strong></div>
      <div class="wf-meta-item"><span>Ambient (Avg / Max)</span><strong>${fmtNum(ev.amb_mean, 1)} / ${fmtNum(ev.amb_max, 1)}°C</strong></div>
      <div class="wf-meta-item"><span>Crown Max</span><strong>${fmtNum(ev.crown_max, 1, "°C")}</strong></div>
      <div class="wf-meta-item"><span>Episodes</span><strong>${ev.n_episodes}</strong></div>
    `;

    // Render 30-second waveform from event_waveforms.json
    const wf = state.waveforms[String(ev.window_idx)];
    if (!wf || !wf.points) return;

    const pts = wf.points;
    const c1 = [];
    const c2 = [];
    const cr = [];
    const amb = [];
    pts.forEach(([ts, vCr, vAmb, vC2, vC1]) => {
      const ms = ts * 1000;
      if (vC1 !== null) c1.push([ms, vC1]);
      if (vC2 !== null) c2.push([ms, vC2]);
      if (vCr !== null) cr.push([ms, vCr]);
      if (vAmb !== null) amb.push([ms, vAmb]);
    });

    // Shaded markArea for verified runs on this date
    const markAreas = ev.runs.map((r) => {
      const sMs = Date.parse(`${ev.date}T${r.start}:00Z`);
      let eMs = Date.parse(`${ev.date}T${r.end}:00Z`);
      if (eMs < sMs) eMs += 86400000;
      return [{ xAxis: sMs }, { xAxis: eMs }];
    });

    const ch = getChart("chart-waveform");
    ch.setOption(
      {
        animationDuration: 250,
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
          formatter(params) {
            if (!params || !params.length) return "";
            const dt = new Date(params[0].value[0]).toISOString().replace("T", " ").slice(0, 19) + " UTC";
            let html = `<div style="font-weight:700;margin-bottom:4px;font-family:monospace">${dt}</div>`;
            params.forEach((p) => {
              html += `<div><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${p.color};margin-right:6px"></span>${p.seriesName}: <strong style="font-family:monospace">${Number(p.value[1]).toFixed(2)}°C</strong></div>`;
            });
            return html;
          },
        },
        legend: { top: 0, textStyle: { color: "#665e52", fontSize: 12 } },
        grid: { left: 52, right: 20, top: 38, bottom: 56 },
        xAxis: {
          type: "time",
          axisLine: { lineStyle: { color: "#d5cab6" } },
          axisLabel: { color: "#665e52" },
          splitLine: { show: true, lineStyle: { color: "#f5f0e6" } },
        },
        yAxis: {
          type: "value",
          scale: true,
          axisLabel: { color: "#665e52", formatter: "{value}°C" },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        dataZoom: [
          { type: "inside" },
          { type: "slider", height: 22, bottom: 8, borderColor: "#e6dfd1", fillerColor: "rgba(217,119,6,0.14)" },
        ],
        series: [
          {
            name: "Cluster 1 (T4)",
            type: "line",
            symbol: "none",
            data: c1,
            lineStyle: { width: 2.3, color: COLORS.c1 },
            itemStyle: { color: COLORS.c1 },
            markLine: {
              silent: true,
              symbol: "none",
              data: [
                {
                  yAxis: 36.0,
                  lineStyle: { color: COLORS.danger, type: "dashed", width: 1.6 },
                  label: { formatter: "36.0°C Threshold", position: "insideEndTop", color: COLORS.danger, fontWeight: 600, fontSize: 11 },
                },
              ],
            },
            markArea: {
              silent: true,
              itemStyle: { color: "rgba(220, 38, 38, 0.08)" },
              data: markAreas,
            },
          },
          { name: "Cluster 2 (T3)", type: "line", symbol: "none", data: c2, lineStyle: { width: 2.1, color: COLORS.c2 }, itemStyle: { color: COLORS.c2 } },
          { name: "Below Crown (T1)", type: "line", symbol: "none", data: cr, lineStyle: { width: 1.7, color: COLORS.cr }, itemStyle: { color: COLORS.cr } },
          { name: "Ambient (T2)", type: "line", symbol: "none", data: amb, lineStyle: { width: 1.7, color: COLORS.amb, type: "dashed" }, itemStyle: { color: COLORS.amb } },
        ],
      },
      true
    );
  }

  function renderSwarmScatterChart() {
    const evs = state.summary.swarm_events;
    const byCat = {};
    Object.keys(CATEGORY_META).forEach((c) => (byCat[c] = []));

    evs.forEach((e) => {
      const doy = dateStrToDoy(e.date);
      byCat[e.category].push({
        value: [doy, e.amb_mean, e.total_above_36_min, e.peak_temp, e.date],
        event: e,
      });
    });

    const ch = getChart("chart-swarm-scatter");
    ch.setOption(
      {
        animationDuration: 300,
        tooltip: {
          trigger: "item",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
          formatter(p) {
            const e = p.data.event;
            return `<strong>${e.date}</strong> · ${CATEGORY_META[e.category].label}<br/>` +
              `Peak: <strong>${e.peak_temp.toFixed(2)}°C</strong> (${e.sensors_label})<br/>` +
              `Duration &gt;36°C: <strong>${e.total_above_36_min.toFixed(1)} min</strong><br/>` +
              `Ambient avg/max: <strong>${fmtNum(e.amb_mean, 1)} / ${fmtNum(e.amb_max, 1)}°C</strong> · Crown: <strong>${fmtNum(e.crown_max, 1, "°C")}</strong>`;
          },
        },
        legend: { top: 0, textStyle: { color: "#665e52", fontSize: 11.5 } },
        grid: { left: 54, right: 24, top: 38, bottom: 40 },
        xAxis: {
          type: "value",
          min: 125,
          max: 242,
          name: "Calendar Date (May – August)",
          nameLocation: "middle",
          nameGap: 25,
          nameTextStyle: { color: "#665e52", fontSize: 11.5 },
          axisLabel: { color: "#665e52", formatter: (v) => doyToLabel(v) },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        yAxis: {
          type: "value",
          min: 14,
          max: 36,
          name: "Ambient Avg (°C)",
          axisLabel: { color: "#665e52", formatter: "{value}°C" },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        series: Object.entries(CATEGORY_META).map(([cat, meta]) => ({
          name: meta.label,
          type: "scatter",
          data: byCat[cat],
          symbolSize: (val) => Math.max(9, Math.min(34, 7 + Math.sqrt(val[2]) * 1.4)),
          itemStyle: { color: meta.color, opacity: 0.85, borderColor: "#ffffff", borderWidth: 1.2 },
          markLine:
            cat === "likely_heatwave"
              ? {
                  silent: true,
                  symbol: "none",
                  data: [
                    { yAxis: 27.5, lineStyle: { color: COLORS.danger, type: "dotted" }, label: { formatter: "Heatwave zone (~28°C+ amb)", position: "insideEndTop", fontSize: 10.5, color: COLORS.danger } },
                  ],
                }
              : undefined,
        })),
      },
      true
    );

    ch.off("click");
    ch.on("click", (params) => {
      if (params.data && params.data.event) {
        selectSwarmEvent(params.data.event.date);
        document.getElementById("chart-waveform").scrollIntoView({ behavior: "smooth", block: "center" });
      }
    });
  }

  /* ---------- TAB 3: 15-YEAR TIMELINE & LIVE 30s EXPLORER ---------- */
  function renderTimelineChart() {
    const showEvents = document.getElementById("tl-show-events").checked;
    const showBat = document.getElementById("tl-show-battery").checked;
    const daily = state.daily;

    const toPts = (field) => daily.map((d) => [d.d, d[field]]);
    const markLines = showEvents
      ? state.summary.swarm_events
          .filter((e) => !e.is_frozen)
          .map((e) => ({
            xAxis: e.date,
            lineStyle: {
              color: e.category.includes("swarm") ? "rgba(217,119,6,0.55)" : "rgba(220,38,38,0.45)",
              width: 1.2,
              type: "dashed",
            },
            label: { show: false },
          }))
      : [];

    const series = [
      {
        name: "Cluster 1 (daily avg)",
        type: "line",
        symbol: "none",
        data: toPts("c1"),
        lineStyle: { width: 1.4, color: COLORS.c1 },
        itemStyle: { color: COLORS.c1 },
        markLine: showEvents ? { silent: true, symbol: "none", data: markLines } : undefined,
      },
      { name: "Cluster 2 (daily avg)", type: "line", symbol: "none", data: toPts("c2"), lineStyle: { width: 1.3, color: COLORS.c2 }, itemStyle: { color: COLORS.c2 } },
      { name: "Below Crown", type: "line", symbol: "none", data: toPts("cr"), lineStyle: { width: 1.1, color: COLORS.cr }, itemStyle: { color: COLORS.cr } },
      { name: "Ambient", type: "line", symbol: "none", data: toPts("amb"), lineStyle: { width: 1.1, color: COLORS.amb }, itemStyle: { color: COLORS.amb } },
    ];

    if (showBat) {
      series.push({
        name: "Battery (V)",
        type: "line",
        yAxisIndex: 1,
        symbol: "none",
        data: toPts("bat"),
        lineStyle: { width: 1.2, color: COLORS.bat, opacity: 0.8 },
        itemStyle: { color: COLORS.bat },
      });
    }

    const ch = getChart("chart-timeline");
    ch.setOption(
      {
        animation: false,
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
        },
        legend: { top: 0, textStyle: { color: "#665e52", fontSize: 12 } },
        grid: { left: 50, right: showBat ? 54 : 20, top: 38, bottom: 58 },
        xAxis: {
          type: "time",
          axisLine: { lineStyle: { color: "#d5cab6" } },
          axisLabel: { color: "#665e52" },
        },
        yAxis: [
          {
            type: "value",
            name: "°C",
            axisLabel: { color: "#665e52", formatter: "{value}°C" },
            splitLine: { lineStyle: { color: "#f1ece2" } },
          },
          {
            type: "value",
            name: "V",
            show: showBat,
            min: 11,
            max: 14.5,
            axisLabel: { color: COLORS.bat, formatter: "{value}V" },
            splitLine: { show: false },
          },
        ],
        dataZoom: [
          { type: "inside", start: 65, end: 100 },
          { type: "slider", height: 26, bottom: 10, start: 65, end: 100, borderColor: "#e6dfd1", fillerColor: "rgba(217,119,6,0.15)" },
        ],
        series,
      },
      true
    );
  }

  async function loadExplorerRange(customStartS, customEndS, customInterval) {
    const status = document.getElementById("exp-status");
    const dateVal = document.getElementById("exp-date").value;
    const spanDays = Number(document.getElementById("exp-span").value);
    const interval = customInterval || Number(document.getElementById("exp-interval").value);

    const startS = customStartS || Math.floor(Date.parse(`${dateVal}T00:00:00Z`) / 1000);
    const endS = customEndS || startS + spanDays * 86400;
    const average = interval === 30 ? 0 : 1;

    status.textContent = "Fetching high-resolution telemetry from emoncms.org…";
    try {
      const res = await fetch(`./api/range?start=${startS}&end=${endS}&interval=${interval}&average=${average}`);
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || "Failed to fetch range");

      const s = json.series;
      const totalPts = Object.values(s).reduce((a, arr) => a + arr.length, 0);
      const sIso = new Date(json.start * 1000).toISOString().slice(0, 16).replace("T", " ");
      const eIso = new Date(json.end * 1000).toISOString().slice(0, 16).replace("T", " ");
      status.textContent = `Loaded ${totalPts.toLocaleString()} live points (${sIso} → ${eIso} UTC, interval ${json.interval}s).`;

      const ch = getChart("chart-explorer");
      ch.setOption(
        {
          animationDuration: 250,
          tooltip: {
            trigger: "axis",
            backgroundColor: "rgba(255,255,255,0.97)",
            borderColor: "#d5cab6",
            textStyle: { color: "#1f1b16", fontSize: 12 },
          },
          legend: { top: 0, textStyle: { color: "#665e52", fontSize: 12 } },
          grid: { left: 52, right: 54, top: 38, bottom: 56 },
          xAxis: {
            type: "time",
            axisLine: { lineStyle: { color: "#d5cab6" } },
            axisLabel: { color: "#665e52" },
          },
          yAxis: [
            {
              type: "value",
              scale: true,
              name: "°C",
              axisLabel: { color: "#665e52", formatter: "{value}°C" },
              splitLine: { lineStyle: { color: "#f1ece2" } },
            },
            {
              type: "value",
              scale: true,
              name: "V",
              axisLabel: { color: COLORS.bat, formatter: "{value}V" },
              splitLine: { show: false },
            },
          ],
          dataZoom: [
            { type: "inside" },
            { type: "slider", height: 22, bottom: 8, borderColor: "#e6dfd1", fillerColor: "rgba(217,119,6,0.14)" },
          ],
          series: [
            {
              name: "Cluster 1 (T4)",
              type: "line",
              symbol: "none",
              data: s.cluster1,
              lineStyle: { width: 2.1, color: COLORS.c1 },
              itemStyle: { color: COLORS.c1 },
              markLine: {
                silent: true,
                symbol: "none",
                data: [{ yAxis: 36, lineStyle: { color: COLORS.danger, type: "dashed", width: 1.4 }, label: { formatter: "36°C", position: "insideEndTop", color: COLORS.danger, fontSize: 10.5 } }],
              },
            },
            { name: "Cluster 2 (T3)", type: "line", symbol: "none", data: s.cluster2, lineStyle: { width: 2.0, color: COLORS.c2 }, itemStyle: { color: COLORS.c2 } },
            { name: "Below Crown (T1)", type: "line", symbol: "none", data: s.below_crown, lineStyle: { width: 1.6, color: COLORS.cr }, itemStyle: { color: COLORS.cr } },
            { name: "Ambient (T2)", type: "line", symbol: "none", data: s.ambient, lineStyle: { width: 1.6, color: COLORS.amb, type: "dashed" }, itemStyle: { color: COLORS.amb } },
            { name: "Battery (V)", type: "line", yAxisIndex: 1, symbol: "none", data: s.battery, lineStyle: { width: 1.2, color: COLORS.bat, opacity: 0.7 }, itemStyle: { color: COLORS.bat } },
          ],
        },
        true
      );
    } catch (err) {
      status.textContent = `Error: ${err.message}`;
    }
  }

  /* ---------- TAB 4: BROOD PHENOLOGY & ANNUAL ---------- */
  function renderBroodGanttChart() {
    const yp = state.summary.yearly_phenology;
    const years = yp.map((r) => String(r.year));
    const starts = yp.map((r) => dateStrToDoy(r.brood_onset) || 0);
    const spans = yp.map((r, i) => {
      const endDoy = dateStrToDoy(r.brood_end) || 0;
      return endDoy > starts[i] ? endDoy - starts[i] : 0;
    });

    const ch = getChart("chart-brood-gantt");
    ch.setOption(
      {
        animationDuration: 300,
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow" },
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
          formatter(params) {
            const idx = params[0].dataIndex;
            const r = yp[idx];
            return `<strong>${r.year} Brood Season</strong><br/>Onset: <strong>${r.brood_onset || "—"}</strong><br/>End: <strong>${r.brood_end || "—"}</strong><br/>Days ≥32°C: <strong>${r.brood_days} days</strong>`;
          },
        },
        grid: { left: 52, right: 20, top: 18, bottom: 32 },
        xAxis: {
          type: "value",
          min: 1,
          max: 365,
          interval: 30.4,
          axisLabel: {
            color: "#665e52",
            formatter: (v) => {
              const m = Math.min(11, Math.floor((v - 1) / 30.4));
              return MONTH_NAMES[m];
            },
          },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        yAxis: {
          type: "category",
          data: years,
          inverse: true,
          axisLabel: { color: "#1f1b16", fontFamily: "monospace", fontSize: 11.5 },
        },
        series: [
          {
            name: "Offset",
            type: "bar",
            stack: "brood",
            silent: true,
            itemStyle: { color: "transparent" },
            data: starts,
          },
          {
            name: "Brood Window",
            type: "bar",
            stack: "brood",
            barWidth: 14,
            itemStyle: { color: COLORS.amber, borderRadius: 4 },
            data: spans,
          },
        ],
      },
      true
    );
  }

  function renderAnnualTrendsChart() {
    const yp = state.summary.yearly_phenology;
    const years = yp.map((r) => String(r.year));

    const ch = getChart("chart-annual-trends");
    ch.setOption(
      {
        animationDuration: 300,
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
        },
        legend: { top: 0, textStyle: { color: "#665e52", fontSize: 11.5 } },
        grid: { left: 48, right: 48, top: 38, bottom: 32 },
        xAxis: { type: "category", data: years, axisLabel: { color: "#665e52", fontFamily: "monospace" } },
        yAxis: [
          { type: "value", name: "°C", axisLabel: { color: "#665e52", formatter: "{value}°C" }, splitLine: { lineStyle: { color: "#f1ece2" } } },
          { type: "value", name: "Hot days", axisLabel: { color: COLORS.danger }, splitLine: { show: false } },
        ],
        series: [
          {
            name: "Hot Days (Amb ≥28°C)",
            type: "bar",
            yAxisIndex: 1,
            barWidth: 18,
            data: yp.map((r) => r.hot_days_28c),
            itemStyle: { color: "rgba(220, 38, 38, 0.25)", borderColor: COLORS.danger, borderWidth: 1, borderRadius: [4, 4, 0, 0] },
          },
          {
            name: "Core Mean (°C)",
            type: "line",
            smooth: true,
            data: yp.map((r) => r.core_mean),
            lineStyle: { width: 2.4, color: COLORS.c1 },
            itemStyle: { color: COLORS.c1 },
          },
          {
            name: "Ambient Mean (°C)",
            type: "line",
            smooth: true,
            data: yp.map((r) => r.amb_mean),
            lineStyle: { width: 2.2, color: COLORS.amb },
            itemStyle: { color: COLORS.amb },
          },
        ],
      },
      true
    );
  }

  function renderBatteryChart() {
    const ms = state.summary.monthly_summary;
    const ch = getChart("chart-battery");
    ch.setOption(
      {
        animationDuration: 300,
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
          valueFormatter: (v) => (v !== null && v !== undefined ? `${v.toFixed(2)} V` : "—"),
        },
        grid: { left: 52, right: 20, top: 20, bottom: 34 },
        xAxis: {
          type: "category",
          data: ms.map((r) => r.ym),
          axisLabel: { color: "#665e52", interval: 11 },
        },
        yAxis: {
          type: "value",
          scale: true,
          axisLabel: { color: "#665e52", formatter: "{value}V" },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        series: [
          {
            name: "Monthly Mean Battery Voltage",
            type: "line",
            symbol: "none",
            data: ms.map((r) => r.bat),
            lineStyle: { width: 2, color: COLORS.bat },
            areaStyle: { color: "rgba(124, 58, 237, 0.1)" },
            markLine: {
              silent: true,
              symbol: "none",
              data: [{ yAxis: 12.0, lineStyle: { color: COLORS.danger, type: "dotted" }, label: { formatter: "12.0V Low", position: "insideEndTop", fontSize: 10.5 } }],
            },
          },
        ],
      },
      true
    );
  }

  function renderYearlyTable() {
    const evCountByYear = {};
    state.summary.swarm_events.forEach((e) => {
      evCountByYear[e.year] = (evCountByYear[e.year] || 0) + 1;
    });

    const tbody = document.getElementById("yearly-tbody");
    tbody.innerHTML = state.summary.yearly_phenology
      .map(
        (r) => `
      <tr>
        <td class="mono"><strong>${r.year}</strong></td>
        <td class="mono">${r.days_recorded}</td>
        <td class="mono">${r.brood_onset || "—"}</td>
        <td class="mono">${r.brood_end || "—"}</td>
        <td class="mono">${r.brood_days}</td>
        <td class="mono">${fmtNum(r.core_mean, 1, "°C")}</td>
        <td class="mono">${fmtNum(r.amb_mean, 1, "°C")}</td>
        <td class="mono">${fmtNum(r.amb_min, 1)} / ${fmtNum(r.amb_max, 1)}°C</td>
        <td class="mono">+${fmtNum(r.delta_t_mean, 1, "°C")}</td>
        <td class="mono">${r.hot_days_28c}</td>
        <td class="mono">${evCountByYear[r.year] || 0}</td>
      </tr>`
      )
      .join("");
  }

  /* ---------- TAB 2B: COLD & <=10°C EVENTS ---------- */
  function renderColdKPIs() {
    const t = state.cold.totals;
    const lp = t.longest_both_spell;
    const kpis = [
      {
        label: "Both Clusters ≤10°C",
        value: `${t.both_hours_le10.toLocaleString()} hrs`,
        sub: `${t.both_episodes_valid} valid spells (${t.both_hours_le5}h ≤5°C · ${t.both_hours_le0}h ≤0°C)`,
        cls: "accent-blue",
      },
      {
        label: "Coldest Valid Core",
        value: `${t.coldest_core.temp.toFixed(2)}°C`,
        sub: `Recorded ${t.coldest_core.date} (C1 ${t.coldest_c1.temp.toFixed(1)}°C · C2 ${t.coldest_c2.temp.toFixed(1)}°C)`,
        cls: "accent-blue",
      },
      {
        label: "Longest Cold Spell",
        value: lp ? `${lp.hours} hrs (${(lp.hours / 24).toFixed(1)}d)` : "—",
        sub: lp ? `${lp.start} → ${lp.end} (min ${lp.min_core.toFixed(1)}°C)` : "",
        cls: "accent-blue",
      },
      {
        label: "Coldest Ambient",
        value: `${t.coldest_amb.temp.toFixed(2)}°C`,
        sub: `Recorded ${t.coldest_amb.date}`,
        cls: "",
      },
      {
        label: "Single-Sensor ≤10°C",
        value: `C1: ${t.c1_hours_le10.toLocaleString()}h`,
        sub: `C2: ${t.c2_hours_le10.toLocaleString()}h (mostly cluster-shifted winters)`,
        cls: "accent-sage",
      },
    ];
    document.getElementById("cold-kpis").innerHTML = kpis
      .map(
        (k) => `
      <div class="kpi-card">
        <div class="kpi-label">${k.label}</div>
        <div class="kpi-value ${k.cls}">${k.value}</div>
        <div class="kpi-sub">${k.sub}</div>
      </div>`
      )
      .join("");
  }

  function populateColdFilters() {
    const winters = state.cold.winters.map((w) => w.winter).slice().reverse();
    const sel = document.getElementById("cold-winter-filter");
    sel.innerHTML =
      `<option value="all">All Winters (${winters.length})</option>` +
      winters.map((w) => `<option value="${w}">${w}</option>`).join("");

    const eps = state.cold.episodes;
    const countValid = (arr) => arr.filter((e) => !e.is_glitch).length;
    document.querySelectorAll("#cold-mode-pills .pill").forEach((btn) => {
      const m = btn.dataset.mode;
      const lbl = m === "both" ? "Both Clusters ≤10°C" : m === "cluster1" ? "Cluster 1 ≤10°C" : "Cluster 2 ≤10°C";
      btn.textContent = `${lbl} (${countValid(eps[m])})`;
    });
  }

  function getFilteredColdEpisodes() {
    const list = state.cold.episodes[state.coldMode] || [];
    return list
      .filter((e) => {
        if (state.coldExcludeGlitches && e.is_glitch) return false;
        if (state.coldFilterWinter !== "all" && e.winter !== state.coldFilterWinter) return false;
        if (state.coldFilterCategory !== "all" && e.category !== state.coldFilterCategory) return false;
        const hrs = e.is_glitch ? e.hours_le10 : e.valid_hours;
        if (hrs < state.coldMinHours) return false;
        return true;
      })
      .slice()
      .sort((a, b) => b.start_ts - a.start_ts);
  }

  function renderColdTable() {
    const rows = getFilteredColdEpisodes();
    const totalInMode = (state.cold.episodes[state.coldMode] || []).length;
    const totalHours = rows.reduce((acc, e) => acc + (e.is_glitch ? e.hours_le10 : e.valid_hours), 0);
    document.getElementById("cold-table-summary").textContent =
      `Showing ${rows.length} of ${totalInMode} episodes (${totalHours.toLocaleString()} total hours ≤10°C), sorted newest first.`;

    const tbody = document.getElementById("cold-tbody");
    if (!rows.length) {
      tbody.innerHTML = `<tr><td colspan="11" style="text-align:center;color:#8c8273;padding:20px">No episodes match the current filters. Try lowering the minimum duration or changing filters.</td></tr>`;
      return;
    }

    tbody.innerHTML = rows
      .map((e) => {
        const meta = COLD_CATEGORY_META[e.category] || { label: e.category };
        const selCls = e.id === state.selectedColdId ? "selected" : "";
        const hrs = e.is_glitch ? e.hours_le10 : e.valid_hours;
        const durText = hrs >= 48 ? `${hrs}h (${(hrs / 24).toFixed(1)}d)` : `${hrs}h`;
        const dtStr = e.mean_dt !== null && e.mean_dt !== undefined ? `${e.mean_dt >= 0 ? "+" : ""}${e.mean_dt.toFixed(1)}°C` : "—";
        return `
        <tr class="clickable ${selCls}" data-id="${e.id}">
          <td class="mono"><strong>${e.winter}</strong></td>
          <td class="mono">${e.start_iso}</td>
          <td class="mono">${e.end_iso}</td>
          <td class="mono"><strong>${durText}</strong></td>
          <td class="mono">${fmtNum(e.min_c1, 1, "°C")}</td>
          <td class="mono">${fmtNum(e.min_c2, 1, "°C")}</td>
          <td class="mono"><strong>${fmtNum(e.min_core, 1, "°C")}</strong></td>
          <td class="mono">${fmtNum(e.min_amb, 1, "°C")}</td>
          <td class="mono">${dtStr}</td>
          <td><span class="badge badge-${e.category}">${meta.label}</span></td>
          <td class="notes-cell">${e.note}</td>
        </tr>`;
      })
      .join("");

    tbody.querySelectorAll("tr.clickable").forEach((tr) => {
      tr.addEventListener("click", () => selectColdEpisode(tr.dataset.id));
    });
  }

  function findColdEpisodeById(epId) {
    for (const m of ["both", "cluster1", "cluster2"]) {
      const found = (state.cold.episodes[m] || []).find((e) => e.id === epId);
      if (found) return found;
    }
    return null;
  }

  function selectColdEpisode(epId) {
    const ep = findColdEpisodeById(epId);
    if (!ep) return;
    state.selectedColdId = epId;

    document.querySelectorAll("#cold-tbody tr").forEach((tr) => {
      tr.classList.toggle("selected", tr.dataset.id === epId);
    });

    const meta = COLD_CATEGORY_META[ep.category] || { label: ep.category };
    const hrs = ep.is_glitch ? ep.hours_le10 : ep.valid_hours;
    const modeLabel = ep.mode === "both" ? "Both Clusters" : ep.mode === "cluster1" ? "Cluster 1" : "Cluster 2";
    document.getElementById("cold-wf-title").textContent =
      `${ep.start_date} → ${ep.end_date} · ${modeLabel} ≤10°C (${hrs}h / ${(hrs / 24).toFixed(1)}d)`;
    document.getElementById("cold-wf-subtitle").textContent = ep.note;
    const badge = document.getElementById("cold-wf-badge");
    badge.className = `badge badge-${ep.category}`;
    badge.textContent = meta.label;

    const dtStr = ep.mean_dt !== null && ep.mean_dt !== undefined ? `${ep.mean_dt >= 0 ? "+" : ""}${ep.mean_dt.toFixed(1)}°C` : "—";
    document.getElementById("cold-wf-meta").innerHTML = `
      <div class="wf-meta-item"><span>Winter</span><strong>${ep.winter}</strong></div>
      <div class="wf-meta-item"><span>Window (UTC)</span><strong>${ep.start_iso} → ${ep.end_iso}</strong></div>
      <div class="wf-meta-item"><span>Min Core</span><strong>${fmtNum(ep.min_core, 2, "°C")}</strong></div>
      <div class="wf-meta-item"><span>Min C1 / C2</span><strong>${fmtNum(ep.min_c1, 1)} / ${fmtNum(ep.min_c2, 1)}°C</strong></div>
      <div class="wf-meta-item"><span>Min Ambient</span><strong>${fmtNum(ep.min_amb, 2, "°C")}</strong></div>
      <div class="wf-meta-item"><span>Mean Heating ΔT</span><strong>${dtStr}</strong></div>
    `;

    const pts = (state.coldWaveforms && state.coldWaveforms[ep.id]) || [];
    const c1 = [];
    const c2 = [];
    const cr = [];
    const amb = [];
    pts.forEach(([ts, vCr, vAmb, vC2, vC1]) => {
      const ms = ts * 1000;
      if (vC1 !== null) c1.push([ms, vC1]);
      if (vC2 !== null) c2.push([ms, vC2]);
      if (vCr !== null) cr.push([ms, vCr]);
      if (vAmb !== null) amb.push([ms, vAmb]);
    });

    const ch = getChart("chart-cold-waveform");
    ch.setOption(
      {
        animationDuration: 250,
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
          formatter(params) {
            if (!params || !params.length) return "";
            const dt = new Date(params[0].value[0]).toISOString().replace("T", " ").slice(0, 16) + " UTC";
            let html = `<div style="font-weight:700;margin-bottom:4px;font-family:monospace">${dt}</div>`;
            params.forEach((p) => {
              html += `<div><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${p.color};margin-right:6px"></span>${p.seriesName}: <strong style="font-family:monospace">${Number(p.value[1]).toFixed(2)}°C</strong></div>`;
            });
            return html;
          },
        },
        legend: { top: 0, textStyle: { color: "#665e52", fontSize: 12 } },
        grid: { left: 52, right: 20, top: 38, bottom: 56 },
        xAxis: {
          type: "time",
          axisLine: { lineStyle: { color: "#d5cab6" } },
          axisLabel: { color: "#665e52" },
          splitLine: { show: true, lineStyle: { color: "#f5f0e6" } },
        },
        yAxis: {
          type: "value",
          scale: true,
          axisLabel: { color: "#665e52", formatter: "{value}°C" },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        dataZoom: [
          { type: "inside" },
          { type: "slider", height: 22, bottom: 8, borderColor: "#e6dfd1", fillerColor: "rgba(37,99,235,0.14)" },
        ],
        series: [
          {
            name: "Cluster 1 (T4)",
            type: "line",
            symbol: "none",
            data: c1,
            lineStyle: { width: 2.3, color: COLORS.c1 },
            itemStyle: { color: COLORS.c1 },
            markLine: {
              silent: true,
              symbol: "none",
              data: [
                {
                  yAxis: 10.0,
                  lineStyle: { color: "#1d4ed8", type: "dashed", width: 1.6 },
                  label: { formatter: "10.0°C Cold Threshold", position: "insideEndTop", color: "#1d4ed8", fontWeight: 600, fontSize: 11 },
                },
                {
                  yAxis: 0.0,
                  lineStyle: { color: "#64748b", type: "dotted", width: 1.2 },
                  label: { formatter: "0°C Freeze", position: "insideStartTop", color: "#475569", fontSize: 10.5 },
                },
              ],
            },
            markArea: {
              silent: true,
              itemStyle: { color: "rgba(37, 99, 235, 0.08)" },
              data: [[{ xAxis: ep.start_ts * 1000 }, { xAxis: (ep.end_ts + 3600) * 1000 }]],
            },
          },
          { name: "Cluster 2 (T3)", type: "line", symbol: "none", data: c2, lineStyle: { width: 2.1, color: COLORS.c2 }, itemStyle: { color: COLORS.c2 } },
          { name: "Below Crown (T1)", type: "line", symbol: "none", data: cr, lineStyle: { width: 1.6, color: COLORS.cr }, itemStyle: { color: COLORS.cr } },
          { name: "Ambient (T2)", type: "line", symbol: "none", data: amb, lineStyle: { width: 1.7, color: COLORS.amb, type: "dashed" }, itemStyle: { color: COLORS.amb } },
        ],
      },
      true
    );
  }

  function renderColdWintersChart() {
    const ws = state.cold.winters.filter((w) => w.winter !== "2011-12");
    const labels = ws.map((w) => w.winter);

    const ch = getChart("chart-cold-winters");
    ch.setOption(
      {
        animationDuration: 300,
        tooltip: {
          trigger: "axis",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
        },
        legend: { top: 0, textStyle: { color: "#665e52", fontSize: 11.5 } },
        grid: { left: 56, right: 54, top: 42, bottom: 36 },
        xAxis: {
          type: "category",
          data: labels,
          axisLabel: { color: "#665e52", fontFamily: "monospace", fontSize: 11 },
        },
        yAxis: [
          {
            type: "value",
            name: "Hours ≤10°C",
            axisLabel: { color: "#665e52" },
            splitLine: { lineStyle: { color: "#f1ece2" } },
          },
          {
            type: "value",
            name: "Min °C",
            min: -8,
            max: 26,
            axisLabel: { color: "#1d4ed8", formatter: "{value}°C" },
            splitLine: { show: false },
          },
        ],
        series: [
          {
            name: "Both Clusters ≤10°C (hrs)",
            type: "bar",
            stack: "cold",
            data: ws.map((w) => w.both_le10_h),
            itemStyle: { color: "#1d4ed8", borderRadius: [0, 0, 0, 0] },
          },
          {
            name: "Cluster 1 Only ≤10°C (hrs)",
            type: "bar",
            stack: "cold",
            data: ws.map((w) => w.c1_only_le10_h),
            itemStyle: { color: "#f59e0b" },
          },
          {
            name: "Cluster 2 Only ≤10°C (hrs)",
            type: "bar",
            stack: "cold",
            data: ws.map((w) => w.c2_only_le10_h),
            itemStyle: { color: "#93c5fd", borderRadius: [3, 3, 0, 0] },
          },
          {
            name: "Min Core Temp (°C)",
            type: "line",
            yAxisIndex: 1,
            smooth: true,
            symbolSize: 6,
            data: ws.map((w) => w.min_core),
            lineStyle: { width: 2.3, color: COLORS.c1 },
            itemStyle: { color: COLORS.c1 },
          },
          {
            name: "Min Ambient Temp (°C)",
            type: "line",
            yAxisIndex: 1,
            smooth: true,
            symbolSize: 5,
            data: ws.map((w) => w.min_amb),
            lineStyle: { width: 1.8, color: "#475569", type: "dashed" },
            itemStyle: { color: "#475569" },
          },
        ],
      },
      true
    );

    ch.off("click");
    ch.on("click", (params) => {
      if (params && params.name) {
        state.coldFilterWinter = params.name;
        document.getElementById("cold-winter-filter").value = params.name;
        renderColdTable();
      }
    });
  }

  function renderColdBandsChart() {
    const scope = document.getElementById("cold-band-scope").value;
    const b = state.cold.bands[scope];
    const cats = ["8°C to 10°C", "5°C to 8°C", "2°C to 5°C", "0°C to 2°C", "≤ 0°C (Freeze)"];
    const vals = [b["8_10"], b["5_8"], b["2_5"], b["0_2"], b["le_0"]];
    const colors = ["#93c5fd", "#60a5fa", "#3b82f6", "#1d4ed8", "#1e3a8a"];

    const ch = getChart("chart-cold-bands");
    ch.setOption(
      {
        animationDuration: 250,
        tooltip: {
          trigger: "axis",
          axisPointer: { type: "shadow" },
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
          formatter(p) {
            const v = p[0].value;
            return `<strong>${p[0].name}</strong><br/>${v.toLocaleString()} hours (${(v / 24).toFixed(1)} days)`;
          },
        },
        grid: { left: 56, right: 20, top: 20, bottom: 36 },
        xAxis: {
          type: "category",
          data: cats,
          axisLabel: { color: "#665e52", fontSize: 11.5 },
        },
        yAxis: {
          type: "value",
          name: "Hours",
          axisLabel: { color: "#665e52" },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        series: [
          {
            type: "bar",
            barWidth: "52%",
            data: vals.map((v, i) => ({ value: v, itemStyle: { color: colors[i], borderRadius: [5, 5, 0, 0] } })),
            label: { show: true, position: "top", color: "#475569", fontFamily: "monospace", fontSize: 11, formatter: "{c}h" },
          },
        ],
      },
      true
    );
  }

  function renderColdMarginChart() {
    const pts = state.cold.cold_scatter || [];
    const lowHeat = [];
    const activeCluster = [];
    pts.forEach(([amb, core, dt, dstr, winter]) => {
      const item = [amb, core, dt, dstr, winter];
      if (core <= 10.0 && (dt < 2.5 || core <= 2.0)) {
        lowHeat.push(item);
      } else {
        activeCluster.push(item);
      }
    });

    const ch = getChart("chart-cold-margin");
    ch.setOption(
      {
        animation: false,
        tooltip: {
          trigger: "item",
          backgroundColor: "rgba(255,255,255,0.97)",
          borderColor: "#d5cab6",
          textStyle: { color: "#1f1b16", fontSize: 12 },
          formatter(p) {
            const [amb, core, dt, dstr, winter] = p.data;
            return `<strong>${dstr}</strong> (Winter ${winter})<br/>Min Core: <strong>${core.toFixed(1)}°C</strong> · Ambient: <strong>${amb.toFixed(1)}°C</strong><br/>Mean ΔT: <strong>${dt >= 0 ? "+" : ""}${dt.toFixed(1)}°C</strong>`;
          },
        },
        legend: { top: 0, textStyle: { color: "#665e52", fontSize: 11.5 } },
        grid: { left: 50, right: 18, top: 36, bottom: 38 },
        xAxis: {
          type: "value",
          min: -7,
          max: 14,
          name: "Ambient at Core Min (°C)",
          nameLocation: "middle",
          nameGap: 24,
          nameTextStyle: { color: "#665e52", fontSize: 11.5 },
          axisLabel: { color: "#665e52", formatter: "{value}°C" },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        yAxis: {
          type: "value",
          min: -3,
          max: 15,
          name: "Min Core (°C)",
          axisLabel: { color: "#665e52", formatter: "{value}°C" },
          splitLine: { lineStyle: { color: "#f1ece2" } },
        },
        series: [
          {
            name: "Active Cluster Margin (ΔT ≥2.5°C)",
            type: "scatter",
            symbolSize: 5.5,
            data: activeCluster,
            itemStyle: { color: "rgba(217, 119, 6, 0.55)" },
          },
          {
            name: "Low Margin / Deep Chill (≤10°C & ΔT <2.5°C)",
            type: "scatter",
            symbolSize: 6,
            data: lowHeat,
            itemStyle: { color: "rgba(29, 78, 216, 0.65)" },
            markLine: {
              silent: true,
              symbol: "none",
              data: [
                { yAxis: 10.0, lineStyle: { color: "#1d4ed8", type: "dashed", width: 1.3 }, label: { formatter: "10°C", position: "insideEndTop", fontSize: 10.5, color: "#1d4ed8" } },
                [
                  { coord: [-3, -3], lineStyle: { color: "#64748b", type: "dotted", width: 1.3 }, label: { formatter: "ΔT = 0°C (Ambient)", position: "end", fontSize: 10, color: "#64748b" } },
                  { coord: [14, 14] },
                ],
              ],
            },
          },
        ],
      },
      true
    );
  }

  /* ---------- Tab Switching ---------- */
  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll(".tab-btn").forEach((b) => {
      const isAct = b.dataset.tab === tabName;
      b.classList.toggle("active", isAct);
      b.setAttribute("aria-selected", String(isAct));
    });
    document.querySelectorAll(".tab-panel").forEach((p) => {
      p.classList.toggle("active", p.id === `panel-${tabName}`);
    });

    if (!state.summary) return;

    if (!state.renderedTabs.has(tabName)) {
      state.renderedTabs.add(tabName);
      if (tabName === "seasonal") {
        renderSeasonalKPIs();
        buildYearChips();
        renderClimatologyChart();
        renderHeatmapChart();
        renderDiurnalChart();
        renderThermoregChart();
      } else if (tabName === "swarms") {
        renderSwarmKPIs();
        populateSwarmFilters();
        renderSwarmScatterChart();
        renderSwarmTable();
        // Select a classic swarm event by default (2013-06-14)
        selectSwarmEvent(state.selectedEventDate || "2013-06-14");
      } else if (tabName === "cold") {
        renderColdKPIs();
        populateColdFilters();
        renderColdWintersChart();
        renderColdBandsChart();
        renderColdMarginChart();
        renderColdTable();
        // Select the iconic Dec 2022 deep freeze episode by default (or longest valid)
        const bothEps = (state.cold.episodes.both || []).filter((e) => !e.is_glitch);
        const defEp = bothEps.find((e) => e.start_date === "2022-12-01") || bothEps[0];
        if (defEp) selectColdEpisode(state.selectedColdId || defEp.id);
      } else if (tabName === "timeline") {
        renderTimelineChart();
        loadExplorerRange();
      } else if (tabName === "phenology") {
        renderBroodGanttChart();
        renderAnnualTrendsChart();
        renderBatteryChart();
        renderYearlyTable();
      }
    }

    requestAnimationFrame(resizeVisibleCharts);
  }

  /* ---------- Event Wiring ---------- */
  function bindEvents() {
    document.querySelectorAll(".tab-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    document.getElementById("btn-refresh-live").addEventListener("click", loadLiveReadings);

    document.getElementById("clim-metric").addEventListener("change", renderClimatologyChart);
    document.getElementById("clim-smooth").addEventListener("change", renderClimatologyChart);
    document.getElementById("btn-clear-years").addEventListener("click", () => {
      state.overlayYears.clear();
      document.querySelectorAll(".year-chip").forEach((c) => {
        c.classList.remove("active");
        c.style.background = "";
      });
      renderClimatologyChart();
    });

    document.getElementById("heatmap-metric").addEventListener("change", renderHeatmapChart);
    document.getElementById("diurnal-period").addEventListener("change", renderDiurnalChart);

    // Swarm filters
    document.querySelectorAll("#swarm-category-pills .pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#swarm-category-pills .pill").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.swarmFilterCat = btn.dataset.cat;
        renderSwarmTable();
      });
    });

    document.getElementById("swarm-year-filter").addEventListener("change", (e) => {
      state.swarmFilterYear = e.target.value;
      renderSwarmTable();
    });

    document.getElementById("swarm-sensor-filter").addEventListener("change", (e) => {
      state.swarmFilterSensor = e.target.value;
      renderSwarmTable();
    });

    document.getElementById("btn-open-in-explorer").addEventListener("click", () => {
      if (!state.selectedEventDate) return;
      document.getElementById("exp-date").value = state.selectedEventDate;
      document.getElementById("exp-span").value = "1";
      document.getElementById("exp-interval").value = "30";
      switchTab("timeline");
      loadExplorerRange();
      document.getElementById("chart-explorer").scrollIntoView({ behavior: "smooth", block: "center" });
    });

    document.getElementById("btn-export-swarms").addEventListener("click", () => {
      const rows = getFilteredSwarmEvents().map((e) => [
        e.date,
        e.start_utc,
        e.end_utc,
        e.total_above_36_min,
        e.sensors_label,
        e.peak_temp,
        e.amb_mean,
        e.amb_max,
        e.crown_max,
        CATEGORY_META[e.category].label,
        e.reason,
      ]);
      downloadCSV(
        "beemonitor_over_36c_events.csv",
        ["Date (UTC)", "Start UTC", "End UTC", "Duration >36C (min)", "Sensors", "Peak Temp (C)", "Ambient Avg (C)", "Ambient Max (C)", "Crown Max (C)", "Assessment", "Notes"],
        rows
      );
    });

    // Timeline controls
    document.getElementById("tl-show-events").addEventListener("change", renderTimelineChart);
    document.getElementById("tl-show-battery").addEventListener("change", renderTimelineChart);
    document.getElementById("btn-fetch-range").addEventListener("click", () => loadExplorerRange());

    document.querySelectorAll(".btn-chip[data-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const p = btn.dataset.preset;
        if (p === "latest") {
          const endS = state.summary.feeds.cluster1.end_time;
          const startS = endS - 48 * 3600;
          document.getElementById("exp-date").value = new Date(startS * 1000).toISOString().slice(0, 10);
          document.getElementById("exp-span").value = "3";
          document.getElementById("exp-interval").value = "60";
          loadExplorerRange(startS, endS, 60);
          return;
        }
        const map = {
          swarm2013: ["2013-06-14", "1", "30"],
          swarm2018: ["2018-05-29", "1", "30"],
          heat2019: ["2019-07-24", "3", "60"],
          swarm2023: ["2023-07-11", "1", "30"],
          freeze2022: ["2022-12-10", "7", "300"],
        };
        const [d, sp, iv] = map[p];
        document.getElementById("exp-date").value = d;
        document.getElementById("exp-span").value = sp;
        document.getElementById("exp-interval").value = iv;
        loadExplorerRange();
      });
    });

    // Yearly CSV export
    document.getElementById("btn-export-yearly").addEventListener("click", () => {
      const evCountByYear = {};
      state.summary.swarm_events.forEach((e) => (evCountByYear[e.year] = (evCountByYear[e.year] || 0) + 1));
      const rows = state.summary.yearly_phenology.map((r) => [
        r.year,
        r.days_recorded,
        r.brood_onset,
        r.brood_end,
        r.brood_days,
        r.core_mean,
        r.amb_mean,
        r.amb_min,
        r.amb_max,
        r.delta_t_mean,
        r.hot_days_28c,
        evCountByYear[r.year] || 0,
      ]);
      downloadCSV(
        "beemonitor_yearly_phenology.csv",
        ["Year", "Days Logged", "Brood Onset", "Brood End", "Brood Days >=32C", "Core Mean C", "Ambient Mean C", "Ambient Min C", "Ambient Max C", "Mean DeltaT C", "Hot Days >=28C", ">36C Dates"],
        rows
      );
    });

    // Cold Temperatures controls
    document.querySelectorAll("#cold-mode-pills .pill").forEach((btn) => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("#cold-mode-pills .pill").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        state.coldMode = btn.dataset.mode;
        renderColdTable();
        const filtered = getFilteredColdEpisodes();
        if (filtered.length) selectColdEpisode(filtered[0].id);
      });
    });

    document.getElementById("cold-winter-filter").addEventListener("change", (e) => {
      state.coldFilterWinter = e.target.value;
      renderColdTable();
    });

    document.getElementById("cold-category-filter").addEventListener("change", (e) => {
      state.coldFilterCategory = e.target.value;
      renderColdTable();
    });

    document.getElementById("cold-minhours-filter").addEventListener("change", (e) => {
      state.coldMinHours = Number(e.target.value);
      renderColdTable();
    });

    document.getElementById("cold-exclude-glitches").addEventListener("change", (e) => {
      state.coldExcludeGlitches = e.target.checked;
      renderColdTable();
    });

    document.getElementById("cold-band-scope").addEventListener("change", renderColdBandsChart);

    document.getElementById("btn-cold-open-explorer").addEventListener("click", () => {
      const ep = findColdEpisodeById(state.selectedColdId);
      if (!ep) return;
      const spanDays = Math.max(1, Math.min(14, Math.ceil(ep.span_hours / 24) + 1));
      const iv = spanDays <= 2 ? "30" : spanDays <= 7 ? "300" : "900";
      document.getElementById("exp-date").value = ep.start_date;
      document.getElementById("exp-span").value = spanDays <= 1 ? "1" : spanDays <= 3 ? "3" : spanDays <= 7 ? "7" : "14";
      document.getElementById("exp-interval").value = iv;
      switchTab("timeline");
      loadExplorerRange();
      document.getElementById("chart-explorer").scrollIntoView({ behavior: "smooth", block: "center" });
    });

    document.getElementById("btn-export-cold").addEventListener("click", () => {
      const rows = getFilteredColdEpisodes().map((e) => [
        e.winter,
        e.mode,
        e.start_iso,
        e.end_iso,
        e.is_glitch ? e.hours_le10 : e.valid_hours,
        e.min_c1,
        e.min_c2,
        e.min_core,
        e.min_amb,
        e.mean_dt,
        (COLD_CATEGORY_META[e.category] || { label: e.category }).label,
        e.note,
      ]);
      downloadCSV(
        `beemonitor_cold_le10c_${state.coldMode}.csv`,
        ["Winter", "Scope", "Start UTC", "End UTC", "Hours <=10C", "Min C1 (C)", "Min C2 (C)", "Min Core (C)", "Min Ambient (C)", "Mean DeltaT (C)", "Assessment", "Notes"],
        rows
      );
    });

    window.addEventListener("resize", resizeVisibleCharts);
  }

  /* ---------- Bootstrap ---------- */
  async function init() {
    bindEvents();
    loadLiveReadings();

    try {
      const [sumRes, dayRes, wfRes, coldRes, coldWfRes] = await Promise.all([
        fetch("./data/seasonal_summary.json"),
        fetch("./data/daily_series.json"),
        fetch("./data/event_waveforms.json"),
        fetch("./data/cold_analysis.json"),
        fetch("./data/cold_waveforms.json"),
      ]);
      state.summary = await sumRes.json();
      state.daily = await dayRes.json();
      state.waveforms = await wfRes.json();
      state.cold = await coldRes.json();
      state.coldWaveforms = await coldWfRes.json();

      document.getElementById("archive-span").textContent =
        `15-Year Honeybee Hive Telemetry · ${state.summary.archive_start} to ${state.summary.archive_end} · emoncms.org`;
      document.getElementById("tab-swarm-count").textContent = String(state.summary.swarm_events.length);
      document.getElementById("tab-cold-count").textContent = String(state.cold.totals.both_episodes_valid);
      document.getElementById("loading-banner").classList.add("hidden");

      switchTab("seasonal");
    } catch (err) {
      document.getElementById("loading-banner").innerHTML = `<span style="color:#dc2626">Failed to load datasets: ${err.message}</span>`;
    }
  }

  init();
})();
