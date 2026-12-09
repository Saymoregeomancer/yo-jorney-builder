// Eel: eel.fn(args) повертає обгортку; eel.fn(args)() — проміс з результатом Python.

let state = { config: {}, structure: {}, subdirs: [], default_angle: 12 };
let busy = false;

const $ = (sel) => document.querySelector(sel);

// ------------------------------------------------------------------ тема
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("theme", theme); } catch (e) {}
}

$("#themeToggle").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  applyTheme(next);
  eel.save_settings({ theme: next })();
});

// ------------------------------------------------------------------ стан
async function refreshState() {
  state = await eel.get_state()();
  const c = state.config;

  setPath("#basePath", "#baseField", c.base_dir, state.base_exists);
  setPath("#excelPath", "#excelField", c.excel_path, state.excel_exists);
  const baseName = (c.base_dir || "").split(/[\\/]/).filter(Boolean).pop();
  $("#packName").textContent = (baseName || "<Основна директорія>") + ".zip";

  if (!$("#angle").value) setAngle(state.default_angle);

  fillDirSelects();
  if ($("#gallerySrc").value !== gallery.source) galleryLoadSource();
  if (c.base_dir !== loadedBase) {
    loadedBase = c.base_dir;
    nfLoad();
    for (const t in tabLoaded) tabLoaded[t] = false;
    manualClear();
    loadTab(activeTab, true);
  }
}
let loadedBase = null;

function setPath(textSel, fieldSel, value, exists) {
  const el = $(textSel);
  el.textContent = value || "Не вибрано";
  el.title = value || "";
  $(fieldSel).classList.toggle("ok", !!value && exists);
  $(fieldSel).classList.toggle("bad", !!value && !exists);
}

function fillDirSelects() {
  document.querySelectorAll(".dir-select").forEach((select) => {
    const prev = select.value;
    const wanted = state.structure[select.dataset.default] || select.dataset.default;
    select.innerHTML = "";
    if (!state.subdirs.length) {
      select.append(new Option("— немає папок —", ""));
      select.disabled = true;
      return;
    }
    select.disabled = false;
    state.subdirs.forEach((d) => select.append(new Option(d, d)));
    if (state.subdirs.includes(prev)) select.value = prev;
    else if (state.subdirs.includes(wanted)) select.value = wanted;
  });
}

// Список папок перечитується при кожному розкритті селектора.
async function refreshSubdirs() {
  try {
    state.subdirs = await eel.list_subdirs()();
  } catch (e) {
    return;
  }
  fillDirSelects();
}

document.addEventListener("mousedown", async (e) => {
  const select = e.target.closest(".dir-select");
  if (!select || select.disabled || e.button !== 0) return;
  e.preventDefault(); // спершу оновлюємо список, потім відкриваємо
  select.focus();
  await refreshSubdirs();
  if (select.disabled) return;
  try {
    select.showPicker();
  } catch (err) {}
});

document.addEventListener("keydown", (e) => {
  const select = e.target.closest && e.target.closest(".dir-select");
  if (select && (e.key === "F4" || (e.altKey && e.key === "ArrowDown"))) refreshSubdirs();
});

// ------------------------------------------------------------------ виконання дій
function setBusy(value) {
  busy = value;
  document.body.classList.toggle("busy", value);
  document.querySelectorAll("button:not(#themeToggle), select, input").forEach((el) => {
    if (el.closest(".topbar") || el.classList.contains("ws-tab")) return;
    el.disabled = value;
  });
  if (!value) {
    fillDirSelects();
    renderPager();
    manualSyncControls();
  }
}

async function run(name, ...args) {
  if (busy) return;
  setBusy(true);
  setStatus("working", "Виконується…");
  setProgress(0);
  try {
    const res = await eel[name](...args)();
    handleResult(res);
    return res;
  } catch (e) {
    handleResult({ ok: false, error: String(e) });
  } finally {
    setBusy(false);
    refreshState();
  }
}

function handleResult(res) {
  if (!res) return;
  if (res.cancelled) {
    setStatus("idle", "Скасовано");
    return;
  }
  if (res.ok) {
    setStatus("ok", res.message || "Готово");
    if (res.message) toast(res.message, "ok");
  } else {
    setStatus("err", res.error);
    toast(res.error, "err");
  }
}

function runWithDir(name, selectId) {
  const dir = $("#" + selectId).value;
  if (!dir) return toast("Немає доступних папок — виберіть Основну директорію", "err");
  run(name, dir);
}

// Обкладинки: папки «з» / «в» беруться з селекторів <prefix>Src / <prefix>Dst.
function runCover(name, prefix, withModels) {
  const src = $("#" + prefix + "Src").value;
  const dst = $("#" + prefix + "Dst").value;
  if (!src || !dst) return toast("Немає доступних папок — виберіть Основну директорію", "err");
  if (name === "covers_clothes") run(name, withModels, src, dst);
  else run(name, $("#angle").value, src, dst);
}

async function chooseBaseDir() {
  await run("choose_base_dir");
}

async function chooseExcel() {
  await run("choose_excel");
}

function openFolder(sub) {
  eel.open_folder(sub)().then((r) => r && !r.ok && toast(r.error, "err"));
}

// ------------------------------------------------------------------ бекап
let modalResolve = null;

async function backupAndClean() {
  if (busy) return;
  const preview = await eel.backup_preview()();
  if (!preview.ok) return toast(preview.error, "err");

  $("#modalBase").textContent = preview.base;
  const list = $("#modalItems");
  list.innerHTML = "";
  if (!preview.items.length) list.innerHTML = "<li class='muted'>(нічого)</li>";
  preview.items.forEach((name) => {
    const li = document.createElement("li");
    li.textContent = name;
    if (name === state.structure.png_bc) li.classList.add("keep");
    list.append(li);
  });

  $("#modal").hidden = false;
  const confirmed = await new Promise((resolve) => (modalResolve = resolve));
  if (confirmed) run("backup_and_clean");
}

function closeModal(result) {
  $("#modal").hidden = true;
  if (modalResolve) modalResolve(result);
  modalResolve = null;
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("#modal").hidden) closeModal(false);
});

// ------------------------------------------------------------------ відхилення
function setAngle(v) {
  $("#angle").value = v;
  $("#angleRange").value = v;
}
function resetAngle() {
  setAngle(state.default_angle);
}
$("#angleRange").addEventListener("input", (e) => ($("#angle").value = e.target.value));
$("#angle").addEventListener("input", (e) => ($("#angleRange").value = e.target.value));

// ------------------------------------------------------------------ прогрес / статус / тости
eel.expose(setProgress);
function setProgress(percent, text) {
  percent = Math.max(0, Math.min(100, Math.round(percent)));
  $("#progressFill").style.width = percent + "%";
  $("#progressText").textContent = percent + "%";
  $("#progress").classList.toggle("complete", percent === 100);
  if (text) $("#statusText").textContent = text;
}

function setStatus(kind, text) {
  $("#statusDot").className = "status-dot " + kind;
  $("#statusText").textContent = text;
}

function toast(text, kind = "ok") {
  const el = document.createElement("div");
  el.className = "toast " + kind;
  el.textContent = text;
  $("#toasts").append(el);
  setTimeout(() => el.classList.add("hide"), kind === "err" ? 7000 : 4500);
  setTimeout(() => el.remove(), kind === "err" ? 7600 : 5100);
  el.addEventListener("click", () => el.remove());
}

// ------------------------------------------------------------------ підказки data-tip
const floatingTip = $("#floatingTip");
document.addEventListener("mouseover", (e) => {
  const target = e.target.closest("[data-tip]");
  if (!target) return;
  floatingTip.textContent = target.dataset.tip;
  floatingTip.classList.add("show");
  const r = target.getBoundingClientRect();
  const tw = floatingTip.offsetWidth;
  const th = floatingTip.offsetHeight;
  let left = r.left + r.width / 2 - tw / 2;
  left = Math.max(10, Math.min(left, window.innerWidth - tw - 10));
  let top = r.top - th - 10;
  if (top < 10) top = r.bottom + 10;
  floatingTip.style.left = left + "px";
  floatingTip.style.top = top + "px";
});
document.addEventListener("mouseout", (e) => {
  if (e.target.closest("[data-tip]")) floatingTip.classList.remove("show");
});

// ------------------------------------------------------------------ відбір фото (галерея)
const THUMB_BOX = 90;      // мініатюра, CSS px
const CAPTION_NAME_MAX = 12; // довші назви під мініатюрою не показуємо (лише розмір)
const THUMB_BATCH = 24;
const THUMB_CACHE_MAX = 3000;

