#!/usr/bin/env python3
"""
Generate crisp 128x128 anti-aliased PNG icons for Discord Application Emojis.
Uses 4x supersampling (512x512 canvas -> LANCZOS downscale to 128x128).
"""

import math
import os
from PIL import Image, ImageDraw

OUT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "assets", "icons")
os.makedirs(OUT_DIR, exist_ok=True)

SIZE = 512
FINAL_SIZE = 128

WHITE = (242, 243, 245, 255)      # #F2F3F5 (Discord light text)
MUTED = (181, 186, 193, 255)      # #B5BAC1 (subtle gray for inactive)
HEART = (255, 77, 109, 255)       # #FF4D6D (modern coral red)
YT_RED = (255, 0, 51, 255)        # #FF0033 (YouTube red)
SP_GREEN = (29, 185, 84, 255)     # #1DB954 (Spotify green)
SC_ORANGE = (255, 85, 0, 255)     # #FF5500 (SoundCloud orange)
CHECK_GREEN = (35, 165, 90, 255)  # #23A55A (Discord green)
DARK = (30, 31, 34, 255)


def new_canvas():
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    return img, ImageDraw.Draw(img)


def save_icon(img, name):
    out = img.resize((FINAL_SIZE, FINAL_SIZE), Image.Resampling.LANCZOS)
    path = os.path.join(OUT_DIR, f"{name}.png")
    out.save(path, "PNG", optimize=True)


def draw_rounded_line(draw, p1, p2, width, color):
    draw.line([p1, p2], fill=color, width=width)
    r = width / 2
    for x, y in (p1, p2):
        draw.ellipse([x - r, y - r, x + r, y + r], fill=color)


def draw_thick_arc(draw, bbox, start_deg, end_deg, width, color, cap=True):
    """Draw a smooth thick arc with rounded endcaps."""
    x0, y0, x1, y1 = bbox
    cx = (x0 + x1) / 2
    cy = (y0 + y1) / 2
    rx = (x1 - x0) / 2
    ry = (y1 - y0) / 2
    steps = max(48, int(abs(end_deg - start_deg) * 1.2))
    pts = []
    for i in range(steps + 1):
        ang = math.radians(start_deg + (end_deg - start_deg) * i / steps)
        pts.append((cx + rx * math.cos(ang), cy + ry * math.sin(ang)))
    for i in range(len(pts) - 1):
        draw.line([pts[i], pts[i + 1]], fill=color, width=width)
    r = width / 2
    if cap:
        for x, y in (pts[0], pts[-1]):
            draw.ellipse([x - r, y - r, x + r, y + r], fill=color)
    # smooth joints
    for x, y in pts[1:-1]:
        draw.ellipse([x - r, y - r, x + r, y + r], fill=color)


def draw_rounded_triangle(draw, pts, radius, color):
    """Draw a filled triangle with rounded corners."""
    # Draw inner shrunk polygon + circles at vertices + thick edges
    # Simple and very clean: draw polygon and circles at vertices with inset
    cx = sum(p[0] for p in pts) / 3
    cy = sum(p[1] for p in pts) / 3
    inset = []
    for x, y in pts:
        vx, vy = cx - x, cy - y
        dist = math.hypot(vx, vy)
        inset.append((x + vx / dist * radius, y + vy / dist * radius))
    draw.polygon(inset, fill=color)
    for i in range(3):
        draw_rounded_line(draw, inset[i], inset[(i + 1) % 3], int(radius * 2), color)


def make_play():
    img, d = new_canvas()
    draw_rounded_triangle(d, [(135, 86), (135, 426), (415, 256)], 26, WHITE)
    save_icon(img, "mb_play")


def make_pause():
    img, d = new_canvas()
    d.rounded_rectangle([120, 96, 218, 416], radius=28, fill=WHITE)
    d.rounded_rectangle([294, 96, 392, 416], radius=28, fill=WHITE)
    save_icon(img, "mb_pause")


def make_stop():
    img, d = new_canvas()
    d.rounded_rectangle([112, 112, 400, 400], radius=44, fill=WHITE)
    save_icon(img, "mb_stop")


def make_skip():
    img, d = new_canvas()
    draw_rounded_triangle(d, [(96, 108), (96, 404), (318, 256)], 22, WHITE)
    d.rounded_rectangle([344, 108, 416, 404], radius=26, fill=WHITE)
    save_icon(img, "mb_skip")


