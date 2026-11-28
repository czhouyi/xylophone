"""用 CC0 采样生成 abcjs 的逐音 MP3。

来源（Freesound，均标记为 CC0）：
- 二胡 D4: #569841 (tarane468)
- 二胡 F5: #467482 (tarane468)
- 唢呐 E6: #514114 (jiemojiemo)
- 笛子 G3: #659915
- 笛子 A5: #384960 (Hypnotriod)

rubberband 只改音高/时长，不改变采样文件；每个目标半音生成一个 mp3。
"""
import math
import os
import subprocess

FFMPEG = r'D:\ycz\tools\ffmpeg\bin\ffmpeg.exe'
SRC = 'media/instruments/_src'
NORM = 'media/instruments/_norm'
OUT = 'docs/assets/soundfonts'

SOURCES = {
    'erhu': [
        {'file': 'erhu_d3.mp3', 'freq': 293.66, 'start': 0.8, 'dur': 3.4, 'max_midi': 65},
        {'file': 'erhu_f5.mp3', 'freq': 698.46, 'start': 0.8, 'dur': 3.4, 'min_midi': 66},
    ],
    'suona': [
        {'file': 'suona.mp3', 'freq': 1348.52, 'start': 2.25, 'dur': 1.4, 'tempo': 0.7},
    ],
    'dizi': [
        {'file': 'dizi_low.mp3', 'freq': 196.00, 'start': 0.6, 'dur': 3.2, 'max_midi': 64},
        {'file': 'dizi_a6.mp3', 'freq': 880.00, 'start': 0.8, 'dur': 3.4, 'min_midi': 65},
    ],
}

FOLDERS = {
    'erhu': 'fiddle-mp3',
    'suona': 'shanai-mp3',
    'dizi': 'flute-mp3',
}

MIDI_RANGE = {
    'erhu': (36, 96),
    'suona': (48, 84),
    'dizi': (36, 96),
}

NAMES = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B']


def note_name(midi):
    return f'{NAMES[midi % 12]}{midi // 12 - 1}'


def normalize(source):
    name = os.path.splitext(source['file'])[0]
    out = os.path.join(NORM, name + '.wav')
    if not os.path.exists(out):
        subprocess.run([
            FFMPEG, '-y', '-hide_banner', '-loglevel', 'error',
            '-i', os.path.join(SRC, source['file']),
            '-ac', '1', '-ar', '44100',
            '-af', 'loudnorm=I=-18:TP=-2:LRA=7',
            '-c:a', 'pcm_s16le', out,
        ], check=True)
    return out


def main():
    os.makedirs(NORM, exist_ok=True)
    for instrument, sources in SOURCES.items():
        for source in sources:
            normalize(source)

    total = 0
    for instrument, sources in SOURCES.items():
        out_dir = os.path.join(OUT, instrument, FOLDERS[instrument])
        os.makedirs(out_dir, exist_ok=True)
        low, high = MIDI_RANGE[instrument]
        print(f'{instrument}: {out_dir}')
        for midi in range(low, high + 1):
            target = 440.0 * (2.0 ** ((midi - 69) / 12.0))
            candidates = [s for s in sources if s.get('min_midi', 0) <= midi <= s.get('max_midi', 127)]
            if not candidates:
                candidates = sources
            source = min(candidates, key=lambda s: abs(math.log2(target / s['freq'])))
            ratio = target / source['freq']
            tempo = source.get('tempo', 1.0)
            output_duration = source['dur'] / tempo
            fade_start = max(0.05, output_duration - 0.35)
            filters = [
                f"rubberband=pitch={ratio:.7f}:formant=preserved:transients=crisp",
            ]
            if tempo != 1.0:
                filters.append(f"atempo={tempo}")
            filters.extend([
                'afade=t=in:st=0:d=0.02',
                f'afade=t=out:st={fade_start:.3f}:d=0.35',
            ])
            out_path = os.path.join(out_dir, note_name(midi) + '.mp3')
            subprocess.run([
                FFMPEG, '-y', '-hide_banner', '-loglevel', 'error',
                '-ss', str(source['start']), '-t', str(source['dur']),
                '-i', os.path.join(NORM, os.path.splitext(source['file'])[0] + '.wav'),
                '-af', ','.join(filters),
                '-ac', '1', '-ar', '44100',
                '-c:a', 'libmp3lame', '-b:a', '96k',
                out_path,
            ], check=True)
            total += 1
        print(f'  {high - low + 1} notes')

    print(f'done: {total} mp3 files')


if __name__ == '__main__':
    main()