const gallery = {
  source: "",               // папка-джерело (відносно Основної директорії)
  dirs: [],                 // директорії-артикули в джерелі
  index: 0,
  active: "",               // назва активної директорії — потрібна при перенесенні
  files: [],
  sizes: {},                // файл -> [ширина, висота]
  els: new Map(),           // файл -> .thumb активної директорії
  selection: new Map(),     // директорія -> { main: файл | null, extra: Set<файл> }
  token: 0,                 // відсікає застарілі відповіді при швидкому гортанні
};
const thumbCache = new Map(); // "src/dir/file@px" -> data URL

const thumbsBox = $("#thumbs");
const pxBox = (css) => Math.round(css * Math.min(3, Math.max(1, window.devicePixelRatio || 1)));
const cacheKey = (dir, file, px) => `${gallery.source}/${dir}/${file}@${px}`;

function cachePut(key, url) {
  thumbCache.set(key, url);
  if (thumbCache.size > THUMB_CACHE_MAX) thumbCache.delete(thumbCache.keys().next().value);
}

async function galleryLoadSource() {
  const src = $("#gallerySrc").value;
  if (src !== gallery.source) gallery.selection.clear();
  gallery.source = src;
  gallery.dirs = [];
  if (!src) return galleryShow(0);
  const res = await eel.gallery_dirs(src)();
  if (!res.ok) {
    toast(res.error, "err");
  } else {
    gallery.dirs = res.dirs;
  }
  const keep = gallery.dirs.indexOf(gallery.active);
  galleryShow(keep >= 0 ? keep : 0);
}

function galleryReload() {
  galleryLoadSource();
}

function galleryStep(delta) {
  if (!gallery.dirs.length) return;
  const i = Math.max(0, Math.min(gallery.dirs.length - 1, gallery.index + delta)); // ±Infinity → край
  if (i !== gallery.index) galleryShow(i);
}

async function galleryShow(index) {
  clearTimeout(hoverTimer);
  const token = ++gallery.token;
  thumbQueue.length = 0;
  thumbObserver.disconnect();
  gallery.els.clear();

  if (!gallery.dirs.length) {
    gallery.index = 0;
    gallery.active = "";
    gallery.files = [];
    renderPager();
    thumbsBox.innerHTML = `<div class="thumbs-empty">${gallery.source ? "У папці немає піддиректорій" : "Виберіть папку — тут з'являться фото"}</div>`;
    return;
  }

  gallery.index = index;
  gallery.active = gallery.dirs[index];
  gallery.files = [];
  renderPager(true);

  const res = await eel.gallery_images(gallery.source, gallery.active)();
  if (token !== gallery.token) return;
  if (!res.ok) {
    toast(res.error, "err");
    thumbsBox.innerHTML = `<div class="thumbs-empty">Не вдалося прочитати папку</div>`;
    return;
  }
  gallery.files = res.files;
  gallery.sizes = res.sizes || {};
  renderThumbs();
  renderPager();
}

function renderPager(flip) {
  const n = gallery.dirs.length;
  const name = $("#pagerName");
  name.textContent = gallery.active || "—";
  name.title = gallery.active;
  if (flip) {
    name.classList.remove("flip");
    void name.offsetWidth;
    name.classList.add("flip");
  }
  $("#pagerPos").textContent = n ? `${gallery.index + 1} / ${n}` : "0 / 0";
  $("#pagerFiles").textContent = gallery.active ? `${gallery.files.length} фото` : "";
  $("#pagerTrackFill").style.width = n ? ((gallery.index + 1) / n) * 100 + "%" : "0";
  $("#pagerPrev").disabled = busy || gallery.index <= 0;
  $("#pagerNext").disabled = busy || gallery.index >= n - 1;

  const sel = gallery.selection.get(gallery.active);
  $("#pagerMain").hidden = !(sel && sel.main);
  const extra = $("#pagerExtra");
  extra.hidden = !(sel && sel.extra.size);
  extra.title = sel ? `Додаткових вибрано: ${sel.extra.size}` : "";
  renderSummary();
}

function renderThumbs() {
  const frag = document.createDocumentFragment();
  const px = pxBox(THUMB_BOX);
  for (const file of gallery.files) {
    const el = document.createElement("div");
    el.className = "thumb";
    el.dataset.file = file;
    el.innerHTML = `<div class="pic"><img alt="" decoding="async" /></div><span class="cap"></span><span class="badge"></span>`;
    setCaption(el, file);
    const url = thumbCache.get(cacheKey(gallery.active, file, px));
    if (url) setThumb(el, url);
    else thumbObserver.observe(el);
    gallery.els.set(file, el);
    frag.append(el);
  }
  thumbsBox.replaceChildren(frag);
  thumbsBox.scrollTop = 0;
  if (!gallery.files.length) thumbsBox.innerHTML = `<div class="thumbs-empty">У цій папці немає зображень</div>`;
  paintSelection();
}

function setThumb(el, url) {
  if (!url) return el.classList.add("ready", "broken");
  const img = el.querySelector("img");
  img.onload = () => el.classList.add("ready");
  img.src = url;
}

// Під мініатюрою: назва (без розширення, якщо не довша за CAPTION_NAME_MAX) і розмір у пікселях.
function setCaption(el, file) {
  const size = gallery.sizes[file];
  const sizeText = size ? `${size[0]}×${size[1]}` : "";
  const stem = file.replace(/\.[^.]+$/, "");
  const cap = el.querySelector(".cap");
  cap.replaceChildren();
  if (stem.length <= CAPTION_NAME_MAX) {
    const b = document.createElement("b");
    b.textContent = stem;
    cap.append(b);
  }
  cap.append(sizeText);
  el.title = sizeText ? `${file} — ${sizeText}` : file;
}

// Мініатюри вантажаться лише для видимих (+ запас) плиток, пачками.
const thumbQueue = [];
let thumbTimer = null;
let thumbLoading = false;

const thumbObserver = new IntersectionObserver(
  (entries) => {
    for (const e of entries) {
      if (!e.isIntersecting) continue;
      thumbObserver.unobserve(e.target);
      thumbQueue.push(e.target);
    }
    if (thumbQueue.length && !thumbTimer) thumbTimer = setTimeout(flushThumbs, 16);
  },
  { root: thumbsBox, rootMargin: "300px 0px" }
);

async function flushThumbs() {
  thumbTimer = null;
  if (thumbLoading) return;
  thumbLoading = true;
  try {
    while (thumbQueue.length) {
      const batch = thumbQueue.splice(0, THUMB_BATCH).filter((el) => el.isConnected);
      if (!batch.length) continue;
      const dir = gallery.active;
      const px = pxBox(THUMB_BOX);
      const files = batch.map((el) => el.dataset.file);
      const res = await eel.gallery_thumbs(gallery.source, dir, files, px)();
      for (const file of files) if (file in res) cachePut(cacheKey(dir, file, px), res[file]);
      batch.forEach((el) => el.isConnected && setThumb(el, res[el.dataset.file]));
    }
  } finally {
    thumbLoading = false;
  }
}

// ---------- вибір: ЛКМ — основне (одне), ПКМ — додаткові (кілька)
function selectionFor(dir) {
  let sel = gallery.selection.get(dir);
  if (!sel) gallery.selection.set(dir, (sel = { main: null, extra: new Set() }));
  return sel;
}

function toggleMain(file) {
  const sel = selectionFor(gallery.active);
  if (sel.main === file) sel.main = null;
  else {
    sel.extra.delete(file);
    sel.main = file;
  }
  afterSelect(sel);
}

function toggleExtra(file) {
  const sel = selectionFor(gallery.active);
  if (sel.extra.has(file)) sel.extra.delete(file);
  else {
    if (sel.main === file) sel.main = null;
    sel.extra.add(file);
  }
  afterSelect(sel);
}

function afterSelect(sel) {
  if (!sel.main && !sel.extra.size) gallery.selection.delete(gallery.active);
  paintSelection();
  renderPager();
}

function paintSelection() {
  const sel = gallery.selection.get(gallery.active);
  gallery.els.forEach((el, file) => {
    el.classList.toggle("main", !!sel && sel.main === file);
    el.classList.toggle("extra", !!sel && sel.extra.has(file));
  });
}

