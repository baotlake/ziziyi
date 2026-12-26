import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { checkExtension, ExtensionCheckError, extensionFiles, targetOf, zipExtension } from "../src/extension"

let root: string
let dir: string

const write = (file: string, content: string | object) => {
  const path = join(dir, file)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content))
}

const manifest = (extra: object = {}) => ({
  manifest_version: 3,
  name: "__MSG_name__",
  description: "__MSG_description__",
  version: "1.2.3",
  default_locale: "en",
  icons: { "128": "img/icon.png" },
  background: { service_worker: "bg.js" },
  action: { default_popup: "popup.html" },
  ...extra,
})

/** A small extension that passes every check. */
function goodExtension() {
  write("manifest.json", manifest())
  write("img/icon.png", "png")
  write("bg.js", "")
  write("popup.html", "<p>hi</p>")
  write("_locales/en/messages.json", { name: { message: "My Extension" }, description: { message: "Does things." } })
  write("_locales/fr/messages.json", { name: { message: "Mon extension" } })
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "toolchain-ext-"))
  dir = join(root, "dist")
  mkdirSync(dir)
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe("checkExtension", () => {
  it("passes a good extension", async () => {
    goodExtension()
    expect(await checkExtension(dir)).toEqual({ errors: [], warnings: [] })
  })

  it("reports a missing or broken manifest", async () => {
    expect((await checkExtension(dir)).errors).toEqual(["manifest.json is missing"])
    write("manifest.json", "{ nope")
    expect((await checkExtension(dir)).errors[0]).toMatch(/^manifest.json doesn't parse/)
  })

  it.each(["1.2.3.4.5", "01.2", "1.70000", "1.2-beta", ""])("rejects version %j", async (version) => {
    goodExtension()
    write("manifest.json", manifest({ version }))
    expect((await checkExtension(dir)).errors.join("\n")).toMatch(/version/)
  })

  it("reports files the manifest names but the folder lacks", async () => {
    goodExtension()
    write(
      "manifest.json",
      manifest({
        content_scripts: [{ matches: ["<all_urls>"], js: ["content.js"] }],
        web_accessible_resources: [{ resources: ["page.html", "img/*"], matches: ["<all_urls>"] }],
      })
    )
    expect((await checkExtension(dir)).errors).toEqual(["missing content.js (named by the manifest)", "missing page.html (named by the manifest)"])
  })

  it("reports locale problems", async () => {
    goodExtension()
    write("_locales/en/messages.json", { name: { message: "My Extension" } })
    write("_locales/de/messages.json", "{ broken")
    mkdirSync(join(dir, "_locales/ja"))
    const { errors } = await checkExtension(dir)
    expect(errors).toContain('_locales/en/messages.json has no "description" (used by the manifest)')
    expect(errors).toContain("_locales/ja/messages.json is missing")
    expect(errors.some((e) => e.startsWith("_locales/de/messages.json doesn't parse"))).toBe(true)
  })

  it("requires default_locale and _locales together", async () => {
    goodExtension()
    rmSync(join(dir, "_locales"), { recursive: true })
    expect((await checkExtension(dir)).errors).toEqual(['default_locale is "en" but there is no _locales folder'])
  })

  it("holds localized names and descriptions to the store limits", async () => {
    goodExtension()
    write("manifest.json", manifest({ short_name: "__MSG_short__" }))
    write("_locales/en/messages.json", { name: { message: "n" }, description: { message: "d" }, short: { message: "s" } })
    write("_locales/fr/messages.json", { name: { message: "n".repeat(76) }, description: { message: "é".repeat(133) }, short: { message: "s".repeat(13) } })
    expect(await checkExtension(dir)).toEqual({
      errors: ["fr: name is 76 characters, over the store's 75", "fr: description is 133 characters, over the store's 132"],
      warnings: ["fr: short_name is 13 characters; past 12 it's cut short on display"],
    })
  })

  it("matches message names regardless of case, as Chrome does", async () => {
    goodExtension()
    write("manifest.json", manifest({ name: "__MSG_NAME__" }))
    write("_locales/fr/messages.json", { Name: { message: "n".repeat(76) } })
    expect((await checkExtension(dir)).errors).toEqual(["fr: name is 76 characters, over the store's 75"])
  })

  it("holds an unlocalized manifest to the limits too", async () => {
    goodExtension()
    rmSync(join(dir, "_locales"), { recursive: true })
    write("manifest.json", manifest({ default_locale: undefined, name: "N", description: "d".repeat(133) }))
    expect((await checkExtension(dir)).errors).toEqual(["description is 133 characters, over the store's 132"])
  })

  it("reports a file whose name differs only in case", async () => {
    goodExtension()
    renameSync(join(dir, "bg.js"), join(dir, "BG.js"))
    expect((await checkExtension(dir)).errors).toEqual([
      "bg.js is named by the manifest, but the file is BG.js (names are case-sensitive on Linux and ChromeOS)",
    ])
  })

  it("takes an icon given as a single path", async () => {
    goodExtension()
    write("manifest.json", manifest({ action: { default_popup: "popup.html", default_icon: "img/icon.png" } }))
    expect((await checkExtension(dir)).errors).toEqual([])
  })

  it("checks a Firefox package for files and locales, but not the Chrome Web Store's limits", async () => {
    goodExtension()
    write(
      "manifest.json",
      manifest({
        version: "1.0a",
        background: { scripts: ["bg.js"] },
        browser_specific_settings: { gecko: { id: "@x" } },
        sidebar_action: { default_panel: "panel.html" },
      })
    )
    write("_locales/fr/messages.json", { description: { message: "d".repeat(200) } })
    const result = await checkExtension(dir, { load: true })
    expect(result.errors).toEqual(["missing panel.html (named by the manifest)"])
    expect(result.warnings).toEqual(['version "1.0a" isn\'t one to four integers from 0 to 65535'])
    write("panel.html", "")
    expect((await checkExtension(dir, { load: true })).warnings).toContain("the load check runs Chromium, so it skips Firefox packages")
  })

  it("reads the target from the manifest, unless told", async () => {
    expect(targetOf({ background: { service_worker: "bg.js" } })).toBe("chromium")
    expect(targetOf({ background: { scripts: ["bg.js"] } })).toBe("firefox")
    expect(targetOf({ background: { service_worker: "bg.js", scripts: ["bg.js"] }, browser_specific_settings: { gecko: {} } })).toBe("firefox")
    goodExtension()
    write("_locales/fr/messages.json", { description: { message: "d".repeat(133) } })
    expect((await checkExtension(dir, { target: "firefox" })).errors).toEqual([])
  })

  it("counts characters, not UTF-16 units", async () => {
    goodExtension()
    write("_locales/fr/messages.json", { description: { message: "😀".repeat(132) } })
    expect((await checkExtension(dir)).errors).toEqual([])
  })
})

describe("zipExtension", () => {
  const listZip = (path: string) => execFileSync("unzip", ["-Z1", path], { encoding: "utf8" }).trim().split("\n").sort()

  it("zips the folder without OS junk, named by the version", async () => {
    goodExtension()
    write(".DS_Store", "")
    write("img/.DS_Store", "")
    write("__MACOSX/x", "")
    const { path, result } = await zipExtension({ dir, outDir: join(root, "pkg"), name: "my-ext" })
    expect(path).toBe(join(root, "pkg", "my-ext-1.2.3.zip"))
    expect(result.errors).toEqual([])
    expect(listZip(path)).toEqual(extensionFiles(dir))
    expect(listZip(path)).toEqual(["_locales/en/messages.json", "_locales/fr/messages.json", "bg.js", "img/icon.png", "manifest.json", "popup.html"])
  })

  it("follows symbolic links", async () => {
    goodExtension()
    write("../shared/lib.js", "")
    symlinkSync(join(root, "shared"), join(dir, "shared"))
    const { path } = await zipExtension({ dir, outDir: join(root, "pkg"), name: "my-ext" })
    expect(listZip(path)).toContain("shared/lib.js")
  })

  it("keeps the zip when the check fails, and throws after writing it", async () => {
    goodExtension()
    rmSync(join(dir, "bg.js"))
    const outDir = join(root, "pkg")
    const error = vi.spyOn(console, "error").mockImplementation(() => {})
    const failure = await zipExtension({ dir, outDir, name: "my-ext" }).catch((e) => e)
    expect(failure).toBeInstanceOf(ExtensionCheckError)
    expect(failure.path).toBe(join(outDir, "my-ext-1.2.3.zip"))
    expect(existsSync(failure.path)).toBe(true)
    expect(error).toHaveBeenCalledWith(expect.stringContaining("missing bg.js"))
  })

  it("prints warnings and still zips", async () => {
    goodExtension()
    write("manifest.json", manifest({ short_name: "A rather long short name" }))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const { path } = await zipExtension({ dir, outDir: join(root, "pkg"), name: "my-ext" })
    expect(existsSync(path)).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("short_name is 24 characters"))
  })
})
