"""
Monthly Plan — tiny local file server.

Serves index.html over http://127.0.0.1:8731 and gives the page a real file on
disk to live in.  The browser is now just a window; data/data.json beside this
script is the single source of truth.

  GET  /api/data   -> data.json (or {} on first run)
  POST /api/data   -> atomic overwrite of data.json, previous copy kept
  GET  /api/body   -> the weekly body check's numbers, from the private folder
  GET  /api/body/<date>/<front|side|back>.webp -> one of its pictures
  GET  /api/ping   -> heartbeat; the server stops once these stop arriving
  POST /api/quit   -> shut down now

It exits on its own when the app window is closed, so the launcher can fire it
off and get out of the way -- no console window left sitting on the taskbar.

Standard library only.  No install, no dependencies.
"""

import http.server
import json
import os
import re
import shutil
import socket
import socketserver
import subprocess
import sys
import threading
import time
import uuid

HOST = "127.0.0.1"
PORT = 8731
APPDIR = os.path.dirname(os.path.abspath(__file__))
DATADIR = os.path.join(APPDIR, "data")
DATA = os.path.join(DATADIR, "data.json")
BACKUP = os.path.join(DATADIR, "data.backup.json")

# The weekly body check lives outside this folder (and outside OneDrive and this public repo). Its
# pictures are only ever read from there and handed to the page on this computer.
BODYDIR = os.environ.get("KERNAL_BODY") or os.path.join(os.path.expanduser("~"), "kERNAL private", "body-tracker")
BODY_PIC = re.compile(r"^/api/body/(\d{4}-\d{2}-\d{2})/(front|side|back)\.webp$")

GRACE = 90        # seconds without a heartbeat before shutting down
FIRST_WAIT = 120  # longer leash before the first page ever loads

_write_lock = threading.Lock()
_last_seen = [time.time()]
_ever_seen = [False]


def touch():
    _last_seen[0] = time.time()
    _ever_seen[0] = True


class DiskBusy(Exception):
    """The file is there but couldn't be opened right now -- not the same as damaged."""


# OneDrive and antivirus open data.json for a moment after every change, and on
# Windows that makes open()/replace() fail with PermissionError. Wait it out.
RETRIES, RETRY_GAP = 25, 0.1   # up to ~2.5 s


def _patiently(fn):
    last = None
    for _ in range(RETRIES):
        try:
            return fn()
        except OSError as err:          # locked, or briefly missing mid-replace
            last = err
            time.sleep(RETRY_GAP)
    raise DiskBusy(str(last))


def _read_text():
    with open(DATA, "r", encoding="utf-8") as f:
        return f.read()


def read_data():
    """Return the saved log.

    A file that can't be *opened* is busy, not broken: retry, then report
    DiskBusy so the page knows the read failed -- never answer {} for it, because
    an empty answer would make the page start over from the browser's copy.
    Only content that isn't valid JSON is set aside as data.corrupt-*.json.
    """
    with _write_lock:                   # never read halfway through a save
        if not os.path.exists(DATA):
            return {}
        raw = _patiently(_read_text)
        try:
            parsed = json.loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("not an object")
            return parsed
        except ValueError as err:
            spoiled = os.path.join(DATADIR, "data.corrupt-%s.json" % time.strftime("%Y%m%d-%H%M%S"))
            try:
                shutil.copy2(DATA, spoiled)
                print("[monthly-plan] data.json is not valid JSON (%s) -- copy kept at %s" % (err, spoiled))
            except OSError:
                print("[monthly-plan] data.json is not valid JSON (%s)" % err)
            return {}


def read_body():
    """The checks, each with its low-to-highest ranking and whether its pictures are there."""
    def load(name, empty):
        try:
            with open(os.path.join(BODYDIR, name), "r", encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return empty
    checks = []
    for c in load("entries.json", []):
        day = str(c.get("date", ""))
        if not re.match(r"^\d{4}-\d{2}-\d{2}$", day):
            continue
        best = os.path.join(BODYDIR, "photos", day, "best")
        checks.append(dict(c, levels=load("levels-%s.json" % day, None),
                           pictures=all(os.path.exists(os.path.join(best, p + "-fat.webp")) for p in ("front", "side", "back"))))
    return {"checks": checks, "goals": load("goals.json", [])}


def write_data(payload):
    """Write via temp file + replace, so a crash mid-write can't shred the log."""
    with _write_lock:
        if os.path.exists(DATA):
            try:
                _patiently(lambda: shutil.copy2(DATA, BACKUP))
            except DiskBusy:
                pass                    # a missed backup refresh isn't worth failing the save
        tmp = DATA + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, separators=(",", ":"))
            f.flush()
            os.fsync(f.fileno())
        _patiently(lambda: os.replace(tmp, DATA))


