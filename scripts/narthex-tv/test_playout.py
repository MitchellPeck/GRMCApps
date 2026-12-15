#!/usr/bin/env python3
"""
Tests for the pure parts of playout.py, plus the pipe mechanics driven by a
stub in place of ffmpeg.

The DeckLink output itself cannot be tested anywhere but in front of the
hardware. What CAN be tested is the part that would ruin the picture silently:
raw video over a pipe has no framing, so if a byte count is ever wrong by less
than one frame, every frame after it is shifted and the screen tears until
somebody restarts it. That invariant is checked here.

    python3 -m unittest discover -s scripts/narthex-tv -p 'test_*.py'
"""

import datetime
import io
import os
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import playout  # noqa: E402


class PureHelpers(unittest.TestCase):
    def test_parse_mode(self):
        self.assertEqual(playout.parse_mode("1920x1080@30"), (1920, 1080, 30.0))
        self.assertEqual(playout.parse_mode("1280x720@59.94"), (1280, 720, 59.94))
        self.assertEqual(playout.parse_mode("1920x1080"), (1920, 1080, 30.0))
        for bad in ["1080p", "1920x@30", "0x0@30", "1920x1080@0", ""]:
            with self.assertRaises(ValueError, msg=bad):
                playout.parse_mode(bad)

    def test_frame_bytes_is_two_per_pixel(self):
        # uyvy422 is exactly 2 bytes/pixel; this number is the unit everything
        # downstream copies in.
        self.assertEqual(playout.frame_bytes(1920, 1080), 4147200)
        self.assertEqual(playout.frame_bytes(1280, 720), 1843200)

    def test_split_player_url(self):
        origin, token = playout.split_player_url("https://tv.grmc.app/player?t=abc123")
        self.assertEqual(origin, "https://tv.grmc.app")
        self.assertEqual(token, "abc123")
        # ...and the ?token= spelling the API also accepts.
        self.assertEqual(
            playout.split_player_url("https://tv.grmc.app/player?token=xyz")[1], "xyz"
        )

    def test_split_player_url_rejects_a_link_with_no_token(self):
        for bad in ["https://tv.grmc.app/player", "ftp://x/y?t=a", "tv.grmc.app?t=a"]:
            with self.assertRaises(ValueError, msg=bad):
                playout.split_player_url(bad)

    def test_fit_filter_always_lands_on_the_canvas(self):
        contain = playout.fit_filter("contain", 1920, 1080)
        self.assertIn("force_original_aspect_ratio=decrease", contain)
        self.assertIn("pad=1920:1080", contain)

        cover = playout.fit_filter("cover", 1920, 1080)
        self.assertIn("force_original_aspect_ratio=increase", cover)
        self.assertIn("crop=1920:1080", cover)

        # The pixel format is deliberately NOT set here. drawtext cannot draw
        # on packed uyvy422, so the overlays go between this and the
        # conversion, and play() appends that at the end of the chain.
        for chain in (contain, cover):
            self.assertNotIn("format=uyvy422", chain)
            self.assertIn("setsar=1", chain)

    def test_has_filter_reads_the_filter_listing(self):
        # The whole point: an ffmpeg with no libfreetype has no drawtext, and a
        # graph naming it fails the decode outright -- so a build without it
        # would play nothing at all rather than just skip the clock.
        listing = (
            "Filters:\n"
            "  T.. crop              V->V       Crop the input video.\n"
            "  TS. drawtext          V->V       Draw text on top of video.\n"
            "  ... scale             V->V       Scale the input video size.\n"
        )
        self.assertTrue(playout.has_filter("ffmpeg", "drawtext",
                                           run=lambda cmd: listing))
        self.assertFalse(playout.has_filter("ffmpeg", "drawtext",
                                            run=lambda cmd: "Filters:\n  T.. crop V->V x\n"))
        # A name that only appears inside a description is not the filter.
        self.assertFalse(playout.has_filter(
            "ffmpeg", "drawtext",
            run=lambda cmd: "  T.. subtitles V->V  Like drawtext but for subs.\n"))

    def test_has_filter_says_no_rather_than_raising(self):
        # An ffmpeg that cannot even be run must not take the screen down; the
        # caller treats False as "draw nothing" and carries on.
        def explode(command):
            raise OSError("no such file")
        self.assertFalse(playout.has_filter("/nope/ffmpeg", "drawtext", run=explode))

    def test_clock_lines_match_the_browser_player(self):
        when = datetime.datetime(2026, 9, 26, 15, 7)
        self.assertEqual(playout.clock_lines(when, "off"), [])
        self.assertEqual(playout.clock_lines(when, "time"), ["3:07 PM"])
        self.assertEqual(playout.clock_lines(when, "time_date"),
                         ["3:07 PM", "Saturday, September 26"])
        # No leading zero on the hour, because the browser player has none and
        # the two screens are meant to read the same.
        self.assertEqual(playout.clock_lines(
            datetime.datetime(2026, 9, 26, 9, 5), "time"), ["9:05 AM"])

    def test_overlay_filters_draw_the_clock_and_the_footer(self):
        filters = playout.overlay_filters(
            {"clockPosition": "top-left"}, 1920, 1080, "/f/S.ttf",
            ["/c/0.txt", "/c/1.txt"], "/c/footer.txt")
        self.assertEqual(len(filters), 3)
        # 3vw in, 3vh down, the insets player.css uses at 1920x1080.
        self.assertTrue(filters[0].endswith(":x=58:y=32"), filters[0])
        # Every drawn string comes from a file, reread each frame so the clock
        # can tick inside one long decode.
        for f in filters:
            self.assertIn("reload=1", f)
            self.assertIn("expansion=none", f)
            self.assertIn("textfile=", f)

    def test_drawtext_draws_plain_text_and_nothing_else(self):
        # Everything drawtext offers for legibility is hard-edged: borderw is
        # a solid outline traced round the glyphs and shadowx/shadowy is the
        # same text stamped again a few pixels over. Neither is a drop shadow,
        # and both look like it. The softness is made by blurring a copy of
        # the layer, in overlay_graph.
        filters = playout.overlay_filters(
            {"clockPosition": "bottom-right"}, 1920, 1080, "/f/S.ttf",
            ["/c/0.txt", "/c/1.txt"], "/c/footer.txt")
        for f in filters:
            for hard in ("box=1", "boxcolor", "borderw", "bordercolor",
                         "shadowcolor", "shadowx", "shadowy"):
                self.assertNotIn(hard, f)

    def test_the_shadow_is_blurred_and_then_made_dense_again(self):
        graph = playout.overlay_graph(
            {"clockPosition": "bottom-right"}, 1920, 1080, 59.94, "null",
            "/f/S.ttf", ["/c/0.txt"], None)
        # Flattened to black with the alpha left alone, so what gets blurred
        # is the SHAPE of the letters.
        self.assertIn("colorchannelmixer=rr=0:gg=0:bb=0,", graph)
        self.assertIn("gblur=", graph)
        # Blurred small and scaled back up: a blur is the expensive filter
        # here and a shadow has no detail to lose.
        self.assertIn("scale=480:270,gblur", graph)
        # Then given back a little opacity, because blurring spreads the
        # alpha thin -- but only a little, or it reads as a smudge.
        self.assertIn("colorchannelmixer=aa=", graph.split("[shadow]")[0])
        # Shadow under, sharp text over.
        self.assertLess(graph.index("[shadow]overlay"), graph.index("[ctext]overlay"))
        self.assertTrue(graph.endswith("format=uyvy422[out]"))

    def test_alpha_chain_builds_a_gain_ffmpeg_will_accept(self):
        # colorchannelmixer refuses aa above 2, so a larger gain has to be
        # chained -- and a gain of 1 must add nothing at all rather than a
        # filter that does nothing.
        self.assertEqual(playout.alpha_chain(1), "")
        self.assertEqual(playout.alpha_chain(2), ",colorchannelmixer=aa=2")
        self.assertEqual(playout.alpha_chain(4),
                         ",colorchannelmixer=aa=2,colorchannelmixer=aa=2")
        self.assertEqual(playout.alpha_chain(3),
                         ",colorchannelmixer=aa=2,colorchannelmixer=aa=1.5")
        self.assertEqual(playout.alpha_chain(0.65), ",colorchannelmixer=aa=0.65")
        for gain in (1, 1.4, 2, 3, 4, 8):
            for part in playout.alpha_chain(gain).split(",")[1:]:
                self.assertLessEqual(float(part.split("=")[-1]), 2.0)

    def test_the_shadow_is_not_heavy_enough_to_smudge(self):
        # A gain of eight looked fine on a 1:1 crop and like a dark smear
        # round the letters on the wall. The browser asks CSS for .65 opacity;
        # this stays near that rather than drifting back up.
        self.assertLessEqual(playout.SHADOW_GAIN, 2.5)

    def test_no_chrome_means_no_graph_at_all(self):
        # Nothing to draw: no second layer, no blur, no compositing, and the
        # caller falls back to a plain -vf chain.
        self.assertIsNone(playout.overlay_graph(
            {}, 1920, 1080, 59.94, "null", "/f/S.ttf"))
        self.assertIsNone(playout.overlay_graph(
            {}, 1920, 1080, 59.94, "null", None, ["/c/0.txt"], "/c/f.txt"))

    def test_the_clock_stacks_above_the_footer_at_any_size(self):
        # The footer grows upward as it gets bigger. Pinning the clock a fixed
        # distance off the bottom put a scaled-up footer straight through the
        # date, which the browser never does because there the footer is a bar
        # and the clock rides on top of it.
        def box(f):
            size = int(f.split(":fontsize=")[1].split(":")[0])
            y = int(f.rsplit("y=", 1)[1])
            return y, y + round(size * 1.35)
        for scale in (1.0, 1.3, 1.6, 2.0):
            filters = playout.overlay_filters(
                {"clockPosition": "bottom-right"}, 1920, 1080, "/f/S.ttf",
                ["/c/0.txt", "/c/1.txt"], "/c/footer.txt", scale=scale)
            date_bottom = box(filters[1])[1]
            footer_top, footer_bottom = box(filters[2])
            self.assertGreater(footer_top, date_bottom,
                               f"clock and footer overlap at scale {scale}")
            self.assertLessEqual(footer_bottom, 1080,
                                 f"footer falls off the frame at scale {scale}")

    def test_the_date_is_set_back_from_the_time(self):
        filters = playout.overlay_filters(
            {"clockPosition": "bottom-right"}, 1920, 1080, "/f/S.ttf",
            ["/c/0.txt", "/c/1.txt"])
        self.assertIn("white@0.92", filters[0])
        self.assertIn("white@0.78", filters[1])
        self.assertGreater(int(filters[0].split(":fontsize=")[1].split(":")[0]),
                           int(filters[1].split(":fontsize=")[1].split(":")[0]))

    def test_overlay_scale_moves_everything_together(self):
        # How big is big enough can only be judged from across the narthex, so
        # it is a knob rather than a number somebody has to edit and rebuild.
        def size_of(f):
            return int(f.split(":fontsize=")[1].split(":")[0])
        plain = playout.overlay_filters({}, 1920, 1080, "/f/S.ttf",
                                        ["/c/0.txt", "/c/1.txt"], "/c/f.txt")
        big = playout.overlay_filters({}, 1920, 1080, "/f/S.ttf",
                                      ["/c/0.txt", "/c/1.txt"], "/c/f.txt", scale=1.5)
        for a, b in zip(plain, big):
            self.assertGreater(size_of(b), size_of(a))

    def test_the_command_line_offers_the_scale(self):
        args = playout.build_parser().parse_args(
            ["--url", "http://x/player?t=1", "--overlay-scale", "1.3"])
        self.assertAlmostEqual(args.overlay_scale, 1.3)
        self.assertAlmostEqual(
            playout.build_parser().parse_args(["--url", "http://x/player?t=1"]).overlay_scale,
            1.0)

    def test_overlay_filters_respect_the_corner(self):
        for corner, expected in (("top-left", "x=58"),
                                 ("top-right", "x=w-tw-58"),
                                 ("bottom-left", "x=58"),
                                 ("bottom-right", "x=w-tw-58")):
            filters = playout.overlay_filters(
                {"clockPosition": corner}, 1920, 1080, "/f/S.ttf", ["/c/0.txt"])
            self.assertIn(":" + expected + ":", filters[0], corner)
        # A bottom clock ends up in the lower half, a top one in the upper.
        low = playout.overlay_filters({"clockPosition": "bottom-left"},
                                      1920, 1080, "/f/S.ttf", ["/c/0.txt"])[0]
        self.assertGreater(int(low.rsplit("y=", 1)[1]), 540)
        high = playout.overlay_filters({"clockPosition": "top-left"},
                                       1920, 1080, "/f/S.ttf", ["/c/0.txt"])[0]
        self.assertLess(int(high.rsplit("y=", 1)[1]), 540)

    def test_a_two_line_clock_sits_above_the_bottom_margin(self):
        # The stylesheet pins the block's bottom edge, so a date line has to
        # push the time UP rather than hang off the bottom of the screen.
        one = playout.overlay_filters({"clockPosition": "bottom-right"},
                                      1920, 1080, "/f/S.ttf", ["/c/0.txt"])
        two = playout.overlay_filters({"clockPosition": "bottom-right"},
                                      1920, 1080, "/f/S.ttf", ["/c/0.txt", "/c/1.txt"])
        self.assertLess(int(two[0].rsplit("y=", 1)[1]),
                        int(one[0].rsplit("y=", 1)[1]))
        # and the last line still clears the bottom of the frame
        self.assertLess(int(two[1].rsplit("y=", 1)[1]) + 21, 1080)

    def test_nothing_is_drawn_when_it_is_switched_off(self):
        # No clock files and no footer: the mode is off, so there is nothing
        # to draw and no filter to add.
        self.assertEqual(playout.overlay_filters({}, 1920, 1080, "/f/S.ttf"), [])
        # And nothing at all without a font, rather than a broken filter chain
        # that takes the whole picture down with it.
        self.assertEqual(
            playout.overlay_filters({}, 1920, 1080, None,
                                    ["/c/0.txt"], "/c/footer.txt"), [])

    def test_text_never_reaches_the_filter_string(self):
        # A colon ends an option and a comma ends a filter, so a footer reading
        # "Sunday: 9:00, 11:00" interpolated into the chain would take the
        # whole picture down. Nothing drawn is ever interpolated -- it all
        # arrives through files -- and the paths that ARE interpolated get
        # escaped.
        filters = playout.overlay_filters({}, 1920, 1080, "/f/S.ttf",
                                          footer_file="/tmp/odd,name:1.txt")
        self.assertEqual(len(filters), 1)
        self.assertIn(r"/tmp/odd\,name\:1.txt", filters[0])

    def test_seconds_for(self):
        self.assertEqual(playout.seconds_for({"kind": "image", "ms": 12000}, 10), 12.0)
        # A video with no duration plays to its own end.
        self.assertIsNone(playout.seconds_for({"kind": "video", "ms": None}, 10))
        # An image with no duration falls back rather than running forever.
        self.assertEqual(playout.seconds_for({"kind": "image", "ms": None}, 10), 10)
        # Nothing is ever so short it cannot be shown.
        self.assertEqual(playout.seconds_for({"kind": "image", "ms": 10}, 10), 0.5)

    def test_input_args_per_kind(self):
        image = playout.input_args({"kind": "image", "ms": 12000}, "/m/a.jpg", 1920, 1080, 30)
        self.assertIn("-loop", image)
        self.assertIn("12.000", image)

        video = playout.input_args({"kind": "video", "ms": None}, "/m/a.mp4", 1920, 1080, 30)
        self.assertEqual(video, ["-i", "/m/a.mp4"])

        # A duration on a video is a CAP: -t must come before -i to trim it.
        capped = playout.input_args({"kind": "video", "ms": 5000}, "/m/a.mp4", 1920, 1080, 30)
        self.assertEqual(capped[:2], ["-t", "5.000"])
        self.assertEqual(capped[-2:], ["-i", "/m/a.mp4"])

    def test_a_missing_asset_becomes_black_rather_than_a_dead_pipe(self):
        args = playout.input_args({"kind": "image", "ms": 8000}, None, 1920, 1080, 30)
        self.assertIn("lavfi", args)
        self.assertIn("color=c=black:s=1920x1080:r=30", args)

    def test_cache_name_ignores_the_token(self):
        # The same asset with a reissued token must hit the same cached file.
        a = playout.cache_name("/api/player/media/7/file?t=one")
        b = playout.cache_name("/api/player/media/7/file?t=two")
        self.assertEqual(a, b)
        self.assertNotEqual(a, playout.cache_name("/api/player/media/8/file"))
        self.assertNotIn("/", a)

    def test_ntsc_rates_are_given_exactly(self):
        # The muxer compares the time base against the mode's own for exact
        # equality, so 59.94 -- which is 60000/1001 = 59.94005994... -- matches
        # nothing, and the card answers "Unsupported video size, framerate or
        # field order!". A bars test written as rate=60000/1001 works while the
        # same mode written as 59.94 does not, which is what makes this worth
        # pinning rather than obvious.
        self.assertEqual(playout.rate_arg(59.94), "60000/1001")
        self.assertEqual(playout.rate_arg(29.97), "30000/1001")
        self.assertEqual(playout.rate_arg(23.98), "24000/1001")
        # The whole-number rates really are whole numbers; leave them alone.
        self.assertEqual(playout.rate_arg(30), "30")
        self.assertEqual(playout.rate_arg(60), "60")
        self.assertEqual(playout.rate_arg(25), "25")

    def test_the_default_mode_reaches_ffmpeg_as_a_rational(self):
        # The default is 1080p59.94, so this is the path that actually runs.
        args = playout.build_parser().parse_args(["--url", "http://x/player?t=1"])
        _, _, fps = playout.parse_mode(args.mode)
        command = playout.outer_command("ffmpeg", "Dev", 1920, 1080, fps)
        self.assertEqual(command[command.index("-r") + 1], "60000/1001")

    def test_no_audio_stream_is_attached(self):
        # The muxer was long believed to need one, and a silent 48 kHz pair was
        # attached for it. Running the same command with -an showed the card
        # behaves identically. The narthex has no speakers, so this is a whole
        # stream, its preroll and its clock removed from the path.
        command = playout.outer_command("ffmpeg", "Dev", 1920, 1080, 59.94)
        self.assertIn("-an", command)
        self.assertNotIn("-c:a", command)
        self.assertFalse([a for a in command if "anullsrc" in a])

    def test_outer_command_defaults_to_the_codec_that_works(self):
        # The muxer takes v210 or a wrapped frame, and refuses everything else
        # -- rawvideo included -- at header-write time. But the two it accepts
        # are not equal: wrapped_avframe passes every check and then puts solid
        # red on the screen at a twentieth of real time. Only v210 shows the
        # picture, and nothing in the logs distinguishes them, so pin it.
        command = playout.outer_command("ffmpeg", "UltraStudio Express Monitor 3G",
                                        1920, 1080, 59.94)
        self.assertEqual(command[command.index("-c:v") + 1], "v210")
        # v210 carries its own pixel format; naming another one contradicts it.
        self.assertNotIn("-pix_fmt", command[command.index("-c:v"):])

    def test_the_escape_hatch_codec_still_carries_its_pixel_format(self):
        # wrapped_avframe has no pixel format of its own, so it needs one --
        # the opposite of v210. Kept working for different hardware.
        command = playout.outer_command("ffmpeg", "Dev", 1920, 1080, 30,
                                        codec="wrapped_avframe")
        tail = command[command.index("-c:v"):]
        self.assertEqual(tail[1], "wrapped_avframe")
        self.assertEqual(tail[tail.index("-pix_fmt") + 1], "uyvy422")

    def test_the_command_line_defaults_to_the_mode_that_locks(self):
        # 1080p30 is legal and plenty of televisions mishandle it; 1080p59.94
        # is the one that always locks. The pair must agree.
        args = playout.build_parser().parse_args(["--url", "http://x/player?t=1"])
        self.assertEqual(args.mode, "1920x1080@59.94")
        self.assertEqual(args.codec, "v210")

    def test_the_mode_is_never_named_on_the_output(self):
        # format_code is a decklink CAPTURE option. An output-only build does
        # not have it, and ffmpeg exits with "Unrecognized option" -- so for a
        # long time it was being quietly absorbed by the capture option table
        # and doing nothing, which read as a mode that had been set. The
        # muxer picks the mode from the stream's size and rate, full stop.
        command = playout.outer_command("ffmpeg", "Dev", 1920, 1080, 59.94)
        self.assertNotIn("-format_code", command)

    def test_outer_command_describes_the_pipe_it_is_actually_fed(self):
        # The input half must keep matching what the feeder writes: raw
        # uyvy422 at exactly the mode's size and rate, or every frame is
        # misread.
        command = playout.outer_command("/x/ffmpeg", "Dev", 1280, 720, 59.94)
        self.assertEqual(command[0], "/x/ffmpeg")
        self.assertEqual(command[-3:], ["-f", "decklink", "Dev"])
        self.assertEqual(command[command.index("-i") + 1], "pipe:0")
        self.assertEqual(command[command.index("-s") + 1], "1280x720")
        self.assertEqual(command[command.index("-r") + 1], "60000/1001")
        # The pipe itself is raw; only the output is wrapped.
        self.assertEqual(command[command.index("-f") + 1], "rawvideo")

    def test_describe_frame(self):
        self.assertEqual(playout.describe_frame(None), "black")
        self.assertEqual(
            playout.describe_frame({"kind": "image", "title": "Notice", "ms": 8000}),
            "image Notice (8000 ms)")
        # A video runs to its natural end, which the plan spells as a null.
        self.assertEqual(
            playout.describe_frame({"kind": "video", "title": "Welcome", "ms": None}),
            "video Welcome (to its end)")
        # A slide out of a PowerPoint says which one it is.
        self.assertIn("page 3", playout.describe_frame(
            {"kind": "image", "title": "Deck", "ms": 5000, "page": 3}))

    def test_plan_changed(self):
        first = {"sourceKey": "awake:schedule:1:1:", "revision": "aaa"}
        # Nothing yet: build and start at once.
        self.assertEqual(playout.plan_changed(None, first), (True, True))
        # Same plan: do nothing.
        self.assertEqual(playout.plan_changed(first, dict(first)), (False, False))
        # An edit within the same airing waits for the current item.
        edited = {"sourceKey": first["sourceKey"], "revision": "bbb"}
        self.assertEqual(playout.plan_changed(first, edited), (True, False))
        # A different entry — or the operating hours flipping — cuts in now.
        elsewhere = {"sourceKey": "dark:schedule:1:1:", "revision": "ccc"}
        self.assertEqual(playout.plan_changed(first, elsewhere), (True, True))


