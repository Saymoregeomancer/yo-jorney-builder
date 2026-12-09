import atexit
import base64
import functools
import io
import itertools
import os
import threading
import shutil
import sys
import tempfile
import traceback
import urllib.parse
import webbrowser
import zipfile
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime
from pathlib import Path

import eel
import tkinter as tk
from tkinter import filedialog
from collections import OrderedDict

from PIL import Image, ImageOps

import app_paths as ap
from img_processor import (
    BG_COLOR,
    CANVAS_SIZE,
    CHILD_BOTTOM_MARGIN,
    CHILD_SCALE,
    DEFAULT_MAX_ANGLE,
    SHOES_BOTTOM_MARGIN,
    _save_jpg,
    shrink_to_child,
    create_child_shoes_cover,
    create_cover_other,
    create_cover_with_background,
)
from utils import (
    IMAGE_EXTENSIONS,
    cell_text,
    ensure_dir,
    list_images,
    move_file,
    read_excel_rows,
    read_lines,
    write_lines,
)


class UserError(Exception):
    """Помилка, яку треба просто показати користувачу."""


# ------------------------------------------------------------------ інфраструктура
def operation(func):
    """Обгортка для дій з UI: завжди повертає {ok, error, ...}."""

    @functools.wraps(func)
    def wrapper(*args, **kwargs):
        try:
            result = func(*args, **kwargs) or {}
            return {"ok": True, "error": None, **result}
        except UserError as e:
            return {"ok": False, "error": str(e)}
        except Exception as e:
            traceback.print_exc()
            return {"ok": False, "error": f"{type(e).__name__}: {e}"}

    return wrapper


class Progress:
    def __init__(self, total, start=0, end=100):
        self.total = max(1, total)
        self.start, self.end = start, end
        self.done = 0
        self.set(start)

    @staticmethod
    def set(percent, text=None):
        eel.setProgress(int(percent), text)
        eel.sleep(0)

    def step(self, text=None):
        self.done += 1
        self.set(self.start + (self.end - self.start) * self.done / self.total, text)

    def finish(self, text=None):
        self.set(100, text)


def _run_dialog(dialog_func, **kwargs):
    """tkinter-діалог поверх усіх вікон. Eel виконує виклики з JS у greenlet-ах
    головного потоку, тому tkinter можна використовувати прямо тут."""
    root = tk.Tk()
    root.withdraw()
    root.attributes("-topmost", True)
    try:
        result = dialog_func(parent=root, **kwargs)
    finally:
        root.destroy()
    return result or None


def _initialdir(start_path):
    """Найближча існуюча папка для старту діалогу."""
    if not start_path:
        return None
    path = os.path.abspath(start_path)
    while path and not os.path.isdir(path):
        parent = os.path.dirname(path)
        if parent == path:
            return None
        path = parent
    return path or None


def _dialog_kwargs(start_path=None, **extra):
    kwargs = dict(extra)
    initialdir = _initialdir(start_path) or _initialdir(ap.load_config()["base_dir"])
    if initialdir:
        kwargs["initialdir"] = initialdir
    return kwargs


def require_base():
    base = ap.load_config()["base_dir"]
    if not base or not os.path.isdir(base):
        raise UserError("Спочатку виберіть Основну директорію.")
    return base


def require_excel():
    excel = ap.load_config()["excel_path"]
    if not excel or not os.path.isfile(excel):
        raise UserError("Спочатку виберіть Excel файл.")
    return excel


def base_sub(*parts):
    return os.path.join(require_base(), *parts)


def _resolve_subdir(subdir):
    base = require_base()
    path = os.path.normpath(os.path.join(base, subdir or ""))
    if not os.path.isdir(path):
        raise UserError(f"Папку не знайдено: {path}")
    return path


def _norm(path):
    return os.path.normcase(os.path.realpath(path))


def _is_inside(path, folder):
    path, folder = _norm(path), _norm(folder)
    return path == folder or path.startswith(folder.rstrip("\\/") + os.sep)


# ------------------------------------------------------------------ стан і налаштування
@eel.expose
def get_state():
    config = ap.load_config()
    base = config["base_dir"]
    if base and os.path.isdir(base):
        ap.ensure_structure(base)       # нові папки (obc_src, додаткові) з'являються і в старих директоріях
    return {
        "config": config,
        "base_exists": bool(base) and os.path.isdir(base),
        "excel_exists": bool(config["excel_path"]) and os.path.isfile(config["excel_path"]),
        "subdirs": list_subdirs(),
        "default_angle": DEFAULT_MAX_ANGLE,
        "structure": {
            "downloaded": ap.DOWNLOADED_DIR,
            "png": ap.PNG_DIR,
            "png_shoes": ap.PNG_SHOES_DIR,
            "png_bc": ap.PNG_BC_DIR,
            "covers": ap.COVERS_DIR,
            "backups": ap.BACKUPS_DIR,
            "bot": ap.BOT_DIR,
            "bad": ap.BAD_DIR,
            "bad_txt": ap.BAD_TXT,
            "child_txt": ap.CHILD_SHOES_TXT,
            "not_found_txt": ap.NOT_FOUND_TXT,
            "obc_src": ap.OBC_SRC_DIR,
            "extra": ap.EXTRA_DIR,
        },
    }


@eel.expose
def list_subdirs():
    base = ap.load_config()["base_dir"]
    if not base or not os.path.isdir(base):
        return []
    return sorted(
        (e.name for e in os.scandir(base) if e.is_dir() and e.name != ap.BACKUPS_DIR),
        key=str.lower,
    )


