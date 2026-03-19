# Marginalia

![Screenshot showing this plugin running in an obsidian window. The "Attention is all you need" paper is visible with various markings on it](example.png)

An obsidian plugin which replaces the pdf viewer with one that allows you to annotate the pdf with a mouse or stylus.

# Methodology

All existing "handwriting annotation for pdfs" plugins that I have tried were either too bloated or missed fundamental features I needed. Hence this plugin.

I've used this project as a proving ground for primarily-AI-driven development. It is not fully vibe-coded as I've had to intervene in a few spots where I couldn't prompt the model to produce the exact functionality I want.

# Development

1. Install dependencies:

```bash
npm install
```

2. Build:

```bash
npm run build
```

3. In your vault, copy or symlink to the plugins folder:

```text
<Vault>/.obsidian/plugins/marginalia/
```

4. In Obsidian:

- Open **Settings -> Community plugins**
- Disable **Safe mode**
- Enable **Marginalia**


# Eraser workaround

On my environment \(Surface pro running ubuntu, with sway as a compositor and a Surface Pen\), the hardware eraser cannot be automatically detected by the plugin. Here is why:

* **libinput** correctly identifies the pen tip and the eraser as distinct input tools.
* However, on **Wayland**, the compositor exposes both as `wl_pointer` events. By the time the events reach Electron/Chromium, all stylus identity information has been stripped — both the pen tip and eraser arrive as `pointerType: "mouse"` with identical button state.
* Switching to **X11 mode** (`ELECTRON_OZONE_PLATFORM_HINT=x11`) improves things slightly: Chromium reports `pointerType: "pen"` for the pen tip. But the eraser still cannot be distinguished from the tip, because the X11 path does not expose the eraser tool identity through pointer events either.

Because of this, a **synthetic eraser key** workaround is provided instead. You can configure a key (defaulted to `F20`) and the plugin will treat that key as a temporary eraser mode while it is held. I've then written a service for my surface that intercepts hardware eraser inputs at the libinput level and maps them to F20. The code for that can be found at `remap_eraser.py`.

# External references

* https://www.svgrepo.com/collection/instructure-ui-filled-interface-icons for some of the icons used in this project