function renderSummary() {
  let mains = 0, extras = 0;
  gallery.selection.forEach((s) => {
    if (s.main) mains++;
    extras += s.extra.size;
  });
  $("#selSummary").innerHTML = mains || extras
    ? `Основних: <b class="m">${mains}</b> · додаткових: <b class="e">${extras}</b> · папок: <b>${gallery.selection.size}</b>`
    : "Нічого не вибрано";
}

function galleryClearSelection() {
  if (!gallery.selection.size) return;
  gallery.selection.clear();
  paintSelection();
  renderPager();
}

thumbsBox.addEventListener("click", (e) => {
  const el = e.target.closest(".thumb");
  if (el && !busy) toggleMain(el.dataset.file);
});
thumbsBox.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  const el = e.target.closest(".thumb");
  if (el && !busy) toggleExtra(el.dataset.file);
});

// ---------- редактор фото: обрізка / нахил / поворот, збереження поверх оригіналу.
// Один клас на два місця: велике вікно (СКМ по плитці) і панель праворуч (наведення + автозбереження).
class ImageEditor {
  constructor(root, { pad = 28, onChange = null } = {}) {
    const r = (name) => root.querySelector(`[data-r="${name}"]`);
    Object.assign(this, {
      stage: r("stage"), canvas: r("canvas"), cropEl: r("crop"), loading: r("loading"),
      nameEl: r("name"), sizeEl: r("size"), angleEl: r("angle"), angleNumEl: r("angleNum"),
      pad,                    // відступ кадру від країв сцени — щоб було за що хапати рамку
      onChange,               // викликається після кожної зміни користувачем
      source: "", dir: "", file: "",
      img: null,              // прев'ю (зменшене)
      W: 0, H: 0,             // розмір оригіналу
      alpha: false,
      quarter: 0,             // повороти на 90° за годинниковою
      angle: 0,               // нахил, градуси за годинниковою
      crop: [0, 0, 1, 1],     // x, y, w, h — частки від повернутого кадру
      view: { left: 0, top: 0, w: 0, h: 0 }, // де намальований кадр у сцені, CSS px
      saving: false,
      drag: null,
      token: 0,               // відсікає застарілі завантаження
    });
    this.bindAngle();
    this.bindDrag();
    new ResizeObserver(() => this.img && this.layout()).observe(this.stage);
  }

  // Повернутий кадр (у пікселях прев'ю) з розширенням під кути, як у PIL rotate(expand=True).
  frame() {
    const { naturalWidth: iw, naturalHeight: ih } = this.img;
    const [bw, bh] = this.quarter % 2 ? [ih, iw] : [iw, ih];
    const a = (this.angle * Math.PI) / 180;
    const c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
    return { iw, ih, bw, bh, FW: bw * c + bh * s, FH: bw * s + bh * c };
  }

  // Найбільший прямокутник з пропорціями фото, що вміщується в нахилене фото — без порожніх кутів.
  autoCrop() {
    const { bw, bh, FW, FH } = this.frame();
    const k = Math.min(bw / FW, bh / FH);
    const w = Math.min(1, (k * bw) / FW), h = Math.min(1, (k * bh) / FH);
    this.crop = [(1 - w) / 2, (1 - h) / 2, w, h];
  }

  dirty() {
    if (!this.img) return false;
    const [x, y, w, h] = this.crop;
    const eps = 0.001;
    return this.quarter % 4 !== 0 || Math.abs(this.angle) > 0.01 ||
      x > eps || y > eps || w < 1 - eps || h < 1 - eps;
  }

  layout() {
    if (!this.img) return;
    const { iw, ih, FW, FH } = this.frame();
    const sw = this.stage.clientWidth, sh = this.stage.clientHeight;
    const k = Math.max(0.01, Math.min((sw - this.pad * 2) / FW, (sh - this.pad * 2) / FH));
    const w = FW * k, h = FH * k;
    this.view = { left: (sw - w) / 2, top: (sh - h) / 2, w, h };

    const dpr = window.devicePixelRatio || 1;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    Object.assign(this.canvas.style, {
      left: this.view.left + "px", top: this.view.top + "px", width: w + "px", height: h + "px",
    });
    const ctx = this.canvas.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    ctx.setTransform(dpr * k, 0, 0, dpr * k, 0, 0);
    if (!this.alpha) {
      ctx.fillStyle = "#fff";         // так само заповнюються кути при збереженні
      ctx.fillRect(0, 0, FW, FH);
    }
    ctx.imageSmoothingQuality = "high";
    ctx.translate(FW / 2, FH / 2);
    ctx.rotate(((this.quarter * 90 + this.angle) * Math.PI) / 180);
    ctx.drawImage(this.img, -iw / 2, -ih / 2, iw, ih);
    this.paintCrop();
  }

  paintCrop() {
    const [x, y, w, h] = this.crop;
    const v = this.view;
    Object.assign(this.cropEl.style, {
      left: v.left + x * v.w + "px", top: v.top + y * v.h + "px",
      width: w * v.w + "px", height: h * v.h + "px",
    });
    const { FW, FH, iw } = this.frame();
    const r = this.W / iw;  // прев'ю → оригінал
    const outW = Math.round(w * FW * r), outH = Math.round(h * FH * r);
    this.sizeEl.textContent = this.dirty() ? `${this.W}×${this.H} → ${outW}×${outH}` : `${this.W}×${this.H}`;
  }

  showLoading(text) {
    this.loading.textContent = text;
    this.loading.hidden = false;
  }

  // quiet: старий кадр лишається на екрані, доки не прийде новий (перечитування після збереження).
  async load(source, dir, file, { quiet = false } = {}) {
    const token = ++this.token;
    Object.assign(this, { source, dir, file, quarter: 0, angle: 0, crop: [0, 0, 1, 1] });
    this.setAngleInputs(0);
    this.nameEl.textContent = file;
    this.nameEl.title = file;
    if (!quiet) {
      this.img = null;
      this.sizeEl.textContent = "";
      this.showLoading("Завантаження…");
      this.cropEl.hidden = true;
      this.canvas.width = this.canvas.height = 0;
    }

    const box = Math.round(Math.max(this.stage.clientWidth, this.stage.clientHeight) * (window.devicePixelRatio || 1));
    const res = await eel.editor_open(source, dir, file, box)();
    if (token !== this.token) return false;
    if (!res.ok) {
      toast(res.error, "err");
      this.img = null;
      this.cropEl.hidden = true;
      this.canvas.width = this.canvas.height = 0;
      this.showLoading("Не вдалося відкрити");
      return false;
    }
    const img = new Image();
    img.src = res.url;
    try {
      await img.decode();
    } catch (e) {}
    if (token !== this.token) return false;
    Object.assign(this, { img, W: res.width, H: res.height, alpha: res.alpha });
    this.loading.hidden = true;
    this.cropEl.hidden = false;
    this.layout();
    return true;
  }

  clear(text = "") {
    this.token++;
    Object.assign(this, { source: "", dir: "", file: "", img: null, drag: null });
    this.nameEl.textContent = "—";
    this.nameEl.title = "";
    this.sizeEl.textContent = "";
    this.cropEl.hidden = true;
    this.canvas.width = this.canvas.height = 0;
    this.setAngleInputs(0);
    if (text) this.showLoading(text);
  }

  async save() {
    this.saving = true;
    this.showLoading("Збереження…");
    try {
      return await eel.editor_save(this.source, this.dir, this.file, this.quarter, this.angle, this.crop)();
    } catch (e) {
      return { ok: false, error: String(e) };
    } finally {
      this.saving = false;
      this.loading.hidden = true;
    }
  }

  // kind: "angle" — зміна нахилу (панель зберігає її з довшою затримкою), "edit" — решта.
  changed(kind = "edit") {
    this.layout();
    if (this.onChange) this.onChange(kind);
  }

  quarterTurn(delta) {
    if (!this.img || this.saving) return;
    this.quarter = (this.quarter + delta + 4) % 4;
    this.autoCrop();
    this.changed();
  }

  setAngleInputs(v) {
    this.angleEl.value = v;
    this.angleNumEl.value = v;
  }

  setAngle(v) {
    if (!this.img || this.saving) return this.setAngleInputs(this.angle);
    v = Math.max(-45, Math.min(45, Number(v) || 0));
    this.angle = Math.round(v * 10) / 10;
    this.autoCrop();
    this.changed("angle");
  }

  // Стрілки ← →: нахил у бік стрілки.
  nudgeAngle(delta) {
    if (!this.img || this.saving) return;
    const v = Math.max(-45, Math.min(45, Math.round((this.angle + delta) * 10) / 10));
    this.setAngleInputs(v);
    this.setAngle(v);
  }