@eel.expose
def save_settings(values):
    ap.save_config(**{k: v for k, v in values.items() if k in ("theme",)})
    return True


@eel.expose
@operation
def choose_base_dir():
    config = ap.load_config()
    path = _run_dialog(filedialog.askdirectory, **_dialog_kwargs(config["base_dir"]))
    if not path:
        return {"cancelled": True}
    path = os.path.normpath(path)
    ap.save_config(base_dir=path)
    ap.ensure_structure(path)
    return {"path": path}


@eel.expose
@operation
def choose_excel():
    config = ap.load_config()
    base = config["base_dir"]
    start = base if base and os.path.isdir(base) else config["excel_path"]   # вибрана Основна — діалог одразу в ній
    path = _run_dialog(
        filedialog.askopenfilename,
        **_dialog_kwargs(start, filetypes=[("Excel", "*.xlsx *.xlsm"), ("Усі файли", "*.*")]),
    )
    if not path:
        return {"cancelled": True}
    path = os.path.normpath(path)
    ap.save_config(excel_path=path)
    return {"path": path}


@eel.expose
@operation
def open_folder(subdir=""):
    path = os.path.join(require_base(), subdir)
    os.makedirs(path, exist_ok=True)
    os.startfile(path)


def _choose_images(subdir, title):
    """subdir — назва підпапки Основної директорії або абсолютний шлях; '' — сама Основна директорія."""
    start = base_sub(subdir) if subdir else require_base()
    os.makedirs(start, exist_ok=True)
    paths = _run_dialog(
        filedialog.askopenfilenames,
        initialdir=start,
        title=title,
        filetypes=[("Зображення", " ".join(f"*{e}" for e in sorted(IMAGE_EXTENSIONS))), ("Усі файли", "*.*")],
    )
    return [os.path.normpath(p) for p in paths] if paths else []


# ------------------------------------------------------------------ не знайдені
NOT_FOUND_SEP = " | "


def _stems(folder):
    """Назви зображень у папці (рекурсивно, без розширення, регістр не важливий)."""
    return {p.stem.casefold() for p in Path(folder).rglob("*")
            if p.is_file() and p.suffix.lower() in IMAGE_EXTENSIONS}


def _parse_not_found(lines):
    """Рядок «код | назва | бренд» (або старий формат — лише код) → dict."""
    items = []
    for line in lines:
        parts = [p.strip() for p in line.split("|")]
        parts += [""] * (3 - len(parts))
        if parts[0]:
            items.append({"code": parts[0], "name": parts[1], "brand": parts[2]})
    return items


def _template_rows():
    """Рядки аркуша «Шаблон» → (код A, назва C, бренд J)."""
    for row in read_excel_rows(require_excel(), "Шаблон"):
        row = list(row) + [None] * (10 - len(row))
        code = cell_text(row[0])
        if code:
            yield code, cell_text(row[2]), cell_text(row[9])


@eel.expose
@operation
def generate_not_found_list(subdir=""):
    """Артикули з «Шаблон», яких немає в папці (за замовчуванням obc_src) → not_found.txt:
    «A | C | J» (код | назва | бренд)."""
    base = require_base()
    if subdir:
        folder = _resolve_subdir(subdir)
    else:
        subdir, folder = ap.OBC_SRC_DIR, ensure_dir(os.path.join(base, ap.OBC_SRC_DIR))
    found = _stems(folder)
    rows, total = [], 0
    for code, name, brand in _template_rows():
        total += 1
        if code.casefold() not in found:
            rows.append(NOT_FOUND_SEP.join((code, name, brand)))
    write_lines(os.path.join(base, ap.NOT_FOUND_TXT), rows)
    return {"message": f"Не знайдено в {subdir}: {len(rows)} з {total}. Список: {ap.NOT_FOUND_TXT}",
            "items": _parse_not_found(rows)}


@eel.expose
@operation
def not_found_items():
    path = base_sub(ap.NOT_FOUND_TXT)
    items = _parse_not_found(read_lines(path)) if os.path.isfile(path) else []
    # Старий формат (лише артикул): назву й бренд добираємо з Excel.
    if any(not it["name"] and not it["brand"] for it in items):
        try:
            info = {code.casefold(): (name, brand) for code, name, brand in _template_rows()}
        except Exception:
            info = {}
        for it in items:
            if not it["name"] and not it["brand"]:
                it["name"], it["brand"] = info.get(it["code"].casefold(), ("", ""))
    return {"items": items}


@eel.expose
@operation
def open_search(code, extra):
    """Пошук картинок «код + extra» у DuckDuckGo і Google в основному браузері."""
    q = urllib.parse.quote_plus(" ".join(p for p in (str(code).strip(), str(extra or "").strip()) if p))
    if not q:
        raise UserError("Порожній запит.")
    webbrowser.open_new_tab(f"https://duckduckgo.com/?ia=images&origin=funnel_home_website&t=h_&q={q}&iax=images")
    webbrowser.open_new_tab(f"https://www.google.com/search?tbm=isch&q={q}")


