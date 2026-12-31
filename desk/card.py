"""
kERNAL on the desktop: one question at a time, on the wallpaper, behind every window.

  pyw desk/card.py            show the card (only one runs at a time)
  py  desk/card.py --connect  once: put the bridge up with a new key of the card's own, and keep that key here
  py  desk/card.py --startup  start with Windows from now on (--startup off: stop that)

It asks what the day's log is still missing, each question from its own time on, until midnight. "Yes" ticks the
task, water is added to the day, "No" leaves the task undone (which costs its points, as always) and only means
the card won't ask again today. What a question says and when it comes is in questions.local.json beside this file
(questions.example.json is the template); a saved change shows within half a minute. A task with no question there
gets a plain one. The key opens one address on the bridge, which can only read and answer today's questions.

Standard library only. The key and the card's own memory live outside this folder: ~/kERNAL private/desk
"""

import ctypes
import json
import os
import queue
import secrets
import subprocess
import sys
import threading
import time
import tkinter as tk
import urllib.error
import urllib.request
from ctypes import wintypes as w
from tkinter import font as tkfont

HERE = os.path.dirname(os.path.abspath(__file__))
APPDIR = os.path.dirname(HERE)
HOME = os.environ.get("KERNAL_DESK") or os.path.join(os.path.expanduser("~"), "kERNAL private", "desk")
CONNECT, MEMORY = os.path.join(HOME, "connect.json"), os.path.join(HOME, "state.json")
QUESTIONS = [os.path.join(HERE, "questions.local.json"), os.path.join(HERE, "questions.example.json")]
LINK = "kERNAL desk.lnk"

LOOK = {   # the app's own two themes (index.html, :root)
    "light": dict(bg="#FBF7F0", line="#E4D9C7", ink="#4A4137", soft="#7A6E5E", hover="#EFE7D9", good="#5C7A4C", bad="#A9614F", yes="#4A4137", yes_hover="#5D5346", on="#F7F2E8"),
    "dark": dict(bg="#28231D", line="#4A4136", ink="#ECE3D4", soft="#BCAF9C", hover="#383128", good="#A4C793", bad="#E3A08F", yes="#ECE3D4", yes_hover="#FFF7E9", on="#1E1A16"),
}
GROUP_FROM = {"Morning": "09:00", "Afternoon": "14:00", "Evening": "20:30", "Night": "21:00"}   # for a task with no question of its own


