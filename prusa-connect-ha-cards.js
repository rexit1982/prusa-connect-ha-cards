/*
 * Prusa Connect HA cards: dashboard cards for the printers of the Prusa Connect
 * (on-premise) integration for Home Assistant.
 * https://github.com/rexit1982/prusa-connect-ha-cards
 *
 * They find the printers themselves, from the entity registry: every entity of
 * the `prusa_connect` platform, grouped by its printer device, named by its
 * translation key. Add or remove a printer in Prusa Connect and the cards
 * follow; nothing in their configuration names a printer.
 *
 * Every printer, with its job, readings, tools, queue and recent prints:
 *
 *   type: custom:pcl-printers-card
 *   layout: pager            # pager (one printer at a time) or grid (all at once)
 *   show_camera: true        # the printer's camera, when it has one
 *   history: 5               # recent prints to list, from the Last print sensor; 0 hides them
 *   queue: true              # the print queue, when the simple-queue extension is installed
 *   objects: true            # the print's objects on the bed, each one cancellable
 *   camera_view: auto        # auto (still images) or live
 *   temperature_unit: C      # C, or native to keep each sensor's own unit
 *   show_offline: true       # printers that are away
 *
 * Every printer's print queue on one timeline:
 *
 *   type: custom:pcl-queue-card
 *   title: Print queue       # empty for none
 *   show_empty: true         # printers with nothing queued
 *   show_offline: false      # printers that are away
 *
 * A view of its own for that timeline:
 *
 *   views:
 *     - strategy:
 *         type: custom:pcl-queue
 *       title: Queues
 *       path: queue
 */

const CARD_TAG = "pcl-printers-card";
const CARD_VERSION = "0.13.0";
const STORE_KEY = `${CARD_TAG}:selected`;

// Browser storage can be missing or refuse; the pager then starts on the first printer.
const store = {
  get() {
    try {
      return window.localStorage.getItem(STORE_KEY);
    } catch {
      return null;
    }
  },
  set(value) {
    try {
      window.localStorage.setItem(STORE_KEY, value);
    } catch {
      /* not kept */
    }
  },
};
const PLATFORM = "prusa_connect";

const BUSY = new Set(["printing", "paused", "attention", "busy", "manipulating"]);

// The tone each printer state takes in Prusa Connect's own pages
// (PRINTER_STATE_TONE in packages/svelte/src/domain/printer-state.ts).
const STATE_TONE = {
  printing: "active",
  busy: "busy",
  manipulating: "moving",
  idle: "idle",
  ready: "ready",
  finished: "finished",
  stopped: "stopped",
  paused: "paused",
  attention: "attention",
  error: "fault",
  offline: "offline",
};
const toneOf = (state) => STATE_TONE[state] || "quiet";
// The queue's own timeline: a pause between two prints to take one off the bed,
// and an hour drawn for a file that names no print time.
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const BETWEEN_PRINTS = 3 * MINUTE;

// What the queue says about a file that waits instead of starting.
const QUEUE_NOTE = {
  send_failed: "Send failed",
  transfer_failed: "Transfer failed",
  not_started: "Not started",
  owner_may_not: "Owner may not print",
  owner_unknown: "Owner unknown",
  owner_unchecked: "Waits for a person",
  printer_not_free: "Printer busy",
  no_storage: "No storage",
  not_arrived: "Still copying",
  taken_back: "Taken back",
};
// How Prusa Connect files an ended print: by its outcome, under the state it ended in.
const OUTCOME = {
  finished: { tone: "finished", label: "Finished" },
  failed: { tone: "fault", label: "Error" },
  cancelled: { tone: "stopped", label: "Stopped" },
  unknown: { tone: "quiet", label: "Unknown" },
};

// The words Prusa Connect puts on a state (state.* in its en.json).
const STATE_LABEL = { manipulating: "Moving" };

// The progress bar's colour for a state (PRINTER_STATE_PROGRESS_TONE and the
// printing override in job-bar.svelte).
const progressTone = (state) =>
  state === "printing"
    ? "printing"
    : state === "finished"
      ? "success"
      : ["error", "paused", "stopped", "attention"].includes(state)
        ? "muted"
        : "progress";

// Prusa Connect's heater rules (domain/heating.ts): within 2° of the target is
// at temperature, and a heater with no target above 40° is still cooling.
const HEATING_TOLERANCE = 2;
const COOLING_FLOOR = 40;
function heaterState(current, target, chamber) {
  if (current === null || current === undefined) return "not-reported";
  if (target === null || target === undefined || target <= 0) return !chamber && current > COOLING_FLOOR ? "cooling" : "off";
  if (current < target - HEATING_TOLERANCE) return "heating";
  if (current > target + HEATING_TOLERANCE) return "cooling";
  return "at-temperature";
}
// The states a printer skips an object in: while it prints, and while it waits mid-print.
const OBJECT_STATES = new Set(["printing", "paused", "attention"]);
// The room left around the objects in the drawing, as a part of their larger side.
const BED_MARGIN = 0.15;

// The part of the bed that holds a box of objects, with a margin, in the bed's
// own shape so the drawing keeps its size. It never reaches past the bed, and
// never shows less than a fifth of it, so a single small part keeps its context.
// In drawing coordinates: y runs from the back of the bed down to its front.
function cropToObjects(box, bedX, bedY) {
  const margin = Math.max(box.x1 - box.x0, box.y1 - box.y0) * BED_MARGIN;
  const ratio = bedX / bedY;
  const w = Math.min(bedX, Math.max(box.x1 - box.x0 + 2 * margin, (box.y1 - box.y0 + 2 * margin) * ratio, bedX / 5));
  const h = w / ratio;
  const clamp = (start, size, limit) => Math.min(Math.max(start, 0), Math.max(limit - size, 0));
  const cx = (box.x0 + box.x1) / 2;
  const cy = bedY - (box.y0 + box.y1) / 2;
  return { x: clamp(cx - w / 2, w, bedX), y: clamp(cy - h / 2, h, bedY), w, h };
}

const COLOR_RE = /^#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const MISSING = new Set(["unknown", "unavailable", "", undefined, null]);

const esc = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const num = (value) => {
  if (MISSING.has(value)) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

const titleCase = (text) => String(text).replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());

// The tool a tool entity belongs to, 1-based as the printer counts: from the
// entity id first, then from the name the integration gives it.
function toolOf(entityId, stateObj) {
  let m = /_tool_(\d+)(?:_slot_(\d+))?_/.exec(entityId);
  if (!m) {
    const name = stateObj?.attributes?.friendly_name ?? "";
    m = /\b(?:Tool|Nástroj)\s+(\d+)(?:\s+slot\s+(\d+))?/i.exec(name);
  }
  if (!m) return null;
  return { tool: Number(m[1]), slot: m[2] !== undefined ? Number(m[2]) : null };
}

class PclPrintersCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._printerEls = new Map(); // device id -> { root, body, cameraSlot, html, cameras: Map }
    this._helpers = null;
    this._renderQueued = false;
    this._selected = store.get();
    this._order = [];
    this._navHtml = "";
    this.shadowRoot.addEventListener("click", (ev) => this._onClick(ev));
    this.shadowRoot.addEventListener("touchstart", (ev) => this._touchStart(ev), { passive: true });
    this.shadowRoot.addEventListener("touchend", (ev) => this._touchEnd(ev), { passive: true });
  }

  static getStubConfig() {
    return {};
  }

  setConfig(config) {
    this._config = {
      layout: "pager",
      show_camera: true,
      camera_view: "auto",
      temperature_unit: "C",
      show_offline: true,
      history: 5,
      queue: true,
      objects: true,
      ...(config || {}),
    };
    this._queueRender();
  }

  set hass(hass) {
    this._hass = hass;
    for (const entry of this._printerEls.values()) {
      for (const cam of entry.cameras.values()) cam.hass = hass;
    }
    this._queueRender();
  }

  getCardSize() {
    return 12;
  }

  getGridOptions() {
    return { columns: "full" };
  }

  connectedCallback() {
    this._queueRender();
  }

  _queueRender() {
    if (this._renderQueued) return;
    this._renderQueued = true;
    requestAnimationFrame(() => {
      this._renderQueued = false;
      this._render();
    });
  }

  // ---- the model -------------------------------------------------------

  _printers() {
    const hass = this._hass;
    const byDevice = new Map();
    for (const entry of Object.values(hass.entities || {})) {
      if (entry.platform !== PLATFORM || !entry.device_id) continue;
      if (!byDevice.has(entry.device_id)) byDevice.set(entry.device_id, []);
      byDevice.get(entry.device_id).push(entry);
    }

    const printers = [];
    for (const [deviceId, entries] of byDevice) {
      const index = new Map();
      const cameras = [];
      let connectivity = null;
      for (const entry of entries) {
        const id = entry.entity_id;
        const domain = id.split(".")[0];
        const stateObj = hass.states[id];
        if (domain === "camera") {
          cameras.push(id);
          continue;
        }
        if (domain === "binary_sensor" && !entry.translation_key && stateObj?.attributes?.device_class === "connectivity") {
          connectivity = id;
          continue;
        }
        if (!entry.translation_key) continue;
        const where = toolOf(id, stateObj);
        const key = `${domain}|${entry.translation_key}|${where?.tool ?? ""}|${where?.slot ?? ""}`;
        index.set(key, id);
      }
      const state = index.get("sensor|state||");
      if (!state) continue; // the server's own device, not a printer

      const device = hass.devices?.[deviceId] || {};
      const find = (domain, key, tool = "", slot = "") => index.get(`${domain}|${key}|${tool}|${slot}`);

      const heads = new Set();
      const slots = new Map();
      for (const key of index.keys()) {
        const [, , tool, slot] = key.split("|");
        if (!tool) continue;
        heads.add(Number(tool));
        if (slot) {
          if (!slots.has(Number(tool))) slots.set(Number(tool), new Set());
          slots.get(Number(tool)).add(Number(slot));
        }
      }

      printers.push({
        deviceId,
        name: device.name_by_user || device.name || hass.states[state]?.attributes?.friendly_name || state,
        model: device.model || "",
        state,
        connectivity,
        cameras: cameras.sort(),
        find,
        heads: [...heads].sort((a, b) => a - b),
        slots,
      });
    }
    printers.sort((a, b) => a.name.localeCompare(b.name));
    return printers;
  }

  // ---- values ----------------------------------------------------------

  _st(entityId) {
    return entityId ? this._hass.states[entityId] : undefined;
  }

  _temp(entityId) {
    const s = this._st(entityId);
    const v = num(s?.state);
    if (v === null) return null;
    const unit = s.attributes?.unit_of_measurement;
    if (this._config.temperature_unit === "C" && unit === "°F") return { value: ((v - 32) * 5) / 9, unit: "°C" };
    return { value: v, unit: unit || "" };
  }

  _fmtTemp(t) {
    return t ? `${Math.round(t.value)} ${t.unit}` : "—";
  }

  _minutes(entityId) {
    const s = this._st(entityId);
    const v = num(s?.state);
    if (v === null) return null;
    const unit = s.attributes?.unit_of_measurement;
    if (unit === "s") return v / 60;
    if (unit === "h") return v * 60;
    if (unit === "d") return v * 1440;
    return v;
  }

  _fmtDuration(minutes) {
    if (minutes === null) return null;
    const m = Math.round(minutes);
    const h = Math.floor(m / 60);
    return h ? `${h} h ${m % 60} min` : `${m} min`;
  }

  _fmtFinish(entityId) {
    const s = this._st(entityId);
    if (!s || MISSING.has(s.state)) return null;
    const when = new Date(s.state);
    if (Number.isNaN(when.getTime())) return null;
    const lang = this._hass.locale?.language || this._hass.language || undefined;
    const time = when.toLocaleTimeString(lang, { hour: "numeric", minute: "2-digit" });
    const today = new Date();
    if (when.toDateString() === today.toDateString()) return time;
    return `${when.toLocaleDateString(lang, { weekday: "short" })} ${time}`;
  }

  _diameter(entityId) {
    const s = this._st(entityId);
    const v = num(s?.state);
    if (v === null) return null;
    const unit = s.attributes?.unit_of_measurement;
    const mm = unit === "in" ? v * 25.4 : unit === "cm" ? v * 10 : v;
    return `${Number(mm.toFixed(2))} mm`;
  }

  _on(entityId) {
    return this._st(entityId)?.state === "on";
  }

  _material(entityId) {
    const s = this._st(entityId);
    if (!s) return null;
    const text = MISSING.has(s.state) ? "" : s.state;
    const color = s.attributes?.color;
    return { text, color: COLOR_RE.test(color || "") ? color : null };
  }

  _dot(color) {
    return color ? `<span class="dot" style="background:${color}"></span>` : "";
  }

  // A temperature as Prusa Connect writes it: 215°, or 48°/215° against a
  // target, tinted and arrowed by what the heater is doing.
  _heat(now, target, chamber = false) {
    if (!now) return `<span class="heat muted">—</span>`;
    const t = target && target.value > 0 ? target.value : null;
    const state = heaterState(now.value, t, chamber);
    const arrow = state === "heating" ? "↑" : state === "cooling" ? "↓" : "";
    return `<span class="heat h-${state}">${Math.round(now.value)}°${
      t !== null ? `<span class="tgt">/${Math.round(t)}°</span>` : ""
    }${arrow ? `<span class="arrow">${arrow}</span>` : ""}</span>`;
  }

  // ---- rendering -------------------------------------------------------

  _render() {
    if (!this._hass || !this._config) return;
    // Prusa Connect's light or dark palette, following Home Assistant's theme.
    this.toggleAttribute("data-dark", Boolean(this._hass.themes?.darkMode));
    const root = this.shadowRoot;
    const pager = this._config.layout !== "grid";
    if (!root.querySelector(".printers") || root.host.dataset.layout !== (pager ? "pager" : "grid")) {
      root.innerHTML = `<style>${STYLE}</style><div class="nav"></div><div class="printers ${pager ? "paged" : "grid"}"></div>`;
      root.host.dataset.layout = pager ? "pager" : "grid";
      this._printerEls.clear();
      this._navHtml = "";
    }
    const container = root.querySelector(".printers");
    const nav = root.querySelector(".nav");

    if (!this._hass.entities) {
      container.innerHTML = `<ha-card><div class="empty">This version of Home Assistant doesn't give cards the entity registry.</div></ha-card>`;
      return;
    }

    let printers = this._printers();
    if (!this._config.show_offline) {
      printers = printers.filter((p) => this._st(p.state)?.state !== "unavailable");
    }

    this._order = printers.map((p) => p.deviceId);
    let shown = printers;
    if (pager && printers.length) {
      if (!this._order.includes(this._selected)) this._selected = this._order[0];
      shown = printers.filter((p) => p.deviceId === this._selected);
      const navHtml = this._navHtmlFor(printers);
      if (navHtml !== this._navHtml) {
        nav.innerHTML = navHtml;
        this._navHtml = navHtml;
        nav.querySelector(".pchip.on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    } else if (this._navHtml) {
      nav.innerHTML = "";
      this._navHtml = "";
    }

    const seen = new Set();
    for (const printer of shown) {
      seen.add(printer.deviceId);
      let entry = this._printerEls.get(printer.deviceId);
      if (!entry) {
        const card = document.createElement("ha-card");
        card.className = "printer";
        card.innerHTML = `<div class="body"></div>`;
        entry = { root: card, body: card.querySelector(".body"), html: "", cameras: new Map() };
        this._printerEls.set(printer.deviceId, entry);
      }
      container.appendChild(entry.root); // keeps the sorted order
      const html = this._printerHtml(printer);
      if (html !== entry.html) {
        // Keep the camera elements across redraws: detach, redraw, put back.
        const kept = [...entry.cameras.values()];
        kept.forEach((el) => el.remove());
        entry.body.innerHTML = html;
        entry.html = html;
        const slot = entry.body.querySelector(".camera");
        if (slot) kept.forEach((el) => slot.appendChild(el));
      }
      this._syncCameras(printer, entry);
    }
    for (const [deviceId, entry] of this._printerEls) {
      if (seen.has(deviceId)) continue;
      entry.root.remove();
      // A printer paged away from is kept, ready to come back; one that left is forgotten.
      if (!this._order.includes(deviceId)) this._printerEls.delete(deviceId);
    }

    if (!printers.length) {
      if (!container.querySelector(".empty-card")) {
        container.innerHTML = `<ha-card class="empty-card"><div class="empty">No printers found in the Prusa Connect integration.</div></ha-card>`;
        this._printerEls.clear();
      }
    } else {
      container.querySelector(".empty-card")?.remove();
    }
  }

  async _syncCameras(printer, entry) {
    const slot = entry.body.querySelector(".camera");
    const wanted = this._config.show_camera ? printer.cameras.filter((id) => this._st(id)) : [];
    for (const [id, el] of entry.cameras) {
      if (!wanted.includes(id)) {
        el.remove();
        entry.cameras.delete(id);
      }
    }
    if (!slot || !wanted.length) return;
    if (!this._helpers && window.loadCardHelpers) this._helpers = await window.loadCardHelpers();
    if (!this._helpers) return;
    for (const id of wanted) {
      let el = entry.cameras.get(id);
      if (!el) {
        el = this._helpers.createCardElement({
          type: "picture-entity",
          entity: id,
          camera_view: this._config.camera_view === "live" ? "live" : "auto",
          show_name: false,
          show_state: false,
        });
        entry.cameras.set(id, el);
      }
      el.hass = this._hass;
      if (el.parentNode !== slot) slot.appendChild(el);
    }
  }

  _printerHtml(p) {
    const stateObj = this._st(p.state);
    const offline = !stateObj || stateObj.state === "unavailable" || (p.connectivity && this._st(p.connectivity)?.state === "off");
    const state = offline ? "offline" : stateObj.state;
    const label = STATE_LABEL[state] || titleCase(state);
    const busy = BUSY.has(state);

    // Job, laid out as Prusa Connect's printer card lays it out.
    const progress = num(this._st(p.find("sensor", "progress"))?.state);
    const jobName = this._st(p.find("sensor", "job_name"))?.state;
    const remaining = this._fmtDuration(this._minutes(p.find("sensor", "time_remaining")));
    const finish = this._fmtFinish(p.find("sensor", "finish_time"));

    let job = "";
    if (busy || (state === "finished" && !MISSING.has(jobName))) {
      const pct = progress === null ? null : Math.max(0, Math.min(100, progress));
      job = `
        <div class="job">
          <div class="jobline">
            <span class="file" title="${esc(MISSING.has(jobName) ? "" : jobName)}">${MISSING.has(jobName) ? "" : esc(jobName)}</span>
            ${pct === null ? "" : `<span class="pct">${Math.round(pct)}%</span>`}
          </div>
          <div class="bar">${pct === null ? "" : `<div class="fill p-${progressTone(state)}" style="width:${pct}%"></div>`}</div>
          ${busy && (remaining || finish) ? `<div class="facts">
            ${remaining ? `<span class="left">${esc(remaining)} left</span>` : ""}
            ${finish ? `<span>Ends at ${esc(finish)}</span>` : ""}
          </div>` : ""}
        </div>`;
    }

    // Readings: each tile appears once the integration has the entity for it.
    const tiles = [];
    // `value` is trusted markup built here; everything from a state is escaped before it gets there.
    // Prusa Connect's reading boxes: an icon and the value; the name is the tooltip.
    const tile = (id, icon, label, value) =>
      tiles.push(`<div class="stat" title="${esc(label)}" aria-label="${esc(label)}" ${id ? `data-more="${esc(id)}"` : ""}>
        <ha-icon icon="${icon}"></ha-icon><span class="svalue">${value}</span></div>`);
    const tempTile = (sensorKey, targetKey, icon, label, chamber = false) => {
      const id = p.find("sensor", sensorKey);
      const targetId = p.find("number", targetKey);
      if (!id && !targetId) return;
      tile(id || targetId, icon, label, this._heat(this._temp(id), this._temp(targetId), chamber));
    };
    const percentTile = (key, icon, label) => {
      const id = p.find("number", key) || p.find("sensor", key);
      if (!id) return;
      const v = num(this._st(id)?.state);
      tile(id, icon, label, v === null ? "—" : `${Math.round(v)}%`);
    };
    const rpmTile = (id, icon, label, tag = "") => {
      if (!id) return;
      const v = num(this._st(id)?.state);
      // The unit is in the tooltip: a box this narrow holds the number and the fan's tag.
      const reading = v === null ? "—" : `${Math.round(v)}`;
      tile(id, icon, `${label} (rpm)`, `${tag ? `<span class="unit">${tag}</span> ` : ""}${reading}`);
    };
    tempTile("bed_temperature", "bed_target_temperature", "mdi:radiator", "Bed");
    tempTile("chamber_temperature", "chamber_target_temperature", "mdi:home-thermometer-outline", "Chamber", true);
    percentTile("speed", "mdi:speedometer", "Speed");
    percentTile("flow", "mdi:water-percent", "Flow");
    // The fans of the head on the carriage; the heads of a toolchanger share them.
    const fanHead = p.heads.find((t) => this._on(p.find("binary_sensor", "active", t))) ?? p.heads[0];
    rpmTile(p.find("sensor", "print_fan_speed", fanHead), "mdi:fan", "Part fan");
    rpmTile(p.find("sensor", "heatbreak_fan_speed", fanHead), "mdi:fan-chevron-up", "Hotend fan");
    rpmTile(p.find("sensor", "chamber_fan_1_speed"), "mdi:fan", "Chamber fan 1", "C1");
    rpmTile(p.find("sensor", "chamber_fan_2_speed"), "mdi:fan", "Chamber fan 2", "C2");
    const stats = tiles.length ? `<div class="stats">${tiles.join("")}</div>` : "";

    // Controls: only those the printer takes now. Pause, Resume and Stop while it
    // prints; Set ready and Print next of the queue while it stands idle. Print next
    // stays away when the queue starts the next file by itself.
    const buttons = offline
      ? ""
      : [
          this._ctl(p, "pause", "mdi:pause", "Pause"),
          this._ctl(p, "resume", "mdi:play", "Resume"),
          this._ctl(p, "stop", "mdi:stop", "Stop", `Stop the print on ${p.name}?`),
          this._config.queue === false ? "" : this._queueCtls(p),
        ].join("");
    const controls = buttons ? `<div class="controls">${buttons}</div>` : "";

    const camera = this._config.show_camera && p.cameras.some((id) => this._st(id)) ? `<div class="camera"></div>` : "";

    return `
      <div class="head" data-more="${esc(p.state)}">
        <div class="titleline">
          <span class="name">${esc(p.name)}</span>
          <span class="status tone-${toneOf(state)}">${esc(label)}</span>
        </div>
        ${p.model ? `<div class="model">${esc(p.model)}</div>` : ""}
      </div>
      <div class="top ${camera ? "with-camera" : ""}">
        ${camera}
        <div class="side">${this._promptHtml(p, offline)}${job}${this._objectsHtml(p, state)}${stats}${controls}${this._queueHtml(p, offline)}${this._historyHtml(p)}</div>
      </div>
      ${this._toolsHtml(p)}`;
  }

  // A control button, there only while the printer takes it.
  _ctl(p, key, icon, text, confirm) {
    const id = p.find("button", key);
    const s = id && this._st(id);
    if (!s || s.state === "unavailable") return "";
    return `<button class="ctl ${key}" data-press="${esc(id)}" ${confirm ? `data-confirm="${esc(confirm)}"` : ""}>
      <ha-icon icon="${icon}"></ha-icon><span>${text}</span></button>`;
  }

  // Set ready and Print next of the queue. Print next stays away when the queue
  // starts the next file by itself.
  _queueCtls(p) {
    const queue = this._st(p.find("sensor", "queue"));
    if (!queue || queue.state === "unavailable") return "";
    return [
      this._ctl(p, "queue_ready", "mdi:checkbox-marked-circle-outline", "Set ready"),
      queue.attributes?.starts_alone ? "" : this._ctl(p, "queue_start", "mdi:play", "Print next"),
    ].join("");
  }

  // The print queue of the simple-queue extension: when each file prints, the file
  // it prints and the files that wait, each with buttons to move it or take it off.
  // Print next and Set ready sit with the printer's controls.
  _queueHtml(p, offline, { timeline = true, title = true } = {}) {
    if (this._config.queue === false) return "";
    const id = p.find("sensor", "queue");
    const s = this._st(id);
    if (!s || s.state === "unavailable") return "";
    const entries = s.attributes?.entries || [];
    let place = 0;
    const waitingCount = entries.filter((e) => e.state === "waiting").length;
    const rows = entries.map((entry) => {
      const waiting = entry.state === "waiting";
      if (waiting) place += 1;
      const badge = !waiting
        ? `<span class="status mini tone-${entry.state === "printing" ? "active" : "busy"}">${entry.state === "printing" ? "Printing" : "Sending"}</span>`
        : `<span class="status mini tone-${place === 1 ? "ready" : "quiet"}">${place === 1 ? "Next" : `#${place}`}</span>`;
      const estimate = entry.estimated > 0 ? `~${this._fmtDuration(entry.estimated / 60)}` : "";
      const note = QUEUE_NOTE[entry.note] || (entry.note ? titleCase(entry.note) : "");
      // A multi-tool file names a material per tool; each once is enough.
      const material = [...new Set(String(entry.material || "").split(";").map((m) => m.trim()).filter(Boolean))].join(", ");
      const meta = [estimate, material].filter(Boolean).map(esc).join(" · ");
      // Up and down move a waiting file one place among the waiting files, 0 being the next.
      const move = (to, icon, title) =>
        `<button class="qbtn" title="${title}" ${to < 0 || to >= waitingCount ? "disabled" : ""}
           data-move="${esc(entry.id)}" data-position="${to}" data-queue="${esc(id)}"><ha-icon icon="${icon}"></ha-icon></button>`;
      const remove = waiting && !offline
        ? `<span class="qctl">${move(place - 2, "mdi:chevron-up", "Move up")}${move(place, "mdi:chevron-down", "Move down")}<button class="qbtn qrm" title="Remove from the queue" data-remove="${esc(entry.id)}" data-queue="${esc(id)}"
             data-confirm="${esc(`Remove ${entry.file} from the queue?`)}"><ha-icon icon="mdi:close"></ha-icon></button></span>`
        : "<span></span>";
      return `
        <div class="hrow qrow">
          ${badge}
          <span class="hfile" title="${esc(entry.file)}">${esc(entry.file)}</span>
          <span class="hmeta">${meta}${note ? `${meta ? " · " : ""}<span class="qnote">${esc(note)}</span>` : ""}</span>
          ${remove}
        </div>`;
    });
    return `
      <div class="queue">
        ${title ? `<div class="qtitle">
          <span class="htitle-text" data-more="${esc(id)}">Queue${entries.length ? "" : ` <span class="muted">· nothing waiting</span>`}</span>
        </div>` : ""}
        ${timeline ? this._timelineHtml(p, entries) : ""}
        ${rows.join("")}
      </div>`;
  }

  // When each file prints, laid out from `now` as the queue's own timeline lays
  // it out: what is on the bed for what the printer says is left, then each
  // waiting file for its sliced time, with a pause between two prints to take one
  // off the bed. A file that names no time is drawn as an hour, striped.
  _plan(p, entries, now) {
    const slots = [];
    let cursor = now;
    const left = this._minutes(p.find("sensor", "time_remaining"));
    const state = this._stateOf(p);
    const onBed = ["printing", "paused", "attention"].includes(state);
    const queued = entries.some((e) => e.state !== "waiting");
    const place = (file, ms, active, entry = null) => {
      const known = ms !== null;
      const end = cursor + (known ? ms : HOUR);
      slots.push({ file, entry, active, start: cursor, end, known });
      cursor = end + BETWEEN_PRINTS;
    };
    // A print the queue didn't start is still on the bed first.
    if (onBed && !queued) {
      const job = this._st(p.find("sensor", "job_name"))?.state;
      place(MISSING.has(job) ? "Printing" : job, left > 0 ? left * MINUTE : null, true);
    }
    for (const entry of entries) {
      const active = entry.state !== "waiting";
      let ms = entry.estimated > 0 ? entry.estimated * 1000 : null;
      if (active && left > 0 && entry.state === "printing") ms = left * MINUTE;
      place(entry.file, ms, active, entry);
    }
    return slots;
  }

  // A time axis from `from` to `to`: marks on whole hours, few enough to read on a phone.
  _axisHtml(from, to) {
    const span = to - from;
    const step = [1, 2, 3, 6, 12, 24, 48].find((h) => span / (h * HOUR) <= 5.5) || 72;
    const first = new Date(from);
    first.setMinutes(0, 0, 0);
    while (first.getHours() % Math.min(step, 24)) first.setHours(first.getHours() + 1);
    const ticks = [];
    for (let t = first.getTime(); t < to; t += step * HOUR) {
      if (t <= from) continue;
      const d = new Date(t);
      const label = d.getHours() === 0 || step >= 24
        ? d.toLocaleDateString(this._lang(), { weekday: "short" })
        : d.toLocaleTimeString(this._lang(), { hour: "numeric" });
      ticks.push(`<span class="tl-tick" style="left:${((t - from) / span) * 100}%">${esc(label)}</span>`);
    }
    return `<div class="tl-axis">${ticks.join("")}</div>`;
  }

  // One printer's slots on the axis, with the red line at now.
  _laneHtml(slots, from, to, now) {
    const at = (t) => ((t - from) / (to - from)) * 100;
    const time = (t) => new Date(t).toLocaleTimeString(this._lang(), { hour: "numeric", minute: "2-digit" });
    const bars = slots
      .map((slot) => {
        const left = at(slot.start);
        const width = Math.max(at(slot.end) - left, 0.6);
        const cls = !slot.known ? "unknown" : slot.active ? "active" : "waiting";
        const title = `${slot.file}\n${slot.known ? `${time(slot.start)} – ${time(slot.end)}` : "No print time"}`;
        return `<div class="tl-slot ${cls}" style="left:${left}%;width:${width}%" title="${esc(title)}"><span>${esc(slot.file)}</span></div>`;
      })
      .join("");
    return `<div class="tl-lane">${bars}<div class="tl-now" style="left:${at(now)}%"></div></div>`;
  }

  _lang() {
    return this._hass.locale?.language || this._hass.language || undefined;
  }

  // When the last slot ends, today by the time alone.
  _fmtDone(t) {
    const d = new Date(t);
    const today = d.toDateString() === new Date().toDateString();
    const day = today ? "" : `${d.toLocaleDateString(this._lang(), { weekday: "short" })} `;
    return `${day}${d.toLocaleTimeString(this._lang(), { hour: "numeric", minute: "2-digit" })}`;
  }

  _timelineHtml(p, entries) {
    if (!entries.length) return "";
    const now = Date.now();
    const slots = this._plan(p, entries, now);
    const last = slots[slots.length - 1].end;
    const span = Math.max(last - now, HOUR);
    const from = now - span * 0.02;
    const to = last + span * 0.02;
    const firm = slots.every((slot) => slot.known);
    return `
      <div class="timeline">
        ${this._axisHtml(from, to)}
        ${this._laneHtml(slots, from, to, now)}
        <div class="tdone">${firm ? "Done about" : "Done at the earliest"} ${esc(this._fmtDone(last))}</div>
      </div>`;
  }

  // What the printer shows on its screen while it waits for a person, such as a
  // filament runout or a filter reminder, with its buttons, so it can be answered
  // from here. Every press asks first: a button such as Cancel can end a print.
  _promptHtml(p, offline) {
    const id = p.find("sensor", "prompt");
    const s = this._st(id);
    if (offline || !s || MISSING.has(s.state)) return "";
    const a = s.attributes || {};
    const text = a.text && a.text !== s.state ? `<div class="ptext">${esc(a.text)}</div>` : "";
    // The printer is sent back its own name for a button; the screen's label is shown.
    const labels = a.labels || [];
    const buttons = (a.buttons || [])
      .map((b, i) => {
        const label = labels[i] || b;
        return `<button class="ctl" data-prompt="${esc(id)}" data-button="${esc(b)}" data-confirm="${esc(`Press ${label} on ${p.name}?`)}">${esc(label)}</button>`;
      })
      .join("");
    return `
      <div class="prompt tone-attention">
        <div class="ptitle" data-more="${esc(id)}">
          <ha-icon icon="mdi:message-alert-outline"></ha-icon><span>${esc(s.state)}</span>
          ${a.code && a.code !== s.state ? `<span class="pcode">#${esc(a.code)}</span>` : ""}
        </div>
        ${text}
        ${buttons ? `<div class="pbuttons">${buttons}</div>` : `<div class="ptext">Answer it on the printer.</div>`}
      </div>`;
  }

  // The objects of the print on its bed, from the Objects sensor, as Prusa
  // Connect's printer page draws them: each object's outline from the file, its
  // number, and a list beside it to cancel one. Cancelling skips the object for
  // the rest of the print; the printer prints the others. One object needs no
  // choice: cancelling it is stopping the print.
  _objectsHtml(p, state) {
    if (this._config.objects === false || !OBJECT_STATES.has(state)) return "";
    const id = p.find("sensor", "objects");
    const s = this._st(id);
    const objects = (s?.attributes?.objects || []).filter((o) => Number.isInteger(o?.id));
    if (MISSING.has(s?.state) || objects.length < 2) return "";
    const nameOf = (o) => o.name || `Object ${o.id + 1}`;
    const confirm = (o) => `Cancel ${nameOf(o)} on ${p.name}? The printer skips it for the rest of the print and prints the others.`;
    const cancelAttrs = (o) => `data-cancel-object="${esc(o.id)}" data-objects="${esc(id)}" data-confirm="${esc(confirm(o))}"`;
    const done = objects.filter((o) => o.cancelled).length;

    const rows = objects
      .map(
        (o) => `
        <div class="orow ${o.cancelled ? "cancelled" : ""}">
          <span class="onum">${o.id + 1}</span>
          <span class="oname" title="${esc(nameOf(o))}">${esc(nameOf(o))}</span>
          ${o.cancelled
            ? `<span class="status mini tone-stopped">Cancelled</span>`
            : `<button class="obtn" ${cancelAttrs(o)} aria-label="${esc(`Cancel ${nameOf(o)}`)}">Cancel</button>`}
        </div>`,
      )
      .join("");

    return `
      <div class="objects">
        <div class="qtitle">
          <span class="htitle-text" data-more="${esc(id)}">Objects${done ? ` <span class="muted">· ${done} of ${objects.length} cancelled</span>` : ""}</span>
        </div>
        ${this._bedHtml(p, objects, nameOf, cancelAttrs)}
        <div class="olist">${rows}</div>
      </div>`;
  }

  // The objects that have an outline, drawn on the part of the bed that holds
  // them. The file measures from the bed's front left corner, so y is turned
  // over to put the front at the bottom. No outline, no drawing: the list stays.
  _bedHtml(p, objects, nameOf, cancelAttrs) {
    const drawn = objects
      .map((o) => ({ o, points: (o.outline || []).filter((pt) => Array.isArray(pt) && pt.every(Number.isFinite)) }))
      .filter((d) => d.points.length >= 3);
    if (!drawn.length) return "";
    const all = drawn.flatMap((d) => d.points);
    const xs = all.map((pt) => pt[0]);
    const ys = all.map((pt) => pt[1]);
    const box = { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
    const attrs = this._st(p.state)?.attributes || {};
    const bedX = num(attrs.build_volume_x) || box.x1 + 10;
    const bedY = num(attrs.build_volume_y) || box.y1 + 10;
    const view = cropToObjects(box, bedX, bedY);
    const flip = (y) => bedY - y;
    const label = view.w / 22;

    const shapes = drawn
      .map(({ o, points }) => {
        const pts = points.map(([x, y]) => `${+x.toFixed(1)},${+flip(y).toFixed(1)}`).join(" ");
        const cx = points.reduce((sum, pt) => sum + pt[0], 0) / points.length;
        const cy = flip(points.reduce((sum, pt) => sum + pt[1], 0) / points.length);
        const pick = o.cancelled ? "" : cancelAttrs(o);
        return `
          <g class="obj ${o.cancelled ? "cancelled" : ""}" ${pick}>
            <title>${esc(nameOf(o))}${o.cancelled ? " (cancelled)" : ""}</title>
            <polygon points="${pts}" vector-effect="non-scaling-stroke"></polygon>
            <text x="${+cx.toFixed(1)}" y="${+cy.toFixed(1)}" font-size="${+label.toFixed(2)}">${o.id + 1}</text>
          </g>`;
      })
      .join("");
    return `
      <svg class="bed" viewBox="${+view.x.toFixed(1)} ${+view.y.toFixed(1)} ${+view.w.toFixed(1)} ${+view.h.toFixed(1)}"
           preserveAspectRatio="xMidYMid meet" role="img" aria-label="The objects on the bed">
        <rect class="plate" x="0" y="0" width="${bedX}" height="${bedY}" vector-effect="non-scaling-stroke"></rect>
        ${shapes}
      </svg>`;
  }

  // Recent prints, as Prusa Connect's jobs table lists them: how each ended,
  // the file, when it started and how long it ran.
  _historyHtml(p) {
    const count = Number(this._config.history) || 0;
    const id = p.find("sensor", "last_print");
    const prints = (this._st(id)?.attributes?.history || []).slice(0, count);
    if (!count || !prints.length) return "";
    const lang = this._hass.locale?.language || this._hass.language || undefined;
    const rows = prints.map((job) => {
      const outcome = OUTCOME[job.outcome] || OUTCOME.unknown;
      const started = job.started ? new Date(job.started) : null;
      const when = started && !Number.isNaN(started.getTime())
        ? started.toLocaleString(lang, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
        : "";
      const ran = job.duration > 0 ? this._fmtDuration(job.duration / 60) : "";
      // A print that failed or was stopped says how far it got.
      const got = (job.outcome === "failed" || job.outcome === "cancelled") && num(job.progress) !== null
        ? `${Math.round(job.progress)}%` : "";
      const meta = [when, ran, got].filter(Boolean).map(esc).join(" · ");
      return `
        <div class="hrow">
          <span class="status mini tone-${outcome.tone}">${outcome.label}</span>
          <span class="hfile" title="${esc(job.file)}">${esc(job.file)}</span>
          <span class="hmeta">${meta}</span>
        </div>`;
    });
    return `
      <div class="history" data-more="${esc(id)}">
        <div class="htitle">Recent prints</div>
        ${rows.join("")}
      </div>`;
  }

  _toolsHtml(p) {
    if (!p.heads.length) return "";
    const multi = p.heads.length > 1;
    const boxes = p.heads.map((t) => {
      const active = this._on(p.find("binary_sensor", "active", t));
      const tempId = p.find("sensor", "nozzle_temperature", t);
      const temp = this._temp(tempId);
      const targetId = p.find("number", "nozzle_target_temperature", t);
      const target = this._temp(targetId);

      const parked = !temp || Math.round(temp.value) === -1;
      const tempHtml = parked ? `<span class="muted">${multi ? "Parked" : "—"}</span>` : this._heat(temp, target);

      let material;
      const slotNumbers = [...(p.slots.get(t) || [])].sort((a, b) => a - b);
      if (slotNumbers.length) {
        material = slotNumbers
          .map((s) => {
            const m = this._material(p.find("sensor", "slot_material", t, s));
            const on = this._on(p.find("binary_sensor", "slot_active", t, s));
            const text = `${this._dot(m?.color)}${esc(m?.text || "—")}`;
            return `<span class="${on ? "slot on" : "slot"}">${text}</span>`;
          })
          .join("");
      } else {
        const m = this._material(p.find("sensor", "material", t));
        material = m && m.text ? `<span class="slot">${this._dot(m.color)}${esc(m.text)}</span>` : `<span class="muted">—</span>`;
      }

      const dia = this._diameter(p.find("sensor", "nozzle_diameter", t));
      const badges = [
        this._on(p.find("binary_sensor", "nozzle_high_flow", t)) ? `<span class="badge" title="High-flow nozzle">HF</span>` : "",
        this._on(p.find("binary_sensor", "nozzle_hardened", t)) ? `<span class="badge" title="Hardened nozzle">H</span>` : "",
      ].join("");
      const nozzle = dia || badges ? `${esc(dia ? dia.replace(" mm", "") : "")}${badges}` : "";
      const more = tempId || targetId;

      return `
        <div class="tool ${active ? "active" : ""} ${slotNumbers.length ? "wide" : ""}" ${more ? `data-more="${esc(more)}"` : ""}>
          <div class="tline">
            <span class="tname">${active ? `<span class="mark">▶</span>` : ""}T${t}</span>
            <span class="ttemp">${tempHtml}</span>
          </div>
          <div class="tline">
            <span class="tmat">${material}</span>
            ${nozzle ? `<span class="tnoz" title="Nozzle diameter in mm">${nozzle}</span>` : ""}
          </div>
        </div>`;
    });
    return `<div class="tools">${boxes.join("")}</div>`;
  }

  // ---- paging ----------------------------------------------------------

  _stateOf(p) {
    const s = this._st(p.state);
    const offline = !s || s.state === "unavailable" || (p.connectivity && this._st(p.connectivity)?.state === "off");
    return offline ? "offline" : s.state;
  }

  _navHtmlFor(printers) {
    const many = printers.length > 1;
    const index = this._order.indexOf(this._selected);
    const chips = printers
      .map((p) => {
        const state = this._stateOf(p);
        const progress = BUSY.has(state) ? num(this._st(p.find("sensor", "progress"))?.state) : null;
        const on = p.deviceId === this._selected;
        return `<button class="pchip ${on ? "on" : ""}" data-select="${esc(p.deviceId)}" title="${esc(p.name)} · ${esc(STATE_LABEL[state] || titleCase(state))}">
          <span class="sdot tone-${toneOf(state)}"></span>
          <span class="pname">${esc(p.name)}</span>${progress !== null ? `<span class="ppct">${Math.round(progress)}%</span>` : ""}
        </button>`;
      })
      .join("");
    return `
      ${many ? `<button class="step" data-step="-1" aria-label="Previous printer"><ha-icon icon="mdi:chevron-left"></ha-icon></button>` : ""}
      <div class="chips">${chips}</div>
      ${many ? `<button class="step" data-step="1" aria-label="Next printer"><ha-icon icon="mdi:chevron-right"></ha-icon></button>` : ""}
      ${many ? `<div class="count">${index + 1} / ${printers.length}</div>` : ""}`;
  }

  _select(deviceId) {
    if (!deviceId || deviceId === this._selected) return;
    this._selected = deviceId;
    store.set(deviceId);
    this._navHtml = ""; // redraw the strip with the new selection
    this._render();
  }

  _step(delta) {
    const n = this._order.length;
    if (n < 2) return;
    const i = this._order.indexOf(this._selected);
    this._select(this._order[(((i < 0 ? 0 : i) + delta) % n + n) % n]);
  }

  _touchStart(ev) {
    if (this._config.layout === "grid" || ev.touches.length !== 1) return;
    const t = ev.touches[0];
    const path = ev.composedPath();
    // A swipe that starts in something that scrolls sideways belongs to it.
    const scroller = path.find((el) => el?.classList?.contains("tools") || el?.classList?.contains("chips"));
    this._touch = scroller && scroller.scrollWidth > scroller.clientWidth ? null : { x: t.clientX, y: t.clientY, at: Date.now() };
  }

  _touchEnd(ev) {
    const start = this._touch;
    this._touch = null;
    if (!start || ev.changedTouches.length !== 1) return;
    const t = ev.changedTouches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) > 60 && Math.abs(dx) > 1.5 * Math.abs(dy) && Date.now() - start.at < 800) this._step(dx < 0 ? 1 : -1);
  }

  // ---- actions ---------------------------------------------------------

  _onClick(ev) {
    const path = ev.composedPath();
    const pick = path.find((el) => el?.dataset?.select || el?.dataset?.step);
    if (pick) {
      if (pick.dataset.select) this._select(pick.dataset.select);
      else this._step(Number(pick.dataset.step));
      return;
    }
    const answer = path.find((el) => el?.dataset?.prompt);
    if (answer) {
      ev.stopPropagation();
      const d = answer.dataset;
      const tap = {
        action: "perform-action",
        perform_action: "prusa_connect.answer_prompt",
        data: { entity_id: d.prompt, button: d.button },
        confirmation: { text: d.confirm },
      };
      this.dispatchEvent(
        new CustomEvent("hass-action", {
          bubbles: true,
          composed: true,
          detail: { config: { entity: d.prompt, tap_action: tap }, action: "tap" },
        }),
      );
      return;
    }
    const object = path.find((el) => el?.dataset?.cancelObject !== undefined && el?.dataset?.objects);
    if (object) {
      ev.stopPropagation();
      const d = object.dataset;
      const tap = {
        action: "perform-action",
        perform_action: "prusa_connect.cancel_object",
        data: { entity_id: d.objects, object: d.cancelObject },
        confirmation: { text: d.confirm },
      };
      this.dispatchEvent(
        new CustomEvent("hass-action", {
          bubbles: true,
          composed: true,
          detail: { config: { entity: d.objects, tap_action: tap }, action: "tap" },
        }),
      );
      return;
    }
    const queued = path.find((el) => el?.dataset?.remove || el?.dataset?.move);
    if (queued) {
      ev.stopPropagation();
      if (queued.disabled) return;
      const d = queued.dataset;
      const tap = d.remove
        ? {
            action: "perform-action",
            perform_action: "prusa_connect.remove_from_queue",
            data: { entity_id: d.queue, entry: d.remove },
            confirmation: { text: d.confirm },
          }
        : {
            action: "perform-action",
            perform_action: "prusa_connect.move_in_queue",
            data: { entity_id: d.queue, entry: d.move, position: Number(d.position) },
          };
      this.dispatchEvent(
        new CustomEvent("hass-action", {
          bubbles: true,
          composed: true,
          detail: { config: { entity: d.queue, tap_action: tap }, action: "tap" },
        }),
      );
      return;
    }
    const press = path.find((el) => el?.dataset?.press);
    if (press) {
      if (press.disabled) return;
      ev.stopPropagation();
      const tap = {
        action: "perform-action",
        perform_action: "button.press",
        target: { entity_id: press.dataset.press },
      };
      if (press.dataset.confirm) tap.confirmation = { text: press.dataset.confirm };
      this.dispatchEvent(
        new CustomEvent("hass-action", {
          bubbles: true,
          composed: true,
          detail: { config: { entity: press.dataset.press, tap_action: tap }, action: "tap" },
        }),
      );
      return;
    }
    const more = path.find((el) => el?.dataset?.more);
    if (more) {
      this.dispatchEvent(
        new CustomEvent("hass-more-info", { bubbles: true, composed: true, detail: { entityId: more.dataset.more } }),
      );
    }
  }
}

const STYLE = `
  /* Prusa Connect's palette (packages/svelte/src/styles/tokens.css), light then dark. */
  :host {
    display: block;
    --pcl-mono: "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    --t-active-bg: oklch(96% 0.017 267.1); --t-active-text: oklch(32.1% 0.0854 267.1); --t-active-edge: oklch(73.3% 0.1066 267.1);
    --t-busy-bg: #d9dbf3; --t-busy-edge: #8f95db;
    --t-moving-bg: #cfe6f3; --t-moving-edge: #5fb4dd;
    --t-ready-bg: #c4e8da; --t-ready-edge: #55c29c;
    --t-finished-bg: #d4eec3; --t-finished-edge: #a1ea70;
    --t-stopped-bg: #e2dbd4; --t-stopped-edge: #a89d92;
    --t-paused-bg: #e0d0e0; --t-paused-edge: #c396c4;
    --t-idle-bg: oklch(94.5% 0.035 195); --t-idle-text: oklch(30% 0.06 195); --t-idle-edge: oklch(72% 0.11 195);
    --t-attention-bg: oklch(95.7% 0.0387 37.8); --t-attention-text: oklch(35% 0.0789 37.8); --t-attention-edge: oklch(74.5% 0.1466 37.8);
    --t-fault-bg: oklch(95.6% 0.021 23.03); --t-fault-text: oklch(33.9% 0.109 23.03); --t-fault-edge: oklch(74.5% 0.1132 23.03);
    --t-quiet-bg: oklch(95.6% 0.0045 277.7); --t-quiet-text: oklch(24.1% 0.0099 277.7); --t-quiet-edge: oklch(79.4% 0.016 277.7);
    --t-offline-edge: #adadad;
    --p-printing: oklch(64% 0.2194 37.8); --p-success: #00a072; --p-muted: oklch(52.08% 0 0); --p-progress: oklch(59.84% 0.1474 264.66);
    --h-heating: oklch(35.7% 0.044 93.87); --h-cooling: oklch(32.1% 0.0854 267.1);
  }
  :host([data-dark]) {
    --t-active-bg: oklch(27.1% 0.0692 267.1); --t-active-text: oklch(77.7% 0.1231 267.1); --t-active-edge: oklch(50.3% 0.137 267.1);
    --t-busy-bg: #3d3f5a; --t-moving-bg: #34475a; --t-ready-bg: #34493f; --t-finished-bg: #435238;
    --t-stopped-bg: #47423d; --t-paused-bg: #4a404a;
    --t-idle-bg: oklch(29% 0.045 195); --t-idle-text: oklch(87% 0.08 195); --t-idle-edge: oklch(62% 0.1 195);
    --t-attention-bg: oklch(25.5% 0.0552 37.8); --t-attention-text: oklch(79.1% 0.1858 37.8); --t-attention-edge: oklch(53.9% 0.1404 37.8);
    --t-fault-bg: #3b1212; --t-fault-text: #ff8f8b; --t-fault-edge: #b54546;
    --t-quiet-bg: oklch(25.5% 0.0055 277.7); --t-quiet-text: oklch(77% 0.0138 277.7); --t-quiet-edge: oklch(49.2% 0.0157 277.7);
    --p-printing: #fa6831; --p-muted: #b8b8b8; --p-progress: #7397ec;
    --h-heating: #fbd23c; --h-cooling: oklch(77.7% 0.1231 267.1);
  }
  .tone-active { --tbg: var(--t-active-bg); --ttext: var(--t-active-text); --tedge: var(--t-active-edge); }
  .tone-busy { --tbg: var(--t-busy-bg); --ttext: var(--primary-text-color); --tedge: var(--t-busy-edge); }
  .tone-moving { --tbg: var(--t-moving-bg); --ttext: var(--primary-text-color); --tedge: var(--t-moving-edge); }
  .tone-ready { --tbg: var(--t-ready-bg); --ttext: var(--primary-text-color); --tedge: var(--t-ready-edge); }
  .tone-finished { --tbg: var(--t-finished-bg); --ttext: var(--primary-text-color); --tedge: var(--t-finished-edge); }
  .tone-stopped { --tbg: var(--t-stopped-bg); --ttext: var(--primary-text-color); --tedge: var(--t-stopped-edge); }
  .tone-paused { --tbg: var(--t-paused-bg); --ttext: var(--primary-text-color); --tedge: var(--t-paused-edge); }
  .tone-idle { --tbg: var(--t-idle-bg); --ttext: var(--t-idle-text); --tedge: var(--t-idle-edge); }
  .tone-attention { --tbg: var(--t-attention-bg); --ttext: var(--t-attention-text); --tedge: var(--t-attention-edge); }
  .tone-fault { --tbg: var(--t-fault-bg); --ttext: var(--t-fault-text); --tedge: var(--t-fault-edge); }
  .tone-quiet { --tbg: var(--t-quiet-bg); --ttext: var(--t-quiet-text); --tedge: var(--t-quiet-edge); }
  .tone-offline { --tbg: transparent; --ttext: var(--secondary-text-color); --tedge: var(--t-offline-edge); }
  .nav { display: flex; align-items: center; gap: 6px; margin-bottom: 10px; }
  .nav:empty { display: none; }
  .chips { display: flex; gap: 6px; overflow-x: auto; flex: 1; min-width: 0; scrollbar-width: none; padding: 2px; }
  .chips::-webkit-scrollbar { display: none; }
  .pchip {
    display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto; max-width: 220px;
    padding: 6px 12px; border-radius: 18px; font: inherit; font-size: 0.9em; cursor: pointer;
    color: var(--primary-text-color); background: var(--ha-card-background, var(--card-background-color, transparent));
    border: 1px solid var(--divider-color, rgba(127,127,127,.3));
  }
  .pchip.on { border-color: var(--primary-color); box-shadow: inset 0 0 0 1px var(--primary-color); font-weight: 500; }
  .pname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ppct { color: var(--secondary-text-color); font-variant-numeric: tabular-nums; }
  .sdot { width: 10px; height: 10px; border-radius: 50%; background: var(--tedge); flex: 0 0 auto; box-sizing: border-box; }
  .sdot.tone-offline { background: transparent; border: 1.5px dashed var(--t-offline-edge); }
  .step {
    flex: 0 0 auto; width: 36px; height: 36px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
    border: 1px solid var(--divider-color, rgba(127,127,127,.3)); background: var(--ha-card-background, var(--card-background-color, transparent));
    color: var(--primary-text-color); cursor: pointer; padding: 0;
  }
  .count { flex: 0 0 auto; color: var(--secondary-text-color); font-size: 0.85em; font-variant-numeric: tabular-nums; min-width: 2.6em; text-align: right; }
  .printers.paged { display: block; }
  .printers.grid {
    display: grid;
    gap: var(--ha-section-grid-row-gap, 12px);
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 460px), 1fr));
    align-items: start;
  }
  ha-card.printer { padding: 16px; }
  .empty { padding: 16px; color: var(--secondary-text-color); }
  .head { cursor: pointer; margin-bottom: 12px; }
  .titleline { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; }
  .name { font-size: 1.35em; font-weight: 500; line-height: 1.2; }
  .model { color: var(--secondary-text-color); font-size: 0.85em; margin-top: 2px; }
  /* Prusa Connect's state badge: a tinted fill, a 4px edge in the state's colour, and a hollow dashed one for a printer that is away. */
  .status {
    display: inline-flex; align-items: center; padding: 3px 8px; border-radius: 3px; white-space: nowrap;
    font-size: 13px; font-weight: 500; line-height: 1.4;
    color: var(--ttext); background: var(--tbg); border: 1px solid var(--tbg); border-left: 4px solid var(--tedge);
  }
  .status.tone-offline { border: 1px dashed var(--t-offline-edge); }
  .top { display: grid; gap: 12px; }
  .top.with-camera { grid-template-columns: repeat(auto-fit, minmax(min(100%, 220px), 1fr)); }
  .camera > * { display: block; border-radius: var(--ha-card-border-radius, 12px); overflow: hidden; }
  .camera > * + * { margin-top: 8px; }
  .side { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
  .job { display: flex; flex-direction: column; gap: 4px; }
  .jobline { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; font-family: var(--pcl-mono); font-size: 13px; color: var(--secondary-text-color); }
  .file { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .pct { flex: 0 0 auto; color: var(--primary-text-color); font-variant-numeric: tabular-nums; }
  .bar { height: 6px; border-radius: 3px; background: var(--divider-color, rgba(127,127,127,.25)); overflow: hidden; }
  .fill { height: 100%; border-radius: 3px; transition: width 400ms; }
  .p-printing { background: var(--p-printing); }
  .p-success { background: var(--p-success); }
  .p-muted { background: var(--p-muted); }
  .p-progress { background: var(--p-progress); }
  .facts { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 8px; font-size: 0.9em; font-variant-numeric: tabular-nums; }
  .facts .left { font-weight: 600; }
  .facts span:not(.left) { color: var(--secondary-text-color); font-size: 0.85em; }
  /* Prusa Connect's reading boxes: one line, an icon and the value, monospace. */
  .stats { display: grid; grid-template-columns: repeat(auto-fill, minmax(112px, 1fr)); gap: 8px; }
  .stat {
    display: flex; align-items: center; justify-content: center; gap: 4px; min-width: 0;
    padding: 4px 6px; border-radius: 3px; cursor: pointer;
    border: 1px solid var(--divider-color, rgba(127,127,127,.3));
    font-family: var(--pcl-mono); font-size: 14px; font-variant-numeric: tabular-nums;
  }
  .stat ha-icon { --mdc-icon-size: 16px; color: var(--secondary-text-color); flex: none; }
  .svalue { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .unit { color: var(--secondary-text-color); font-size: 0.85em; }
  /* Prusa Connect's heater reading: 48°/215°, yellow and pulsing while it heats, blue while it cools. */
  .heat { display: inline-flex; align-items: baseline; font-family: var(--pcl-mono); font-variant-numeric: tabular-nums; }
  .heat .tgt { color: var(--secondary-text-color); }
  .heat .arrow { margin-left: 2px; }
  .h-heating { color: var(--h-heating); animation: pcl-heating-pulse 2s ease-in-out infinite; }
  .h-cooling { color: var(--h-cooling); }
  .h-off, .h-not-reported { color: var(--secondary-text-color); }
  @keyframes pcl-heating-pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
  @media (prefers-reduced-motion: reduce) { .h-heating { animation: none; } .fill { transition: none; } }
  .controls { display: flex; flex-wrap: wrap; gap: 8px; }
  .ctl {
    flex: 1 1 0; min-width: 84px; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    padding: 8px 10px; border-radius: 10px; border: 1px solid var(--divider-color, rgba(127,127,127,.3));
    background: none; color: var(--primary-text-color); font: inherit; cursor: pointer;
  }
  .ctl ha-icon { --mdc-icon-size: 20px; }
  /* A prompt the printer waits on, in Prusa Connect's attention colors. */
  .prompt {
    display: grid; gap: 8px; padding: 10px 12px; border-radius: 4px;
    background: var(--tbg); color: var(--ttext); border: 1px solid var(--tedge); border-left-width: 4px;
  }
  .ptitle { display: flex; align-items: center; gap: 8px; font-weight: 600; cursor: pointer; min-width: 0; }
  .ptitle ha-icon { --mdc-icon-size: 20px; color: var(--tedge); flex: none; }
  .pcode { margin-left: auto; font-family: var(--pcl-mono); font-size: 12px; font-weight: 400; opacity: .8; }
  .ptext { white-space: pre-line; }
  .pbuttons { display: flex; flex-wrap: wrap; gap: 8px; }
  .pbuttons .ctl { color: var(--ttext); border-color: var(--tedge); }
  .ctl:hover:not([disabled]) { background: var(--secondary-background-color, rgba(127,127,127,.1)); }
  .ctl.stop:not([disabled]) { color: var(--error-color, #db4437); }
  .ctl[disabled] { opacity: .4; cursor: default; }
  /* One box per head, as the reading boxes are drawn. */
  .tools { margin-top: 14px; display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 8px; }
  .tool {
    display: flex; flex-direction: column; gap: 3px; min-width: 0; padding: 5px 8px; border-radius: 3px; cursor: pointer;
    border: 1px solid var(--divider-color, rgba(127,127,127,.3)); font-size: 14px;
  }
  .tool.active { border-left: 4px solid var(--t-active-edge); padding-left: 5px; }
  .tool.wide { grid-column: 1 / -1; }
  .tline { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; }
  .tname { font-weight: 500; color: var(--secondary-text-color); white-space: nowrap; }
  .tool.active .tname { color: var(--primary-text-color); font-weight: 700; }
  .tname .mark { color: var(--primary-color); margin-right: 3px; font-size: 0.85em; }
  .ttemp { font-family: var(--pcl-mono); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .tmat { display: flex; flex-wrap: wrap; gap: 2px 10px; min-width: 0; }
  .tmat .slot { white-space: nowrap; }
  .tmat .slot.on { font-weight: 700; }
  .tnoz { font-family: var(--pcl-mono); white-space: nowrap; color: var(--secondary-text-color); }
  .queue { font-size: 0.92em; }
  .qtitle {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
    padding: 2px 6px 4px; border-bottom: 1px solid var(--divider-color, rgba(127,127,127,.3));
  }
  .htitle-text { color: var(--secondary-text-color); font-weight: 500; cursor: pointer; }
  .hrow.qrow { grid-template-columns: 76px minmax(0, 1fr) auto auto; }
  /* The queue's timeline: Prusa Connect's primary for the file printing, a lighter one for those that wait. */
  .timeline { padding: 6px 6px 8px; border-bottom: 1px solid var(--divider-color, rgba(127,127,127,.15)); }
  .tl-axis { position: relative; height: 18px; border-bottom: 1px solid var(--divider-color, rgba(127,127,127,.3)); }
  .tl-tick {
    position: absolute; top: 0; height: 18px; padding-left: 3px; font-size: 12px; line-height: 16px; white-space: nowrap;
    color: var(--secondary-text-color); border-left: 1px solid var(--divider-color, rgba(127,127,127,.3));
    font-variant-numeric: tabular-nums;
  }
  .tl-lane { position: relative; height: 28px; margin-top: 4px; }
  .tl-slot {
    position: absolute; top: 0; bottom: 0; display: flex; align-items: center; overflow: hidden; border-radius: 2px;
    font-size: 12px; white-space: nowrap; box-shadow: inset -2px 0 0 var(--ha-card-background, var(--card-background-color, #1c1c1f));
  }
  .tl-slot span { overflow: hidden; text-overflow: ellipsis; padding: 0 6px; }
  .tl-slot.active { background: var(--p-printing); color: #fff; }
  .tl-slot.waiting { background: color-mix(in srgb, var(--p-printing) 30%, transparent); color: var(--primary-text-color); }
  .tl-slot.unknown {
    color: var(--secondary-text-color);
    background: repeating-linear-gradient(135deg, rgba(127,127,127,.25) 0 6px, rgba(127,127,127,.1) 6px 12px);
  }
  .tl-now { position: absolute; top: -4px; bottom: -2px; width: 2px; background: var(--error-color, #db4437); }
  .tdone { margin-top: 4px; font-size: 0.85em; color: var(--secondary-text-color); text-align: right; }
  .qctl { display: flex; gap: 2px; }
  .qnote { color: var(--t-attention-edge, var(--warning-color)); }
  .qbtn {
    display: grid; place-items: center; width: 26px; height: 26px; padding: 0; border: none; border-radius: 3px;
    background: none; color: var(--secondary-text-color); cursor: pointer;
  }
  .qbtn:hover:not([disabled]) { color: var(--primary-text-color); background: rgba(127,127,127,.12); }
  .qrm:hover { color: var(--error-color, #db4437) !important; }
  .qbtn[disabled] { opacity: .25; cursor: default; }
  .qbtn ha-icon { --mdc-icon-size: 18px; }
  /* The print's objects: the bed drawn in Prusa Connect's printing color, cancelled ones greyed out. */
  .objects { font-size: 0.92em; display: grid; gap: 6px; }
  .bed { display: block; width: 100%; max-height: 260px; }
  .bed .plate { fill: rgba(127,127,127,.08); stroke: var(--divider-color, rgba(127,127,127,.35)); stroke-width: 1; }
  .bed .obj polygon {
    fill: color-mix(in srgb, var(--p-printing) 30%, transparent); stroke: var(--p-printing); stroke-width: 1.5;
    stroke-linejoin: round; transition: fill 120ms;
  }
  .bed .obj:not(.cancelled) { cursor: pointer; }
  .bed .obj:not(.cancelled):hover polygon { fill: color-mix(in srgb, var(--error-color, #db4437) 45%, transparent); stroke: var(--error-color, #db4437); }
  .bed .obj.cancelled polygon { fill: rgba(127,127,127,.18); stroke: var(--p-muted); stroke-dasharray: 4 3; }
  .bed .obj text {
    fill: var(--primary-text-color); text-anchor: middle; dominant-baseline: central; font-family: var(--pcl-mono);
    font-weight: 600; pointer-events: none;
  }
  .bed .obj.cancelled text { fill: var(--secondary-text-color); text-decoration: line-through; }
  .olist { display: grid; }
  .orow {
    display: grid; grid-template-columns: 2em minmax(0, 1fr) auto; align-items: center; gap: 8px;
    padding: 3px 6px; border-bottom: 1px solid var(--divider-color, rgba(127,127,127,.15));
  }
  .orow:last-child { border-bottom: none; }
  .onum { font-family: var(--pcl-mono); color: var(--secondary-text-color); text-align: right; font-variant-numeric: tabular-nums; }
  .oname { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .orow.cancelled .oname { color: var(--secondary-text-color); text-decoration: line-through; }
  .obtn {
    padding: 2px 10px; border-radius: 8px; border: 1px solid var(--divider-color, rgba(127,127,127,.3)); background: none;
    color: var(--error-color, #db4437); font: inherit; font-size: 0.92em; cursor: pointer;
  }
  .obtn:hover { background: color-mix(in srgb, var(--error-color, #db4437) 12%, transparent); }
  .history { cursor: pointer; font-size: 0.92em; }
  .htitle { color: var(--secondary-text-color); font-weight: 500; padding: 4px 6px; border-bottom: 1px solid var(--divider-color, rgba(127,127,127,.3)); }
  .hrow {
    display: grid; grid-template-columns: 76px minmax(0, 1fr) auto; align-items: center; gap: 4px 10px;
    padding: 5px 6px; border-bottom: 1px solid var(--divider-color, rgba(127,127,127,.15));
  }
  .hrow:last-child { border-bottom: none; }
  .status.mini { justify-content: center; padding: 1px 6px; font-size: 12px; }
  .hfile { font-family: var(--pcl-mono); font-size: 0.92em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .hmeta { color: var(--secondary-text-color); font-size: 0.88em; white-space: nowrap; font-variant-numeric: tabular-nums; }
  @media (max-width: 480px) {
    .hrow { grid-template-columns: 76px minmax(0, 1fr); }
    .hmeta { grid-column: 2; }
    .hrow.qrow { grid-template-columns: 76px minmax(0, 1fr) auto; }
    .qrow .hfile { grid-column: 2 / span 2; }
    .qrow .qctl { grid-row: 2; grid-column: 3; }
    .qrow .hmeta { grid-row: 2; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  }
  .badge {
    display: inline-block; margin-left: 4px; padding: 0 4px; border-radius: 4px; font-size: 0.75em; font-weight: 600;
    line-height: 1.5; color: var(--secondary-text-color); border: 1px solid var(--divider-color, rgba(127,127,127,.4));
  }
  .muted { color: var(--secondary-text-color); }
  .dot {
    display: inline-block; width: 1em; height: 1em; border-radius: 50%; margin-right: 6px; vertical-align: -0.15em;
    box-shadow: 0 0 0 1px rgba(127,127,127,.6);
  }
`;

// ---- the fleet's print queue -------------------------------------------

const QUEUE_TAG = "pcl-queue-card";

// Every printer's queue on one time axis, as the simple-queue extension's Print
// queue page shows them. A printer opens to its files and queue controls.
class PclQueueCard extends PclPrintersCard {
  setConfig(config) {
    this._config = {
      show_empty: true,
      show_offline: false,
      title: "Print queue",
      ...(config || {}),
      layout: "grid", // no paging, no swiping
      queue: true,
    };
    this._open = this._open || new Set();
    this._queueRender();
  }

  getCardSize() {
    return 6;
  }

  _render() {
    if (!this._hass || !this._config) return;
    this.toggleAttribute("data-dark", Boolean(this._hass.themes?.darkMode));
    const root = this.shadowRoot;
    if (!root.querySelector(".fleet")) {
      root.innerHTML = `<style>${STYLE}${FLEET_STYLE}</style><ha-card class="fleet"><div class="fbody"></div></ha-card>`;
      this._html = "";
    }
    const body = root.querySelector(".fbody");
    const html = this._fleetHtml();
    if (html !== this._html) {
      body.innerHTML = html;
      this._html = html;
    }
  }

  _fleetHtml() {
    if (!this._hass.entities) return `<div class="empty">This version of Home Assistant doesn't give cards the entity registry.</div>`;
    const now = Date.now();
    let rows = this._printers()
      .filter((p) => p.find("sensor", "queue"))
      .map((p) => {
        const id = p.find("sensor", "queue");
        const queue = this._st(id);
        const state = this._stateOf(p);
        const offline = state === "offline" || !queue || queue.state === "unavailable";
        const entries = offline ? [] : queue.attributes?.entries || [];
        return { p, id, queue, state, offline, entries, slots: offline ? [] : this._plan(p, entries, now) };
      });
    if (!this._config.show_offline) rows = rows.filter((r) => !r.offline);
    if (!this._config.show_empty) rows = rows.filter((r) => r.slots.length || this._open.has(r.p.deviceId));
    const title = this._config.title ? `<span class="ftitle">${esc(this._config.title)}</span>` : "";
    if (!rows.length) {
      return `<div class="fhead">${title}</div><div class="empty">${
        this._config.show_empty ? "No printer of the Prusa Connect integration has a print queue." : "Nothing is queued."
      }</div>`;
    }

    const ends = rows.flatMap((r) => r.slots.map((slot) => slot.end));
    const last = ends.length ? Math.max(...ends) : now;
    const span = Math.max(last - now, 4 * HOUR);
    const from = now - span * 0.02;
    const to = now + span * 1.02;
    const waiting = rows.reduce((n, r) => n + r.entries.filter((e) => e.state === "waiting").length, 0);
    const firm = rows.every((r) => r.slots.every((slot) => slot.known));
    const summary = [
      `${waiting} ${waiting === 1 ? "file" : "files"} waiting`,
      ends.length ? `${firm ? "all done about" : "all done at the earliest"} ${this._fmtDone(last)}` : "",
    ].filter(Boolean).join(" · ");

    const lanes = rows.map((r) => this._fleetRowHtml(r, from, to, now)).join("");
    return `
      <div class="fhead">${title}<span class="fsum">${esc(summary)}</span></div>
      <div class="frow faxis"><span></span>${this._axisHtml(from, to)}</div>
      ${lanes}`;
  }

  _fleetRowHtml(r, from, to, now) {
    const { p, id, queue, state, offline, entries, slots } = r;
    const open = this._open.has(p.deviceId);
    const waiting = entries.filter((e) => e.state === "waiting").length;
    const progress = BUSY.has(state) ? num(this._st(p.find("sensor", "progress"))?.state) : null;
    const promptState = this._st(p.find("sensor", "prompt"))?.state;
    const prompt = offline || MISSING.has(promptState) ? null : promptState;
    const facts = [
      `${STATE_LABEL[state] || titleCase(state)}${progress !== null ? ` ${Math.round(progress)}%` : ""}`,
      !offline && queue.attributes?.ready && state !== "ready" ? "ready" : "",
      prompt ? `Prompt: ${prompt}` : "",
      waiting ? `${waiting} waiting` : "",
    ].filter(Boolean).join(" · ");
    const name = `
      <button class="fname" data-toggle="${esc(p.deviceId)}" aria-expanded="${open}">
        <ha-icon class="chev" icon="${open ? "mdi:chevron-down" : "mdi:chevron-right"}"></ha-icon>
        <span class="sdot tone-${toneOf(state)}"></span>
        <span class="fnm" title="${esc(p.name)}">${esc(p.name)}</span>
        <span class="ffacts">${esc(facts)}</span>
      </button>`;
    const lane = slots.length
      ? this._laneHtml(slots, from, to, now)
      : `<div class="tl-lane"><span class="fidle" style="left:${((now - from) / (to - from)) * 100}%">${offline ? "Offline" : "Nothing queued"}</span><div class="tl-now" style="left:${((now - from) / (to - from)) * 100}%"></div></div>`;
    let detail = "";
    if (open) {
      const ctls = offline ? "" : this._queueCtls(p);
      detail = `
        <div class="fdetail">
          ${this._promptHtml(p, offline)}
          ${ctls ? `<div class="controls">${ctls}</div>` : ""}
          ${entries.length ? this._queueHtml(p, offline, { timeline: false, title: false }) : `<div class="muted fnone">Nothing in the queue.</div>`}
          <div class="flinks"><span class="flink" data-more="${esc(id)}">Queue details</span></div>
        </div>`;
    }
    return `<div class="frow ${open ? "open" : ""}">${name}${lane}${detail}</div>`;
  }

  _onClick(ev) {
    const toggle = ev.composedPath().find((el) => el?.dataset?.toggle);
    if (toggle) {
      const id = toggle.dataset.toggle;
      if (this._open.has(id)) this._open.delete(id);
      else this._open.add(id);
      this._render();
      return;
    }
    super._onClick(ev);
  }
}

const FLEET_STYLE = `
  .fleet { container-type: inline-size; padding: 12px 14px 14px; }
  .fhead { display: flex; align-items: baseline; gap: 12px; flex-wrap: wrap; margin-bottom: 6px; }
  .ftitle { font-size: 1.15em; font-weight: 500; }
  .fsum { color: var(--secondary-text-color); font-size: 0.9em; }
  .frow {
    display: grid; grid-template-columns: minmax(150px, 220px) minmax(0, 1fr); column-gap: 12px; align-items: center;
    padding: 6px 0; border-bottom: 1px solid var(--divider-color, rgba(127,127,127,.15));
  }
  .frow.faxis { padding: 0 0 2px; }
  .frow .tl-lane { margin-top: 0; }
  .fname {
    display: grid; grid-template-columns: 18px 12px minmax(0, 1fr); grid-template-areas: "chev dot name" ". . facts";
    align-items: center; column-gap: 4px; text-align: left; background: none; border: 0; padding: 0; margin: 0;
    font: inherit; color: var(--primary-text-color); cursor: pointer; min-width: 0;
  }
  .fname .chev { grid-area: chev; --mdc-icon-size: 18px; color: var(--secondary-text-color); }
  .fname .sdot { grid-area: dot; }
  .fnm { grid-area: name; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .ffacts { grid-area: facts; font-size: 0.82em; color: var(--secondary-text-color); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .fidle { position: absolute; top: 0; bottom: 0; display: flex; align-items: center; font-size: 0.82em; color: var(--secondary-text-color); padding-left: 8px; }
  .fdetail { grid-column: 1 / -1; padding: 8px 0 2px 22px; display: flex; flex-direction: column; gap: 8px; }
  .fnone { font-size: 0.9em; }
  .flinks { text-align: right; }
  .flink { font-size: 0.85em; color: var(--primary-color); cursor: pointer; }
  .empty { padding: 8px 0; color: var(--secondary-text-color); }
  /* On a phone the name goes above its lane. */
  @container (max-width: 520px) {
    .frow { grid-template-columns: minmax(0, 1fr); row-gap: 4px; }
    .frow.faxis > span:first-child { display: none; }
    .fdetail { padding-left: 0; }
  }
`;

// A view of its own for the fleet's queue:
//   - strategy:
//       type: custom:pcl-queue
//     title: Queue
//     path: queue
// Anything else under strategy goes to the card (show_empty, show_offline, title).
class PclQueueViewStrategy extends HTMLElement {
  static async generate(config) {
    const { type, ...options } = config || {};
    return { type: "panel", cards: [{ type: `custom:${QUEUE_TAG}`, ...options }] };
  }
}

if (!customElements.get(QUEUE_TAG)) {
  customElements.define(QUEUE_TAG, PclQueueCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: QUEUE_TAG,
    name: "PCL Print queue",
    description: "Every printer's print queue on one timeline, from the simple-queue extension of Prusa Connect (on-premise).",
    documentationURL: "https://github.com/rexit1982/prusa-connect-ha-cards",
  });
}
if (!customElements.get("ll-strategy-view-pcl-queue")) {
  customElements.define("ll-strategy-view-pcl-queue", PclQueueViewStrategy);
}

if (!customElements.get(CARD_TAG)) {
  customElements.define(CARD_TAG, PclPrintersCard);
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: CARD_TAG,
    name: "PCL Printers",
    description: "Every printer of the Prusa Connect (on-premise) integration: status, job, tools, controls and camera.",
    documentationURL: "https://github.com/rexit1982/prusa-connect-ha-cards",
  });
  console.info(`%c ${CARD_TAG} %c ${CARD_VERSION} `, "background:#fa6831;color:#fff;border-radius:3px 0 0 3px", "background:#333;color:#fff;border-radius:0 3px 3px 0");
}
