#!/usr/bin/env python3
"""Records the README media (docs/media/) from the real app. See README.md next to this file.

    python3 scripts/media/record.py [demo review comments consent sources] [--work DIR] [--out DIR]

Every scene gets a fresh profile (its own HOME), a fresh copy of the made-up sample project, a
scripted stand-in for the agent and a local web server for the made-up pages. The app is started
only through scripts/verify-run.sh (background mode) and driven only with in-app steps
(AMARK_EVAL, AMARK_BROWSER_SCRIPT). Pictures are of AMark's own window (`screencapture -l`).
"""

import argparse
import functools
import http.server
import json
import os
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.realpath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
BINARY = os.path.join(ROOT, "src-tauri", "target", "debug", "amark")
APP_DATA = os.path.join("Library", "Application Support", "com.atseland.amark")
SIZE = (1440, 900)
SCENES = ["demo", "review", "comments", "consent", "sources"]


def clean_env(home):
    """Nothing of the caller's environment but what a build tool needs: no keys, no agent
    settings, and a PATH without the folders where real agent programs live."""
    return {
        "PATH": "/usr/bin:/bin:/usr/sbin:/sbin",
        "HOME": home,
        "SHELL": "/bin/sh",
        "LANG": "en_US.UTF-8",
        "USER": "sam",
        "LOGNAME": "sam",
        "TMPDIR": os.environ.get("TMPDIR", "/tmp"),
    }


