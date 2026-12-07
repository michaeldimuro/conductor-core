#!/usr/bin/env python3
"""Put a cut next to its reference: frames at the same share of each film's length, reference
on the left, the cut on the right, one row per moment, so a reviewer judges look, density and
pace against the standard instead of against a checklist. Needs ffmpeg and ffprobe."""
import argparse
import os
import subprocess
import tempfile


def duration(path):
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    return float(out)


def frame(path, t, width, out):
    subprocess.run(
        ["ffmpeg", "-loglevel", "error", "-y", "-ss", f"{t:.3f}", "-i", path, "-frames:v", "1",
         "-vf", f"scale={width}:-2,setsar=1", out],
        check=True,
    )


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("reference")
    p.add_argument("cut")
    p.add_argument("--out", default="side-by-side.png")
    p.add_argument("--moments", type=int, default=8, help="rows: moments sampled across each film")
    p.add_argument("--width", type=int, default=360, help="width of each frame (360 = phone width)")
    a = p.parse_args()

    ref_d, cut_d = duration(a.reference), duration(a.cut)
    with tempfile.TemporaryDirectory() as tmp:
        rows = []
        for i in range(a.moments):
            share = (i + 0.5) / a.moments
            r, c, row = (os.path.join(tmp, f"{n}{i}.png") for n in ("r", "c", "row"))
            frame(a.reference, share * ref_d, a.width, r)
            frame(a.cut, share * cut_d, a.width, c)
            # Pad both to one height so frames of different aspect ratios still line up.
            subprocess.run(
                ["ffmpeg", "-loglevel", "error", "-y", "-i", r, "-i", c, "-filter_complex",
                 "[0][1]scale2ref=w=iw:h=ih[r][c];[r]pad=iw+12:ih:0:0:white[rp];[rp][c]hstack=2",
                 row],
                check=True,
            )
            rows.append(row)
        inputs = sum((["-i", r] for r in rows), [])
        subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-y", *inputs, "-filter_complex",
             "".join(f"[{i}]" for i in range(len(rows))) + f"vstack={len(rows)}", a.out],
            check=True,
        )
    print(f"{a.out}: {a.moments} moments; reference {ref_d:.1f} s on the left, cut {cut_d:.1f} s on the right")


if __name__ == "__main__":
    main()