  reset() {
    if (!this.img || this.saving) return;
    Object.assign(this, { quarter: 0, angle: 0, crop: [0, 0, 1, 1] });
    this.setAngleInputs(0);
    this.changed();
  }

  bindAngle() {
    this.angleEl.addEventListener("input", (e) => {
      this.angleNumEl.value = e.target.value;
      this.setAngle(e.target.value);
    });
    this.angleEl.addEventListener("dblclick", () => {
      this.setAngleInputs(0);
      this.setAngle(0);
    });
    this.angleNumEl.addEventListener("input", (e) => {
      this.angleEl.value = e.target.value;
      this.setAngle(e.target.value);
    });
  }

  // Перетягування: ручки — краї/кути, всередині рамки — зсув, поза рамкою — нова рамка.
  bindDrag() {
    const stage = this.stage;
    stage.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !this.img || this.saving) return;
      const v = this.view;
      const mode = e.target.dataset.h || (e.target === this.cropEl ? "move" : "new");
      const rect = stage.getBoundingClientRect();
      const px = (e.clientX - rect.left - v.left) / v.w;
      const py = (e.clientY - rect.top - v.top) / v.h;
      this.drag = { mode, sx: e.clientX, sy: e.clientY, start: [...this.crop],
        ax: Math.max(0, Math.min(1, px)), ay: Math.max(0, Math.min(1, py)) };
      stage.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    stage.addEventListener("pointermove", (e) => {
      const d = this.drag;
      if (!d) return;
      const v = this.view;
      const dx = (e.clientX - d.sx) / v.w, dy = (e.clientY - d.sy) / v.h;
      const minW = 16 / v.w, minH = 16 / v.h;
      const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
      let [x, y, w, h] = d.start;
      let r = x + w, b = y + h;
      const m = d.mode;

      if (m === "move") {
        x = clamp(x + dx, 0, 1 - w);
        y = clamp(y + dy, 0, 1 - h);
        this.crop = [x, y, w, h];
      } else if (m === "new") {
        const cx = clamp(d.ax + dx, 0, 1), cy = clamp(d.ay + dy, 0, 1);
        this.crop = [Math.min(d.ax, cx), Math.min(d.ay, cy), Math.abs(cx - d.ax), Math.abs(cy - d.ay)];
      } else {
        if (m.includes("w")) x = clamp(x + dx, 0, r - minW);
        if (m.includes("e")) r = clamp(r + dx, x + minW, 1);
        if (m.includes("n")) y = clamp(y + dy, 0, b - minH);
        if (m.includes("s")) b = clamp(b + dy, y + minH, 1);
        this.crop = [x, y, r - x, b - y];
      }
      this.paintCrop();
    });

    const end = () => {
      const d = this.drag;
      if (!d) return;
      this.drag = null;
      const [, , w, h] = this.crop;
      if (d.mode === "new" && (w * this.view.w < 16 || h * this.view.h < 16)) {
        this.crop = d.start; // випадковий клік — рамку не чіпаємо
        this.paintCrop();
        return;
      }
      if (this.crop.some((n, i) => n !== d.start[i])) this.changed();
    };
    stage.addEventListener("pointerup", end);
    stage.addEventListener("pointercancel", end);
  }
}

// Після збереження / відміни: нові мініатюри, підпис з розміром, перечитаний кадр у панелі.
async function afterImageSaved(source, dir, file, res) {
  if (source === gallery.source && dir === gallery.active && res.width) {
    gallery.sizes[file] = [res.width, res.height];
    const el = gallery.els.get(file);
    if (el) setCaption(el, file);
  }
  refreshThumb(source, dir, file);
  if (dock.source === source && dock.dir === dir && dock.file === file) {
    await dock.load(source, dir, file, { quiet: true });
  }
}

function refreshThumb(source, dir, file) {
  const prefix = `${source}/${dir}/${file}@`;
  for (const key of [...thumbCache.keys()]) if (key.startsWith(prefix)) thumbCache.delete(key);
  const el = source === gallery.source && dir === gallery.active && gallery.els.get(file);
  if (!el) return;
  el.classList.remove("ready", "broken");
  thumbObserver.observe(el); // видима плитка одразу потрапить у чергу і перемалюється
}

// ---------- велике вікно редактора: СКМ по плитці, збереження при закритті
const modalEditor = new ImageEditor($("#editor"));
let modalOpen = false;

async function editorOpen(file, dir = gallery.active) {
  if (busy || modalOpen) return;
  await dockFlush();
  modalOpen = true;
  $("#editor").hidden = false;
  const ok = await modalEditor.load(gallery.source, dir, file);
  if (!ok && modalOpen && modalEditor.file === file) editorClose(false);
}

async function editorClose(save) {
  if (!modalOpen || modalEditor.saving) return;
  if (save && modalEditor.dirty()) {
    const { source, dir, file } = modalEditor;
    const res = await modalEditor.save();
    if (!res.ok) return toast(res.error, "err"); // правки не губимо — редактор лишається відкритим
    toast(res.message);
    afterImageSaved(source, dir, file, res);
  }
  modalOpen = false;
  modalEditor.clear();
  $("#editor").hidden = true;
}

// Клік по фону закриває (зі збереженням), але лише якщо і натиснули, і відпустили на фоні.
let editorBackdropDown = false;
$("#editor").addEventListener("mousedown", (e) => (editorBackdropDown = e.target === e.currentTarget));
$("#editor").addEventListener("click", (e) => {
  if (editorBackdropDown && e.target === e.currentTarget) editorClose(true);
});

document.addEventListener("keydown", (e) => {
  if (!modalOpen) return;
  if (e.key === "Escape") editorClose(true);
  else if (e.key === "Enter" && !e.target.closest("button")) editorClose(true);
  else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && !e.ctrlKey && !e.altKey &&
           !e.target.closest("input, select, textarea")) {
    e.preventDefault();
    modalEditor.nudgeAngle((e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 1 : 0.1));
  }
});

// СКМ: mousedown гасимо, щоб не вмикався автоскрол колесиком.
thumbsBox.addEventListener("mousedown", (e) => {
  if (e.button === 1 && e.target.closest(".thumb")) e.preventDefault();
});
thumbsBox.addEventListener("auxclick", (e) => {
  if (e.button !== 1) return;
  const el = e.target.closest(".thumb");
  if (el) {
    e.preventDefault();
    editorOpen(el.dataset.file);
  }
});

// ---------- панель праворуч: фото під курсором, автозбереження через 0,5 с після зміни (нахил — 2 с)
const DOCK_SAVE_DELAY = 500;
const DOCK_ANGLE_SAVE_DELAY = 2000; // нахил підбирають поступово — не зберігаємо на кожному кроці
const DOCK_HOVER_DELAY = 180;   // щоб курсор, який пролітає над плитками до панелі, не перемикав фото
const dock = new ImageEditor($("#dock"), { pad: 18, onChange: dockSchedule });
let dockTimer = null;
let dockSaving = null;
let hoverTimer = null;

function dockStatus(text, kind = "") {
  const el = $("#dockStatus");
  el.textContent = text;
  el.className = "dock-status push " + kind;
}

function dockSchedule(kind) {
  clearTimeout(dockTimer);
  dockTimer = null;
  if (!dock.dirty()) return dockStatus("");
  dockStatus("Є зміни…", "pending");
  dockTimer = setTimeout(dockFlush, kind === "angle" ? DOCK_ANGLE_SAVE_DELAY : DOCK_SAVE_DELAY);
}

// Курсор над панеллю: стрілки ← → нахиляють фото, а не гортають папки.
let overDock = false;
$("#dock").addEventListener("mouseenter", () => (overDock = true));
$("#dock").addEventListener("mouseleave", () => (overDock = false));

// Зберігає відкладені зміни одразу; завершується, коли файл записано.
async function dockFlush() {
  clearTimeout(dockTimer);
  dockTimer = null;
  if (dockSaving) return dockSaving;
  if (!dock.dirty() || dock.drag) return;
  dockSaving = (async () => {
    const { source, dir, file } = dock;
    dockStatus("Збереження…", "pending");
    const res = await dock.save();
    if (!res.ok) {
      dockStatus("Помилка", "err");
      return toast(res.error, "err");
    }
    dockStatus("Збережено", "ok");
    await afterImageSaved(source, dir, file, res);
  })();
  try {
    await dockSaving;
  } finally {
    dockSaving = null;
  }
}

