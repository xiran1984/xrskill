import argparse
import json
import wave

import numpy as np
from faster_whisper import WhisperModel


def transcribe(args):
    model = WhisperModel(args.model, device="cpu", compute_type="int8",
                         cpu_threads=args.threads, download_root=args.models)
    result = {"engine": "faster-whisper-local", "language": args.language or "auto", "segments": []}
    with wave.open(args.wav, "rb") as reader:
        rate = reader.getframerate()
        if reader.getnchannels() != 1 or reader.getsampwidth() != 2 or rate != 16000:
            raise ValueError("Expected mono 16kHz PCM s16le")
        result["durationSec"] = reader.getnframes() / rate
        while reader.tell() < reader.getnframes():
            offset = reader.tell() / rate
            audio = np.frombuffer(reader.readframes(rate * 180), dtype="<i2").astype(np.float32) / 32768
            segments, info = model.transcribe(audio, language=args.language,
                                              word_timestamps=True, vad_filter=True,
                                              condition_on_previous_text=False)
            for segment in segments:
                words = [{"text": word.word.strip(), "startSec": offset + word.start,
                          "endSec": min(result["durationSec"], offset + word.end),
                          "timingSource": "native"}
                         for word in segment.words or [] if word.word.strip() and word.end > word.start]
                if not words:
                    continue
                if result["language"] == "auto":
                    result["language"] = info.language
                result["segments"].append({
                    "id": len(result["segments"]) + 1, "startSec": words[0]["startSec"],
                    "endSec": words[-1]["endSec"], "text": segment.text.strip(), "words": words
                })
    with open(args.output, "w", encoding="utf-8") as destination:
        json.dump(result, destination, ensure_ascii=False)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("wav")
    parser.add_argument("output")
    parser.add_argument("--models", required=True)
    parser.add_argument("--model", default="small")
    parser.add_argument("--language")
    parser.add_argument("--threads", type=int, default=8)
    transcribe(parser.parse_args())


if __name__ == "__main__":
    main()
