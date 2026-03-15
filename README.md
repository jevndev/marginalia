# Obsidian Handwriting Plugin

Custom Obsidian plugin scaffold using TypeScript + esbuild.

## Development

1. Install dependencies:

```bash
npm install
```

2. Build once:

```bash
npm run build
```

3. Watch for changes:

```bash
npm run dev
```

## Load Into Obsidian

1. In your vault, create plugin folder:

```text
<Vault>/.obsidian/plugins/obsidian-handwriting/
```

2. Copy these files into that folder:

- `main.js`
- `manifest.json`
- `styles.css` (optional)

3. In Obsidian:

- Open **Settings -> Community plugins**
- Disable **Safe mode**
- Enable **Obsidian Handwriting**

## Notes

- The plugin entrypoint is `src/main.ts`.
- Update `manifest.json` and `versions.json` when releasing new versions.

## PDF Annotation (Current Milestone)

- Open any PDF in Obsidian.
- Run command: `Obsidian Handwriting: Annotate active PDF`.
- Use Pen/Eraser in the modal to draw with mouse, touch, or stylus pointer input.
- Annotations are saved to a sidecar file at:
	- `<pdf-path>.handwriting.json`

Current implementation notes:

- Captures pressure-aware strokes when supported by the input device.
- Stores annotation vectors (strokes), not a flattened PDF output yet.
- This is a foundation for future page-aware, exportable PDF annotations.