async function dockShow(file) {
  const source = gallery.source, dir = gallery.active;
  if (dock.drag || (dock.source === source && dock.dir === dir && dock.file === file)) return;
  await dockFlush();
  if (dock.source === source && dock.dir === dir && dock.file === file) return;
  dockStatus("");
  dock.load(source, dir, file);
}

async function dockUndo() {
  if (!dock.file || dock.saving || dockSaving) return;
  if (dock.dirty()) {
    // ще не збережено — просто скидаємо правки
    clearTimeout(dockTimer);
    dockTimer = null;
    Object.assign(dock, { quarter: 0, angle: 0, crop: [0, 0, 1, 1] });
    dock.setAngleInputs(0);
    dock.layout();
    return dockStatus("");
  }
  const { source, dir, file } = dock;
  const res = await eel.editor_undo(source, dir, file)();
  if (!res.ok) return toast(res.error, "err");
  dockStatus("Відмінено", "ok");
  await afterImageSaved(source, dir, file, res);
}

thumbsBox.addEventListener("mouseover", (e) => {
  const el = e.target.closest(".thumb");
  clearTimeout(hoverTimer);
  if (el) hoverTimer = setTimeout(() => el.isConnected && dockShow(el.dataset.file), DOCK_HOVER_DELAY);
});
thumbsBox.addEventListener("mouseleave", () => clearTimeout(hoverTimer));

document.addEventListener("keydown", (e) => {
  if (activeTab !== "gallery" || modalOpen || busy || !$("#modal").hidden) return;
  if (!(e.ctrlKey && (e.key === "z" || e.key === "я" || e.code === "KeyZ"))) return;
  if (e.target.closest && e.target.closest("input, select, textarea")) return;
  e.preventDefault();
  dockUndo();
});

// ---------- керування
$("#gallerySrc").addEventListener("change", (e) => {
  e.target.blur(); // щоб стрілки гортали папки, а не селектор
  galleryLoadSource();
});

document.addEventListener("keydown", (e) => {
  if (activeTab !== "gallery" || busy || !$("#modal").hidden || modalOpen || e.altKey || e.ctrlKey) return;
  if (e.target.closest && e.target.closest("input, select, textarea, .nf-list")) return;
  if (overDock) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    if (!dock.drag) dock.nudgeAngle((e.key === "ArrowLeft" ? -1 : 1) * (e.shiftKey ? 1 : 0.1));
    return;
  }
  const moves = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity };
  if (!(e.key in moves) || !gallery.dirs.length) return;
  e.preventDefault();
  galleryStep(moves[e.key]);
});

async function galleryApply() {
  if (busy) return;
  if (!gallery.selection.size) return toast("Нічого не вибрано", "err");
  await dockFlush(); // недозбережені правки — до перенесення файлів
  const payload = {};
  gallery.selection.forEach((s, dir) => (payload[dir] = { main: s.main, extra: [...s.extra] }));

  const res = await run("gallery_apply", gallery.source, payload);
  if (!res || !res.ok) return;

  // Перенесені файли знімаємо з вибору, невдалі лишаються виділеними.
  const failed = new Set(res.failed);
  const moved = (dir, f) => payload[dir] && (payload[dir].main === f || payload[dir].extra.includes(f)) &&
    !failed.has(`${dir}/${f}`);
  if (dock.source === gallery.source && moved(dock.dir, dock.file)) dock.clear("Фото перенесено");
  gallery.selection.forEach((s, dir) => {
    if (s.main && !failed.has(`${dir}/${s.main}`)) s.main = null;
    s.extra.forEach((f) => !failed.has(`${dir}/${f}`) && s.extra.delete(f));
    if (!s.main && !s.extra.size) gallery.selection.delete(dir);
  });
  galleryShow(gallery.index); // файли зникли з активної директорії — перечитуємо
}

// ------------------------------------------------------------------ вкладки робочої зони
let activeTab = "gallery";
const tabLoaded = {};

document.querySelectorAll(".ws-tab").forEach((btn) =>
  btn.addEventListener("click", () => switchTab(btn.dataset.tab))
);

function switchTab(tab) {
  if (tab === activeTab) return;
  if (activeTab === "gallery") {
    clearTimeout(hoverTimer);
    overDock = false;
    dockFlush();          // недозбережені правки панелі — одразу
  }
  activeTab = tab;
  document.querySelectorAll(".ws-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
  document.querySelectorAll(".ws-panel").forEach((p) => (p.hidden = p.dataset.panel !== tab));
  try { localStorage.setItem("tab", tab); } catch (e) {}
  loadTab(tab);
}

// Вміст вкладки читається при першому відкритті та при зміні Основної директорії.
function loadTab(tab, force = false) {
  if (!force && tabLoaded[tab]) return;
  if (tab !== activeTab) {
    tabLoaded[tab] = false;
    return;
  }
  tabLoaded[tab] = true;
  if (tab === "bad") badLoad();
  else if (tab === "manual") manualLoadList();
}

// ------------------------------------------------------------------ буфер обміну
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;opacity:0;left:-1000px";
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (err) {}
    ta.remove();
    return ok;
  }
}

// ------------------------------------------------------------------ не знайдені (п.3)
const nf = { items: [], index: -1, visited: new Set() };
const nfList = $("#nfList");

async function nfLoad() {
  nf.items = [];
  nf.index = -1;
  nf.visited.clear();
  if (state.base_exists) {
    const res = await eel.not_found_items()();
    if (res.ok) nf.items = res.items;
  }
  nf.index = nf.items.length ? 0 : -1;
  nfRender();
}

async function nfGenerate() {
  const res = await run("generate_not_found_list", $("#nfSrc").value || "");
  if (!res || !res.ok) return;
  nf.items = res.items;
  nf.index = nf.items.length ? 0 : -1;
  nf.visited.clear();
  nfRender();
}

function nfRender() {
  const frag = document.createDocumentFragment();
  nf.items.forEach((it, i) => {
    const el = document.createElement("div");
    el.className = "nf-item";
    el.dataset.i = i;
    el.textContent = it.code;
    el.classList.toggle("active", i === nf.index);
    el.classList.toggle("visited", nf.visited.has(it.code));
    frag.append(el);
  });
  nfList.replaceChildren(frag);
  if (!nf.items.length) {
    nfList.innerHTML = `<div class="nf-empty">${state.base_exists ? "Список порожній — натисніть «Сформувати»" : "Виберіть Основну директорію"}</div>`;
  }
  $("#nfCount").textContent = nf.items.length ? `${nf.visited.size} / ${nf.items.length}` : "";
  nfCurrent();
}

function nfCurrent() {
  const it = nf.items[nf.index];
  $("#nfCurrent").textContent = it ? it.code : "—";
  $("#nfCurrent").title = it ? it.code : "";
}

function nfSelect(i, scroll = true) {
  if (!nf.items.length) return;
  nf.index = Math.max(0, Math.min(nf.items.length - 1, i));
  nfList.querySelectorAll(".nf-item.active").forEach((el) => el.classList.remove("active"));
  const el = nfList.querySelector(`.nf-item[data-i="${nf.index}"]`);
  if (el) {
    el.classList.add("active");
    if (scroll) el.scrollIntoView({ block: "nearest" });
  }
  nfCurrent();
}

nfList.addEventListener("click", (e) => {
  const el = e.target.closest(".nf-item");
  if (el) nfSelect(Number(el.dataset.i), false);
});

nfList.addEventListener("keydown", (e) => {
  const moves = { ArrowUp: -1, ArrowDown: 1, PageUp: -10, PageDown: 10, Home: -Infinity, End: Infinity };
  if (e.key in moves) {
    e.preventDefault();
    nfSelect(nf.index + moves[e.key]);
  } else if (e.key === "Enter") {
    e.preventDefault();
    nfSearch(e.shiftKey ? "name" : "brand");
  }
});

// kind: "brand" — код + бренд, "name" — код + назва.
async function nfSearch(kind) {
  const it = nf.items[nf.index];
  if (!it) return toast("Виберіть артикул у списку", "err");
  const extra = kind === "brand" ? it.brand : it.name;
  const copied = await copyText(it.code);
  const res = await eel.open_search(it.code, extra)();
  if (!res.ok) return toast(res.error, "err");
  nf.visited.add(it.code);
  const el = nfList.querySelector(`.nf-item[data-i="${nf.index}"]`);
  if (el) el.classList.add("visited");
  $("#nfCount").textContent = `${nf.visited.size} / ${nf.items.length}`;
  setStatus("ok", `Пошук: ${it.code} ${extra || ""}` + (copied ? " · артикул у буфері обміну" : ""));
  if (!copied) toast("Не вдалося скопіювати артикул у буфер обміну", "err");
  if (!extra) toast(kind === "brand" ? "У цього артикулу немає бренду — шукаю лише за кодом" : "У цього артикулу немає назви — шукаю лише за кодом", "err");
}

