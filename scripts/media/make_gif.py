#!/usr/bin/env python3
"""Turns the frames of a recorded demo into docs/media/demo.gif, with the captions and the note in
the corner, and prints the timing table. Needs ffmpeg with drawtext.

    python3 scripts/media/make_gif.py <work folder>/demo <out.gif>
"""

import bisect
import hashlib
import json
import os
import shutil
import subprocess
import sys

HERE = os.path.dirname(os.path.realpath(__file__))
FPS = 10
# A new picture is shown at most every MIN_HOLD ticks (a caption change at once). Smooth scrolling
# and typing otherwise put a nearly whole new frame into every tick, for no gain in reading.
MIN_HOLD = 2
COLOURS = 72
# Colours of the light theme (src/index.css) that cover few pixels but carry meaning: the verified
# check, deletions, the writers' tags, the waiting card. Without extra weight the palette loses them.
KEEP = ["2f6440", "a3212e", "8e2430", "5a3ba6", "8a4700", "1f2a5c", "805300", "ffe9b8", "8a5a00", "e6f0e6", "dce3f7", "f8f2f3"]
KEEP_TICKS = 40
WIDTH, SHOT, BAR = 1200, 750, 44
BAR_COLOUR = "0x1d212b"
FONT = "/System/Library/Fonts/Helvetica.ttc"
NOTE = "real app · scripted stand-in agent"


def ffmpeg(*args):
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


def make(run, out):
    with open(os.path.join(run, "timeline.json")) as f:
        timeline = json.load(f)
    with open(os.path.join(HERE, "scenes", "demo", "captions.json")) as f:
        captions = json.load(f)
    frames = timeline["frames"]
    times = [t for t, _ in frames]
    start, stop = timeline["start"], timeline["stop"]
    marks = timeline["captions"]
    build = os.path.join(run, "gif")
    shutil.rmtree(build, ignore_errors=True)
    os.makedirs(build)
    note = os.path.join(build, "note.txt")
    with open(note, "w") as f:
        f.write(NOTE)

    sequence, made = [], {}
    shown, changed = None, -MIN_HOLD
    for tick in range(int((stop - start) * FPS)):
        t = start + tick / FPS
        path = frames[max(0, bisect.bisect_right(times, t) - 1)][1]
        caption = marks[0][1]
        for at, name in marks:
            if at <= t:
                caption = name
        with open(path, "rb") as f:
            key = (hashlib.sha1(f.read()).hexdigest(), caption)
        if shown and key != shown and caption == shown[1] and tick - changed < MIN_HOLD:
            sequence.append(made[shown])
            continue
        if key != shown:
            shown, changed = key, tick
        if key not in made:
            text = os.path.join(build, caption + ".txt")
            with open(text, "w") as f:
                f.write(captions[caption])
            target = os.path.join(build, "c%05d.png" % len(made))
            draw = "drawtext=fontfile=%s:textfile=%s:fontsize=%d:fontcolor=%s:x=%s:y=%s"
            ffmpeg(
                "-f", "lavfi", "-i", "color=c=%s:s=1440x900" % BAR_COLOUR, "-i", path, "-filter_complex",
                "[1]scale=1440:900:flags=lanczos[w];[0][w]overlay=format=auto,scale=%d:%d:flags=lanczos,pad=%d:%d:0:0:color=%s," % (WIDTH, SHOT, WIDTH, SHOT + BAR, BAR_COLOUR)
                + draw % (FONT, text, 19, "white", "16", "%d-th/2" % (SHOT + BAR // 2)) + ","
                + draw % (FONT, note, 14, "0xaab0bf", "w-tw-16", "%d-th/2" % (SHOT + BAR // 2)),
                "-frames:v", "1", target,
            )
            made[key] = target
        sequence.append(made[key])

    for i, path in enumerate(sequence):
        os.symlink(path, os.path.join(build, "s%05d.png" % i))
    frames_in = ["-framerate", str(FPS), "-i", os.path.join(build, "s%05d.png")]
    swatches, palette = os.path.join(build, "swatches.png"), os.path.join(build, "palette.png")
    blocks = []
    for colour in KEEP:
        blocks += ["-f", "lavfi", "-i", "color=c=0x%s:s=%dx%d" % (colour, WIDTH // len(KEEP), SHOT + BAR)]
    ffmpeg(*blocks, "-filter_complex", "hstack=inputs=%d" % len(KEEP), "-frames:v", "1", swatches)
    ffmpeg(
        *frames_in, "-framerate", str(FPS), "-loop", "1", "-t", str(KEEP_TICKS / FPS), "-i", swatches, "-filter_complex",
        "[0]format=rgb24,setsar=1[a];[1]format=rgb24,setsar=1[b];[a][b]concat=n=2:v=1,palettegen=max_colors=%d:stats_mode=full" % COLOURS,
        "-frames:v", "1", "-update", "1", palette,
    )
    ffmpeg(*frames_in, "-i", palette, "-filter_complex", "paletteuse=dither=none:diff_mode=rectangle", "-loop", "0", out)
    seconds = len(sequence) / FPS
    print("  wrote %s: %.1f s, %d fps, %dx%d, %.2f MB (%d pictures taken)"
          % (os.path.basename(out), seconds, FPS, WIDTH, SHOT + BAR, os.path.getsize(out) / 1e6, len(frames)))
    print("  timing:")
    ends = [at for at, _ in marks[1:]] + [stop]
    for (at, name), end in zip(marks, ends):
        print("    %5.1f - %5.1f s  %s" % (max(0.0, at - start), end - start, captions[name]))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    make(sys.argv[1], sys.argv[2])