# ── the pipe, with a stub standing in for ffmpeg ────────────────────────────

FAKE_FFMPEG = r"""#!/usr/bin/env python3
# Writes FAKE_FRAMES frames of FAKE_FRAME_SIZE bytes, then optionally a partial
# frame, so the copier's alignment can be checked. FAKE_DELAY paces it the way
# the card paces the real thing, which is what makes an interrupt land in the
# middle rather than after everything has already flushed.
import os, sys, time
size = int(os.environ["FAKE_FRAME_SIZE"])
count = int(os.environ["FAKE_FRAMES"])
tail = int(os.environ.get("FAKE_TAIL", "0"))
delay = float(os.environ.get("FAKE_DELAY", "0"))
for i in range(count):
    sys.stdout.buffer.write(bytes([i % 256]) * size)
    if delay:
        sys.stdout.buffer.flush()
        time.sleep(delay)
if tail:
    sys.stdout.buffer.write(b"\xEE" * tail)
sys.stdout.buffer.flush()
"""


def make_args(**overrides):
    """
    Arguments built by the program's own parser, so a flag added to the command
    line cannot quietly go missing here. Every test that needs a Playout goes
    through this.
    """
    argv = ["--url", "http://127.0.0.1:3010/player?t=tok",
            "--device", "Fake", "--mode", "4x4@30"]
    for name, value in overrides.items():
        argv += ["--" + name.replace("_", "-"), str(value)]
    return playout.build_parser().parse_args(argv)