// ------------------------------------------------------------------ сітка фото з плоскої папки
// Спільна для вкладок «Брак» і «Ручна обкладинка»: мініатюри підвантажуються лише для видимих плиток.
class FlatGrid {
  constructor(container, { size = () => 90, onClick = null, emptyText = "" } = {}) {
    Object.assign(this, { box: container, size, onClick, emptyText,
      subdir: "", files: [], els: new Map(), queue: [], timer: null, loading: false, token: 0 });
    this.observer = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        this.observer.unobserve(e.target);
        this.queue.push(e.target);
      }
      if (this.queue.length && !this.timer) this.timer = setTimeout(() => this.flush(), 16);
    }, { root: container, rootMargin: "300px 0px" });
    container.addEventListener("click", (e) => {
      const el = e.target.closest(".thumb");
      if (el && !busy && this.onClick) this.onClick(el.dataset.file, el);
    });
  }

  px() {
    return pxBox(this.size());
  }

  key(file) {
    return `flat:${this.subdir}/${file}@${this.px()}`;
  }

  empty(text) {
    this.token++;
    this.observer.disconnect();
    this.queue.length = 0;
    this.els.clear();
    this.files = [];
    this.box.innerHTML = `<div class="thumbs-empty">${text}</div>`;
  }

  show(subdir, files, keepScroll = false) {
    const scroll = this.box.scrollTop;
    this.empty("");
    Object.assign(this, { subdir, files });
    if (!files.length) return this.empty(this.emptyText || "У папці немає зображень");
    const frag = document.createDocumentFragment();
    for (const file of files) {
      const el = document.createElement("div");
      el.className = "thumb";
      el.dataset.file = file;
      el.title = file;
      el.innerHTML = `<div class="pic"><img alt="" decoding="async" /></div><span class="cap"><b></b></span><span class="badge"></span>`;
      el.querySelector(".cap b").textContent = file.replace(/\.[^.]+$/, "");
      const url = thumbCache.get(this.key(file));
      if (url) setThumb(el, url);
      else this.observer.observe(el);
      this.els.set(file, el);
      frag.append(el);
    }
    this.box.replaceChildren(frag);
    this.box.scrollTop = keepScroll ? scroll : 0;
  }

  async flush() {
    this.timer = null;
    if (this.loading) return;
    this.loading = true;
    try {
      while (this.queue.length) {
        const batch = this.queue.splice(0, THUMB_BATCH).filter((el) => el.isConnected);
        if (!batch.length) continue;
        const token = this.token, subdir = this.subdir, px = this.px();
        const files = batch.map((el) => el.dataset.file);
        const res = await eel.folder_thumbs(subdir, files, px)();
        for (const file of files) if (file in res) cachePut(`flat:${subdir}/${file}@${px}`, res[file]);
        if (token !== this.token) continue;
        batch.forEach((el) => el.isConnected && setThumb(el, res[el.dataset.file]));
      }
    } finally {
      this.loading = false;
    }
  }
}

// ------------------------------------------------------------------ вкладка «Брак → bad.txt»
const badNames = new Set();   // назви з bad.txt (casefold)
const badStem = (file) => file.replace(/\.[^.]+$/, "").toLowerCase();
const badGrid = new FlatGrid($("#badThumbs"), {
  size: () => Number($("#badSize").value) || 160,
  onClick: badToggle,
});

function badApplySize() {
  $("#badThumbs").style.setProperty("--t", ($("#badSize").value || 160) + "px");
}

async function badLoad() {
  if (!state.base_exists) return badGrid.empty("Виберіть Основну директорію");
  const src = $("#badSrc").value;
  const [list, imgs] = await Promise.all([eel.bad_list()(), src ? eel.folder_images(src)() : null]);
  badNames.clear();
  if (list.ok) list.names.forEach((n) => badNames.add(n.toLowerCase()));
  badCount();
  if (!src) return badGrid.empty("Виберіть папку — тут з'являться фото");
  if (!imgs.ok) return badGrid.empty(imgs.error);
  badGrid.show(src, imgs.files);
  badPaint();
}

function badPaint() {
  let marked = 0;
  badGrid.els.forEach((el, file) => {
    const bad = badNames.has(badStem(file));
    el.classList.toggle("bad", bad);
    if (bad) marked++;
  });
  $("#badFiles").textContent = badGrid.files.length
    ? `У папці: ${badGrid.files.length} фото, з них у bad.txt: ${marked}` : "";
}

function badCount() {
  $("#badCount").textContent = `у bad.txt: ${badNames.size}`;
}

async function badToggle(file, el) {
  if (el.classList.contains("pending")) return;
  el.classList.add("pending");
  try {
    const res = await eel.bad_toggle(file)();
    if (!res.ok) return toast(res.error, "err");
    if (res.bad) badNames.add(badStem(file));
    else badNames.delete(badStem(file));
    badCount();
    badPaint();
    setStatus("ok", `${res.bad ? "Додано в" : "Прибрано з"} bad.txt: ${file.replace(/\.[^.]+$/, "")}`);
  } finally {
    el.classList.remove("pending");
  }
}

$("#badSrc").addEventListener("change", (e) => {
  e.target.blur();
  badLoad();
});
$("#badSize").addEventListener("input", () => {
  badApplySize();
  if (badGrid.subdir) {
    badGrid.show(badGrid.subdir, badGrid.files, true);
    badPaint();
  }
});
badApplySize();

// ------------------------------------------------------------------ вкладка «Ручна обкладинка»
// Фото ставиться на полотно 810×853: центр (cx, cy), розмір (w, h) у px полотна, нахил за годинниковою.
const MANUAL_MIN = 8;          // мінімальний розмір фото, px полотна
const MANUAL_HANDLE = 9;       // «вушко» рамки, CSS px
const manual = {
  mode: "standard",            // standard | shoes
  child: false,
  src: "", dst: "",
  files: [], done: new Set(),
  file: "", img: null, W: 0, H: 0,
  cfg: null,                   // полотно, фон, параметри дитячого — з Python
  bg: null,                    // Image фону взуття
  place: null,                 // { cx, cy, w, h, angle }
  k: 1,                        // CSS px на 1 px полотна
  drag: null,
  token: 0,
  saving: false,
};
const manualStage = $("#manualStage");
const manualCanvas = $("#manualCanvas");
const manualGrid = new FlatGrid($("#manualThumbs"), { size: () => THUMB_BOX, onClick: (file) => manualOpen(file) });

try {
  manual.mode = localStorage.getItem("manualMode") === "shoes" ? "shoes" : "standard";
  manual.child = localStorage.getItem("manualChild") === "1";
} catch (e) {}
$("#manualChild").checked = manual.child;

function manualSyncControls() {
  document.querySelectorAll("#manualMode .seg-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.mode === manual.mode)
  );
  $("#manualChild").disabled = busy || manual.mode !== "shoes";
  $("#manualChild").closest(".check").classList.toggle("off", manual.mode !== "shoes");
}
manualSyncControls();

document.querySelectorAll("#manualMode .seg-btn").forEach((b) =>
  b.addEventListener("click", () => {
    if (manual.mode === b.dataset.mode) return;
    manual.mode = b.dataset.mode;
    try { localStorage.setItem("manualMode", manual.mode); } catch (e) {}
    manualSyncControls();
    manualFit();
  })
);
$("#manualChild").addEventListener("change", (e) => {
  manual.child = e.target.checked;
  try { localStorage.setItem("manualChild", manual.child ? "1" : "0"); } catch (e2) {}
  manualDraw();
});

async function manualLoadList(keepScroll = false) {
  if (!state.base_exists) return manualGrid.empty("Виберіть Основну директорію");
  manual.src = $("#manualSrc").value;
  manual.dst = $("#manualDst").value;
  if (!manual.src) return manualGrid.empty("Виберіть папку — тут з'являться фото");
  const res = await eel.folder_images(manual.src, manual.dst)();
  if (!res.ok) return manualGrid.empty(res.error);
  manual.files = res.files;
  manual.done = new Set(res.done);
  manualGrid.show(manual.src, res.files, keepScroll);
  manualPaintList();
}