# ------------------------------------------------------------------ формат
@eel.expose
@operation
def change_ext(subdir):
    folder = _resolve_subdir(subdir)
    files = [p for p in Path(folder).rglob("*")
             if p.is_file() and p.suffix.lower() in {".png", ".webp", ".jfif"}]
    if not files:
        return {"message": "Немає файлів .png / .webp / .jfif для конвертації"}

    progress = Progress(len(files))
    converted, failed = 0, 0
    for file in files:
        progress.step(file.name)
        try:
            with Image.open(file) as img:
                if img.mode in ("RGBA", "LA", "P"):
                    rgba = img.convert("RGBA")
                    background = Image.new("RGB", rgba.size, (255, 255, 255))
                    background.paste(rgba, mask=rgba.split()[-1])
                else:
                    background = img.convert("RGB")
                background.save(file.with_suffix(".jpg"), "JPEG", quality=95)
            file.unlink()
            converted += 1
        except Exception as e:
            failed += 1
            print(f"✗ {file.name}: {e}")
    progress.finish()
    return {"message": f"Сконвертовано у JPG: {converted}" + (f", помилок: {failed}" if failed else "")}


# ------------------------------------------------------------------ дзеркало, взуття, брак
@eel.expose
@operation
def mirroring():
    paths = _run_dialog(
        filedialog.askopenfilenames, **_dialog_kwargs(require_base(), title="Файли для відзеркалення")
    )
    if not paths:
        return {"cancelled": True}
    progress = Progress(len(paths))
    for path in paths:
        progress.step(os.path.basename(path))
        with Image.open(path) as img:
            flipped = img.transpose(Image.FLIP_LEFT_RIGHT)
        flipped.save(path)
    progress.finish()
    return {"message": f"Відзеркалено: {len(paths)}"}


@eel.expose
@operation
def pick_shoes():
    files = _choose_images("", "Виберіть взуття (буде переміщено в png_shoes)")
    if not files:
        return {"cancelled": True}
    target = base_sub(ap.PNG_SHOES_DIR)
    for file in files:
        move_file(file, os.path.join(target, os.path.basename(file)))
    return {"message": f"Переміщено в {ap.PNG_SHOES_DIR}: {len(files)}"}


@eel.expose
@operation
def move_bad():
    """Артикули з bad.txt шукаються в png_bc/ і переносяться в bad/."""
    base = require_base()
    candidates = [os.path.join(base, n) for n in (ap.BAD_TXT, "bad")]
    list_path = next((p for p in candidates if os.path.isfile(p)), None)
    if not list_path:
        raise UserError(f"Файл {ap.BAD_TXT} не знайдено в Основній директорії.")
    codes = read_lines(list_path)
    if not codes:
        raise UserError(f"Список {ap.BAD_TXT} порожній.")

    by_name = {}
    for file in list_images(os.path.join(base, ap.PNG_BC_DIR)):
        by_name.setdefault(Path(file).stem.casefold(), []).append(file)

    target = ensure_dir(os.path.join(base, ap.BAD_DIR))
    moved, missing = 0, []
    for code in codes:
        files = by_name.pop(code.casefold(), None)
        if not files:
            missing.append(code)
            continue
        for file in files:
            move_file(file, os.path.join(target, os.path.basename(file)))
            moved += 1
    msg = f"Переміщено в {ap.BAD_DIR}: {moved}"
    if missing:
        write_lines(os.path.join(base, "bad_not_found.txt"), missing)
        msg += f". Не знайдено в {ap.PNG_BC_DIR}: {len(missing)} (bad_not_found.txt)"
    return {"message": msg}


# ------------------------------------------------------------------ обкладинки
def _generate_covers(files, make_cover, dst_dir):
    covers = _resolve_subdir(dst_dir)
    png_bc = ensure_dir(base_sub(ap.PNG_BC_DIR))
    progress = Progress(len(files))
    done, failed = 0, []
    for file in files:
        name = Path(file).stem
        progress.step(name)
        try:
            make_cover(file, os.path.join(covers, f"{name}.jpg"))
            if not _is_inside(file, png_bc):  # файл уже в png_bc — не переміщуємо сам у себе
                move_file(file, os.path.join(png_bc, os.path.basename(file)))
            done += 1
        except Exception as e:
            failed.append(name)
            print(f"✗ {file}: {e}")
    progress.finish()
    msg = f"Створено обкладинок: {done} → {os.path.basename(covers)}, PNG переміщено в {ap.PNG_BC_DIR}"
    if failed:
        msg += f". Помилки: {', '.join(failed[:10])}"
    return {"message": msg}


def _parse_angle(value):
    try:
        angle = float(str(value).replace(",", "."))
    except (TypeError, ValueError):
        return DEFAULT_MAX_ANGLE
    return min(max(angle, 0.0), 45.0)


@eel.expose
@operation
def covers_clothes(with_models, src_dir=ap.PNG_DIR, dst_dir=ap.COVERS_DIR):
    title = "Одяг з моделями" if with_models else "Одяг без моделей"
    files = _choose_images(_resolve_subdir(src_dir), f"{title}: виберіть PNG")
    if not files:
        return {"cancelled": True}
    return _generate_covers(
        files, lambda src, dst: create_cover_other(src, dst, with_padding=not with_models), dst_dir
    )


@eel.expose
@operation
def covers_shoes(max_angle, src_dir=ap.PNG_SHOES_DIR, dst_dir=ap.COVERS_DIR):
    angle = _parse_angle(max_angle)
    files = _choose_images(_resolve_subdir(src_dir), "Взуття: виберіть PNG")
    if not files:
        return {"cancelled": True}
    return _generate_covers(
        files, lambda src, dst: create_cover_with_background(src, dst, ap.BG_IMAGE, angle), dst_dir
    )