class FakeOuter:
    """
    Stands in for the long-lived ffmpeg that owns the card.

    Backed by a real file rather than a BytesIO, because frames are written to
    the raw descriptor with os.write and selected on -- a stub with no fileno
    would exercise none of that. A regular file is always ready for writing and
    never short-writes, which is the "card keeping up" case; the stall is
    covered separately.
    """

    def __init__(self, path):
        self.stdin = open(path, "wb")
        self.path = path
        self.alive = True
        self.terminated = 0
        self.killed = 0
        self.waited = 0

    def poll(self):
        return None if self.alive else 1

    def terminate(self):
        self.terminated += 1
        self.alive = False

    def kill(self):
        self.killed += 1
        self.alive = False

    def wait(self, timeout=None):
        self.waited += 1
        return 0

    def written(self):
        """Bytes that reached the 'card'."""
        return os.path.getsize(self.path)


class WakeOnLan(unittest.TestCase):
    """
    Waking the television, which only this machine can do: the app reaches the
    network through Docker Desktop's NAT and a broadcast does not survive it.
    """

    def setUp(self):
        args = make_args(ffmpeg=sys.executable,
                         cache=os.path.join(tempfile.mkdtemp(), "cache"))
        self.playout = playout.Playout(args)
        self.woken = []
        self.playout.wake_tv = lambda mac: self.woken.append(mac)

    def plan(self, on, mac="AA:BB:CC:DD:EE:FF"):
        return {"power": {"on": on, "wakeMac": mac}, "revision": "r"}

    def test_the_packet_is_six_ff_bytes_then_the_mac_sixteen_times(self):
        packet = playout.magic_packet("AA:BB:CC:DD:EE:FF")
        self.assertEqual(len(packet), 102)
        self.assertEqual(packet[:6], b"\xff" * 6)
        self.assertEqual(packet[6:12], bytes.fromhex("aabbccddeeff"))
        self.assertEqual(packet[-6:], bytes.fromhex("aabbccddeeff"))
        # Separators are a matter of taste; the bytes are not.
        for form in ("aa-bb-cc-dd-ee-ff", "aabbccddeeff", "AA:BB:CC:DD:EE:FF"):
            self.assertEqual(playout.magic_packet(form), packet)

    def test_a_bad_mac_is_refused_rather_than_broadcast(self):
        # 102 bytes of nonsense onto the LAN helps nobody, and a typo in a
        # settings field should not become network traffic.
        for bad in ("", "nope", "aa:bb:cc:dd:ee", "aa:bb:cc:dd:ee:ff:00"):
            with self.assertRaises(ValueError):
                playout.magic_packet(bad)

    def test_it_broadcasts_rather_than_addressing_the_set(self):
        # A television that has been off for hours has dropped out of the
        # router's ARP table, so a directed packet has nowhere to go.
        sent = []
        playout.wake("aabbccddeeff", send=lambda data, addr: sent.append(addr))
        self.assertTrue(all(host == "255.255.255.255" for host, _ in sent))
        self.assertEqual(sorted(port for _, port in sent), [7, 9])

    def test_opening_wakes_the_television(self):
        self.playout.maybe_wake(self.plan(False))   # first plan: closed
        self.playout.maybe_wake(self.plan(True))    # the narthex opens
        self.assertEqual(self.woken, ["AA:BB:CC:DD:EE:FF"])

    def test_it_fires_on_the_edge_and_not_on_every_poll(self):
        # The plan says "on" every ten seconds all day. Waking each time would
        # nudge a set that is already awake, and the first thing anybody would
        # notice is the television turning itself off.
        self.playout.maybe_wake(self.plan(False))
        for _ in range(5):
            self.playout.maybe_wake(self.plan(True))
        self.assertEqual(len(self.woken), 1)

    def test_starting_up_with_the_screen_already_on_sends_nothing(self):
        # Restarting the script at nine on a Sunday, mid-service, must not
        # send anything: the first plan is not an edge.
        for _ in range(3):
            self.playout.maybe_wake(self.plan(True))
        self.assertEqual(self.woken, [])

    def test_closing_then_opening_again_wakes_it_again(self):
        self.playout.maybe_wake(self.plan(True))
        self.playout.maybe_wake(self.plan(False))
        self.playout.maybe_wake(self.plan(True))
        self.assertEqual(len(self.woken), 1)

    def test_no_mac_configured_means_no_packet(self):
        self.playout.maybe_wake(self.plan(False, mac=""))
        self.playout.maybe_wake(self.plan(True, mac=""))
        self.assertEqual(self.woken, [])

    def test_a_failure_to_send_does_not_wedge_the_edge(self):
        # If the send raises and the state were recorded afterwards, every
        # later poll would look like an edge and retry forever.
        def explode(mac):
            raise OSError("network is down")
        self.playout.wake_tv = explode
        self.playout.maybe_wake(self.plan(False))
        self.playout.maybe_wake(self.plan(True))     # raises internally
        self.playout.wake_tv = lambda mac: self.woken.append(mac)
        self.playout.maybe_wake(self.plan(True))     # no longer an edge
        self.assertEqual(self.woken, [])