function manualPaintList() {
  manualGrid.els.forEach((el, file) => {
    el.classList.toggle("main", file === manual.file);
    el.classList.toggle("done", manual.done.has(file));
  });
  $("#manualFiles").textContent = manual.files.length
    ? `${manual.files.length} фото, з обкладинкою: ${manual.files.filter((f) => manual.done.has(f)).length}` : "";
}

$("#manualSrc").addEventListener("change", (e) => {
  e.target.blur();
  manualClear();
  manualLoadList();
});
$("#manualDst").addEventListener("change", (e) => {
  e.target.blur();
  manualLoadList(true);
});

function manualStatus(text, kind = "") {
  const el = $("#manualStatus");
  el.textContent = text;
  el.className = "dock-status push " + kind;
}

function manualClear(text = "Клікніть фото зліва") {
  manual.token++;
  Object.assign(manual, { file: "", img: null, place: null, drag: null });
  $("#manualName").textContent = "—";
  $("#manualSize").textContent = "";
  $("#manualLoading").textContent = text;
  $("#manualLoading").hidden = false;
  manualCanvas.width = manualCanvas.height = 0;
  manualSetAngleInputs(0);
  manualSyncWidth();
  manualStatus("");
}

async function manualOpen(file) {
  if (manual.saving) return;
  const token = ++manual.token;
  manual.file = file;
  manualPaintList();
  $("#manualName").textContent = file;
  $("#manualName").title = file;
  $("#manualLoading").textContent = "Завантаження…";
  $("#manualLoading").hidden = false;
  manualStatus("");
  const box = Math.round(Math.max(manualStage.clientWidth, manualStage.clientHeight) * (window.devicePixelRatio || 1));
  const res = await eel.manual_open(manual.src, file, box)();
  if (token !== manual.token) return;
  if (!res.ok) {
    toast(res.error, "err");
    return manualClear("Не вдалося відкрити");
  }
  const img = new Image();
  img.src = res.url;
  try { await img.decode(); } catch (e) {}
  if (!manual.bg || manual.bgUrl !== res.background) {
    const bg = new Image();
    bg.src = res.background;
    try { await bg.decode(); } catch (e) {}
    manual.bg = bg;
    manual.bgUrl = res.background;
  }
  if (token !== manual.token) return;
  Object.assign(manual, { img, W: res.width, H: res.height, cfg: res });
  $("#manualLoading").hidden = true;
  manualFit();
  manualStage.focus({ preventScroll: true });
}

// Початкове положення — як у відповідній автоматичній обкладинці.
function manualFit() {
  if (!manual.img) return;
  const [CW, CH] = manual.cfg.canvas;
  const { W, H } = manual;
  let w, h, x, y;
  if (manual.mode === "shoes") {
    let s = CW / W;
    if (s > 1) s = Math.min(s, 2.0);
    w = Math.max(1, Math.floor(W * s));
    h = Math.max(1, Math.floor(H * s));
    x = Math.floor((CW - w) / 2);
    y = Math.max(0, CH - manual.cfg.shoes_bottom - h);
  } else {
    let s = Math.min(780 / W, 835 / H);
    if (s > 1) s = Math.min(s, 1.3);
    w = Math.max(1, Math.floor(W * s));
    h = Math.max(1, Math.floor(H * s));
    x = Math.floor((CW - w) / 2);
    y = Math.floor((CH - h) / 2);
  }
  manual.place = { cx: x + w / 2, cy: y + h / 2, w, h, angle: 0 };
  manualSetAngleInputs(0);
  manualDraw();
}

// Дитяче: готова обкладинка зменшується (як shrink_to_child у Python) — зсув і масштаб цього кроку.
function manualChildBox() {
  const [CW, CH] = manual.cfg.canvas;
  if (!(manual.child && manual.mode === "shoes")) return { ox: 0, oy: 0, sx: 1, sy: 1 };
  const s = manual.cfg.child.scale;
  const w = Math.floor(CW * s), h = Math.floor(CH * s);
  return { ox: Math.floor((CW - w) / 2), oy: Math.max(0, CH - manual.cfg.child.bottom - h), sx: w / CW, sy: h / CH };
}

function manualDraw() {
  if (!manual.img || !manual.place) return;
  manualSyncWidth();
  const [CW, CH] = manual.cfg.canvas;
  const pad = 18;
  const sw = manualStage.clientWidth, sh = manualStage.clientHeight;
  const k = Math.max(0.01, Math.min((sw - pad * 2) / CW, (sh - pad * 2) / CH));
  manual.k = k;
  const dpr = window.devicePixelRatio || 1;
  manualCanvas.width = Math.round(CW * k * dpr);
  manualCanvas.height = Math.round(CH * k * dpr);
  Object.assign(manualCanvas.style, {
    left: (sw - CW * k) / 2 + "px", top: (sh - CH * k) / 2 + "px", width: CW * k + "px", height: CH * k + "px",
  });

  const ctx = manualCanvas.getContext("2d");
  ctx.setTransform(dpr * k, 0, 0, dpr * k, 0, 0);
  ctx.imageSmoothingQuality = "high";
  const [r, g, b] = manual.cfg.bg_color;
  const flat = `rgb(${r},${g},${b})`;
  const cb = manualChildBox();

  ctx.fillStyle = flat;
  ctx.fillRect(0, 0, CW, CH);
  ctx.save();
  ctx.translate(cb.ox, cb.oy);
  ctx.scale(cb.sx, cb.sy);
  ctx.beginPath();
  ctx.rect(0, 0, CW, CH);
  ctx.clip();
  if (manual.mode === "shoes" && manual.bg) ctx.drawImage(manual.bg, 0, 0, CW, CH);
  const p = manual.place;
  ctx.save();
  ctx.translate(p.cx, p.cy);
  ctx.rotate((p.angle * Math.PI) / 180);
  ctx.drawImage(manual.img, -p.w / 2, -p.h / 2, p.w, p.h);
  ctx.restore();
  ctx.restore();

  // рамка з «вушками» — у координатах полотна, товщина в CSS px
  const pts = manualHandles().map(([hx, hy]) => manualToCanvas(hx, hy));
  const corner = (i) => pts[i];
  ctx.save();
  ctx.lineWidth = 1.5 / k;
  ctx.strokeStyle = "rgba(124,108,255,0.95)";
  ctx.setLineDash([6 / k, 4 / k]);
  ctx.beginPath();
  [0, 2, 4, 6].forEach((i, n) => (n ? ctx.lineTo(...corner(i)) : ctx.moveTo(...corner(i))));
  ctx.closePath();
  ctx.stroke();
  ctx.setLineDash([]);
  const hs = MANUAL_HANDLE / k;
  pts.forEach(([x, y]) => {
    ctx.fillStyle = "#fff";
    ctx.strokeStyle = "rgba(124,108,255,1)";
    ctx.fillRect(x - hs / 2, y - hs / 2, hs, hs);
    ctx.strokeRect(x - hs / 2, y - hs / 2, hs, hs);
  });
  ctx.restore();

  const scale = Math.round((p.w / manual.W) * 100);
  $("#manualSize").textContent = `${manual.W}×${manual.H} → ${Math.round(p.w)}×${Math.round(p.h)} (${scale}%)`;
}

// «Вушка» по колу: nw, n, ne, e, se, s, sw, w — у локальних координатах фото (sx, sy ∈ {-1, 0, 1}).
const MANUAL_DIRS = [[-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0]];
function manualHandles() {
  const p = manual.place;
  return MANUAL_DIRS.map(([sx, sy]) => [(sx * p.w) / 2, (sy * p.h) / 2]);
}

