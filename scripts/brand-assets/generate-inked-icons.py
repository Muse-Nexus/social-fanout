"""Render the canonical Relay vector into existing browser/app icon aliases.

Offline asset helper: Python 3, Pillow and Inkscape. No font or network fetches.
The maskable icon keeps all mark geometry inside the central safe-zone circle.
"""
from pathlib import Path
from tempfile import TemporaryDirectory
import re
import subprocess
from PIL import Image

output = Path(__file__).resolve().parents[2] / "public"
source = (output / "assets/social-fanout-symbol-reverse.svg").read_text()
geometry = re.search(r"<svg[^>]*>(.*)</svg>", source, re.S).group(1)

def svg(maskable=False):
    box, offset, radius = (64, 8, 0) if maskable else (48, 0, 8)
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {box} {box}" '
            f'color="#DFDEDC" role="img" aria-label="Social Fanout">'
            f'<rect width="{box}" height="{box}" rx="{radius}" fill="#000000"/>'
            f'<g transform="translate({offset} {offset})">{geometry}</g></svg>\n')

(output / "favicon.svg").write_text(svg())
with TemporaryDirectory() as directory:
    tmp = Path(directory)
    for maskable in (False, True):
        (tmp / "icon.svg").write_text(svg(maskable))
        subprocess.run(["inkscape", str(tmp / "icon.svg"), "--export-type=png",
                        "--export-width=2048", "--export-background=#000000",
                        "--export-background-opacity=1", f"--export-filename={tmp / 'icon.png'}"], check=True)
        image = Image.open(tmp / "icon.png").convert("RGB")
        def render(size):
            return image.resize((size, size), Image.Resampling.LANCZOS)
        if maskable:
            for size in [192, 512]:
                render(size).save(output / f"app-icon-{size}.png")
        else:
            for size in [16, 32, 48, 180, 192, 512]:
                render(size).save(output / f"favicon-{size}.png")
            for size in [192, 512, 1024]:
                render(size).save(output / f"icon-{size}.png")
            render(512).save(output / "favicon.png")
            render(180).save(output / "apple-touch-icon.png")
            render(48).save(output / "favicon.ico", sizes=[(16, 16), (32, 32), (48, 48)])
print("Generated Relay browser and app icons from canonical SVG geometry.")
