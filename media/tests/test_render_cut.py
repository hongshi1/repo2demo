import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

import cv2
import imageio_ffmpeg
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from render_cut import ffmpeg, filesystem_path, has_audio, render, timeline


def cut(start, end, evidence_id="E1"):
    return {"start": start, "end": end, "evidenceId": evidence_id,
            "source": "subtitle", "text": f"证据 {evidence_id}"}


def plan(*clips):
    return {"videoId": "demo", "revision": 4, "clips": list(clips)}


class CutTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.folder = Path(cls.temp.name)
        cls.silent = cls.folder / "silent source.mp4"
        cls.spoken = cls.folder / "spoken.mp4"
        colors = []
        for color in ("red", "green", "blue"):
            colors.extend(["-f", "lavfi", "-i", f"color=c={color}:s=96x64:r=25:d=1"])
        ffmpeg([*colors, "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]",
                "-map", "[v]", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(cls.silent)])
        tone = "aevalsrc='0.3*sin(2*PI*if(lt(t,1),300,if(lt(t,2),600,900))*t)':s=48000:d=3"
        ffmpeg(["-i", str(cls.silent), "-f", "lavfi", "-i", tone,
                "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", str(cls.spoken)])

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def test_reordered_frames_audio_and_manifest(self):
        output = self.folder / "ordered"
        edit = plan(cut(2.2, 2.72, "blue"), cut(0.2, 0.68, "red"))
        render(self.spoken, edit, output)
        manifest = json.loads((output / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(4, manifest["revision"])
        self.assertEqual(1, manifest["duration"])
        self.assertTrue(manifest["hasAudio"])
        self.assertEqual(
            [{**edit["clips"][0], "outputStart": 0, "outputEnd": 0.52},
             {**edit["clips"][1], "outputStart": 0.52, "outputEnd": 1}],
            manifest["clips"],
        )
        video = output / "video.mp4"
        cap = cv2.VideoCapture(str(video))
        try:
            for index, channel in [(4, 0), (18, 2)]:
                cap.set(cv2.CAP_PROP_POS_FRAMES, index)
                ok, frame = cap.read()
                self.assertTrue(ok)
                self.assertEqual(channel, frame.mean(axis=(0, 1)).argmax())
        finally:
            cap.release()
        pcm = subprocess.check_output([imageio_ffmpeg.get_ffmpeg_exe(), "-loglevel", "error",
                                       "-i", str(video), "-map", "0:a", "-f", "s16le", "-ac", "1",
                                       "-ar", "8000", "-"])
        samples = np.frombuffer(pcm, dtype="<i2")
        for start, expected in [(800, 900), (5000, 300)]:
            window = samples[start:start + 800]
            peak = np.abs(np.fft.rfft(window)).argmax() * 8000 / len(window)
            self.assertAlmostEqual(expected, peak, delta=15)

    def test_silent_video_and_final_subframe(self):
        output = self.folder / "silent"
        manifest = render(self.silent, plan(cut(2.999, 3)), output)
        self.assertEqual(0.04, manifest["duration"])
        self.assertFalse(has_audio(output / "video.mp4"))
        self.assertFalse(manifest["hasAudio"])
        with self.assertRaises(FileExistsError):
            render(self.silent, plan(cut(1, 2)), output)

    def test_tail_after_audio_ends_gets_silence(self):
        source = self.folder / "short-audio.mp4"
        ffmpeg(["-i", str(self.silent), "-f", "lavfi", "-i", "sine=frequency=500:duration=0.5",
                "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", str(source)])
        output = self.folder / "padded"
        render(source, plan(cut(2.5, 3), cut(0.1, 0.3)), output)
        pcm = subprocess.check_output([imageio_ffmpeg.get_ffmpeg_exe(), "-loglevel", "error",
                                       "-i", str(output / "video.mp4"), "-map", "0:a", "-f", "s16le",
                                       "-ac", "1", "-ar", "8000", "-"])
        samples = np.frombuffer(pcm, dtype="<i2")
        self.assertLess(np.abs(samples[800:2400]).max(), 5)
        self.assertGreater(np.abs(samples[4400:5200]).max(), 500)

    def test_fractional_edits_preserve_every_silent_frame_timestamp(self):
        source = self.folder / "long-silent.mp4"
        ffmpeg(["-f", "lavfi", "-i", "color=red:size=64x64:rate=25", "-t", "25",
                "-c:v", "libx264", "-an", str(source)])
        output = self.folder / "fractional"
        manifest = render(source, plan(cut(3, 4.25), cut(19, 20.25)), output)
        self.assertEqual(2.52, manifest["duration"])
        cap = cv2.VideoCapture(str(output / "video.mp4"))
        try:
            times = []
            while cap.grab():
                times.append(cap.get(cv2.CAP_PROP_POS_MSEC))
            self.assertEqual(63, len(times))
            np.testing.assert_allclose(times, np.arange(63) * 40.0, atol=0.01)
        finally:
            cap.release()

    def test_cli_with_source_plan_and_output_beyond_windows_max_path(self):
        root = self.folder / "deep-check"
        deep = root
        while len(str(deep)) <= 275:
            deep = deep / ("project-" + "a" * 45)
        filesystem_path(deep).mkdir(parents=True)
        self.addCleanup(shutil.rmtree, filesystem_path(root))
        source, snapshot, output = deep / "video.mp4", deep / "snapshot.json", deep / "output"
        shutil.copyfile(self.silent, filesystem_path(source))
        filesystem_path(snapshot).write_text(json.dumps(plan(cut(1, 2))), encoding="utf-8")
        subprocess.run([sys.executable, str(Path(__file__).resolve().parents[1] / "render_cut.py"),
                        "--source", str(source), "--plan", str(snapshot), "--output", str(output)],
                       check=True)
        data = json.loads(filesystem_path(output / "manifest.json").read_text(encoding="utf-8"))
        self.assertEqual(["E1"], [clip["evidenceId"] for clip in data["clips"]])
        short_copy = self.folder / "deep-result.mp4"
        shutil.copyfile(filesystem_path(output / "video.mp4"), short_copy)
        cap = cv2.VideoCapture(str(short_copy))
        try:
            self.assertTrue(cap.grab())
            self.assertEqual(25, cap.get(cv2.CAP_PROP_FRAME_COUNT))
        finally:
            cap.release()
        self.assertFalse(any(filesystem_path(deep).glob(".publish-*")))

    def test_plan_limits_and_atomic_failure(self):
        for clips in [[], [cut(0, 0)], [cut(-1, 1)], [cut(0, 301)], [cut(0, float("nan"))],
                      [cut(0, 1)] * 25, [cut(0, 200), cut(100, 201)]]:
            with self.subTest(clips=clips), self.assertRaises(ValueError):
                timeline(plan(*clips), 1000)
        output = self.folder / "invalid"
        with self.assertRaises(ValueError):
            render(self.silent, plan(cut(2, 4)), output)
        self.assertFalse(output.exists())


if __name__ == "__main__":
    unittest.main()