class Pages(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def serve_pages(port):
    handler = functools.partial(Pages, directory=os.path.join(HERE, "pages"))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def read_json(path, subst):
    with open(path) as f:
        text = f.read()
    for key, value in subst.items():
        text = text.replace(key, value)
    return json.loads(text)


def git(workspace, env, *args):
    who = ["-c", "user.name=Sam Example", "-c", "user.email=sam@acme.invalid", "-c", "commit.gpgsign=false"]
    subprocess.run(["git", "-C", workspace, *who, *args], env=env, check=True, stdout=subprocess.DEVNULL)


def app_pid(parent):
    """The app that verify-run.sh (process `parent`) started."""
    out = subprocess.run(["pgrep", "-P", str(parent)], capture_output=True, text=True).stdout.split()
    for pid in out:
        command = subprocess.run(["ps", "-o", "command=", "-p", pid], capture_output=True, text=True).stdout
        if command.startswith(BINARY):
            return int(pid)
    return None


class App:
    """One run of the app through scripts/verify-run.sh."""

    def __init__(self, profile, seconds, settings):
        env = clean_env(profile)
        assigned = ["%s=%s" % kv for kv in settings.items()]
        self.run = subprocess.Popen(
            [os.path.join(ROOT, "scripts", "verify-run.sh"), profile, str(seconds), *assigned],
            env=env, stdout=subprocess.DEVNULL, start_new_session=True,
        )
        self.pid = None
        for _ in range(100):
            self.pid = app_pid(self.run.pid)
            if self.pid:
                break
            time.sleep(0.1)
        if not self.pid:
            self.stop()
            raise SystemExit("the app did not start; see %s/app.log" % profile)

    def running(self):
        return self.run.poll() is None and app_pid(self.run.pid) is not None

    def stop(self):
        if self.pid and app_pid(self.run.pid) == self.pid:
            os.kill(self.pid, signal.SIGTERM)
            for _ in range(50):
                if app_pid(self.run.pid) is None:
                    break
                time.sleep(0.1)
        # The script itself is only waiting out its time now.
        try:
            os.killpg(self.run.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
        self.run.wait()


class Camera:
    """Pictures of the app's window, one after the other, while recording."""

    def __init__(self, window, folder):
        self.window = window
        self.folder = folder
        self.frames = []
        self.recording = False
        self.thread = None
        os.makedirs(folder, exist_ok=True)

    def picture(self, path):
        subprocess.run(["screencapture", "-x", "-o", "-l", str(self.window), path], check=True)

    def start(self):
        self.recording = True
        self.thread = threading.Thread(target=self._film, daemon=True)
        self.thread.start()

    def _film(self):
        n = 0
        while self.recording:
            path = os.path.join(self.folder, "f%05d.png" % n)
            before = time.time()
            try:
                self.picture(path)
            except subprocess.CalledProcessError:
                time.sleep(0.1)
                continue
            self.frames.append(((before + time.time()) / 2, path))
            n += 1

    def stop(self):
        self.recording = False
        if self.thread:
            self.thread.join()


def seed_profile(profile, workspace):
    """Light theme, a made-up reviewer name, a 1440x900 window, the sample project open and its
    git repository trusted. The app creates its database on a first short run."""
    first = App(profile, 8, {})
    database = os.path.join(profile, APP_DATA, "amark.db")
    for _ in range(60):
        if os.path.exists(database):
            break
        time.sleep(0.1)
    time.sleep(3)
    first.stop()
    now = time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())
    prefs = {"theme": "light", "reviewer_name": "Sam"}
    tabs = [{"kind": "file", "path": os.path.join(workspace, p), "view": "formatted"} for p in ("AGENTS.md", "specs/retrieval.md")]
    saved = {"version": 1, "folder": workspace, "layout": {}, "tabs": tabs, "active": 1}
    chrome = {"x": 120, "y": 120, "width": SIZE[0], "height": SIZE[1], "maximized": False, "fullscreen": False}
    con = sqlite3.connect(database)
    with con:
        con.execute("UPDATE app_settings SET preferences = ?", (json.dumps(prefs),))
        con.execute(
            "INSERT INTO windows (window_id, workspace, chrome, last_focused_at, inserted_at, updated_at) VALUES ('main', ?, ?, ?, ?, ?) "
            "ON CONFLICT(window_id) DO UPDATE SET workspace = excluded.workspace, chrome = excluded.chrome",
            (json.dumps(saved), json.dumps(chrome), now, now, now),
        )
        con.execute("INSERT OR REPLACE INTO git_repo_settings (repo_root, trusted, updated_at) VALUES (?, 1, ?)", (workspace, now))
    con.close()


def prepare(name, work, subst):
    scene = os.path.join(HERE, "scenes", name)
    run = os.path.join(work, name)
    shutil.rmtree(run, ignore_errors=True)
    profile = os.path.join(run, "home")
    workspace = os.path.join(profile, "acme")
    stub = os.path.join(run, "stub")
    os.makedirs(profile)
    os.makedirs(os.path.join(stub, "flags"))
    shutil.copytree(os.path.join(HERE, "sample"), workspace)
    settings = read_json(os.path.join(scene, "scene.json"), subst)
    for target, source in settings.get("files", {}).items():
        shutil.copyfile(os.path.join(HERE, source), os.path.join(workspace, target))
    env = clean_env(profile)
    git(workspace, env, "init", "-q", "-b", "main")
    git(workspace, env, "add", "-A")
    git(workspace, env, "commit", "-q", "-m", "Acme specs")

    programs = {"claude": "stub_agent.py", "codex": "other_agent.sh", "gemini": "other_agent.sh"}
    for program, source in programs.items():
        shutil.copyfile(os.path.join(HERE, source), os.path.join(stub, program))
        os.chmod(os.path.join(stub, program), 0o755)
    shutil.copyfile(os.path.join(ROOT, "src-tauri", "src", "agent", "parity", "stub_common.py"), os.path.join(stub, "stub_common.py"))
    with open(os.path.join(stub, "script.json"), "w") as f:
        json.dump(read_json(os.path.join(scene, "agent.json"), subst), f)

    steps = read_json(os.path.join(scene, "steps.json"), subst)
    with open(os.path.join(run, "steps.json"), "w") as f:
        json.dump(steps, f)
    seed_profile(profile, workspace)
    return run, profile, workspace, stub, settings


def outside_write(path, old, new):
    """A program other than AMark changes the file."""
    with open(path) as f:
        text = f.read()
    if old not in text:
        raise RuntimeError("outside write: %r is not in %s" % (old, path))
    with open(path + ".tmp", "w") as f:
        f.write(text.replace(old, new, 1))
    os.replace(path + ".tmp", path)


def record(name, work, window_tool, subst):
    run, profile, workspace, stub, settings = prepare(name, work, subst)
    results = os.path.join(run, "steps.json.out.json")
    app = App(profile, settings.get("seconds", 90), {
        "AMARK_EVAL": os.path.join(HERE, "helpers.js"),
        "AMARK_BROWSER_SCRIPT": os.path.join(run, "steps.json"),
        "AMARK_CLAUDE_BIN": os.path.join(stub, "claude"),
        "AMARK_CODEX": os.path.join(stub, "codex"),
        "AMARK_GEMINI": os.path.join(stub, "gemini"),
    })
    camera = None
    timeline = {"captions": [], "marks": []}
    shots = {}
    seen, ended, errors = 0, False, []
    try:
        window = None
        for _ in range(40):
            found = subprocess.run([window_tool, str(app.pid)], capture_output=True, text=True)
            if found.returncode == 0:
                window = int(found.stdout)
                break
            time.sleep(0.25)
        if window is None:
            raise SystemExit("no window of the app found")
        camera = Camera(window, os.path.join(run, "frames"))
        while not ended and app.running():
            try:
                with open(results) as f:
                    entries = json.load(f)
            except (OSError, ValueError):
                entries = []
            for entry in entries[seen:]:
                step = entry["step"]
                if "error" in entry:
                    errors.append("%s: %s" % (json.dumps(step)[:160], entry["error"]))
                    print("  step failed:", errors[-1], flush=True)
                if step["op"] != "note":
                    continue
                what, now = step["text"], time.time()
                timeline["marks"].append([now, what, step.get("name") or step.get("id")])
                if what == "record-start":
                    camera.start()
                    time.sleep(0.2)
                    timeline["start"] = time.time()
                elif what == "record-stop":
                    timeline["stop"] = now
                    camera.stop()
                elif what == "caption":
                    timeline["captions"].append([now, step["id"]])
                elif what == "outside":
                    outside_write(os.path.join(workspace, step["file"]), step["old"], step["new"])
                elif what == "flag":
                    open(os.path.join(stub, "flags", step["name"]), "w").close()
                elif what == "shot":
                    path = os.path.join(run, step["name"] + ".png")
                    camera.picture(path)
                    shots[step["name"]] = path
                elif what == "end":
                    ended = True
            seen = len(entries)
            time.sleep(0.02)
    finally:
        if camera:
            camera.stop()
        app.stop()
    if camera:
        timeline["frames"] = camera.frames
    with open(os.path.join(run, "timeline.json"), "w") as f:
        json.dump(timeline, f)
    if not ended:
        errors.append("the scene did not reach its end (raise `seconds` in scene.json, or see app.log)")
    return run, shots, errors


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("scenes", nargs="*", metavar="scene", help=" ".join(SCENES) + " (default: all)")
    parser.add_argument("--work", help="folder for profiles and frames (default: a new temporary folder)")
    parser.add_argument("--out", default=os.path.join(ROOT, "docs", "media"), help="where the media go")
    parser.add_argument("--port", type=int, default=8080, help="port of the local pages (it shows in the pictures)")
    args = parser.parse_args()
    unknown = [s for s in args.scenes if s not in SCENES]
    if unknown:
        parser.error("unknown scene: " + ", ".join(unknown))
    if not os.path.exists(BINARY):
        sys.exit("build first: npx vite build && (cd src-tauri && cargo build --features tauri/custom-protocol)")
    work = os.path.realpath(args.work or tempfile.mkdtemp(prefix="amark-media-"))
    if " " in work or " " in ROOT:
        sys.exit("scripts/verify-run.sh takes no spaces in paths")
    os.makedirs(work, exist_ok=True)
    os.makedirs(args.out, exist_ok=True)
    window_tool = os.path.join(work, "window_id")
    subprocess.run(["swiftc", "-o", window_tool, os.path.join(HERE, "window_id.swift")], check=True)
    server = serve_pages(args.port)
    subst = {"$PAGES": "http://localhost:%d" % args.port}
    failed = False
    try:
        for name in args.scenes or SCENES:
            print("scene", name, flush=True)
            run, shots, errors = record(name, work, window_tool, subst)
            if errors:
                failed = True
                print("  FAILED:", *errors, sep="\n    ")
                continue
            for shot, path in shots.items():
                if shot in SCENES:
                    shutil.copyfile(path, os.path.join(args.out, shot + ".png"))
                    print("  wrote", shot + ".png")
            if name == "demo":
                sys.dont_write_bytecode = True
                import make_gif
                make_gif.make(run, os.path.join(args.out, "demo.gif"))
    finally:
        server.shutdown()
    print("work folder:", work)
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    sys.path.insert(0, HERE)
    main()
