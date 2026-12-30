# Types at random moments around opening, splitting and switching terminals in the app, and compares what each pane
# got with where the keys should have gone. Every pane runs rec.sh, which keeps its lines in rec/<pane>.log.
# run.sh starts what it needs and runs it: loop.py <app> <iterations> [seed] [scenario ...]
import json, os, random, re, subprocess, sys, time

L = os.environ["KEY_LOOP"]
HERE = os.path.dirname(os.path.abspath(__file__))
REC = f"{L}/rec"
SOCKET = f"{L}/tmux/tmux-{os.getuid()}/default"
KEEP = {"keep"}


# The tmux server starts with this and nothing else: what runs in it, also omp that a test starts there, sees the
# test's home and not the user's.
WORLD = {"HOME": f"{L}/home", "TMUX_TMPDIR": f"{L}/tmux", "PATH": os.environ["PATH"], "TERM": "xterm-256color", "LANG": "C.UTF-8"}


def tmux(*args):
    return subprocess.run(["tmux", "-S", SOCKET, *args], capture_output=True, text=True, env=WORLD).stdout


class Drive:
    def __init__(self):
        env = dict(os.environ, XDG_RUNTIME_DIR=f"{L}/desk", WAYLAND_DISPLAY="wayland-1")
        self.p = subprocess.Popen([os.environ["KEY_LOOP_DRIVE"], "serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env=env)

    def __call__(self, *words):
        self.p.stdin.write("\t".join(str(w) for w in words) + "\n")
        self.p.stdin.flush()
        assert self.p.stdout.readline().strip() == "ok"


def windows():
    out = {}
    for line in tmux("list-windows", "-a", "-F", "#{session_name} #{window_name} #{window_id} #{pane_id}").splitlines():
        session, name, window, pane = line.split()
        out[window] = (session, name, pane)
    return out


def panes():
    return {line.split()[0]: line.split()[1] for line in tmux("list-panes", "-a", "-F", "#{pane_id} #{window_id}").splitlines()}


def window_of(name):
    return next(w for w, (s, n, _) in windows().items() if n == name)


def active(window):
    return tmux("display", "-p", "-t", window, "#{pane_id}").strip()


def found(token):
    hits = []
    for file in os.listdir(REC):
        text = open(f"{REC}/{file}", errors="replace").read()
        whole = re.search(rf"(?m)^{token}$", text)
        # Cut at either end, or with something before or after it.
        part = re.search(rf"(?m)^{token[0]}?{token[1:-1]}{token[-1]}?$", text) or re.search(rf"(?m)^.*\b{token}.*$|^.+{token}$", text)
        if whole or part:
            hits.append(("%" + file[:-4], "whole" if whole else f"part:{part.group(0)!r}"))
    return hits


REC_CMD = f"exec env KEY_LOOP_REC={REC} {HERE}/rec.sh"


def setup():
    os.makedirs(REC, exist_ok=True)
    # tmux makes the socket, not the folder it is in.
    os.makedirs(os.path.dirname(SOCKET), mode=0o700, exist_ok=True)
    # A session that holds the server up while the others are made anew.
    tmux("new-session", "-d", "-s", "keep", REC_CMD)
    for session in tmux("list-sessions", "-F", "#{session_name}").split():
        if session not in KEEP:
            tmux("kill-session", "-t", f"={session}")
    for file in os.listdir(REC):
        os.remove(f"{REC}/{file}")
    tmux("set", "-g", "default-command", REC_CMD)
    tmux("new-session", "-d", "-s", "ta", "-n", "aa", "-x", "140", "-y", "45")
    tmux("new-session", "-d", "-s", "tb", "-n", "bb", "-x", "140", "-y", "45")
    tmux("new-session", "-d", "-s", "tz", "-n", "zz", "-x", "140", "-y", "45")
    tmux("split-window", "-h", "-t", "=tz:zz")
    tmux("new-window", "-d", "-t", "=tz:", "-n", "zy")
    tmux("select-window", "-t", "=tz:zz")


APP = []


def start(app):
    """The app anew, with nothing known yet of the prefix table. Only the one this loop started is ended."""
    for running in APP:
        running.terminate()
        running.wait()
    APP.clear()
    env = dict(os.environ, XDG_RUNTIME_DIR=f"{L}/desk", WAYLAND_DISPLAY="wayland-1", XDG_CONFIG_HOME=f"{L}/config", XDG_DATA_HOME=f"{L}/data",
        XDG_CACHE_HOME=f"{L}/cache", LIBGL_ALWAYS_SOFTWARE="1", GDK_BACKEND="wayland", GSETTINGS_BACKEND="memory", GTK_A11Y="none",
        NO_AT_BRIDGE="1", DBUS_SESSION_BUS_ADDRESS=f"unix:path={L}/desk/bus")
    # Mesa draws without a screen where another vendor's GL would not.
    mesa = "/usr/share/glvnd/egl_vendor.d/50_mesa.json"
    if os.path.exists(mesa):
        env["__EGL_VENDOR_LIBRARY_FILENAMES"] = mesa
    APP.append(subprocess.Popen([app], stdout=open(f"{L}/app.log", "w"), stderr=subprocess.STDOUT, env=env))
    time.sleep(6)


def zz_panes():
    """The panes of zz from left to right, and the one tmux has active."""
    zz = window_of("zz")
    order = [line.split()[1] for line in sorted(tmux("list-panes", "-t", zz, "-F", "#{pane_left} #{pane_id}").splitlines(), key=lambda line: int(line.split()[0]))]
    return order, active(zz)


def panes_of(window):
    return tmux("list-panes", "-t", window, "-F", "#{pane_id}").split()


def streamed(scenario, drive, d, token):
    """The cases of one stream (CONTRACT 3b), each typed through at delay `d`: its verdict, what was expected, what came."""
    if scenario == "refused-split":
        # A pane two rows high: tmux has no room to split it. What was typed ahead for the new pane goes nowhere, not into
        # this one, where a command meant for a new shell would run in the old program. The app counts the refusal as
        # seen 300 ms after it shows it: what is typed well after that goes to the pane the user is in.
        tmux("new-session", "-d", "-s", "uu", "-n", "tiny", "-x", "140", "-y", "45")
        tmux("split-window", "-v", "-l", "2", "-t", "=uu:tiny")
        time.sleep(1.5)
        before = panes_of("=uu:tiny")
        drive("key", "alt+6", "sleep", 900, "key", "ctrl+b", "type", '"', "sleep", d, "type", token, "key", "Return")
        time.sleep(1.6)
        hits = found(token)
        typed_after = d >= 400 and all(pane == before[-1] for pane, _ in hits)
        return ("ok" if panes_of("=uu:tiny") == before and (not hits or typed_after) else "wrong"), "nowhere", hits
    if scenario == "two-splits":
        # Two splits typed through: what follows them goes to the pane the second made, behind the first.
        drive("key", "alt+4", "sleep", 900)
        order, _ = zz_panes()
        drive("key", "ctrl+b", "type", "%", "key", "ctrl+b", "type", "%", "sleep", d, "type", token, "key", "Return")
        time.sleep(1.6)
        new = sorted((pane for pane in zz_panes()[0] if pane not in order), key=lambda pane: int(pane[1:]))
        expected = new[-1] if len(new) == 2 else "none"
        hits = found(token)
        for pane in new:
            tmux("kill-pane", "-t", pane)
        return ("ok" if hits == [(expected, "whole")] else "lost" if not hits else "wrong"), expected, hits
    if scenario == "pane-closes":
        # The pane with the keys ends (its program reads the end of input): what was typed for it goes with it, and what
        # comes after goes to the pane tmux made active, never anywhere else.
        drive("key", "alt+4", "sleep", 900)
        order, first = zz_panes()
        other = next(pane for pane in order if pane != first)
        drive("key", "ctrl+d", "sleep", d, "type", token, "key", "Return")
        time.sleep(1.6)
        hits = found(token)
        tmux("split-window", "-h", "-t", "=tz:zz")
        return ("ok" if all(pane == other for pane, _ in hits) else "wrong"), other, hits
    if scenario == "paste-window":
        # A paste whose clipboard answers late, then the next window, then typing: the paste reaches the pane it was
        # pasted in, what was typed the window gone to, and nothing waits for ever.
        marker = token.replace("q", "p")
        drive("key", "alt+4", "sleep", 900)
        _, first = zz_panes()
        with open(f"{L}/clip", "w") as clip:
            clip.write(f"{marker}\n")
        drive("slowclip", 500, f"{L}/clip", "key", "ctrl+shift+v", "sleep", d, "key", "ctrl+b", "type", "n", "type", token, "key", "Return")
        time.sleep(2.2)
        expected = (first, active(window_of("zy")))
        hits = (found(marker), found(token))
        tmux("select-window", "-t", "=tz:zz")
        whole = hits == ([(expected[0], "whole")], [(expected[1], "whole")])
        return ("ok" if whole else "lost" if not hits[0] or not hits[1] else "wrong"), expected, hits
    # The window with the keys ends: what was typed after goes nowhere, not into the window tmux shows next.
    tmux("new-session", "-d", "-s", "uu", "-n", "ua", "-x", "140", "-y", "45")
    tmux("new-window", "-d", "-t", "=uu:", "-n", "ub")
    time.sleep(1.5)
    drive("key", "alt+6", "sleep", 900, "key", "ctrl+d", "sleep", d, "type", token, "key", "Return")
    time.sleep(1.6)
    hits = found(token)
    return ("ok" if not hits else "wrong"), "nowhere", hits


def main():
    app = sys.argv[1]
    iterations = int(sys.argv[2])
    random.seed(int(sys.argv[3]) if len(sys.argv) > 3 else 1)
    only = sys.argv[4:]
    setup()
    # The answer to the prefix table comes 1.5 s late, so that a terminal that just opened is typed into before it.
    os.makedirs(f"{L}/config/omoi-desktop", exist_ok=True)
    with open(f"{L}/config/omoi-desktop/settings.json", "w") as settings:
        json.dump({"mode": "dark", "computers": [{"id": "this", "command": ["python3", f"{HERE}/late_keys.py", "1.5", f"{L}/stdio.sh"]}]}, settings)
    start(app)
    drive = Drive()
    # The sidebar: the session that holds the server up, then the terminals by tmux session and window: aa, bb, zz,
    # zy, and the windows of session uu that a try makes for itself.
    alt = {"aa": 2, "bb": 3, "zz": 4, "zy": 5}
    drive("key", "alt+2", "sleep", 800)
    delays = [0, 5, 15, 30, 60, 100, 160, 250, 400, 700]
    results = []
    for n in range(iterations):
        scenario = random.choice(only or ["alt", "alt", "click", "next-pane", "split-pane", "new-terminal", "split-part", "new-window", "next-window", "held-click", "held-click", "early-click",
            "refused-split", "two-splits", "pane-closes", "paste-window", "window-ends"])
        d = random.choice(delays)
        token = f"q{n}z"
        before_windows = set(windows())
        before_panes = set(panes())
        cleanup = []
        if scenario == "held-click":
            # A split runs; what was typed before the click goes to the new pane, what was typed after it to the pane clicked.
            drive("key", "alt+4", "sleep", 900)
            order, _ = zz_panes()
            drive("key", "ctrl+b", "type", "%", "sleep", d, "type", token, "key", "Return", "click", 400, 500, "type", token.replace("q", "r"), "key", "Return")
            time.sleep(1.6)
            new = [pane for pane in zz_panes()[0] if pane not in order]
            expected = (new[0] if new else "none", order[0])
            hits = (found(token), found(token.replace("q", "r")))
            verdict = "ok" if hits == ([(expected[0], "whole")], [(expected[1], "whole")]) else ("lost" if not hits[0] or not hits[1] else "wrong")
            results.append({"n": n, "scenario": scenario, "delay": d, "expected": expected, "hits": hits, "verdict": verdict})
            print(json.dumps(results[-1]), flush=True)
            for pane in new:
                tmux("kill-pane", "-t", pane)
            time.sleep(1.5)
            continue
        if scenario == "early-click":
            # The app anew: keys typed before the prefix table is there keep their pane, also when another is clicked.
            start(app)
            drive.p.stdin.close()
            drive = Drive()
            order, first = zz_panes()
            other = next(pane for pane in order if pane != first)
            x = 600 if order.index(other) == 0 else 1200
            drive("key", "alt+4", "sleep", d, "type", token, "key", "Return", "click", x, 500, "type", token.replace("q", "r"), "key", "Return")
            time.sleep(3.5)
            expected = (first, other)
            hits = (found(token), found(token.replace("q", "r")))
            verdict = "ok" if hits == ([(expected[0], "whole")], [(expected[1], "whole")]) else ("lost" if not hits[0] or not hits[1] else "wrong")
            results.append({"n": n, "scenario": scenario, "delay": d, "expected": expected, "hits": hits, "verdict": verdict})
            print(json.dumps(results[-1]), flush=True)
            drive("key", "alt+2", "sleep", 500)
            continue
        if scenario in ("refused-split", "two-splits", "pane-closes", "paste-window", "window-ends"):
            verdict, expected, hits = streamed(scenario, drive, d, token)
            results.append({"n": n, "scenario": scenario, "delay": d, "expected": expected, "hits": hits, "verdict": verdict})
            print(json.dumps(results[-1]), flush=True)
            tmux("kill-session", "-t", "=uu")
            drive("key", "alt+2", "sleep", 500)
            time.sleep(1.5)
            continue
        if scenario == "alt":
            name = random.choice(list(alt))
            drive("key", f"alt+{alt[name]}", "sleep", d, "type", token, "key", "Return")
            expect = lambda name=name: active(window_of(name))
        elif scenario in ("click", "next-pane", "split-pane", "next-window"):
            drive("key", "alt+4", "sleep", 900)
            zz = window_of("zz")
            if scenario == "click":
                left, right = sorted(tmux("list-panes", "-t", zz, "-F", "#{pane_left} #{pane_id}").splitlines(), key=lambda line: int(line.split()[0]))
                side = random.choice([0, 1])
                x = 600 if side == 0 else 1200
                drive("click", x, 400, "sleep", d, "type", token, "key", "Return")
                expect = lambda pane=(left, right)[side].split()[1]: pane
            elif scenario == "next-pane":
                drive("key", "ctrl+b", "type", "o", "sleep", d, "type", token, "key", "Return")
                expect = lambda zz=zz: active(zz)
            elif scenario == "split-pane":
                drive("key", "ctrl+b", "type", "%", "sleep", d, "type", token, "key", "Return")
                expect = lambda zz=zz: active(zz)
                cleanup.append(lambda: [tmux("kill-pane", "-t", pane) for pane in set(panes()) - before_panes])
            else:
                drive("key", "ctrl+b", "type", "n", "sleep", d, "type", token, "key", "Return")
                expect = lambda: active(window_of("zy"))
                cleanup.append(lambda: tmux("select-window", "-t", "=tz:zz"))
        elif scenario == "new-terminal":
            drive("key", "ctrl+shift+t", "sleep", d, "type", token, "key", "Return")
            expect = lambda: next((p for w, (s, nm, p) in windows().items() if w not in before_windows), "none")
            cleanup.append(lambda: [tmux("kill-window", "-t", w) for w in set(windows()) - before_windows])
            cleanup.append(lambda: drive("sleep", 600, "key", "alt+2", "sleep", 500))
        elif scenario == "split-part":
            drive("key", "ctrl+shift+d", "sleep", d, "type", token, "key", "Return")
            expect = lambda: next((p for w, (s, nm, p) in windows().items() if w not in before_windows), "none")
            cleanup.append(lambda: drive("sleep", 1500, "key", "ctrl+shift+w", "sleep", 300))
            cleanup.append(lambda: [tmux("kill-window", "-t", w) for w in set(windows()) - before_windows])
            cleanup.append(lambda: drive("sleep", 600, "key", "alt+2", "sleep", 500))
        else:
            drive("key", "alt+3", "sleep", 900, "key", "ctrl+b", "type", "c", "sleep", d, "type", token, "key", "Return")
            expect = lambda: next((p for w, (s, nm, p) in windows().items() if w not in before_windows), "none")
            cleanup.append(lambda: [tmux("kill-window", "-t", w) for w in set(windows()) - before_windows])
            cleanup.append(lambda: drive("sleep", 600, "key", "alt+2", "sleep", 500))
        # A new terminal answers its start 3 s late (late_keys.py): what was typed meanwhile goes out after it.
        time.sleep(4.6 if scenario in ("new-terminal", "split-part") else 1.6)
        expected = expect()
        hits = found(token)
        verdict = "ok" if hits == [(expected, "whole")] else ("lost" if not hits else "wrong")
        results.append({"n": n, "scenario": scenario, "delay": d, "expected": expected, "hits": hits, "verdict": verdict})
        print(json.dumps(results[-1]), flush=True)
        for step in cleanup:
            step()
        # The next try starts once the app has heard what the cleanup closed.
        time.sleep(1.5)
    tmux("set", "-gu", "default-command")
    summary = {}
    for r in results:
        summary.setdefault(r["scenario"], {}).setdefault(r["verdict"], 0)
        summary[r["scenario"]][r["verdict"]] += 1
    print("SUMMARY", json.dumps(summary))
    drive.p.stdin.close()
    for running in APP:
        running.terminate()
    sys.exit(0 if all(r["verdict"] == "ok" for r in results) else 1)


main()