def make_seek_back():
    img, d = new_canvas()
    draw_rounded_triangle(d, [(250, 120), (250, 392), (76, 256)], 20, WHITE)
    draw_rounded_triangle(d, [(430, 120), (430, 392), (256, 256)], 20, WHITE)
    save_icon(img, "mb_seek_back")


def make_seek_forward():
    img, d = new_canvas()
    draw_rounded_triangle(d, [(82, 120), (82, 392), (256, 256)], 20, WHITE)
    draw_rounded_triangle(d, [(262, 120), (262, 392), (436, 256)], 20, WHITE)
    save_icon(img, "mb_seek_forward")


def draw_speaker(d, color=WHITE, offset_x=0):
    # Speaker box
    d.rounded_rectangle([72 + offset_x, 192, 168 + offset_x, 320], radius=22, fill=color)
    # Speaker cone
    pts = [
        (140 + offset_x, 192),
        (268 + offset_x, 102),
        (268 + offset_x, 410),
        (140 + offset_x, 320),
    ]
    d.polygon(pts, fill=color)
    d.rounded_rectangle([244 + offset_x, 102, 276 + offset_x, 410], radius=16, fill=color)


def make_volume():
    img, d = new_canvas()
    draw_speaker(d, WHITE, offset_x=-8)
    draw_thick_arc(d, [215, 166, 365, 346], -52, 52, 34, WHITE)
    draw_thick_arc(d, [205, 96, 440, 416], -54, 54, 34, WHITE)
    save_icon(img, "mb_volume")


def make_mute():
    img, d = new_canvas()
    draw_speaker(d, WHITE, offset_x=-8)
    draw_rounded_line(d, (324, 192), (436, 320), 36, WHITE)
    draw_rounded_line(d, (436, 192), (324, 320), 36, WHITE)
    save_icon(img, "mb_mute")


def draw_loop_base(d, color):
    w = 36
    # Top horizontal bar + left curve down
    draw_rounded_line(d, (150, 140), (350, 140), w, color)
    draw_thick_arc(d, [86, 140, 214, 268], 180, 270, w, color)
    draw_rounded_line(d, (86, 204), (86, 242), w, color)
    # Top-right arrowhead
    draw_rounded_triangle(d, [(338, 76), (338, 204), (430, 140)], 12, color)

    # Bottom horizontal bar + right curve up
    draw_rounded_line(d, (162, 372), (362, 372), w, color)
    draw_thick_arc(d, [298, 244, 426, 372], 0, 90, w, color)
    draw_rounded_line(d, (426, 270), (426, 308), w, color)
    # Bottom-left arrowhead
    draw_rounded_triangle(d, [(174, 308), (174, 436), (82, 372)], 12, color)


def make_loop_queue():
    img, d = new_canvas()
    draw_loop_base(d, WHITE)
    save_icon(img, "mb_loop_queue")


def make_loop_off():
    img, d = new_canvas()
    draw_loop_base(d, MUTED)
    save_icon(img, "mb_loop_off")


def make_loop_track():
    img, d = new_canvas()
    draw_loop_base(d, WHITE)
    # Crisp "1" in the center
    draw_rounded_line(d, (256, 200), (256, 312), 34, WHITE)
    draw_rounded_line(d, (226, 224), (256, 200), 30, WHITE)
    draw_rounded_line(d, (224, 312), (288, 312), 30, WHITE)
    save_icon(img, "mb_loop_track")


def make_shuffle():
    img, d = new_canvas()
    w = 36
    # Path 1: top-left to bottom-right
    draw_rounded_line(d, (82, 152), (168, 152), w, WHITE)
    draw_rounded_line(d, (168, 152), (316, 360), w, WHITE)
    draw_rounded_line(d, (316, 360), (366, 360), w, WHITE)
    draw_rounded_triangle(d, [(352, 298), (352, 422), (438, 360)], 12, WHITE)

    # Path 2: bottom-left to top-right
    draw_rounded_line(d, (82, 360), (168, 360), w, WHITE)
    draw_rounded_line(d, (168, 360), (316, 152), w, WHITE)
    draw_rounded_line(d, (316, 152), (366, 152), w, WHITE)
    draw_rounded_triangle(d, [(352, 90), (352, 214), (438, 152)], 12, WHITE)
    save_icon(img, "mb_shuffle")


