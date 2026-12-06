# Vendored third-party: WebWallGL

- Package: `webwallgl` (npm)
- Version: 3.1.1
- Source: https://github.com/oneincase/webwallgl
- License: MIT (see LICENSE in this directory)
- File: `webwallgl.global.min.js` (unmodified UMD build from the npm tarball,
  md5 `9850035578bbe5e950bc483a6b70eeca` as published)

The serve process hands this file to the ZCode renderer's live-scene iframe
(`/wwgl/view.html`), which mounts `scene.pkg` / loose Wallpaper Engine scenes
with WebGL2. Wallpaper assets are read from the user's local files only; no
Wallpaper Engine installation or network access is involved.

If you replace this file, update the version/hash above and re-run
`test/t12-verify.ts`.