class StuckOuter:
    """A card that took the mode and then stopped draining its pipe."""

    def __init__(self, write_fd):
        self.stdin = os.fdopen(write_fd, "wb", buffering=0)
        self.killed = 0
        self.alive = True

    def poll(self):
        return None if self.alive else 1

    def kill(self):
        self.killed += 1
        self.alive = False

    def terminate(self):
        self.kill()

    def wait(self, timeout=None):
        return 0


class PipeMechanics(unittest.TestCase):
    FRAME = 32  # a tiny "frame" keeps the test instant

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.fake = os.path.join(self.tmp, "fake-ffmpeg")
        with open(self.fake, "w") as handle:
            handle.write(FAKE_FFMPEG)
        os.chmod(self.fake, 0o755)

        args = make_args(ffmpeg=self.fake, cache=os.path.join(self.tmp, "cache"))
        self.playout = playout.Playout(args)
        self.playout.frame_size = self.FRAME
        self.playout.outer = FakeOuter(os.path.join(self.tmp, "card"))

    def run_play(self, frames, tail=0, interrupt_after=None, delay=0):
        os.environ["FAKE_FRAME_SIZE"] = str(self.FRAME)
        os.environ["FAKE_FRAMES"] = str(frames)
        os.environ["FAKE_TAIL"] = str(tail)
        os.environ["FAKE_DELAY"] = str(delay)

        if interrupt_after is not None:
            def trip():
                # Let some frames through, then ask for a cut.
                deadline = time.time() + 10
                while (self.playout.outer.written() < interrupt_after * self.FRAME
                       and time.time() < deadline):
                    time.sleep(0.001)
                self.playout.interrupt.set()
            threading.Thread(target=trip, daemon=True).start()

        self.playout.play({"kind": "image", "ms": 1000, "fit": "contain", "url": None})
        return self.playout.outer.written()

    def test_the_signal_handler_never_touches_the_pipe(self):
        # stop() is a signal handler: it runs between two bytecodes of whatever
        # the main thread was doing, which is usually the write in play().
        # Closing the BufferedWriter from there raises "RuntimeError: reentrant
        # call", which kills the interpreter before anything is cleaned up and
        # leaves the ffmpeg holding the card -- after which every later run
        # dies on "Could not enable video output!". So the handler must signal
        # the process and leave the IO alone.
        self.playout.stop()
        self.assertFalse(self.playout.outer.stdin.closed,
                         "stop() closed the pipe it may be interrupting")
        self.assertEqual(self.playout.outer.terminated, 1)
        self.assertTrue(self.playout.stopping.is_set())
        self.assertTrue(self.playout.interrupt.is_set())

    def test_the_card_is_released_on_the_way_out(self):
        # The other half: something still has to close the pipe and reap the
        # process, on the main thread, however the run ended.
        self.playout.close_outer()
        self.assertTrue(self.playout.outer.stdin.closed)
        self.assertGreaterEqual(self.playout.outer.terminated, 1)
        self.assertEqual(self.playout.outer.waited, 1)

    def test_a_write_to_a_terminated_device_ends_the_item_quietly(self):
        # What play() sees once stop() has signalled the outer: the write
        # fails, and that is an expected ending rather than a crash.
        self.playout.outer.stdin.close()
        os.environ["FAKE_FRAME_SIZE"] = str(self.FRAME)
        os.environ["FAKE_FRAMES"] = "3"
        os.environ["FAKE_TAIL"] = "0"
        os.environ["FAKE_DELAY"] = "0"
        self.assertFalse(self.playout.play(
            {"kind": "image", "ms": 1000, "fit": "contain", "url": None}))

    def test_whole_items_are_forwarded_frame_for_frame(self):
        self.assertEqual(self.run_play(frames=5), 5 * self.FRAME)

    def test_a_partial_trailing_frame_is_never_forwarded(self):
        # The single most damaging failure: half a frame in the pipe shifts
        # every frame after it and the picture tears until a restart.
        written = self.run_play(frames=4, tail=self.FRAME // 2)
        self.assertEqual(written, 4 * self.FRAME)
        self.assertEqual(written % self.FRAME, 0)

    def test_an_interrupted_item_still_ends_on_a_frame_boundary(self):
        # Paced like the card paces it, so the cut genuinely lands mid-item.
        written = self.run_play(frames=400, interrupt_after=3, delay=0.005)
        self.assertEqual(written % self.FRAME, 0, "cut mid-frame — the picture would tear")
        self.assertGreater(written, 0)
        self.assertLess(written, 400 * self.FRAME)

    def test_a_card_that_stops_taking_frames_is_given_up_on(self):
        # The real failure this guards. A DeckLink that underruns stops its
        # scheduler and ffmpeg's muxer never restarts it, so the pipe fills and
        # the write never returns. Because the frame loop only tests for an
        # interrupt BETWEEN frames, the whole program stops with it: the screen
        # holds one frame, a new schedule cannot cut in, and an emergency
        # message never arrives.
        #
        # A full pipe with nothing reading it reproduces that exactly.
        read_fd, write_fd = os.pipe()
        stuck = StuckOuter(write_fd)
        self.playout.outer = stuck
        playout.STALL_SECONDS, saved = 0.4, playout.STALL_SECONDS
        try:
            started = time.time()
            ok = self.playout.write_frame(b"\x00" * (1024 * 1024))
            waited = time.time() - started
        finally:
            playout.STALL_SECONDS = saved
            os.close(read_fd)
            try:
                os.close(write_fd)
            except OSError:
                pass

        self.assertFalse(ok, "a stuck card must end the item, not hang")
        self.assertLess(waited, 5, "it waited far past the stall limit")
        self.assertGreaterEqual(waited, 0.4, "it gave up before the limit")
        self.assertEqual(stuck.killed, 1,
                         "a stuck card must be killed so the run loop reopens it")

    def test_a_slow_card_is_not_mistaken_for_a_stuck_one(self):
        # Progress resets the clock: a card taking frames slowly is still
        # working, and restarting it would be the worse answer.
        read_fd, write_fd = os.pipe()
        stuck = StuckOuter(write_fd)
        self.playout.outer = stuck
        playout.STALL_SECONDS, saved = 0.4, playout.STALL_SECONDS

        # A pipe holds 64 KiB, so a 192 KiB frame needs three rounds. Drain
        # generously often enough to finish, at 0.25s between reads -- slower
        # than a frame interval, but never silent for the whole 0.4s limit.
        def drain():
            for _ in range(12):
                time.sleep(0.25)
                try:
                    if not os.read(read_fd, 64 * 1024):
                        return
                except OSError:
                    return
        threading.Thread(target=drain, daemon=True).start()
        try:
            ok = self.playout.write_frame(b"\x00" * (192 * 1024))
        finally:
            playout.STALL_SECONDS = saved
            os.close(read_fd)
            try:
                os.close(write_fd)
            except OSError:
                pass
        self.assertTrue(ok, "a slow but living card was given up on")
        self.assertEqual(stuck.killed, 0)

    def test_a_dead_device_is_reported_rather_than_looping_forever(self):
        self.playout.outer.alive = False
        os.environ.update(FAKE_FRAME_SIZE=str(self.FRAME), FAKE_FRAMES="2", FAKE_TAIL="0")
        ok = self.playout.play({"kind": "image", "ms": 1000, "fit": "contain", "url": None})
        self.assertFalse(ok)


class FrameSelection(unittest.TestCase):
    def make(self, plan):
        # These tests only ask frames_now() what it would play, so any real
        # executable satisfies the startup check without ever being run.
        args = make_args(ffmpeg=sys.executable,
                         cache=os.path.join(tempfile.mkdtemp(), "cache"))
        instance = playout.Playout(args)
        instance.plan = plan
        return instance

    def test_no_plan_yet_shows_black(self):
        self.assertEqual(self.make(None).frames_now(), [None])

    def test_outside_opening_hours_shows_black_whatever_is_scheduled(self):
        instance = self.make({
            "power": {"on": False},
            "frames": [{"kind": "image", "url": "/a", "ms": 1000}],
        })
        self.assertEqual(instance.frames_now(), [None])

    def test_an_empty_playlist_shows_black(self):
        instance = self.make({"power": {"on": True}, "frames": []})
        self.assertEqual(instance.frames_now(), [None])

    def test_frames_are_played_in_order(self):
        frames = [{"kind": "image", "url": "/a"}, {"kind": "video", "url": "/b"}]
        instance = self.make({"power": {"on": True}, "frames": frames})
        self.assertEqual(instance.frames_now(), frames)

    def test_a_plan_with_no_power_block_is_treated_as_awake(self):
        # Defensive: an older server, or a cached plan from before the
        # operating-hours feature, must not black the screen out.
        frames = [{"kind": "image", "url": "/a"}]
        instance = self.make({"frames": frames})
        self.assertEqual(instance.frames_now(), frames)


# What `ffmpeg -sinks decklink` prints with two of the same unit attached:
# fftools prints "<device_name> [<description>] (<media types>)", and the
# decklink device sets device_name to the unit's handle, description to the
# driver's display name -- which numbers identical models.
TWO_SINKS = (
    "Auto-detected sinks for decklink:\n"
    "  41:00000000:00a1b2c3 [UltraStudio Express Monitor 3G (1)] (video)\n"
    "  42:00000000:00d4e5f6 [UltraStudio Express Monitor 3G (2)] (video)\n"
)


class ChoosingTheCard(unittest.TestCase):
    def setUp(self):
        self.cards = playout.parse_sinks(TWO_SINKS)

    def test_the_listing_gives_each_card_its_handle_and_name(self):
        self.assertEqual(self.cards, [
            {"id": "41:00000000:00a1b2c3", "name": "UltraStudio Express Monitor 3G (1)"},
            {"id": "42:00000000:00d4e5f6", "name": "UltraStudio Express Monitor 3G (2)"},
        ])

    def test_lines_that_are_not_cards_are_ignored(self):
        self.assertEqual(playout.parse_sinks("Auto-detected sinks for decklink:\n"), [])
        self.assertEqual(playout.parse_sinks("Cannot list sinks: Not implemented\n"), [])

    def test_a_card_is_found_by_its_handle(self):
        self.assertEqual(playout.resolve_device("42:00000000:00d4e5f6", self.cards),
                         self.cards[1])

    def test_a_name_shared_by_two_cards_is_refused_rather_than_guessed(self):
        # The old configuration: before the second unit, this name was unique.
        # ffmpeg would now take whichever the driver lists first, or neither.
        with self.assertRaises(playout.DeviceError) as caught:
            playout.resolve_device("UltraStudio Express Monitor 3G", self.cards)
        message = str(caught.exception)
        self.assertIn("41:00000000:00a1b2c3", message)
        self.assertIn("42:00000000:00d4e5f6", message)
        self.assertIn("--identify", message)

    def test_the_numbered_name_still_works_but_resolves_to_the_handle(self):
        # "(2)" follows plug-in order and can swap; the handle does not, so the
        # handle is what reaches ffmpeg.
        self.assertEqual(
            playout.resolve_device("UltraStudio Express Monitor 3G (2)", self.cards)["id"],
            "42:00000000:00d4e5f6")

    def test_a_unique_name_is_enough(self):
        cards = playout.parse_sinks(
            "  41:00000000:00a1b2c3 [UltraStudio Express Monitor 3G] (video)\n"
            "  77:00000000:00999999 [UltraStudio Mini Monitor] (video)\n")
        self.assertEqual(playout.resolve_device("UltraStudio Mini Monitor", cards)["id"],
                         "77:00000000:00999999")
        self.assertEqual(playout.resolve_device("UltraStudio Express Monitor 3G", cards)["id"],
                         "41:00000000:00a1b2c3")

    def test_an_unknown_card_names_the_ones_that_are_there(self):
        with self.assertRaises(playout.DeviceError) as caught:
            playout.resolve_device("DeckLink Mini Monitor", self.cards)
        self.assertIn("UltraStudio Express Monitor 3G (1)", str(caught.exception))

    def test_no_cards_at_all_says_so(self):
        with self.assertRaises(playout.DeviceError) as caught:
            playout.resolve_device("anything", [])
        self.assertIn("No Blackmagic output", str(caught.exception))

    def test_a_listing_that_could_not_be_had_passes_the_name_through(self):
        # An ffmpeg that cannot list must not stop a name that would have
        # worked; ffmpeg itself is still the judge.
        self.assertEqual(playout.resolve_device("X", None), {"id": "X", "name": "X"})

    def test_listing_failure_is_none_not_a_crash(self):
        def explode(command):
            raise OSError("no such file")
        self.assertIsNone(playout.list_sinks("/nope/ffmpeg", run=explode))
        self.assertEqual(len(playout.list_sinks("ffmpeg", run=lambda c: TWO_SINKS)), 2)

    def test_identify_drives_the_chosen_card_and_stops_by_itself(self):
        command = playout.identify_command("ffmpeg", "42:00000000:00d4e5f6",
                                           1920, 1080, 59.94, 30)
        self.assertEqual(command[-3:], ["-f", "decklink", "42:00000000:00d4e5f6"])
        self.assertIn("testsrc2=size=1920x1080:rate=60000/1001", command)
        self.assertEqual(command[command.index("-t") + 1], "30")
        self.assertEqual(command[command.index("-c:v") + 1], "v210")

    def test_identify_labels_the_picture_only_through_a_file(self):
        command = playout.identify_command("ffmpeg", "dev", 1920, 1080, 59.94, 30,
                                           font="/f.ttf", label_file="/tmp/a:b.txt")
        graph = command[command.index("-vf") + 1]
        self.assertIn("textfile=/tmp/a\\:b.txt", graph)
        self.assertNotIn(":text=", graph)

    # ── the remembered card ────────────────────────────────────────────────

    A = {"id": "41:00000000:00a1b2c3", "name": "UltraStudio Express Monitor 3G (1)"}
    B = {"id": "42:00000000:00d4e5f6", "name": "UltraStudio Express Monitor 3G (2)"}

    def test_a_choice_is_saved_and_read_back(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "deep", "device.json")
            self.assertIsNone(playout.load_choice(path))
            playout.save_choice(path, self.B)
            self.assertEqual(playout.load_choice(path), self.B)
            with open(path, "w") as handle:
                handle.write("not json")
            self.assertIsNone(playout.load_choice(path))

    def test_the_remembered_card_is_used_when_no_device_is_given(self):
        self.assertEqual(playout.pick_device(None, self.cards, self.B), self.B)

    def test_the_remembered_card_settles_a_name_two_cards_share(self):
        # The LaunchAgent written before the second unit arrived.
        self.assertEqual(
            playout.pick_device("UltraStudio Express Monitor 3G", self.cards, self.B),
            self.B)

    def test_an_id_on_the_command_line_outranks_the_remembered_card(self):
        self.assertEqual(playout.pick_device(self.A["id"], self.cards, self.B), self.A)

    def test_a_name_that_is_another_card_outranks_the_remembered_one(self):
        self.assertEqual(
            playout.pick_device("UltraStudio Express Monitor 3G (1)", self.cards, self.B),
            self.A)

    def test_a_remembered_card_that_is_gone_is_never_swapped_for_another(self):
        with self.assertRaises(playout.DeviceError) as caught:
            playout.pick_device(None, [self.A], self.B)
        self.assertIn("--choose-device", str(caught.exception))
        self.assertIn(self.B["id"], str(caught.exception))

    # The cards as the church Mac has them: labelled in Desktop Video Setup.
    LABELLED = [{"id": "112:6925c4f0:00000000", "name": "Narthex TV"},
                {"id": "112:77a995a0:00000000", "name": "ConfMon"}]

    def test_a_device_name_no_card_has_any_more_goes_to_the_remembered_card(self):
        self.assertEqual(
            playout.pick_device("UltraStudio Express Monitor 3G", self.LABELLED,
                                self.LABELLED[0]),
            self.LABELLED[0])

    def test_a_name_no_card_has_and_nothing_remembered_says_how_to_choose(self):
        with self.assertRaises(playout.DeviceError) as caught:
            playout.pick_device(None, self.LABELLED, None)
        self.assertIn("--choose-device", str(caught.exception))

    def test_a_labelled_card_whose_id_moved_is_found_by_its_label(self):
        moved = [{"id": "113:6925c4f0:00000000", "name": "Narthex TV"}, self.LABELLED[1]]
        self.assertEqual(playout.pick_device(None, moved, self.LABELLED[0]), moved[0])

    def test_a_driver_numbered_name_is_never_followed_to_another_id(self):
        swapped = [{"id": "99:0:0", "name": self.B["name"]}]
        with self.assertRaises(playout.DeviceError):
            playout.pick_device(None, swapped, self.B)

    def test_with_nothing_remembered_two_cards_are_still_refused(self):
        with self.assertRaises(playout.DeviceError) as caught:
            playout.pick_device(None, self.cards, None)
        self.assertIn("--choose-device", str(caught.exception))

    def test_one_card_and_nothing_remembered_just_works(self):
        self.assertEqual(playout.pick_device(None, [self.A], None), self.A)

    def test_an_unlistable_ffmpeg_is_handed_the_remembered_id(self):
        self.assertEqual(playout.pick_device(None, None, self.B)["id"], self.B["id"])

    def choose(self, answers, sinks=TWO_SINKS, drawtext=True, dead=()):
        """Run --choose-device against a stand-in ffmpeg; returns what happened."""
        started, said = [], []

        class Pattern:
            def __init__(self, command, stdin=None):
                self.command = command
                self.stdin = stdin
                self.stopped = False
                started.append(self)
            def poll(self):
                return 1 if (self.stopped or self.command[-1] in dead) else None
            def terminate(self):
                self.stopped = True
            def wait(self, timeout=None):
                return 0

        replies = iter(answers)
        with tempfile.TemporaryDirectory() as folder:
            args = playout.build_parser().parse_args([
                "--choose-device", "--mode", "4x4@30",
                "--device-file", os.path.join(folder, "device.json"),
                "--cache", os.path.join(folder, "cache")])
            with mock.patch.object(playout, "which_ffmpeg", lambda name: "ffmpeg"), \
                 mock.patch.object(playout, "list_sinks", lambda f: playout.parse_sinks(sinks)), \
                 mock.patch.object(playout, "has_filter", lambda f, n: drawtext), \
                 mock.patch.object(playout, "find_font", lambda: "/font.ttf"):
                code = playout.choose_device(args, ask=lambda prompt: next(replies),
                                             start=Pattern, settle=0, out=said.append)
            return code, playout.load_choice(args.device_file), started, "\n".join(said)

    def test_choosing_lights_every_card_and_remembers_the_answer(self):
        code, saved, started, _ = self.choose(["7", "2"])
        self.assertEqual(code, 0)
        self.assertEqual(saved, self.B)
        self.assertEqual([p.command[-1] for p in started], [self.A["id"], self.B["id"]])
        # Until answered, not for thirty seconds; and both cards are let go.
        self.assertNotIn("-t", started[0].command)
        # A pattern that could read the terminal would swallow the answer.
        self.assertTrue(all(p.stdin is subprocess.DEVNULL for p in started))
        self.assertTrue(all(p.stopped for p in started))

    def test_cancelling_changes_nothing_and_releases_the_cards(self):
        code, saved, started, _ = self.choose(["q"])
        self.assertEqual(code, 1)
        self.assertIsNone(saved)
        self.assertTrue(all(p.stopped for p in started))

    def test_a_card_something_else_holds_is_pointed_out(self):
        _, _, _, said = self.choose(["1"], dead=(self.B["id"],))
        self.assertIn("launchctl unload", said)

    def test_a_single_card_is_remembered_without_asking(self):
        code, saved, started, _ = self.choose(
            [], sinks="  41:00000000:00a1b2c3 [UltraStudio Express Monitor 3G] (video)\n")
        self.assertEqual((code, started), (0, []))
        self.assertEqual(saved["id"], self.A["id"])

    def test_without_a_label_the_cards_light_one_at_a_time(self):
        code, saved, started, _ = self.choose(["n", "y"], drawtext=False)
        self.assertEqual(code, 0)
        self.assertEqual(saved, self.B)
        self.assertNotIn("-vf", started[0].command)
        self.assertTrue(all(p.stopped for p in started))

    def test_the_command_line_offers_listing_and_identifying(self):
        args = playout.build_parser().parse_args(["--list-devices"])
        self.assertTrue(args.list_devices)
        self.assertIsNone(args.url)
        args = playout.build_parser().parse_args(["--identify", "42:00000000:00d4e5f6"])
        self.assertEqual(args.identify, "42:00000000:00d4e5f6")


if __name__ == "__main__":
    unittest.main(verbosity=2)


class TakeoverHandling(unittest.TestCase):
    """An emergency needs no special case in the frame loop — the server puts
    the rendered message in `frames` and forces power.on — but it must not be
    hidden by the operating hours, and it must be reported."""

    def make(self, plan):
        # These tests only ask frames_now() what it would play, so any real
        # executable satisfies the startup check without ever being run.
        args = make_args(ffmpeg=sys.executable,
                         cache=os.path.join(tempfile.mkdtemp(), "cache"))
        instance = playout.Playout(args)
        instance.plan = plan
        return instance

    def test_an_emergency_outside_hours_is_still_shown(self):
        frame = {"kind": "image", "url": "/api/player/takeover/123.jpg", "ms": 30000}
        # The server forces power.on for a takeover; this asserts we honour it
        # rather than blacking the screen out on the hours.
        instance = self.make({
            "power": {"on": True},
            "takeover": {"active": True, "headline": "EVACUATE"},
            "frames": [frame],
        })
        self.assertEqual(instance.frames_now(), [frame])

    def test_an_emergency_that_failed_to_render_goes_black_not_stale(self):
        # Better a black screen during an evacuation than last week's notices.
        instance = self.make({
            "power": {"on": True},
            "takeover": {"active": True, "headline": "EVACUATE"},
            "frames": [],
        })
        self.assertEqual(instance.frames_now(), [None])

    def test_takeover_active_reads_the_plan_defensively(self):
        self.assertFalse(playout.Playout.takeover_active(None))
        self.assertFalse(playout.Playout.takeover_active({}))
        self.assertFalse(playout.Playout.takeover_active({"takeover": {"active": False}}))
        self.assertTrue(playout.Playout.takeover_active({"takeover": {"active": True}}))