def make_queue():
    img, d = new_canvas()
    w = 38
    draw_rounded_line(d, (88, 134), (424, 134), w, WHITE)
    draw_rounded_line(d, (88, 240), (424, 240), w, WHITE)
    draw_rounded_line(d, (88, 346), (286, 346), w, WHITE)
    # Small play triangle on bottom-right
    draw_rounded_triangle(d, [(338, 298), (338, 412), (428, 355)], 12, WHITE)
    save_icon(img, "mb_queue")


def make_autoplay():
    """Smooth parametric infinity (lemniscate) icon for Autoplay."""
    img, d = new_canvas()
    w = 38
    r = w / 2
    a = 186.0
    steps = 240
    pts = []
    for i in range(steps + 1):
        t = 2 * math.pi * i / steps
        denom = 1.0 + math.sin(t) ** 2
        x = 256.0 + (a * math.cos(t)) / denom
        y = 256.0 + (a * math.sin(t) * math.cos(t) * 1.45) / denom
        pts.append((x, y))
    for i in range(len(pts) - 1):
        d.line([pts[i], pts[i + 1]], fill=WHITE, width=w)
    for x, y in pts:
        d.ellipse([x - r, y - r, x + r, y + r], fill=WHITE)
    save_icon(img, "mb_autoplay")


def make_lyrics():
    """Clean microphone icon for Lyrics."""
    img, d = new_canvas()
    # Mic capsule
    d.rounded_rectangle([192, 76, 320, 276], radius=64, fill=WHITE)
    # Mic cradle arc
    draw_thick_arc(d, [132, 144, 380, 340], 0, 180, 34, WHITE)
    # Stand
    draw_rounded_line(d, (256, 340), (256, 424), 34, WHITE)
    draw_rounded_line(d, (176, 424), (336, 424), 34, WHITE)
    save_icon(img, "mb_lyrics")


def make_live_lyrics():
    """Audio waveform / live synced lyrics bars."""
    img, d = new_canvas()
    bars = [
        (100, 192, 320),
        (178, 128, 384),
        (256, 86, 426),
        (334, 152, 360),
        (412, 206, 306),
    ]
    for x, y1, y2 in bars:
        d.rounded_rectangle([x - 22, y1, x + 22, y2], radius=22, fill=WHITE)
    save_icon(img, "mb_live_lyrics")


def make_like():
    """Smooth modern heart icon."""
    img, d = new_canvas()
    pts = []
    for i in range(240):
        t = 2 * math.pi * i / 240
        x = 16 * (math.sin(t) ** 3)
        y = -(13 * math.cos(t) - 5 * math.cos(2 * t) - 2 * math.cos(3 * t) - math.cos(4 * t))
        pts.append((256 + x * 11.8, 246 + y * 11.8))
    d.polygon(pts, fill=HEART)
    save_icon(img, "mb_like")


def make_add():
    img, d = new_canvas()
    w = 46
    draw_rounded_line(d, (256, 108), (256, 404), w, WHITE)
    draw_rounded_line(d, (108, 256), (404, 256), w, WHITE)
    save_icon(img, "mb_add")


def make_music():
    """Crisp beamed eighth-note icon."""
    img, d = new_canvas()
    # Two note heads
    d.ellipse([96, 316, 212, 416], fill=WHITE)
    d.ellipse([292, 282, 408, 382], fill=WHITE)
    # Stems
    d.rounded_rectangle([176, 126, 212, 368], radius=14, fill=WHITE)
    d.rounded_rectangle([372, 92, 408, 334], radius=14, fill=WHITE)
    # Top slanted beam
    d.polygon([(176, 126), (408, 86), (408, 146), (176, 186)], fill=WHITE)
    save_icon(img, "mb_music")


def make_youtube():
    img, d = new_canvas()
    d.rounded_rectangle([44, 114, 468, 398], radius=78, fill=YT_RED)
    draw_rounded_triangle(d, [(212, 182), (212, 330), (344, 256)], 14, WHITE)
    save_icon(img, "mb_youtube")


def make_spotify():
    img, d = new_canvas()
    d.ellipse([48, 48, 464, 464], fill=SP_GREEN)
    # Three curved sound arcs (dark/white)
    draw_thick_arc(d, [110, 144, 402, 360], 235, 312, 30, DARK)
    draw_thick_arc(d, [132, 210, 380, 392], 235, 310, 26, DARK)
    draw_thick_arc(d, [154, 272, 358, 424], 236, 308, 22, DARK)
    save_icon(img, "mb_spotify")


