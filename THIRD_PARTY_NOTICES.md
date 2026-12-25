# Third-party notices

This template does not redistribute model weights. Download external models
from their official distribution pages and follow their licenses.

## openvpi/SOME

The analyzer invokes [openvpi/SOME](https://github.com/openvpi/SOME) as an
external program for singing-voice MIDI extraction. SOME is licensed under
the MIT License. Its pretrained model is distributed separately through the
SOME releases page.

## RMVPE

`analyzer/rmvpe_core.py` is an adapted implementation of the RMVPE model
architecture for loading a user-supplied checkpoint. RMVPE is described in:

> Haojie Wei, Xueke Cao, Tangpeng Dan, and Yueguo Chen, "RMVPE: A Robust
> Model for Vocal Pitch Estimation in Polyphonic Music," Interspeech 2023.

The upstream RMVPE code is distributed under the Apache License 2.0. The
`rmvpe.pt` weights are not included in this repository; obtain them from an
upstream source and check the terms that apply to that distribution.

## Vocal separation model

The analyzer uses `audio-separator` to obtain and run the
`Kim_Vocal_2.onnx` vocal-separation model at runtime. The model file is not
included in this repository.

## Dependencies

Python and JavaScript dependencies, including Firebase, Tailwind CSS,
Font Awesome, yt-dlp, PyTorch, and audio-separator, remain under their
respective licenses.