# ------------------------------------------------------------------ дитяче взуття
def _norm_text(value):
    return cell_text(value).casefold()


def build_child_shoes_codes(excel_path):
    """
    Шаблон: рядки з H == 'Детский'.
    Справочник: filtred = значення A, де B == 'Взуття'.
    Результат: A з Шаблону для рядків, у яких F входить у filtred.
    """
    filtred = {
        _norm_text(row[0])
        for row in read_excel_rows(excel_path, "Справочник")
        if len(row) > 1 and _norm_text(row[1]) == "взуття" and _norm_text(row[0])
    }
    codes = []
    for row in read_excel_rows(excel_path, "Шаблон"):
        if len(row) < 8 or _norm_text(row[7]) != "детский":
            continue
        if _norm_text(row[5]) in filtred:
            code = cell_text(row[0])
            if code:
                codes.append(code)
    return codes


@eel.expose
@operation
def build_child_list():
    codes = build_child_shoes_codes(require_excel())
    write_lines(base_sub(ap.CHILD_SHOES_TXT), codes)
    return {"message": f"Дитяче взуття: {len(codes)} артикулів → {ap.CHILD_SHOES_TXT}"}


@eel.expose
@operation
def covers_child(max_angle, src_dir=ap.PNG_BC_DIR, dst_dir=ap.COVERS_DIR):
    angle = _parse_angle(max_angle)
    src = _resolve_subdir(src_dir)
    covers = _resolve_subdir(dst_dir)
    list_path = base_sub(ap.CHILD_SHOES_TXT)
    if not os.path.isfile(list_path):
        write_lines(list_path, build_child_shoes_codes(require_excel()))
    codes = read_lines(list_path)
    if not codes:
        raise UserError(f"Список {ap.CHILD_SHOES_TXT} порожній.")

    by_name = {}
    for file in list_images(src):
        by_name.setdefault(Path(file).stem.casefold(), file)

    src_name = os.path.basename(src)
    matched = [(code, by_name[code.casefold()]) for code in codes if code.casefold() in by_name]
    missing = [code for code in codes if code.casefold() not in by_name]
    if not matched:
        raise UserError(f"У {src_name} не знайдено жодного файлу з {ap.CHILD_SHOES_TXT}.")

    progress = Progress(len(matched))
    done = 0
    for code, file in matched:
        progress.step(code)
        try:
            create_child_shoes_cover(file, os.path.join(covers, f"{Path(file).stem}.jpg"), ap.BG_IMAGE, angle)
            done += 1
        except Exception as e:
            print(f"✗ {file}: {e}")
    progress.finish()

    msg = f"Дитячих обкладинок: {done} → {os.path.basename(covers)}"
    if missing:
        write_lines(base_sub("child_shoes_not_found.txt"), missing)
        msg += f". Немає в {src_name}: {len(missing)} (child_shoes_not_found.txt)"
    return {"message": msg}


# ------------------------------------------------------------------ відбір фото (галерея)
THUMB_WORKERS = 8
_THUMB_CACHE_MAX = 4000
_thumb_cache = OrderedDict()            # (шлях, mtime, size, box) -> data URL
_thumb_lock = threading.Lock()
_thumb_pool = ThreadPoolExecutor(max_workers=THUMB_WORKERS)

# Поточний стан галереї: папка-джерело і активна директорія (артикул).
gallery_state = {"source": "", "active": ""}


def _gallery_root(source):
    return _resolve_subdir(source)


@eel.expose
@operation
def gallery_dirs(source):
    """Директорії всередині вибраної папки — по них ходить пагінація."""
    root = _gallery_root(source)
    gallery_state["source"] = source
    dirs = sorted((e.name for e in os.scandir(root) if e.is_dir()), key=str.lower)
    return {"dirs": dirs}


@eel.expose
@operation
def gallery_images(source, name):
    """Імена зображень в активній директорії."""
    folder = os.path.join(_gallery_root(source), name)
    if not os.path.isdir(folder):
        raise UserError(f"Папку не знайдено: {folder}")
    gallery_state["source"], gallery_state["active"] = source, name
    files = [os.path.basename(p) for p in list_images(folder)]
    files.sort(key=str.lower)
    return {"files": files, "sizes": {f: _image_size(os.path.join(folder, f)) for f in files}}


def _image_size(path):
    """[ширина, висота] з урахуванням EXIF-орієнтації; читає лише заголовок файлу."""
    try:
        with Image.open(path) as im:
            w, h = im.size
            if im.getexif().get(0x0112) in (5, 6, 7, 8):
                w, h = h, w
            return [w, h]
    except Exception:
        return None


def _render_thumb(path, box):
    """Зменшена копія як data URL (WEBP з альфою). Не збільшує — лише зменшує."""
    st = os.stat(path)
    key = (path, st.st_mtime_ns, st.st_size, box)
    with _thumb_lock:
        cached = _thumb_cache.get(key)
        if cached:
            _thumb_cache.move_to_end(key)
            return cached

    with Image.open(path) as im:
        im.draft("RGB", (box, box))         # JPEG: швидке декодування одразу в меншому розмірі
        im = ImageOps.exif_transpose(im)
        if im.mode not in ("RGB", "RGBA"):
            im = im.convert("RGBA" if im.mode in ("P", "LA", "PA") or "transparency" in im.info else "RGB")
        im.thumbnail((box, box), Image.LANCZOS)
        buf = io.BytesIO()
        im.save(buf, "WEBP", quality=90, method=4)
    url = "data:image/webp;base64," + base64.b64encode(buf.getvalue()).decode("ascii")

    with _thumb_lock:
        _thumb_cache[key] = url
        while len(_thumb_cache) > _THUMB_CACHE_MAX:
            _thumb_cache.popitem(last=False)
    return url


