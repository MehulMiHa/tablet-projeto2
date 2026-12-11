"""Build the Pioneer 5.1 demo using interchangeable mono voice recordings."""
import json
import math
import subprocess
from array import array
from pathlib import Path
import sys

RATE = 48000
CHANNELS = 6
# WAVE/FLAC ordering is left, right, center, LFE, surround left, surround right.
PATH = (4, 0, 2, 1, 5)
source, output = map(Path, sys.argv[1:3])
audio = array("h")
cues = {}

def pcm(name, filters="anull", extension="mp3"):
    command = ["ffmpeg", "-v", "error", "-i", str(source / f"{name}.{extension}"),
               "-af", filters, "-ar", str(RATE), "-ac", "1", "-f", "s16le", "-"]
    samples = array("h")
    samples.frombytes(subprocess.check_output(command))
    return samples

def mark(name):
    cues[name] = round(len(audio) * 1000 / (RATE * CHANNELS))

def pause(seconds):
    audio.extend(array("h", [0]) * (round(seconds * RATE) * CHANNELS))

def append(samples, route, gain=0.64):
    size = len(samples)
    for index, sample in enumerate(samples):
        cursor = min(len(route) - 1, (index / max(1, size - 1)) * (len(route) - 1))
        first = int(cursor)
        after = min(first + 1, len(route) - 1)
        angle = (cursor - first) * math.pi / 2
        frame = [0] * CHANNELS
        frame[route[first]] += round(sample * gain * math.cos(angle))
        frame[route[after]] += round(sample * gain * math.sin(angle))
        audio.extend(frame)

def voice(name, route=(2,), pace="anull"):
    append(pcm(name, "silenceremove=start_periods=1:start_duration=0.014:start_threshold=-47dB,"
               "areverse,silenceremove=start_periods=1:start_duration=0.018:start_threshold=-47dB,"
               "areverse," + pace), route)

pause(3.0)
mark("opening")
voice("opening")
pause(0.65)
mark("blackout")
storm = pcm("storm", "atrim=duration=1.5,afade=t=out:st=1.2:d=0.3", extension="wav")
for sample in storm:
    value = round(sample * 0.62)
    audio.extend((value, value, 0, 0, value, value))
pause(0.55)
mark("travel")
voice("prefix", (4,))
pause(0.035)
mark("word")
voice("todo", PATH, "atempo=0.5,atempo=0.5,atempo=0.5,atempo=0.8")
mark("wordEnd")
pause(0.035)
voice("suffix", (5,))
pause(0.45)
mark("joke")
voice("reveal")
mark("reveal")
pause(0.65)
mark("closing")
voice("closing")
pause(1.0)
mark("end")
subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(RATE),
                "-ch_layout", "5.1", "-i", "-", "-c:a", "flac", str(output / "travel.flac")],
               input=audio.tobytes(), check=True)
def mouth(start, end):
    first = start * RATE * CHANNELS // 1000
    last = end * RATE * CHANNELS // 1000
    block = RATE * CHANNELS * 40 // 1000
    return [round(min(1, math.sqrt(sum(x * x for x in audio[i:min(i+block,last)]) / block) / 4200), 3)
            for i in range(first, last, block)]

cues["mouth"] = {name: mouth(cues[name], cues[end])
                 for name, end in (("opening", "blackout"), ("closing", "end"))}
(output / "travel.json").write_text(json.dumps(cues) + "\n", encoding="utf-8")
