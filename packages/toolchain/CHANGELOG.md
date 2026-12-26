# @ziziyi/toolchain

## 1.0.2

### Patch Changes

- d3d978f: feat: add `@ziziyi/toolchain/extension`: `zipExtension` checks a built browser extension and zips it (without OS junk files), refusing to write a zip that fails the check; `checkExtension` runs the check alone. The static check is always on; `load: true` also loads the extension in Chromium through the optional `playwright` peer dependency.