def _thumbs(folder, files, box):
    """Мініатюри пачкою: {файл: data URL | None}. box — розмір у пікселях (з урахуванням DPI)."""
    box = max(32, min(int(box), 800))
    futures = {f: _thumb_pool.submit(_render_thumb, os.path.join(folder, os.path.basename(f)), box)
               for f in files}
    # потоки рендерять, головний greenlet Eel не блокується
    while not all(fut.done() for fut in futures.values()):
        eel.sleep(0.01)
    result = {}
    for f, fut in futures.items():
        try:
            result[f] = fut.result()
        except Exception as e:
            print(f"✗ мініатюра {f}: {e}")
            result[f] = None
    return result


@eel.expose
def gallery_thumbs(source, name, files, box):
    try:
        folder = os.path.join(_gallery_root(source), name)
    except UserError:
        return {}
    return _thumbs(folder, files, box)


# ---------- редактор фото (обрізка / нахил) — перезаписує оригінал з тією ж назвою
_SAVE_FORMATS = {".jpg": "JPEG", ".jpeg": "JPEG", ".png": "PNG", ".webp": "WEBP",
                 ".bmp": "BMP", ".tif": "TIFF", ".tiff": "TIFF"}


def _gallery_file(source, name, file):
    path = os.path.join(_gallery_root(source), os.path.basename(name), os.path.basename(file))
    if not os.path.isfile(path):
        raise UserError(f"Файл не знайдено: {path}")
    return path


def _has_alpha(im):
    return im.mode in ("RGBA", "LA", "PA") or (im.mode == "P" and "transparency" in im.info)


def _editable(im):
    """Орієнтація з EXIF + режим, з яким працюють rotate/crop і збереження."""
    im = ImageOps.exif_transpose(im)
    if im.mode not in ("RGB", "RGBA", "L"):
        im = im.convert("RGBA" if _has_alpha(im) else "RGB")
    return im


@eel.expose
@operation
def editor_open(source, name, file, box):
    """Прев'ю для редактора (до box px) + реальний розмір оригіналу."""
    path = _gallery_file(source, name, file)
    box = max(200, min(int(box), 3000))
    with Image.open(path) as src:
        alpha = _has_alpha(src)
        im = _editable(src)
    width, height = im.size
    im.thumbnail((box, box), Image.LANCZOS)
    buf = io.BytesIO()
    im.save(buf, "WEBP", quality=92, method=4)
    url = "data:image/webp;base64," + base64.b64encode(buf.getvalue()).decode("ascii")
    return {"url": url, "width": width, "height": height, "alpha": alpha}


@eel.expose
@operation
def editor_save(source, name, file, quarter, angle, crop):
    """
    quarter — повороти на 90° за годинниковою; angle — нахил у градусах (за годинниковою);
    crop — [x, y, w, h] у частках від повернутого кадру (з розширенням під кути).
    """
    path = _gallery_file(source, name, file)
    fmt = _SAVE_FORMATS.get(Path(path).suffix.lower())
    if not fmt:
        raise UserError(f"Формат не підтримується для збереження: {Path(path).suffix}")

    with Image.open(path) as src:
        alpha = _has_alpha(src)
        info = {k: src.info[k] for k in ("icc_profile", "dpi") if k in src.info}
        im = _editable(src)
    if alpha and im.mode != "RGBA":
        im = im.convert("RGBA")

    quarter = int(quarter) % 4
    if quarter:
        im = im.transpose({1: Image.ROTATE_270, 2: Image.ROTATE_180, 3: Image.ROTATE_90}[quarter])
    angle = float(angle)
    if abs(angle) > 0.01:
        fill = (0, 0, 0, 0) if im.mode == "RGBA" else (255 if im.mode == "L" else (255, 255, 255))
        im = im.rotate(-angle, resample=Image.BICUBIC, expand=True, fillcolor=fill)

    x, y, w, h = (min(1.0, max(0.0, float(v))) for v in crop)
    W, H = im.size
    left, top = round(x * W), round(y * H)
    right, bottom = min(W, round((x + w) * W)), min(H, round((y + h) * H))
    if right - left < 2 or bottom - top < 2:
        raise UserError("Занадто мала область обрізки.")
    if (left, top, right, bottom) != (0, 0, W, H):
        im = im.crop((left, top, right, bottom))

    if fmt == "JPEG":
        if im.mode == "RGBA":
            bg = Image.new("RGB", im.size, (255, 255, 255))
            bg.paste(im, mask=im.getchannel("A"))
            im = bg
        info.update(quality=95, subsampling=0, optimize=True)
    elif fmt == "WEBP":
        info.update(quality=95, method=4)

    _undo_push(path)
    tmp = path + ".tmp"
    try:
        im.save(tmp, fmt, **info)
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    return {"message": f"Збережено: {os.path.basename(path)} ({im.width}×{im.height})",
            "width": im.width, "height": im.height, "undo": len(_undo_stack.get(path, ()))}


# Попередні версії перезаписаних файлів (на час роботи програми) — для «Відмінити».
_UNDO_MAX = 20
_undo_dir = None
_undo_stack = {}                        # шлях -> [копії, від старої до нової]
_undo_seq = itertools.count()