def load(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def save(path, value):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path + ".tmp", "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False, indent=1)
    os.replace(path + ".tmp", path)


# ---- which question comes now ----------------------------------------------------------------------------------

def minute_of(text):
    try:
        h, m = str(text).split(":")
        return int(h) * 60 + int(m)
    except ValueError:
        return 0


def plan(day, asks):
    """Every question today can bring, in order: the written ones that still have a task here, then a plain one for each other task."""
    tasks = {t["id"]: t for t in day["tasks"]}
    out, seen = [], set(asks.get("never", []))
    for q in asks.get("questions", []):
        ids = [i for i in q.get("tasks", []) if i in tasks]
        seen.update(q.get("tasks", []))
        if ids or q.get("water") or q.get("gym"):
            out.append({**q, "tasks": ids, "from": minute_of(q.get("from", "09:00"))})
    for i, t in tasks.items():
        if i not in seen and not t.get("bonus"):
            out.append({"id": "task-" + i, "ask": t["label"] + ": done?", "tasks": [i], "from": minute_of(GROUP_FROM.get(t.get("group"), "20:00"))})
    return sorted(out, key=lambda q: q["from"])


def settled(q, day, answered):
    """Answered here, or already in the log from the app, the phone or Claude."""
    if q["id"] in answered:
        return True
    if q.get("water"):
        return day["water_ml"] >= day["water_target_ml"]
    if q.get("gym"):
        return bool(day["gym"])
    done = {t["id"] for t in day["tasks"] if t["done"]}
    return all(i in done for i in q["tasks"])


def waiting(day, asks, answered, minute):
    """(questions to answer now, oldest first; the ones still to come today)"""
    every = plan(day, asks)
    poured = [q for q in every if q.get("water") and q["from"] <= minute]     # several water questions due: only the newest is asked
    left = [q for q in every if q not in poured[:-1] and not settled(q, day, answered)]
    return [q for q in left if q["from"] <= minute], [q for q in left if q["from"] > minute]


def worth(q, day):
    done = {t["id"]: t for t in day["tasks"] if not t["done"]}
    return sum(done[i]["points"] for i in q["tasks"] if i in done)


def litres(ml):
    return ("%.2f" % (ml / 1000)).rstrip("0").rstrip(".")


# ---- the bridge ------------------------------------------------------------------------------------------------

class Refused(Exception):
    pass


def ask_bridge(body=None):
    c = load(CONNECT, {})
    if not c.get("key"):
        raise Refused("Not connected yet")
    req = urllib.request.Request(c["address"].rstrip("/") + "/api/desk", method="POST" if body else "GET",
                                 data=json.dumps(body).encode() if body else None,
                                 headers={"Authorization": "Bearer " + c["key"], "Content-Type": "application/json", "User-Agent": "kERNAL-desk/1"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.load(r)["desk"]
    except urllib.error.HTTPError as err:
        try:
            why = json.load(err).get("error", "")
        except ValueError:
            why = ""
        raise Refused("The card's key was refused" if err.code == 401 else why or "The bridge had a problem") from None


# ---- drawing ---------------------------------------------------------------------------------------------------

def rounded(root, width, height, r, fill, back, line=None, s=1):
    """A smooth rounded box as a picture: Tk's own corners are jagged."""
    rgb = lambda c: tuple(int(c[i:i + 2], 16) for i in (1, 3, 5))
    f, b, l = rgb(fill), rgb(back), rgb(line or fill)
    img = tk.PhotoImage(master=root, width=width, height=height)
    inset = lambda x, y, k: max(0.0, min(1.0, 0.5 - k + r - ((max(r - x - .5, x + .5 - (width - r), 0)) ** 2 + (max(r - y - .5, y + .5 - (height - r), 0)) ** 2) ** .5)) \
        if (x < r or x >= width - r) and (y < r or y >= height - r) else float(min(x, y, width - 1 - x, height - 1 - y) >= k)
    rows = {}
    for y in range(height):
        key = y if y < r + s else (height - 1 - y if height - 1 - y < r + s else -1)
        if key not in rows:
            row = []
            for x in range(width):
                if r + s <= x < width - r - s and x > r + s:
                    row.append(row[-1])
                    continue
                a, i = inset(x, y, 0), inset(x, y, s if line else 0)
                row.append("#%02x%02x%02x" % tuple(round(b[n] * (1 - a) + l[n] * (a - min(a, i)) + f[n] * min(a, i)) for n in range(3)))
            rows[key] = "{" + " ".join(row) + "}"
        img.put(rows[key], to=(0, y))
    return img


class Card:
    W, H = 348, 196

    def __init__(self, bridge=ask_bridge, now=None, look=None):
        self.bridge, self.now, self.forced = bridge, now or (lambda: time.localtime()), look
        try:
            ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
        except (AttributeError, OSError):
            pass
        self.u = ctypes.WinDLL("user32")
        self.u.GetForegroundWindow.restype = w.HWND
        self.before = self.u.GetForegroundWindow()            # whoever has the keyboard: it stays theirs
        self.root = root = tk.Tk()
        root.withdraw()
        root.title("kERNAL desk")
        root.overrideredirect(True)
        self.k = root.winfo_fpixels("1i") / 96
        self.c = tk.Canvas(root, width=self.px(self.W), height=self.px(self.H), highlightthickness=0, bd=0)
        self.c.pack()
        self.day, self.busy, self.problem, self.last, self.pics, self.fonts = None, False, "", None, {}, {}
        self.mem = load(MEMORY, {})
        self.asks, self.asks_at, self.inbox, self.front, self.shown = {}, None, queue.Queue(), False, None
        self.colours()
        self.c.bind("<ButtonPress-1>", self.grab)
        self.c.bind("<B1-Motion>", self.drag)
        self.c.bind("<ButtonRelease-1>", self.drop)
        self.c.bind("<Button-3>", self.menu)
        self.place()
        root.update_idletasks()
        self.pin()
        root.deiconify()
        self.draw()
        root.update()
        self.hand_back()
        self.next_fetch = 0
        root.after(50, self.tick)
        root.after(300, self.keep_low)

    def px(self, n):
        return round(n * self.k)

    def font(self, size, weight="normal", family="Segoe UI"):
        key = (size, weight, family)                          # kept: Tk drops a font the moment nothing holds it
        if key not in self.fonts:
            self.fonts[key] = tkfont.Font(root=self.root, family=family, size=-self.px(size), weight=weight)
        return self.fonts[key]

    # -- its place on the wallpaper
    def pin(self):
        u = self.u
        u.GetAncestor.restype = u.WindowFromPoint.restype = u.GetShellWindow.restype = w.HWND
        u.SetForegroundWindow.argtypes = u.IsWindow.argtypes = [w.HWND]
        u.GetAncestor.argtypes, u.WindowFromPoint.argtypes = [w.HWND, w.UINT], [w.POINT]
        u.SetWindowPos.argtypes = [w.HWND, w.HWND] + [ctypes.c_int] * 4 + [w.UINT]
        u.GetWindowLongPtrW.argtypes, u.GetWindowLongPtrW.restype = [w.HWND, ctypes.c_int], ctypes.c_ssize_t
        u.SetWindowLongPtrW.argtypes = [w.HWND, ctypes.c_int, ctypes.c_ssize_t]
        u.GetClassNameW.argtypes = [w.HWND, w.LPWSTR, ctypes.c_int]
        self.hwnd = u.GetAncestor(self.root.winfo_id(), 2)
        # never takes the keyboard, never on the taskbar or in Alt+Tab
        u.SetWindowLongPtrW(self.hwnd, -20, u.GetWindowLongPtrW(self.hwnd, -20) & ~0x40000 | 0x08000000 | 0x80)
        round_corners = ctypes.c_int(2)
        ctypes.windll.dwmapi.DwmSetWindowAttribute(w.HWND(self.hwnd), 33, ctypes.byref(round_corners), 4)
        self.sink()

    def sink(self, on_top=False):
        self.u.SetWindowPos(self.hwnd, w.HWND(-1 if on_top else 1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0010)
        self.front = on_top

    def hand_back(self):
        """Tk takes the keyboard when the card appears or is clicked: give it back to the window that had it, and stay behind."""
        now = self.u.GetForegroundWindow()
        if now != self.hwnd:
            self.before = now or self.before
        else:
            self.u.SetForegroundWindow(self.before if self.before and self.u.IsWindow(self.before) else self.u.GetShellWindow())
            self.sink(self.front)

    def is_desktop(self, h):
        name = ctypes.create_unicode_buffer(32)
        self.u.GetClassNameW(self.u.GetAncestor(h, 2) or h, name, 32)
        return name.value in ("Progman", "WorkerW")

    def keep_low(self):
        """Behind every window. "Show desktop" lifts the wallpaper over it, so then it comes up for as long as the desktop is in front."""
        try:
            self.hand_back()
            desk = self.is_desktop(self.u.GetForegroundWindow())
            if desk and not self.front:
                x, y = self.root.winfo_rootx() + self.px(self.W) // 2, self.root.winfo_rooty() + self.px(self.H) // 2
                if self.is_desktop(self.u.WindowFromPoint(w.POINT(x, y))):
                    self.sink(on_top=True)
            elif self.front and not desk:
                self.sink()
        finally:
            self.root.after(300, self.keep_low)

    def area(self):
        r = w.RECT()
        ctypes.windll.user32.SystemParametersInfoW(0x30, 0, ctypes.byref(r), 0)
        return r.left, r.top, r.right, r.bottom

    def place(self):
        l, t, r, b = self.area()
        right, top = self.mem.get("at") or (24, 24)           # from the screen's right and top edge, so a new screen size keeps it
        x = max(l, min(r - self.px(right) - self.px(self.W), r - self.px(self.W)))
        y = max(t, min(t + self.px(top), b - self.px(self.H)))
        self.root.geometry("%dx%d+%d+%d" % (self.px(self.W), self.px(self.H), x, y))
        self.area_was = (l, t, r, b)

    def grab(self, e):
        self.held = None if self.c.find_withtag("current") and "tap" in self.c.gettags("current") else (e.x_root - self.root.winfo_x(), e.y_root - self.root.winfo_y())

    def drag(self, e):
        if getattr(self, "held", None):
            self.root.geometry("+%d+%d" % (e.x_root - self.held[0], e.y_root - self.held[1]))

    def drop(self, e):
        self.hand_back()
        if getattr(self, "held", None):
            l, t, r, b = self.area()
            self.mem["at"] = [round((r - self.root.winfo_x() - self.px(self.W)) / self.k), round((self.root.winfo_y() - t) / self.k)]
            save(MEMORY, self.mem)
            self.place()
        self.held = None

    def menu(self, e):
        m = tk.Menu(self.root, tearoff=0)
        m.add_command(label="Open kERNAL", command=lambda: subprocess.Popen(["cmd", "/c", os.path.join(APPDIR, "Monthly Plan.bat")], cwd=APPDIR, creationflags=0x08000000))
        m.add_command(label="Change the questions", command=lambda: os.startfile(next(p for p in QUESTIONS if os.path.exists(p)), "edit"))
        m.add_command(label="Back to the corner", command=lambda: (self.mem.pop("at", None), save(MEMORY, self.mem), self.place()))
        m.add_separator()
        m.add_command(label="Close until the next start", command=self.root.destroy)
        m.tk_popup(e.x_root, e.y_root)

    # -- its looks
    def colours(self):
        pick = self.forced or self.asks.get("theme")
        if pick not in LOOK:                                  # the theme picked in kERNAL, else the one Windows uses
            pick = ((load(os.path.join(APPDIR, "data", "data.json"), {}).get("_prefs") or {}).get("theme")) if not os.environ.get("KERNAL_DESK") else None
        if pick not in LOOK:
            try:
                import winreg
                with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize") as key:
                    pick = "light" if winreg.QueryValueEx(key, "AppsUseLightTheme")[0] else "dark"
            except OSError:
                pick = "light"
        self.t, self.shown = LOOK[pick], None
        self.c.configure(bg=self.t["bg"])

    def box(self, width, fill, line=None):
        key = (width, fill, line, self.t["bg"])
        if key not in self.pics:
            self.pics[key] = rounded(self.root, self.px(width), self.px(40), self.px(10), fill, self.t["bg"], line, max(1, round(self.k)))
        return self.pics[key]

    def button(self, x, y, width, parts, act, strong=False):
        t, tag = self.t, "b%d" % len(self.c.find_all())
        plain = self.box(width, t["yes"]) if strong else self.box(width, t["bg"], t["line"])
        over = self.box(width, t["yes_hover"]) if strong else self.box(width, t["hover"], t["line"])
        pic = self.c.create_image(self.px(x), self.px(y), image=plain, anchor="nw", tags=(tag, "tap"))
        fonts = [self.font(14, "bold"), self.font(13)]
        wide = sum(f.measure(p) for f, p in zip(fonts, parts)) + (self.px(7) if len(parts) > 1 else 0)
        at = self.px(x) + (self.px(width) - wide) // 2
        for f, p, col in zip(fonts, parts, [t["on"] if strong else t["ink"], t["on"] if strong else t["soft"]]):
            self.c.create_text(at, self.px(y + 20), text=p, font=f, fill=col, anchor="w", tags=(tag, "tap"))
            at += f.measure(p) + self.px(7)
        if self.busy:
            return
        self.c.tag_bind(tag, "<Enter>", lambda e: (self.c.itemconfigure(pic, image=over), self.c.configure(cursor="hand2")))
        self.c.tag_bind(tag, "<Leave>", lambda e: (self.c.itemconfigure(pic, image=plain), self.c.configure(cursor="")))
        self.c.tag_bind(tag, "<ButtonRelease-1>", lambda e: act())

    def text(self, x, y, s, size, col="ink", weight="normal", anchor="nw", **more):
        return self.c.create_text(self.px(x), self.px(y), text=s, font=self.font(size, weight), fill=self.t[col], anchor=anchor, **more)

    def minute(self):
        n = self.now()
        return n.tm_hour * 60 + n.tm_min

    def fresh(self):
        """The day in hand is today's."""
        return self.day and self.day["date"] == time.strftime("%Y-%m-%d", self.now())

    def answered(self):
        return self.mem.get("answers", {}) if self.day and self.mem.get("date") == self.day["date"] else {}

    def draw(self):
        now, later = waiting(self.day, self.asks, self.answered(), self.minute()) if self.fresh() else ([], [])
        q = now[0] if now else None
        what = json.dumps([q, bool(self.fresh()), len(now), later[:1], self.day, self.problem, self.busy, self.last], sort_keys=True, default=str)
        if what == self.shown:
            return
        self.shown = what
        self.c.delete("all")
        self.c.configure(cursor="")
        self.text(20, 16, "kERNAL", 13, "soft", "bold")
        if q:
            self.text(self.W - 20, 16, "%d to answer" % len(now), 13, "soft", anchor="ne")
            self.text(20, 46, q["ask"], 18, "ink", "bold", width=self.px(self.W - 40))
            if q.get("water"):
                picks = q["water"][:4]
                each = (self.W - 40 - 8 * (len(picks) - 1)) // len(picks)
                for n, ml in enumerate(picks):
                    name = "None" if not ml else "%d ml" % ml if ml < 1000 else litres(ml) + " L"
                    self.button(20 + n * (each + 8), 106, each, [name], lambda ml=ml: self.answer(q, water=ml))
            else:
                p, half = worth(q, self.day), (self.W - 48) // 2
                self.button(20, 106, half, ["Yes"] + (["+%d" % p] if p else []), lambda: self.answer(q, yes=True), strong=True)
                self.button(28 + half, 106, half, ["No"] + (["−%d" % p] if p else []), lambda: self.answer(q, yes=False))
        elif self.fresh():
            if later:
                self.text(20, 46, "Nothing to answer", 18, "ink", "bold")
                self.text(20, 76, "Next question at %02d:%02d" % divmod(later[0]["from"], 60), 14, "soft")
            else:
                score = self.day["score"]
                self.text(20, 46, "That’s all for today", 18, "ink", "bold")
                big = self.text(20, 74, ("%g" % score).replace("-", "−"), 40, "good" if score > 0 else "bad", "bold")
                self.c.create_text(self.c.bbox(big)[2] + self.px(8), self.px(100), text="of %d points" % self.day["max"], font=self.font(14), fill=self.t["soft"], anchor="nw")
        elif not self.problem:
            self.text(20, 46, "Getting today…", 18, "soft")
        y = self.H - 32
        if self.problem:
            self.text(20, y, self.problem, 13, "bad", width=self.px(self.W - 40))
        elif self.busy:
            self.text(20, y, "Saving…", 13, "soft")
        elif self.last and self.fresh() and self.last["date"] == self.day["date"]:
            self.text(20, y, self.last["say"], 13, self.last["tone"])
            u = self.text(self.W - 20, y, "Undo", 13, "ink", "bold", anchor="ne", tags=("tap",))
            self.c.tag_bind(u, "<Enter>", lambda e: self.c.configure(cursor="hand2"))
            self.c.tag_bind(u, "<Leave>", lambda e: self.c.configure(cursor=""))
            self.c.tag_bind(u, "<ButtonRelease-1>", lambda e: self.undo())
        elif q and q.get("water"):
            self.text(20, y, "%s of %s L so far" % (litres(self.day["water_ml"]), litres(self.day["water_target_ml"])), 13, "soft")

    # -- answers
    def answer(self, q, yes=None, water=None):
        if self.busy or not self.fresh():
            return
        date, p, send = self.day["date"], worth(q, self.day), None
        if water:
            send = {"date": date, "water_add_ml": water}
        elif yes and q.get("gym"):
            send = {"date": date, "gym": True}
        elif yes:
            send = {"date": date, "done": [t["id"] for t in self.day["tasks"] if t["id"] in q["tasks"] and not t["done"]]}

        def saved(day):
            if day:
                self.day = day
            if self.mem.get("date") != date:
                self.mem.update(date=date, answers={})
            self.mem["answers"][q["id"]] = water if water is not None else "yes" if yes else "no"
            save(MEMORY, self.mem)
            if water is not None:
                say = "Water: %s of %s L" % (litres(self.day["water_ml"]), litres(self.day["water_target_ml"]))
            else:
                say = ("Saved" if yes else "Missed") + (", %s%d points" % ("+" if yes else "−", p) if p else "")
            self.last = {"date": date, "q": q["id"], "say": say, "tone": "soft" if water is not None or not p else "good" if yes else "bad", "sent": send}
        self.send(send, saved)

    def undo(self):
        last = self.last
        if self.busy or not last or not self.fresh():
            return
        sent, back = last["sent"], {"date": last["date"]}
        if sent and "done" in sent:
            back["undone"] = sent["done"]
        elif sent and "gym" in sent:
            back["gym"] = False
        elif sent:
            back["water_add_ml"] = -sent["water_add_ml"]

        def saved(day):
            if day:
                self.day = day
            self.mem.get("answers", {}).pop(last["q"], None)
            save(MEMORY, self.mem)
            self.last = None
        self.send(back if sent else None, saved)

    def send(self, body, saved):
        if not body:
            saved(None)
            return self.draw()
        self.busy, self.problem = True, ""
        self.draw()
        self.work(body, saved)

    def work(self, body, saved):
        def go():
            try:
                self.inbox.put((body, self.bridge(body), None, saved))
            except Refused as err:
                self.inbox.put((body, None, str(err), saved))
            except Exception:
                self.inbox.put((body, None, "No internet. Your answer isn’t saved yet." if body else "No internet. Trying again soon.", saved))
        threading.Thread(target=go, daemon=True).start()

    def tick(self):
        try:
            for path in QUESTIONS:                            # a saved change to the questions
                if os.path.exists(path):
                    if (path, os.path.getmtime(path)) != self.asks_at:
                        new = load(path, None)
                        if new is None:
                            self.problem = "The questions file has a mistake in it"
                        else:
                            self.asks, self.asks_at, self.problem = new, (path, os.path.getmtime(path)), ""
                            self.colours()
                    break
            while not self.inbox.empty():
                body, day, problem, saved = self.inbox.get()
                if body:
                    self.busy = False
                if day and not body and self.busy:
                    continue                                  # an answer is on its way: its own reply is newer
                self.problem = problem or ""
                if saved and day:
                    saved(day)
                elif day:
                    self.day = day
                if problem and body:
                    self.next_fetch = time.time() + 20
            if self.area() != self.area_was:
                self.place()
            if self.day and not self.fresh():                 # past midnight: the new day, soon
                self.next_fetch = min(self.next_fetch, time.time() + 30)
            if time.time() >= self.next_fetch and not self.busy:
                self.next_fetch = time.time() + (180 if self.fresh() else 30)
                self.work(None, None)
            self.draw()
        finally:
            self.root.after(250, self.tick)


# ---- setting it up ---------------------------------------------------------------------------------------------

def connect():
    """A new key for this card alone, handed straight to Cloudflare and to the private folder. It is never shown."""
    npx = "npx.cmd" if os.name == "nt" else "npx"
    folder = os.path.join(APPDIR, "instinct-bridge")
    out = subprocess.run([npx, "wrangler", "deploy"], cwd=folder, capture_output=True, text=True, encoding="utf-8", errors="replace")
    address = next((s for s in (out.stdout or "").split() if s.startswith("https://") and s.rstrip("/").endswith(".workers.dev")), None)
    if out.returncode or not address:
        return print("The bridge did not go up, so nothing was connected.") or 1
    key = secrets.token_urlsafe(32)
    put = subprocess.run([npx, "wrangler", "secret", "put", "DESK_KEY"], cwd=folder, input=key, capture_output=True, text=True, encoding="utf-8", errors="replace")
    if put.returncode:
        return print("The bridge is up, but it did not take the card's key.") or 1
    save(CONNECT, {"address": address, "key": key})
    print("Connected.")
    return 0


def startup(on=True):
    link = os.path.join(os.environ["APPDATA"], "Microsoft", "Windows", "Start Menu", "Programs", "Startup", LINK)
    if not on:
        if os.path.exists(link):
            os.remove(link)
        return print("The card no longer starts with Windows.") or 0
    quote = lambda s: "'" + s.replace("'", "''") + "'"
    pyw = os.path.join(os.environ["SystemRoot"], "pyw.exe")
    target, args = (pyw, "-3 ") if os.path.exists(pyw) else (os.path.join(os.path.dirname(sys.executable), "pythonw.exe"), "")
    subprocess.run(["powershell", "-NoProfile", "-Command", "$s=(New-Object -ComObject WScript.Shell).CreateShortcut(%s);$s.TargetPath=%s;$s.Arguments=%s;$s.WorkingDirectory=%s;$s.IconLocation=%s;$s.Save()" % (
        quote(link), quote(target), quote('%s"%s"' % (args, os.path.abspath(__file__))), quote(APPDIR), quote(os.path.join(APPDIR, "icon", "icon.ico")))], check=True)
    print("The card starts with Windows from now on.")
    return 0


def main():
    if "--connect" in sys.argv:
        return connect()
    if "--startup" in sys.argv:
        return startup("off" not in sys.argv)
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    main.lock = k32.CreateMutexW(None, False, "kERNAL-desk")
    if ctypes.get_last_error() == 183:                        # already on the desktop
        return 0
    Card().root.mainloop()
    return 0


if __name__ == "__main__":
    sys.exit(main())
