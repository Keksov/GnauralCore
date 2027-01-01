# Third-party code and libraries

GnauralCore is distributed under the GNU General Public License, version 3 or (at your option) any later version
(`LICENSE`).

## In this repository

| What | Where | Origin | License |
|---|---|---|---|
| The synthesis: the random generator and the pink noise filter, the water and rain voices, the calibration of a voice, the `BB_*` constants | `cli/core/GnauralVoiceSynth.pas`, `GnauralSynth.pas`, `GnauralSchedule.pas` | converted to Pascal from `BinauralBeat.c` and `BinauralBeat.h` of Gnaural 1.0.20110606, Copyright (C) 2008 Bret Logan, <https://sourceforge.net/projects/gnaural/>; changed since 2026 | `.c`: LGPL-2.1-or-later, `.h`: GPL-2.0-or-later |
| The `.gnaural` file format | `cli/core/GnauralSchedule.pas`, `ui/`, `server/` | the format of Gnaural, extended with `mindwave_*` names | — |
| The Roseus colour table | `ui/composables/spectrogram-render.ts` | Copyright (c) 2021-23 Myungchul Keum, <https://github.com/dofuuz/roseus>, taken from Audacity 3.7.8 | MIT, `licenses/roseus.txt` |
| The intensity scales of the spectrogram | same | after `libavfilter/avf_showspectrum.c` of FFmpeg, as in SpectrumCore | LGPL-2.1-or-later |
| uos, bindings of the sound libraries; the engine compiles `uos_portaudio.pas` and `uos_libsndfile.pas` only | `cli/vendor/uos/` | Fred van Stappen and contributors, <https://github.com/fredvs/uos> | LGPL with a linking exception: `license.txt`, `modifiedLGPL.txt` there |
| Examples of uos with the libraries and sounds they came with; nothing of ours is built from them | `cli/vendor/uos/examples/` | same; the libraries: `cli/vendor/uos/credits.txt` | each library has its own |
| `portaudio.dll` | `cli/` | PortAudio, <https://www.portaudio.com> | MIT, `licenses/portaudio.txt` |
| `sndfile.dll` 1.0.31 | `cli/` | libsndfile, <https://github.com/libsndfile/libsndfile> | LGPL-2.1-or-later, `licenses/libsndfile.txt` |
| `FLAC.dll`, `ogg.dll`, `vorbis.dll`, `vorbisenc.dll`, `vorbisfile.dll`, `opus.dll` | `cli/` | Xiph.Org, <https://xiph.org>, <https://opus-codec.org> | BSD-3-Clause, `licenses/` |

The six `libfdk-aac` libraries that came with the examples of uos are removed: the license of FDK AAC is not
compatible with the GPL. They must not come back with an update of uos.

## Fetched or installed for a build

| What | How it is linked | License |
|---|---|---|
| Free Pascal run-time library, <https://www.freepascal.org> | statically, into the engine | LGPL-2.0-or-later with the static linking exception |
| PortAudio and libsndfile of the system (Linux: apt, macOS: Homebrew) | loaded at run time | as above |
| fast-xml-parser with its dependencies | the server | MIT |
| Vue, Pinia, Quasar, CodeMirror and others | given by the host, listed in its own `THIRD_PARTY.md` | MIT |

The spectrogram is computed by a separate program, the worker of SpectrumCore, with its own `THIRD_PARTY.md`.