def _undo_push(path):
    global _undo_dir
    if _undo_dir is None:
        _undo_dir = tempfile.mkdtemp(prefix="yjb_undo_")
        atexit.register(shutil.rmtree, _undo_dir, True)
    stack = _undo_stack.setdefault(path, [])
    copy = os.path.join(_undo_dir, f"{next(_undo_seq)}{Path(path).suffix}")
    shutil.copy2(path, copy)
    stack.append(copy)
    if len(stack) > _UNDO_MAX:
        os.unlink(stack.pop(0))


@eel.expose
@operation
def editor_undo(source, name, file):
    """Повертає попередню версію файлу, перезаписаного редактором."""
    path = _gallery_file(source, name, file)
    stack = _undo_stack.get(path)
    if not stack:
        raise UserError("Немає що відміняти.")
    os.replace(stack.pop(), path)
    size = _image_size(path) or [0, 0]
    return {"message": f"Відмінено: {os.path.basename(path)}", "undo": len(stack),
            "width": size[0], "height": size[1]}


@eel.expose
@operation
def gallery_apply(source, selection):
    """
    selection: {директорія: {"main": файл | None, "extra": [файли]}}.
    Основне фото → obc_src/<директорія><розширення> (старе з такою ж назвою замінюється).
    Додаткові → додаткові/<директорія>/<файл>.
    """
    base = require_base()
    root = _gallery_root(source)
    obc = ensure_dir(os.path.join(base, ap.OBC_SRC_DIR))
    extra_root = ensure_dir(os.path.join(base, ap.EXTRA_DIR))
    if _is_inside(root, obc) or _is_inside(root, extra_root):
        raise UserError(f"Папка-джерело не може бути {ap.OBC_SRC_DIR} або {ap.EXTRA_DIR}.")

    jobs = []  # (директорія, вид, шлях-джерело)
    for name, sel in selection.items():
        name = os.path.basename(name)
        folder = os.path.join(root, name)
        if sel.get("main"):
            jobs.append((name, "main", os.path.join(folder, os.path.basename(sel["main"]))))
        for file in sel.get("extra") or []:
            jobs.append((name, "extra", os.path.join(folder, os.path.basename(file))))
    if not jobs:
        raise UserError("Нічого не вибрано.")

    obc_by_stem = {}
    for file in list_images(obc):
        obc_by_stem.setdefault(Path(file).stem.casefold(), []).append(file)

    progress = Progress(len(jobs))
    mains, extras, done_dirs, failed = 0, 0, set(), []
    for name, kind, src in jobs:
        progress.step(f"{name}: {os.path.basename(src)}")
        try:
            if not os.path.isfile(src):
                raise FileNotFoundError(src)
            if kind == "main":
                for old in obc_by_stem.pop(name.casefold(), []):
                    os.unlink(old)       # попереднє основне фото цього артикулу (будь-яке розширення)
                move_file(src, os.path.join(obc, name + Path(src).suffix.lower()))
                mains += 1
            else:
                move_file(src, os.path.join(extra_root, name, os.path.basename(src)))
                extras += 1
            done_dirs.add(name)
        except Exception as e:
            failed.append(f"{name}/{os.path.basename(src)}")
            print(f"✗ {src}: {e}")
    progress.finish()

    msg = f"Перенесено: основних {mains} → {ap.OBC_SRC_DIR}, додаткових {extras} → {ap.EXTRA_DIR}"
    if failed:
        msg += f". Не вдалося: {', '.join(failed[:10])}" + (" …" if len(failed) > 10 else "")
    return {"message": msg, "done": sorted(done_dirs), "failed": failed}


# ------------------------------------------------------------------ плоска папка з фото (брак, ручні обкладинки)
@eel.expose
@operation
def folder_images(subdir, covers_dir=""):
    """Зображення безпосередньо в підпапці Основної. covers_dir — позначити ті, для яких уже є обкладинка."""
    folder = _resolve_subdir(subdir)
    files = sorted((os.path.basename(p) for p in list_images(folder)), key=str.lower)
    done = []
    if covers_dir:
        try:
            have = {Path(p).stem.casefold() for p in list_images(_resolve_subdir(covers_dir))}
            done = [f for f in files if Path(f).stem.casefold() in have]
        except UserError:
            pass
    return {"files": files, "done": done}


@eel.expose
def folder_thumbs(subdir, files, box):
    try:
        folder = _resolve_subdir(subdir)
    except UserError:
        return {}
    return _thumbs(folder, files, box)


# ---------- брак: клік по фото → його назва (без розширення) в bad.txt
def _bad_path():
    return base_sub(ap.BAD_TXT)


@eel.expose
@operation
def bad_list():
    path = _bad_path()
    return {"names": read_lines(path) if os.path.isfile(path) else []}


@eel.expose
@operation
def bad_toggle(file):
    """Немає в bad.txt — дописує новим рядком; вже є — прибирає. Повертає новий стан."""
    name = Path(os.path.basename(file)).stem
    path = _bad_path()
    lines = read_lines(path) if os.path.isfile(path) else []
    key = name.casefold()
    if any(l.casefold() == key for l in lines):
        write_lines(path, [l for l in lines if l.casefold() != key])
        return {"bad": False, "count": len(lines) - 1}
    need_nl = False
    if os.path.isfile(path) and os.path.getsize(path):
        with open(path, "rb") as f:                  # останній рядок без переносу — спершу додаємо його
            f.seek(-1, os.SEEK_END)
            need_nl = f.read(1) not in (b"\n", b"\r")
    with open(path, "a", encoding="utf-8") as f:
        f.write(("\n" if need_nl else "") + name + "\n")
    return {"bad": True, "count": len(lines) + 1}