def make_soundcloud():
    img, d = new_canvas()
    # Cloud on right
    d.ellipse([212, 150, 384, 322], fill=SC_ORANGE)
    d.ellipse([320, 218, 452, 350], fill=SC_ORANGE)
    d.rounded_rectangle([244, 240, 412, 350], radius=36, fill=SC_ORANGE)
    # Equalizer bars on left
    d.rounded_rectangle([62, 252, 94, 344], radius=16, fill=SC_ORANGE)
    d.rounded_rectangle([114, 212, 146, 348], radius=16, fill=SC_ORANGE)
    d.rounded_rectangle([166, 184, 198, 350], radius=16, fill=SC_ORANGE)
    save_icon(img, "mb_soundcloud")


def make_link():
    img, d = new_canvas()
    # Two interlocked rounded capsules rotated 45 deg
    base = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    bd = ImageDraw.Draw(base)
    bd.rounded_rectangle([96, 198, 294, 314], radius=58, outline=WHITE, width=36)
    bd.rounded_rectangle([218, 198, 416, 314], radius=58, outline=WHITE, width=36)
    rot = base.rotate(45, resample=Image.Resampling.BICUBIC)
    save_icon(rot, "mb_link")


def make_user():
    img, d = new_canvas()
    # Head
    d.ellipse([180, 88, 332, 240], fill=WHITE)
    # Shoulders arc/rounded shape
    d.pieslice([104, 268, 408, 540], 180, 360, fill=WHITE)
    d.rounded_rectangle([104, 384, 408, 424], radius=20, fill=WHITE)
    save_icon(img, "mb_user")


def make_upnext():
    """Clean double-chevron / next indicator."""
    img, d = new_canvas()
    w = 40
    draw_rounded_line(d, (112, 134), (234, 256), w, WHITE)
    draw_rounded_line(d, (234, 256), (112, 378), w, WHITE)
    draw_rounded_line(d, (262, 134), (384, 256), w, WHITE)
    draw_rounded_line(d, (384, 256), (262, 378), w, WHITE)
    save_icon(img, "mb_upnext")


def make_refresh():
    img, d = new_canvas()
    w = 38
    draw_thick_arc(d, [104, 104, 408, 408], 35, 320, w, WHITE)
    draw_rounded_triangle(d, [(352, 82), (434, 174), (314, 188)], 12, WHITE)
    save_icon(img, "mb_refresh")


def make_cancel():
    img, d = new_canvas()
    w = 46
    draw_rounded_line(d, (132, 132), (380, 380), w, WHITE)
    draw_rounded_line(d, (380, 132), (132, 380), w, WHITE)
    save_icon(img, "mb_cancel")


def make_check():
    img, d = new_canvas()
    d.ellipse([64, 64, 448, 448], fill=CHECK_GREEN)
    w = 42
    draw_rounded_line(d, (158, 262), (226, 330), w, WHITE)
    draw_rounded_line(d, (226, 330), (362, 188), w, WHITE)
    save_icon(img, "mb_check")


def make_hourglass():
    """Clean clock / waiting icon."""
    img, d = new_canvas()
    d.ellipse([76, 76, 436, 436], outline=WHITE, width=36)
    draw_rounded_line(d, (256, 152), (256, 260), 34, WHITE)
    draw_rounded_line(d, (256, 260), (336, 304), 34, WHITE)
    save_icon(img, "mb_hourglass")


def main():
    generators = [
        make_play,
        make_pause,
        make_stop,
        make_skip,
        make_seek_back,
        make_seek_forward,
        make_volume,
        make_mute,
        make_loop_queue,
        make_loop_track,
        make_loop_off,
        make_shuffle,
        make_queue,
        make_autoplay,
        make_lyrics,
        make_live_lyrics,
        make_like,
        make_add,
        make_music,
        make_youtube,
        make_spotify,
        make_soundcloud,
        make_link,
        make_user,
        make_upnext,
        make_refresh,
        make_cancel,
        make_check,
        make_hourglass,
    ]
    for fn in generators:
        fn()
    print(f"Generated {len(generators)} icons in {OUT_DIR}")


if __name__ == "__main__":
    main()
