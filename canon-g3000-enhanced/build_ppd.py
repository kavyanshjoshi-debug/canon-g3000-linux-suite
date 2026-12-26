#!/usr/bin/python3
"""Generate canong3000-enhanced.ppd from Canon's official canong3000.ppd."""

from pathlib import Path

SOURCE_PPD = Path("/usr/share/cups/model/canong3000.ppd")
OUTPUT_PPD = Path(__file__).with_name("canong3000-enhanced.ppd")

EXTRA_OPTIONS = r'''
*OpenGroup: G3000Enhanced/Enhanced Controls

*OpenUI *G3000Preset/Print Preset: PickOne
*OrderDependency: 10 AnySetup *G3000Preset
*DefaultG3000Preset: Normal
*G3000Preset Normal/Normal (Default): ""
*G3000Preset DraftInkSaver/Draft / Ink Saver: ""
*G3000Preset PhotoHigh/High Quality Photo: ""
*G3000Preset CrispText/Crisp Black & White Text: ""
*CloseUI: *G3000Preset

*OpenUI *G3000Borderless/Borderless (Auto-Maps Page Size): Boolean
*OrderDependency: 11 AnySetup *G3000Borderless
*DefaultG3000Borderless: False
*G3000Borderless False/Off: ""
*G3000Borderless True/On: ""
*CloseUI: *G3000Borderless

*OpenUI *G3000InkSaver/Ink Saver: PickOne
*OrderDependency: 12 AnySetup *G3000InkSaver
*DefaultG3000InkSaver: Off
*G3000InkSaver Off/Off (Full Ink): ""
*G3000InkSaver Light/Light (15% less ink): ""
*G3000InkSaver Medium/Medium (28% less ink): ""
*G3000InkSaver Heavy/Heavy (40% less ink): ""
*CloseUI: *G3000InkSaver

*OpenUI *G3000GrayscaleMode/Enhanced Grayscale: PickOne
*OrderDependency: 13 AnySetup *G3000GrayscaleMode
*DefaultG3000GrayscaleMode: Off
*G3000GrayscaleMode Off/Off (Color): ""
*G3000GrayscaleMode Luminance/Smooth Luminance Grayscale: ""
*G3000GrayscaleMode HighContrastBW/High-Contrast Text B&W: ""
*G3000GrayscaleMode InkSaverGray/Ink-Saver Grayscale: ""
*CloseUI: *G3000GrayscaleMode

*OpenUI *G3000Sharpen/Sharpening: PickOne
*OrderDependency: 14 AnySetup *G3000Sharpen
*DefaultG3000Sharpen: Off
*G3000Sharpen Off/Off: ""
*G3000Sharpen Light/Light (Photos): ""
*G3000Sharpen Medium/Medium (Text & Graphics): ""
*CloseUI: *G3000Sharpen

*OpenUI *G3000Brightness/Brightness: PickOne
*OrderDependency: 15 AnySetup *G3000Brightness
*DefaultG3000Brightness: 0
*G3000Brightness -40/-40 (Much Darker): ""
*G3000Brightness -20/-20 (Darker): ""
*G3000Brightness -10/-10 (Slightly Darker): ""
*G3000Brightness 0/0 (Default): ""
*G3000Brightness 10/+10 (Slightly Brighter): ""
*G3000Brightness 20/+20 (Brighter): ""
*G3000Brightness 40/+40 (Much Brighter): ""
*CloseUI: *G3000Brightness

*OpenUI *G3000Contrast/Contrast: PickOne
*OrderDependency: 16 AnySetup *G3000Contrast
*DefaultG3000Contrast: 0
*G3000Contrast -30/-30 (Softer): ""
*G3000Contrast -15/-15 (Slightly Softer): ""
*G3000Contrast 0/0 (Default): ""
*G3000Contrast 15/+15 (Crisper): ""
*G3000Contrast 30/+30 (High Contrast): ""
*CloseUI: *G3000Contrast

*OpenUI *G3000Saturation/Saturation: PickOne
*OrderDependency: 17 AnySetup *G3000Saturation
*DefaultG3000Saturation: 100
*G3000Saturation 0/0% (Grayscale): ""
*G3000Saturation 50/50% (Muted): ""
*G3000Saturation 80/80% (Subtle): ""
*G3000Saturation 100/100% (Default): ""
*G3000Saturation 120/120% (Vibrant): ""
*G3000Saturation 140/140% (Very Vibrant): ""
*CloseUI: *G3000Saturation

*OpenUI *G3000Gamma/Gamma: PickOne
*OrderDependency: 18 AnySetup *G3000Gamma
*DefaultG3000Gamma: 1.0
*G3000Gamma 0.8/0.8 (Darker Midtones): ""
*G3000Gamma 0.9/0.9 (Slightly Darker): ""
*G3000Gamma 1.0/1.0 (Default): ""
*G3000Gamma 1.1/1.1 (Slightly Lighter): ""
*G3000Gamma 1.2/1.2 (Lighter Midtones): ""
*G3000Gamma 1.4/1.4 (Much Lighter Midtones): ""
*CloseUI: *G3000Gamma

*OpenUI *G3000ColorBalance/Color Balance: PickOne
*OrderDependency: 19 AnySetup *G3000ColorBalance
*DefaultG3000ColorBalance: Neutral
*G3000ColorBalance Neutral/Neutral (Default): ""
*G3000ColorBalance Warm/Warm: ""
*G3000ColorBalance Cool/Cool: ""
*G3000ColorBalance Vivid/Vivid Boost: ""
*CloseUI: *G3000ColorBalance

*CloseGroup: G3000Enhanced
'''


def main() -> None:
    text = SOURCE_PPD.read_text(encoding="utf-8", errors="replace")

    text = text.replace(
        '*cupsFilter: "application/vnd.cups-raster 0 rastertocanonij"',
        '*cupsFilter: "application/vnd.cups-raster 0 rastertocanonij-enhanced"',
    )
    text = text.replace(
        '*ModelName: "Canon G3000 series"',
        '*ModelName: "Canon G3000 series Enhanced"',
    )
    text = text.replace(
        '*ShortNickName: "G3000"',
        '*ShortNickName: "G3000-Enhanced"',
    )
    text = text.replace(
        '*NickName: "Canon G3000 series Ver.5.30"',
        '*NickName: "Canon G3000 series Enhanced (Wrapper v1.0)"',
    )
    text = text.replace(
        '*PCFileName: "CNG3000.PPD"',
        '*PCFileName: "CNG3000E.PPD"',
    )

    # Enable manual duplex options so every app shows the Two-Sided selector
    duplex_line = '*Duplex None/Off: "<</Duplex false>>setpagedevice"'
    duplex_choices = (
        '*Duplex None/Off: "<</Duplex false>>setpagedevice"\n'
        '*Duplex DuplexNoTumble/Two-Sided Long-Edge (Manual): "<</Duplex true/Tumble false>>setpagedevice"\n'
        '*Duplex DuplexTumble/Two-Sided Short-Edge (Manual): "<</Duplex true/Tumble true>>setpagedevice"'
    )
    if duplex_line in text:
        text = text.replace(duplex_line, duplex_choices, 1)
    else:
        raise RuntimeError("Could not find *Duplex None line in source PPD")

    marker = "*OpenGroup: *CNMain/Main"
    if marker in text:
        text = text.replace(marker, EXTRA_OPTIONS.lstrip() + "\n" + marker, 1)
    else:
        text += "\n" + EXTRA_OPTIONS

    OUTPUT_PPD.write_text(text, encoding="utf-8")
    print(f"Wrote {OUTPUT_PPD}")


if __name__ == "__main__":
    main()