# ---------- ручна обкладинка: користувач сам ставить, розтягує і нахиляє фото на полотні 810×853
_bg_url = None


def _data_url(im, fmt="WEBP", **kw):
    buf = io.BytesIO()
    im.save(buf, fmt, **kw)
    mime = {"WEBP": "image/webp", "JPEG": "image/jpeg", "PNG": "image/png"}[fmt]
    return f"data:{mime};base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def _manual_source(path):
    """Фото, обрізане по непрозорому вмісту, — так само, як в автоматичних обкладинках."""
    with Image.open(path) as src:
        im = ImageOps.exif_transpose(src).convert("RGBA")
    bbox = im.getbbox()
    return im.crop(bbox) if bbox else im


@eel.expose
@operation
def manual_open(subdir, file, box):
    """Прев'ю (до box px) обрізаного фото, його реальний розмір і фон для взуття."""
    global _bg_url
    path = os.path.join(_resolve_subdir(subdir), os.path.basename(file))
    if not os.path.isfile(path):
        raise UserError(f"Файл не знайдено: {path}")
    im = _manual_source(path)
    width, height = im.size
    box = max(200, min(int(box), 2400))
    im.thumbnail((box, box), Image.LANCZOS)
    if _bg_url is None:
        with Image.open(ap.BG_IMAGE) as bg:
            _bg_url = _data_url(bg.convert("RGB").resize(CANVAS_SIZE, Image.LANCZOS), "JPEG", quality=92)
    return {"url": _data_url(im, "WEBP", quality=92, method=4), "width": width, "height": height,
            "background": _bg_url, "canvas": list(CANVAS_SIZE), "bg_color": list(BG_COLOR),
            "child": {"scale": CHILD_SCALE, "bottom": CHILD_BOTTOM_MARGIN},
            "shoes_bottom": SHOES_BOTTOM_MARGIN}


@eel.expose
@operation
def manual_save(subdir, file, dst_dir, mode, child, place):
    """
    mode: "standard" (фон #f8f8f8) | "shoes" (фон-картинка); child — лише для взуття: зменшення як у дитячих.
    place: {cx, cy, w, h, angle} — центр і розмір фото на полотні 810×853 (px), нахил у градусах за годинниковою.
    """
    path = os.path.join(_resolve_subdir(subdir), os.path.basename(file))
    if not os.path.isfile(path):
        raise UserError(f"Файл не знайдено: {path}")
    dst = _resolve_subdir(dst_dir)
    w, h = round(float(place["w"])), round(float(place["h"]))
    if w < 2 or h < 2:
        raise UserError("Занадто маленьке фото.")
    if w > 20000 or h > 20000:
        raise UserError("Занадто велике фото.")

    im = _manual_source(path).resize((w, h), Image.LANCZOS)
    angle = float(place.get("angle") or 0)
    if abs(angle) > 0.01:
        im = im.rotate(-angle, resample=Image.BICUBIC, expand=True, fillcolor=(0, 0, 0, 0))

    if mode == "shoes":
        with Image.open(ap.BG_IMAGE) as bg:
            canvas = bg.convert("RGB").resize(CANVAS_SIZE, Image.LANCZOS)
    else:
        canvas = Image.new("RGB", CANVAS_SIZE, BG_COLOR)
    x = round(float(place["cx"]) - im.width / 2)
    y = round(float(place["cy"]) - im.height / 2)
    canvas.paste(im, (x, y), im)

    child = bool(child) and mode == "shoes"
    if child:
        canvas = shrink_to_child(canvas)
    out = os.path.join(dst, Path(path).stem + ".jpg")
    _save_jpg(canvas, out, quality=95 if child else 100)
    return {"message": f"Збережено: {os.path.basename(dst)}/{os.path.basename(out)}"}


# ------------------------------------------------------------------ пакування
_STORED_EXT = IMAGE_EXTENSIONS | {".zip", ".xlsx", ".xlsm"}   # уже стиснуті — не тиснемо вдруге


def _zip_folder(folder, zip_path, progress):
    """Пакує папку в zip разом з нею самою як коренем архіву."""
    files = [p for p in Path(folder).rglob("*") if p.is_file()]
    parent = Path(folder).parent
    tmp = zip_path + ".tmp"
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        zf.write(folder, Path(folder).name)          # запис самої папки — щоб була і порожня
        for p in files:
            ctype = zipfile.ZIP_STORED if p.suffix.lower() in _STORED_EXT else zipfile.ZIP_DEFLATED
            zf.write(p, p.relative_to(parent).as_posix(), compress_type=ctype)
            progress.step(f"{os.path.basename(zip_path)}: {p.name}")
    os.replace(tmp, zip_path)
    return len(files)


def _pack_name(base):
    name = os.path.basename(os.path.normpath(base))
    if name.casefold() in {s.casefold() for s in ap.STRUCTURE + [ap.BACKUPS_DIR]}:
        raise UserError(f"Основна директорія називається як робоча папка «{name}» — пакування скасовано.")
    return name


