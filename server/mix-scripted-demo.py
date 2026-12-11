"""Build the cue files and five-channel mix for the scripted Eddy demonstration."""
import json
import math
import random
import subprocess
import sys
from array import array
from pathlib import Path

RATE = 48000
FIVE = (4, 0, 2, 1, 5)
source, output = map(Path, sys.argv[1:3])
audio = array("h")
cues = {}

def pcm(name):
    samples = array("h")
    samples.frombytes(subprocess.check_output([
        "ffmpeg", "-v", "error", "-i", str(source / name), "-ar", str(RATE),
        "-ac", "1", "-f", "s16le", "-"]))
    return samples

def mark(name):
    cues[name] = round(len(audio) * 1000 / (RATE * 6))

def pause(seconds):
    audio.extend(array("h", [0]) * (int(seconds * RATE) * 6))

def play(samples, channels, gain=0.66):
    for sample in samples:
        value = int(sample * gain)
        audio.extend(value if ch in channels else 0 for ch in range(6))

def save(name):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(RATE),
                    "-ch_layout", "5.1", "-i", "-", "-c:a", "flac", str(output / name)],
                   input=audio.tobytes(), check=True)
    del audio[:]

def cuts(start, end):
    return voices[round(start * RATE):round(end * RATE)]

def mono_clip(name, samples):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(RATE),
                    "-ac", "1", "-i", "-", str(output / name)], input=samples.tobytes(), check=True)

# The timings below come from the transcript aligned to the actual Gemini WAV.
opening = pcm("roteiro-focos.wav")
whisper = pcm("roteiro-tv.wav")
voices = pcm("roteiro-colunas.wav")
mono_clip("show-opening.wav", opening)
mono_clip("show-tv.wav", whisper)
mono_clip("show-satellite.wav", cuts(0, 2.19))
pause(3)
mark("explosion")
# Blend a short pressure-wave crack with the lower rolling tail of the storm recording.
rng = random.Random(204)
tail = pcm("storm.wav")
boom = array("h")
noise_low = 0.0
for index in range(round(1.65 * RATE)):
    t = index / RATE
    noise = rng.uniform(-1, 1)
    noise_low += .025 * (noise - noise_low)
    crack = noise * math.exp(-t * 58) * .64
    pressure = math.sin(2 * math.pi * (79 * t - 15 * t * t)) * math.exp(-t * 7) * .55
    roll = noise_low * math.exp(-t * 3.6) * 1.65
    room = tail[index] / 32768 * .40 if index < len(tail) else 0
    fade = min(1, (1.65 - t) / .30)
    boom.append(round(max(-.95, min(.95, (crack + pressure + roll + room) * fade)) * 32767))
play(boom, (0, 1, 4, 5), .7)
pause(0.35)
save("show-explosion.flac")

pause(3)
mark("speakers")
play(cuts(2.40, 4.65), FIVE)
mark("left")
play(cuts(4.65, 6.24), (4, 0))
mark("leftEnd")
pause(.20)
mark("right")
play(cuts(6.24, 8.15), (1, 5))
mark("rightEnd")
play(cuts(8.15, 9.38), FIVE)
for index, (start, end, channel, focus) in enumerate((
        (9.38, 9.52, 4, 5), (9.52, 9.96, 0, 1), (9.96, 10.58, 2, 2),
        (10.58, 11.28, 2, 3), (11.28, 11.8, 1, 4), (11.8, 12.64, 5, 8),
)):
    mark(f"word{index}")
    play(cuts(start, end), (channel,))
    pause(.14)
mark("laugh")
play(cuts(12.64, 14), FIVE)
pause(.3)
mark("closing")
play(pcm("roteiro-fim.wav" if (source / "roteiro-fim.wav").exists() else "4.wav"), FIVE, .55)
pause(.45)
mark("end")
save("show-speakers.flac")
cues.update(openingEnd=round(len(opening)/RATE*1000), tvEnd=round(len(whisper)/RATE*1000),
            focus=[6740, 7200, 7700, 8300, 8700, 9000, 9520, 9800], led=11640, tvLed=3580)
(output / "show.json").write_text(json.dumps(cues) + "\n", encoding="utf-8")