class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **kw):
        super().__init__(*a, directory=APPDIR, **kw)

    def log_message(self, *a):
        pass  # keep the console quiet

    def end_headers(self):
        # never let Chrome cache the app, or edits to index.html go unseen
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def _send(self, code, body=b"", ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def _own_page(self):
        """Only this app's own page may read the body check: not another site open in the
        browser, and not a name that has been pointed at this computer."""
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        return host in ("127.0.0.1", "localhost") and self.headers.get("Sec-Fetch-Site", "same-origin") == "same-origin"

    def do_GET(self):
        route = self.path.split("?")[0]
        if route == "/api/body" or route.startswith("/api/body/"):
            touch()
            pic = BODY_PIC.match(route)
            if not self._own_page():
                self._send(403, b'{"error":"not allowed"}')
            elif route == "/api/body":
                self._send(200, json.dumps(read_body()).encode("utf-8"))
            else:
                try:
                    with open(os.path.join(BODYDIR, "photos", pic.group(1), "best", pic.group(2) + "-fat.webp"), "rb") as f:
                        self._send(200, f.read(), "image/webp")
                except (OSError, AttributeError):
                    self._send(404, b'{"error":"not found"}')
            return
        if route == "/api/ping":
            touch()
            self._send(200, b'{"ok":true}')
            return
        touch()
        if route == "/api/data":
            try:
                body = json.dumps(read_data(), ensure_ascii=False).encode("utf-8")
            except DiskBusy as err:
                print("[monthly-plan] data.json busy, read refused:", err)
                self._send(503, json.dumps({"error": "busy"}).encode("utf-8"))
                return
            self._send(200, body)
            return
        super().do_GET()

    def do_POST(self):
        route = self.path.split("?")[0]
        touch()
        if route == "/api/quit":
            self._send(200, b'{"ok":true}')
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return
        if route != "/api/data":
            self._send(404, b'{"error":"not found"}')
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("expected an object")
            write_data(payload)
            self._send(200, b'{"ok":true}')
        except DiskBusy as err:
            print("[monthly-plan] save failed, data.json busy:", err)
            self._send(503, json.dumps({"error": "busy"}).encode("utf-8"))
        except Exception as err:
            print("[monthly-plan] save failed:", err)
            self._send(400, json.dumps({"error": str(err)}).encode("utf-8"))


def adopt_legacy():
    """The log used to sit beside this script. A server from before the move to
    data/ can still write there until it restarts, so a leftover root data.json
    that is newer than data/data.json is the latest log: bring it in (the one it
    replaces becomes the backup). An older leftover is kept aside, never deleted."""
    os.makedirs(DATADIR, exist_ok=True)
    old = os.path.join(APPDIR, "data.json")
    if not os.path.exists(old):
        return
    if not os.path.exists(DATA) or os.path.getmtime(old) >= os.path.getmtime(DATA):
        if os.path.exists(DATA):
            _patiently(lambda: shutil.copy2(DATA, BACKUP))
        _patiently(lambda: os.replace(old, DATA))
        print("[monthly-plan] moved data.json into data/")
    else:
        aside = os.path.join(DATADIR, "data.old-root-%s.json" % time.strftime("%Y%m%d-%H%M%S"))
        _patiently(lambda: os.replace(old, aside))
        print("[monthly-plan] older root data.json kept as", aside)
    old_backup = os.path.join(APPDIR, "data.backup.json")
    if os.path.exists(old_backup):
        _patiently(lambda: os.replace(old_backup, os.path.join(DATADIR, "data.backup.old-root.json")))


def keep_icon_sharp():
    """Give the app window its icon at full size, for the taskbar and Alt+Tab.

    Chrome makes an --app window's icon from the 16-pixel tab icon and stretches it, whatever sizes the
    page offers, so it looks blurry. Windows takes any icon it is handed: this hands it icon.ico at the
    exact size the screen wants, and again whenever Chrome puts its own back. Only a window titled just
    "kERNAL" is touched (an ordinary browser tab's window ends in the browser's name).

    A taskbar pin has the same trouble: Windows makes it from the program behind the window, so it would be
    plain Chrome, logo and all. The window is told its own name, icon and start command, and a pin uses those.
    """
    if os.name != "nt":
        return
    import ctypes
    from ctypes import wintypes as w
    u = ctypes.WinDLL("user32")
    try:
        u.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))     # so Windows tells us each screen's real scale
    except AttributeError:
        pass
    u.LoadImageW.restype = ctypes.c_void_p
    u.LoadImageW.argtypes = [w.HINSTANCE, w.LPCWSTR, w.UINT, ctypes.c_int, ctypes.c_int, w.UINT]
    u.SendMessageTimeoutW.argtypes = [w.HWND, w.UINT, w.WPARAM, w.LPARAM, w.UINT, w.UINT, ctypes.POINTER(ctypes.c_size_t)]
    icons = {}

    class Guid(ctypes.Structure):
        _fields_ = [("a", w.DWORD), ("b", w.WORD), ("c", w.WORD), ("d", ctypes.c_ubyte * 8)]

    class Key(ctypes.Structure):
        _fields_ = [("set", Guid), ("id", w.DWORD)]

    class Value(ctypes.Structure):          # a PROPVARIANT holding text
        _fields_ = [("type", w.WORD), ("pad", w.WORD * 3), ("text", ctypes.c_void_p), ("rest", ctypes.c_void_p)]

    def guid(s):
        return Guid.from_buffer_copy(uuid.UUID(s).bytes_le)

    ole, shell = ctypes.WinDLL("ole32"), ctypes.WinDLL("shell32")
    ole.CoInitialize(None)
    ole.PropVariantClear.argtypes = [ctypes.c_void_p]
    shell.SHGetPropertyStoreForWindow.argtypes = [w.HWND, ctypes.c_void_p, ctypes.c_void_p]
    app, store_id = guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")
    launcher = os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "pyw.exe")
    launcher = '"%s" -3' % launcher if os.path.exists(launcher) else '"%s"' % sys.executable
    pin = [(2, '%s "%s" --open' % (launcher, os.path.join(APPDIR, "server.py"))),       # start command
           (3, os.path.join(APPDIR, "icon", "icon.ico") + ",0"), (4, "kERNAL"),         # icon, name
           (5, "kERNAL.App")]           # its own place on the taskbar; last, because Windows acts on this one

    def name_window(h):
        store = ctypes.c_void_p()
        if shell.SHGetPropertyStoreForWindow(h, ctypes.byref(store_id), ctypes.byref(store)) or not store:
            return
        table = ctypes.cast(ctypes.cast(store, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))

        def call(n, *args):
            kinds = [ctypes.c_void_p] * (len(args) + 1)
            return ctypes.WINFUNCTYPE(ctypes.c_long, *kinds)(table[n])(store, *args)

        try:
            for number, text in pin:
                key, now = Key(app, number), Value()
                call(5, ctypes.byref(key), ctypes.byref(now))               # GetValue
                same = now.type == 31 and ctypes.wstring_at(now.text) == text
                ole.PropVariantClear(ctypes.byref(now))
                if not same:
                    buf = ctypes.create_unicode_buffer(text)
                    call(6, ctypes.byref(key), ctypes.byref(Value(31, text=ctypes.addressof(buf))))     # SetValue
            call(7)                     # Commit
        finally:
            call(2)                     # Release

    def icon(px):
        if not icons.get(px):           # 0 when the file was busy: tried again next time
            icons[px] = u.LoadImageW(None, os.path.join(APPDIR, "icon", "icon.ico"), 1, px, px, 0x10)
        return icons[px]

    def ask(h, msg, a, b):
        out = ctypes.c_size_t()
        return out.value if u.SendMessageTimeoutW(h, msg, a, b, 2, 500, ctypes.byref(out)) else None

    @ctypes.WINFUNCTYPE(w.BOOL, w.HWND, w.LPARAM)
    def each(h, _):
        name = ctypes.create_unicode_buffer(32)
        u.GetClassNameW(h, name, 32)
        if name.value == "Chrome_WidgetWin_1" and u.IsWindowVisible(h):
            title = ctypes.create_unicode_buffer(32)
            u.GetWindowTextW(h, title, 32)
            if title.value == "kERNAL":
                dpi = u.GetDpiForWindow(h) or 96
                for which, base in ((1, 32), (0, 16)):          # the big icon, then the small one
                    mine = icon(round(base * dpi / 96))
                    if mine and ask(h, 0x7F, which, 0) != mine:
                        ask(h, 0x80, which, mine)
                name_window(h)
        return True

    while True:
        try:
            u.EnumWindows(each, 0)
        except Exception as err:        # a plain icon is never worth stopping for
            print("[monthly-plan] could not set the window icon:", err)
            return
        time.sleep(2)


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = False  # so a second launch detects the first, not steals it


def main():
    if "--open" in sys.argv:            # clicked on the taskbar pin: the launcher does the rest, with no window of its own
        subprocess.Popen(["cmd", "/c", os.path.join(APPDIR, "Monthly Plan.bat")], cwd=APPDIR, creationflags=0x08000000)
        return 0
    try:
        srv = Server((HOST, PORT), Handler)
    except OSError:
        print("[monthly-plan] already running on port %d" % PORT)
        return 0
    try:
        adopt_legacy()
    except Exception as err:            # never let housekeeping stop the app from opening
        print("[monthly-plan] could not tidy the old data location:", err)
    print("[monthly-plan] serving %s at http://%s:%d" % (APPDIR, HOST, PORT))

    def reaper():
        """Close up once the app window is gone, so nothing is left running."""
        while True:
            time.sleep(10)
            idle = time.time() - _last_seen[0]
            if idle > (GRACE if _ever_seen[0] else FIRST_WAIT):
                print("[monthly-plan] idle for %ds - shutting down" % int(idle))
                srv.shutdown()
                return

    threading.Thread(target=reaper, daemon=True).start()
    threading.Thread(target=keep_icon_sharp, daemon=True).start()

    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