@eel.expose
@operation
def pack_covers():
    """«обкладинки» → обкладинки.zip в Основній директорії (наявний перезаписується)."""
    base = require_base()
    covers = os.path.join(base, ap.COVERS_DIR)
    files = [p for p in Path(covers).rglob("*") if p.is_file()] if os.path.isdir(covers) else []
    if not files:
        raise UserError(f"Папка «{ap.COVERS_DIR}» порожня.")
    progress = Progress(len(files), start=2, end=99)
    n = _zip_folder(covers, os.path.join(base, f"{ap.COVERS_DIR}.zip"), progress)
    progress.finish("Готово")
    return {"message": f"Створено {ap.COVERS_DIR}.zip ({n} файлів)"}


@eel.expose
@operation
def pack_extra():
    """
    <Основна>/<назва Основної>/: Excel (шаблон) + усі папки з «додаткові» → <назва Основної>.zip
    в Основній директорії (наявний перезаписується).
    """
    base = require_base()
    excel = require_excel()
    name = _pack_name(base)
    extra = os.path.join(base, ap.EXTRA_DIR)
    extra_dirs = sorted(e.path for e in os.scandir(extra) if e.is_dir()) if os.path.isdir(extra) else []
    if not extra_dirs:
        raise UserError(f"У папці «{ap.EXTRA_DIR}» немає жодної папки.")

    Progress.set(2, f"Збираю папку {name}...")
    pack_dir = os.path.join(base, name)
    if os.path.isdir(pack_dir):
        shutil.rmtree(pack_dir)                  # збирається заново щоразу
    os.makedirs(pack_dir)
    shutil.copy2(excel, os.path.join(pack_dir, os.path.basename(excel)))
    for d in extra_dirs:
        shutil.copytree(d, os.path.join(pack_dir, os.path.basename(d)))

    total = sum(1 for p in Path(pack_dir).rglob("*") if p.is_file())
    progress = Progress(total, start=10, end=99)
    n = _zip_folder(pack_dir, os.path.join(base, f"{name}.zip"), progress)
    progress.finish("Готово")
    return {"message": f"Створено {name}.zip ({n} файлів: шаблон + папок з «{ap.EXTRA_DIR}»: {len(extra_dirs)})"}


# ------------------------------------------------------------------ бекап та очищення
def _check_safe_to_clean(base):
    home = os.path.expanduser("~")
    forbidden = [home, os.path.join(home, "Desktop"), os.path.join(home, "Documents")]
    if os.path.dirname(_norm(base)) == _norm(base):
        raise UserError("Основна директорія — це корінь диска. Очищення заборонено.")
    if any(_norm(base) == _norm(p) for p in forbidden):
        raise UserError("Основна директорія — системна папка користувача. Очищення заборонено.")
    if _is_inside(ap.app_dir(), base):
        raise UserError("У Основній директорії лежить сама програма. Очищення заборонено.")


@eel.expose
@operation
def backup_preview():
    base = require_base()
    _check_safe_to_clean(base)
    items = sorted(e.name for e in os.scandir(base) if e.name != ap.BACKUPS_DIR)
    return {"items": items, "base": base}


@eel.expose
@operation
def backup_and_clean():
    base = require_base()
    _check_safe_to_clean(base)
    excel = ap.load_config()["excel_path"]

    dest = os.path.join(base, ap.BACKUPS_DIR, datetime.now().strftime("%Y-%m-%d_%H-%M-%S"))
    os.makedirs(dest)
    Progress.set(5, "Бекап Excel...")
    if excel and os.path.isfile(excel):
        shutil.copy2(excel, os.path.join(dest, os.path.basename(excel)))

    Progress.set(15, f"Бекап {ap.PNG_BC_DIR}...")
    png_bc = os.path.join(base, ap.PNG_BC_DIR)
    if os.path.isdir(png_bc):
        shutil.move(png_bc, os.path.join(dest, ap.PNG_BC_DIR))

    entries = [e for e in os.scandir(base) if e.name != ap.BACKUPS_DIR]
    progress = Progress(len(entries), start=40)
    failed = []
    for entry in entries:
        progress.step(f"Видаляю {entry.name}")
        try:
            if entry.is_dir(follow_symlinks=False):
                shutil.rmtree(entry.path)
            else:
                os.unlink(entry.path)
        except Exception as e:
            failed.append(entry.name)
            print(f"✗ {entry.path}: {e}")

    if excel and _is_inside(excel, base) and not os.path.exists(excel):
        ap.save_config(excel_path="")
    ap.ensure_structure(base)
    progress.finish()

    msg = f"Бекап: {os.path.relpath(dest, base)}. Робочі папки очищено."
    if failed:
        msg += f" Не вдалося видалити: {', '.join(failed)}"
    return {"message": msg}


# ------------------------------------------------------------------ запуск
def _setup_logging():
    """У віконному exe немає консолі — пишемо вивід у лог."""
    if sys.stdout is None or sys.stderr is None:
        log = open(os.path.join(ap.data_dir(), "app.log"), "a", encoding="utf-8", buffering=1)
        sys.stdout = sys.stdout or log
        sys.stderr = sys.stderr or log
    # консоль Windows може не вміти кирилицю — не падаємо на print()
    for stream in (sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(errors="backslashreplace")


if __name__ == "__main__":
    _setup_logging()
    eel.init(ap.resource_path("web"), allowed_extensions=[".js", ".html"])
    eel.start(
        "index.html",
        mode="edge",
        port=0,
        size=(1760, 940),
        cmdline_args=["--disable-http-cache", "--window-size=1760,940"],
    )