// локальні (відносно центру фото, без нахилу) → полотно 810×853 (з урахуванням зменшення для дитячого)
function manualToCanvas(lx, ly, place = manual.place) {
  const a = (place.angle * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const ix = place.cx + lx * c - ly * s, iy = place.cy + lx * s + ly * c;
  const cb = manualChildBox();
  return [cb.ox + ix * cb.sx, cb.oy + iy * cb.sy];
}

// курсор → точка «внутрішнього» полотна (до зменшення для дитячого)
function manualPointer(e) {
  const r = manualCanvas.getBoundingClientRect();
  const cb = manualChildBox();
  const x = (e.clientX - r.left) / manual.k, y = (e.clientY - r.top) / manual.k;
  return [(x - cb.ox) / cb.sx, (y - cb.oy) / cb.sy];
}

function manualLocal(ix, iy, place = manual.place) {
  const a = (place.angle * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  const dx = ix - place.cx, dy = iy - place.cy;
  return [dx * c + dy * s, -dx * s + dy * c];
}

function manualHit(e) {
  const [ix, iy] = manualPointer(e);
  const [lx, ly] = manualLocal(ix, iy);
  const cb = manualChildBox();
  const tol = MANUAL_HANDLE / (manual.k * cb.sx);
  const p = manual.place;
  for (const [sx, sy] of MANUAL_DIRS) {
    if (Math.abs(lx - (sx * p.w) / 2) <= tol && Math.abs(ly - (sy * p.h) / 2) <= tol) return { sx, sy };
  }
  return null;
}

const MANUAL_CURSORS = ["nwse-resize", "ns-resize", "nesw-resize", "ew-resize"];
function manualCursor(hit) {
  if (!hit) return "move";
  // напрямок «вушка» з урахуванням нахилу → один з 4 курсорів
  const deg = (Math.atan2(hit.sy, hit.sx) * 180) / Math.PI + manual.place.angle;
  const idx = ((Math.round(deg / 45) % 4) + 4) % 4;   // 0: e/w, 1: se/nw, 2: s/n, 3: sw/ne
  return [MANUAL_CURSORS[3], MANUAL_CURSORS[0], MANUAL_CURSORS[1], MANUAL_CURSORS[2]][idx];
}

manualStage.addEventListener("pointerdown", (e) => {
  if (e.button !== 0 || !manual.img || manual.saving) return;
  manualStage.focus({ preventScroll: true });
  const hit = manualHit(e);
  manual.drag = { hit, start: { ...manual.place }, p0: manualPointer(e) };
  manualStage.setPointerCapture(e.pointerId);
  e.preventDefault();
});

manualStage.addEventListener("pointermove", (e) => {
  if (!manual.img) return;
  const d = manual.drag;
  if (!d) {
    manualStage.style.cursor = manualCursor(manualHit(e));
    return;
  }
  const s0 = d.start;
  const [ix, iy] = manualPointer(e);
  if (!d.hit) {
    manual.place = { ...s0, cx: s0.cx + ix - d.p0[0], cy: s0.cy + iy - d.p0[1] };
    return manualDraw();
  }
  const { sx, sy } = d.hit;
  const [lx, ly] = manualLocal(ix, iy, s0);
  let w = s0.w, h = s0.h;
  if (sx && sy && !e.shiftKey) {
    // кут — пропорційно: проєкція на діагональ
    const f = ((sx * lx + s0.w / 2) * s0.w + (sy * ly + s0.h / 2) * s0.h) / (s0.w * s0.w + s0.h * s0.h);
    const fMin = Math.max(MANUAL_MIN / s0.w, MANUAL_MIN / s0.h);
    w = s0.w * Math.max(fMin, f);
    h = s0.h * Math.max(fMin, f);
  } else {
    if (sx) w = Math.max(MANUAL_MIN, sx * lx + s0.w / 2);
    if (sy) h = Math.max(MANUAL_MIN, sy * ly + s0.h / 2);
  }
  // протилежна сторона / кут лишається на місці
  const clx = (sx * (w - s0.w)) / 2, cly = (sy * (h - s0.h)) / 2;
  const a = (s0.angle * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  manual.place = { ...s0, w, h, cx: s0.cx + clx * c - cly * s, cy: s0.cy + clx * s + cly * c };
  manualDraw();
});

const manualDragEnd = () => (manual.drag = null);
manualStage.addEventListener("pointerup", manualDragEnd);
manualStage.addEventListener("pointercancel", manualDragEnd);

function manualScale(f) {
  if (!manual.place) return;
  const p = manual.place;
  const fMin = Math.max(MANUAL_MIN / p.w, MANUAL_MIN / p.h);
  f = Math.max(fMin, f);
  manual.place = { ...p, w: p.w * f, h: p.h * f };
  manualDraw();
}

manualStage.addEventListener("wheel", (e) => {
  if (!manual.img || manual.drag) return;
  e.preventDefault();
  manualScale(Math.pow(1.0015, -e.deltaY * (e.shiftKey ? 3 : 1)));
}, { passive: false });

// Повзунок «Довжина»: ширина фото в px полотна, висота — пропорційно.
function manualSyncWidth() {
  const w = Math.round(manual.place ? manual.place.w : 810);
  const num = $("#manualWidthNum");
  if (document.activeElement !== num) num.value = w;
  $("#manualWidth").value = w;
}

function manualSetWidth(v) {
  const p = manual.place;
  v = Number(v);
  if (!p || !(v > 0)) return;
  manualScale(v / p.w);
}

$("#manualWidth").addEventListener("input", (e) => manualSetWidth(e.target.value));
$("#manualWidth").addEventListener("dblclick", () => manual.img && manualFit());
$("#manualWidthNum").addEventListener("input", (e) => manualSetWidth(e.target.value));
$("#manualWidthNum").addEventListener("change", () => manualSyncWidth());

function manualSetAngleInputs(v) {
  $("#manualAngle").value = v;
  $("#manualAngleNum").value = v;
}

function manualSetAngle(v) {
  if (!manual.place) return manualSetAngleInputs(0);
  v = Math.max(-45, Math.min(45, Number(v) || 0));
  manual.place = { ...manual.place, angle: Math.round(v * 10) / 10 };
  manualDraw();
}

$("#manualAngle").addEventListener("input", (e) => {
  $("#manualAngleNum").value = e.target.value;
  manualSetAngle(e.target.value);
});
$("#manualAngle").addEventListener("dblclick", () => {
  manualSetAngleInputs(0);
  manualSetAngle(0);
});
$("#manualAngleNum").addEventListener("input", (e) => {
  $("#manualAngle").value = e.target.value;
  manualSetAngle(e.target.value);
});

new ResizeObserver(() => manual.img && manualDraw()).observe(manualStage);

async function manualSave(next) {
  if (!manual.img || manual.saving || busy) return;
  if (!manual.dst) return toast("Виберіть папку «в»", "err");
  const file = manual.file;
  manual.saving = true;
  manualStatus("Збереження…", "pending");
  try {
    const res = await eel.manual_save(manual.src, file, manual.dst, manual.mode,
      manual.child && manual.mode === "shoes", manual.place)();
    if (!res.ok) {
      manualStatus("Помилка", "err");
      return toast(res.error, "err");
    }
    manualStatus("Збережено", "ok");
    setStatus("ok", res.message);
    toast(res.message);
    manual.done.add(file);
    manualPaintList();
  } finally {
    manual.saving = false;
  }
  if (next) {
    const i = manual.files.indexOf(file);
    if (i >= 0 && i < manual.files.length - 1) {
      const nextFile = manual.files[i + 1];
      const el = manualGrid.els.get(nextFile);
      if (el) el.scrollIntoView({ block: "nearest" });
      manualOpen(nextFile);
    } else toast("Це було останнє фото в папці");
  }
}

document.addEventListener("keydown", (e) => {
  if (activeTab !== "manual" || busy || !$("#modal").hidden || e.altKey || e.ctrlKey || !manual.place) return;
  if (e.target.closest && e.target.closest("input, select, textarea, .nf-list")) return;
  const big = e.shiftKey;
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    e.preventDefault();
    const v = manual.place.angle + (e.key === "ArrowLeft" ? -1 : 1) * (big ? 1 : 0.1);
    const clamped = Math.max(-45, Math.min(45, Math.round(v * 10) / 10));
    manualSetAngleInputs(clamped);
    manualSetAngle(clamped);
  } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    e.preventDefault();
    const f = big ? 1.05 : 1.01;
    manualScale(e.key === "ArrowUp" ? f : 1 / f);
  } else if (e.key === "Enter" && !e.target.closest("button")) {
    e.preventDefault();
    manualSave(false);
  }
});

// ------------------------------------------------------------------ старт
(async () => {
  await refreshState();
  const saved = state.config.theme;
  let local = null;
  try { local = localStorage.getItem("theme"); } catch (e) {}
  if (saved && !local) applyTheme(saved);
  let tab = null;
  try { tab = localStorage.getItem("tab"); } catch (e) {}
  if (tab && document.querySelector(`.ws-tab[data-tab="${tab}"]`)) switchTab(tab);
  requestAnimationFrame(() => document.documentElement.classList.remove("preload"));
})();
