#!/usr/bin/env python3
"""Generate Google Play + legacy Android raster assets from public/logo.png.

Binary outputs are gitignored (the GitHub connector cannot push binaries);
CI and local release builds run this before Gradle. Requires Pillow.
Outputs:
  docs/google-play/assets/icon-512.png          (Play listing icon)
  docs/google-play/assets/feature-graphic.png   (1024x500)
  android/app/src/main/res/mipmap-*/ic_launcher*.png (legacy launchers)
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
LOGO = ROOT / "public" / "logo.png"
BG = (7, 9, 14, 255)
ORANGE = (249, 115, 22, 255)


def load_logo(size: int) -> Image.Image:
    logo = Image.open(LOGO).convert("RGB")
    # Center-crop to square, then resize.
    side = min(logo.size)
    left = (logo.width - side) // 2
    top = (logo.height - side) // 2
    logo = logo.crop((left, top, left + side, top + side))
    return logo.resize((size, size), Image.LANCZOS).convert("RGBA")


def font(size: int) -> ImageFont.ImageFont:
    for candidate in (
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
    ):
        if Path(candidate).exists():
            return ImageFont.truetype(candidate, size)
    return ImageFont.load_default()


def main() -> None:
    assets = ROOT / "docs" / "google-play" / "assets"
    assets.mkdir(parents=True, exist_ok=True)

    icon = Image.new("RGBA", (512, 512), BG)
    icon.alpha_composite(load_logo(512))
    icon.convert("RGB").save(assets / "icon-512.png")

    feature = Image.new("RGBA", (1024, 500), BG)
    draw = ImageDraw.Draw(feature)
    draw.rectangle([0, 470, 1024, 500], fill=ORANGE)
    feature.alpha_composite(load_logo(360), (70, 70))
    draw.text((470, 150), "ReviewFox", font=font(84), fill=(255, 255, 255, 255))
    draw.text((474, 255), "Google reviews, matched to your team", font=font(34), fill=(212, 212, 216, 255))
    draw.text((474, 310), "Claims - Matching - Rewards", font=font(30), fill=ORANGE)
    feature.convert("RGB").save(assets / "feature-graphic.png")

    densities = {"mdpi": 48, "hdpi": 72, "xhdpi": 96, "xxhdpi": 144, "xxxhdpi": 192}
    for density, size in densities.items():
        folder = ROOT / "android" / "app" / "src" / "main" / "res" / f"mipmap-{density}"
        folder.mkdir(parents=True, exist_ok=True)
        base = Image.new("RGBA", (size, size), BG)
        base.alpha_composite(load_logo(size))
        base.save(folder / "ic_launcher.png")
        base.save(folder / "ic_launcher_round.png")
        foreground = Image.new("RGBA", (size, size), (0, 0, 0, 0))
        inset = int(size * 0.12)
        foreground.alpha_composite(load_logo(size - inset * 2), (inset, inset))
        foreground.save(folder / "ic_launcher_foreground.png")

    print("Generated Play icon, feature graphic, and legacy launcher icons.")


if __name__ == "__main__":
    main()
