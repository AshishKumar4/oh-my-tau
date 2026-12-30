# Sits between the app and `omp remote stdio` and answers late: `bindings`, so that what is typed in a terminal that
# just opened comes before the prefix table, and `command`, so that a split still runs while the user goes on.
# late_keys.py <seconds> <command...>
import json, subprocess, sys, threading

delay = float(sys.argv[1])
child = subprocess.Popen(sys.argv[2:], stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
asked = {}
out = sys.stdout.buffer
lock = threading.Lock()


def write(line):
    with lock:
        out.write(line)
        out.flush()


def from_app():
    for line in sys.stdin.buffer:
        try:
            frame = json.loads(line)
            if frame.get("op") == "terminal" and frame.get("do") in ("bindings", "command", "start"):
                asked[frame.get("id")] = {"bindings": delay, "command": delay / 2, "start": delay * 2}[frame.get("do")]
        except ValueError:
            pass
        child.stdin.write(line)
        child.stdin.flush()
    child.stdin.close()


threading.Thread(target=from_app, daemon=True).start()
for line in child.stdout:
    try:
        frame = json.loads(line)
    except ValueError:
        frame = {}
    if frame.get("id") in asked:
        threading.Timer(asked.pop(frame.get("id")), write, [line]).start()
    else:
        write(line)
child.wait()
