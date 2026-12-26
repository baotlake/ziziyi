// Packages a built browser extension into a store-ready zip, after checking
// the files that go into it:
//
//   await zipExtension({ dir: "dist/chrome", outDir: "pkg", name: "my-ext-chrome" })
//
// The static check (always on) reads the files only: the manifest parses,
// the files it names exist (with the exact case), every locale parses and has
// the manifest's __MSG_x__ keys, and the name and description fit the store
// limits. The load check (`load: true`) also loads the extension in
// Chromium through Playwright, an optional peer dependency: the service
// worker has to start, and the extension's own pages have to open without
// uncaught errors or missing files.
//
// Firefox packages (a "gecko" setting, or background scripts without a
// service worker) get the file and locale checks only: the store limits are
// the Chrome Web Store's, and Chromium can't load them.
//
// The zip is written even when the check fails, so it can be looked at; the
// failure is then thrown after it, to stop a release script.
import archiver from "archiver"
import { createWriteStream, existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { mkdir } from "node:fs/promises"
import { join, relative, sep } from "node:path"

export interface CheckResult {
  /** Problems that make the package unfit to ship. */
  errors: string[]
  /** Things worth a look that don't stop packaging. */
  warnings: string[]
}

export type Target = "chromium" | "firefox"

export interface CheckOptions {
  /** The browser the package is for. Default: read from the manifest (see targetOf). */
  target?: Target
  /** Also load the extension in Chromium (needs `playwright`); Chromium targets only. Default false. */
  load?: boolean
  /** Launch the browser with a window, to watch the load check. Default false. */
  headed?: boolean
}

export interface ZipOptions extends CheckOptions {
  /** The built extension: the folder holding manifest.json. */
  dir: string
  /** Where the zip goes; created if missing. */
  outDir: string
  /** File name before the version: `<name>-<version>.zip`. */
  name: string
  /** Skip the checks. Default false. */
  skipCheck?: boolean
}

export class ExtensionCheckError extends Error {
  constructor(readonly result: CheckResult, readonly path?: string) {
    super(`extension check failed${path ? ` (zip kept at ${path})` : ""}:\n${result.errors.map((e) => `  - ${e}`).join("\n")}`)
    this.name = "ExtensionCheckError"
  }
}

/** Files the OS or tools leave behind, never part of an extension. */
const JUNK = new Set([".DS_Store", "Thumbs.db", "desktop.ini", "__MACOSX", ".git"])

/**
 * Store limits on localized manifest fields, in characters. Over `name` or
 * `description` the Chrome Web Store refuses the upload; `short_name` past
 * 12 is shortened on display, so it only warns.
 */
const LIMITS = { name: 75, description: 132 } as const
const SHORT_NAME_LIMIT = 12

/** The paths, relative to `dir` with "/" separators, a zip of `dir` holds. */
export function extensionFiles(dir: string): string[] {
  const files: string[] = []
  const walk = (at: string) => {
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (JUNK.has(entry.name)) continue
      const path = join(at, entry.name)
      // A link counts as what it points to, as it would for the zip and Chrome.
      const kind = entry.isSymbolicLink() ? statSync(path) : entry
      if (kind.isDirectory()) walk(path)
      else if (kind.isFile()) files.push(relative(dir, path).split(sep).join("/"))
    }
  }
  walk(dir)
  return files.sort()
}

/** Firefox if the manifest has Gecko settings or background scripts without a service worker. */
export function targetOf(manifest: Record<string, any>): Target {
  const gecko = manifest.browser_specific_settings?.gecko ?? manifest.applications?.gecko
  const scriptsOnly = manifest.background?.scripts && !manifest.background?.service_worker
  return gecko || scriptsOnly ? "firefox" : "chromium"
}

/** Checks a built extension folder. Never throws for a bad extension: see the result. */
export async function checkExtension(dir: string, options: CheckOptions = {}): Promise<CheckResult> {
  const result: CheckResult = { errors: [], warnings: [] }
  const manifest = staticCheck(dir, result, options.target)
  if (!manifest || !options.load || result.errors.length) return result
  if ((options.target ?? targetOf(manifest)) === "firefox") result.warnings.push("the load check runs Chromium, so it skips Firefox packages")
  else await loadCheck(dir, manifest, options, result)
  return result
}

/**
 * Checks `dir`, then zips it into `<outDir>/<name>-<version>.zip`. The zip is
 * written whatever the check finds; if it found errors, ExtensionCheckError
 * is thrown afterwards (its `path` names the zip).
 */
export async function zipExtension(options: ZipOptions): Promise<{ path: string; bytes: number; result: CheckResult }> {
  const { dir, outDir, name } = options
  const result = options.skipCheck ? { errors: [], warnings: [] } : await checkExtension(dir, options)
  for (const w of result.warnings) console.warn(`  ! ${w}`)
  for (const e of result.errors) console.error(`  ✗ ${e}`)

  // Without a readable manifest there is no version to name the zip by.
  const version = (() => {
    try {
      return String(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8").replace(/^\uFEFF/, "")).version ?? "unknown")
    } catch {
      return "unknown"
    }
  })()
  await mkdir(outDir, { recursive: true })
  const path = join(outDir, `${name}-${version}.zip`)
  const output = createWriteStream(path)
  const archive = archiver("zip", { zlib: { level: 9 } })
  await new Promise<void>((resolve, reject) => {
    output.on("close", resolve)
    output.on("error", reject)
    archive.on("error", reject)
    archive.on("warning", reject)
    archive.pipe(output)
    for (const file of extensionFiles(dir)) archive.file(join(dir, file), { name: file })
    archive.finalize()
  })
  if (result.errors.length) throw new ExtensionCheckError(result, path)
  return { path, bytes: archive.pointer(), result }
}

type Manifest = Record<string, any>

function staticCheck(dir: string, result: CheckResult, target?: Target): Manifest | undefined {
  const { errors, warnings } = result
  const at = (file: string) => join(dir, file.replace(/^\//, ""))
  const readJson = (file: string) => JSON.parse(readFileSync(at(file), "utf8").replace(/^﻿/, ""))

  if (!existsSync(at("manifest.json"))) {
    errors.push("manifest.json is missing")
    return
  }
  let manifest: Manifest
  try {
    manifest = readJson("manifest.json")
  } catch (error) {
    errors.push(`manifest.json doesn't parse: ${(error as Error).message}`)
    return
  }

  const firefox = (target ?? targetOf(manifest)) === "firefox"
  if (![2, 3].includes(manifest.manifest_version)) errors.push(`manifest_version is ${manifest.manifest_version}`)
  for (const field of ["name", "version"]) if (!manifest[field]) errors.push(`manifest has no ${field}`)
  // Chrome: one to four dot-separated integers, 0-65535, no leading zeros.
  const part = "(0|[1-9]\\d{0,4})"
  const version = String(manifest.version ?? "")
  // Firefox still takes older forms such as "1.0a", with a warning.
  if (manifest.version && (!new RegExp(`^${part}(\\.${part}){0,3}$`).test(version) || version.split(".").some((n) => +n > 65535)))
    (firefox ? warnings : errors).push(`version "${version}" isn't one to four integers from 0 to 65535`)

  // Files the manifest names. An icon is a path or a { size: path } map.
  const icons = (value: unknown) => (typeof value === "string" ? [value] : Object.values(value ?? {}))
  const named = [
    ...icons(manifest.icons),
    ...icons((manifest.action ?? manifest.browser_action)?.default_icon),
    (manifest.action ?? manifest.browser_action)?.default_popup,
    manifest.background?.service_worker,
    manifest.background?.page,
    ...(manifest.background?.scripts ?? []),
    manifest.options_page,
    manifest.options_ui?.page,
    manifest.side_panel?.default_path,
    manifest.devtools_page,
    manifest.sidebar_action?.default_panel,
    ...icons(manifest.sidebar_action?.default_icon),
    ...Object.values(manifest.chrome_url_overrides ?? {}),
    ...(manifest.content_scripts ?? []).flatMap((c: any) => [...(c.js ?? []), ...(c.css ?? [])]),
    ...(manifest.web_accessible_resources ?? [])
      .flatMap((w: any) => (typeof w === "string" ? [w] : w.resources ?? []))
      .filter((r: string) => !r.includes("*")),
  ].filter((f): f is string => typeof f === "string" && !!f)
  // Compared with the zip's own list, case and all: macOS finds "bg.js" as
  // "BG.js", Linux and ChromeOS don't. Also skips anything left out as junk.
  const files = new Set(extensionFiles(dir))
  for (const file of new Set(named.map((f) => f.replace(/^\//, "")))) {
    if (files.has(file)) continue
    const other = [...files].find((f) => f.toLowerCase() === file.toLowerCase())
    errors.push(other ? `${file} is named by the manifest, but the file is ${other} (names are case-sensitive on Linux and ChromeOS)` : `missing ${file} (named by the manifest)`)
  }

  // Locales.
  const localesDir = at("_locales")
  const hasLocales = existsSync(localesDir) && statSync(localesDir).isDirectory()
  // Message names are case-insensitive in Chrome.
  const keys = [...new Set([...JSON.stringify(manifest).matchAll(/__MSG_(\w+?)__/g)].map((m) => m[1].toLowerCase()))]
  if (manifest.default_locale && !hasLocales) errors.push(`default_locale is "${manifest.default_locale}" but there is no _locales folder`)
  if (!manifest.default_locale && hasLocales) errors.push("there is a _locales folder but no default_locale")
  if (!manifest.default_locale && keys.length) errors.push(`the manifest uses __MSG_${keys[0]}__ without a default_locale`)
  // A field's message name, if the manifest localizes it.
  const keyOf = (field: string) => String(manifest[field] ?? "").match(/^__MSG_(\w+)__$/)?.[1]?.toLowerCase()
  const limits = (where: string, text: (field: string) => unknown) => {
    if (firefox) return // the limits are the Chrome Web Store's
    const length = (field: string) => {
      const t = text(field)
      return typeof t === "string" ? [...t].length : 0
    }
    for (const [field, limit] of Object.entries(LIMITS))
      if (length(field) > limit) errors.push(`${where}${field} is ${length(field)} characters, over the store's ${limit}`)
    if (length("short_name") > SHORT_NAME_LIMIT)
      warnings.push(`${where}short_name is ${length("short_name")} characters; past ${SHORT_NAME_LIMIT} it's cut short on display`)
  }
  // Fields the manifest doesn't localize.
  limits("", (field) => (keyOf(field) ? undefined : manifest[field]))
  if (!manifest.default_locale || !hasLocales) return manifest

  const locales = readdirSync(localesDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
  if (!locales.includes(manifest.default_locale)) {
    errors.push(`_locales/${manifest.default_locale} (the default_locale) is missing`)
    return manifest
  }
  for (const locale of locales) {
    const file = `_locales/${locale}/messages.json`
    if (!existsSync(at(file))) {
      errors.push(`${file} is missing`)
      continue
    }
    let messages: Record<string, { message?: string }>
    try {
      const raw: Record<string, { message?: string }> = readJson(file)
      messages = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.toLowerCase(), v]))
    } catch (error) {
      errors.push(`${file} doesn't parse: ${(error as Error).message}`)
      continue
    }
    // Chrome falls back to the default locale for a missing key, so only the default must have them all.
    if (locale === manifest.default_locale)
      for (const key of keys) if (typeof messages[key]?.message !== "string") errors.push(`${file} has no "${key}" (used by the manifest)`)
    limits(`${locale}: `, (field) => {
      const key = keyOf(field)
      return key ? messages[key]?.message : undefined
    })
  }
  return manifest
}

async function loadCheck(dir: string, manifest: Manifest, options: CheckOptions, result: CheckResult) {
  const { errors, warnings } = result
  if (manifest.manifest_version !== 3) {
    warnings.push("the load check covers Manifest V3 only; skipped")
    return
  }
  let chromium: any
  try {
    // @ts-ignore: an optional peer dependency
    ;({ chromium } = await import("playwright"))
  } catch {
    errors.push("the load check needs the `playwright` package (npm i -D playwright, or @playwright/test)")
    return
  }
  let context: any
  try {
    context = await chromium.launchPersistentContext("", {
      // Branded Chrome ignores --load-extension; Playwright's Chromium honours it.
      channel: "chromium",
      headless: !options.headed,
      args: [`--disable-extensions-except=${dir}`, `--load-extension=${dir}`],
    })
  } catch (error) {
    errors.push(`couldn't start Chromium (npx playwright install chromium?): ${(error as Error).message.split("\n")[0]}`)
    return
  }
  try {
    const background = manifest.background?.service_worker
    let [worker] = context.serviceWorkers()
    if (!worker && background) worker = await context.waitForEvent("serviceworker", { timeout: 15_000 }).catch(() => undefined)
    if (!worker) {
      if (background) errors.push(`the service worker (${background}) didn't start: the manifest or the worker script failed in Chromium`)
      else warnings.push("no service worker, so the extension's pages weren't opened")
      return
    }
    const id = new URL(worker.url()).host
    // A worker whose script throws still shows up, then turns "redundant";
    // a good one reaches "activated" (installing can take a while).
    let state = ""
    for (let i = 0; i < 60 && state !== "activated" && state !== "redundant"; i++) {
      await new Promise((r) => setTimeout(r, 250))
      state = await worker.evaluate("self.serviceWorker?.state ?? ''").catch(() => "redundant")
    }
    if (state === "redundant") {
      errors.push(`the service worker (${background}) failed to start: its script threw, or an import failed`)
      return
    }
    if (state !== "activated") warnings.push(`the service worker was still "${state || "unknown"}" after 15 s`)
    // Let first-run work (welcome tabs, storage defaults) settle before opening pages.
    await new Promise((r) => setTimeout(r, 1500))

    const pages = [
      (manifest.action ?? manifest.browser_action)?.default_popup,
      manifest.options_page ?? manifest.options_ui?.page,
      manifest.side_panel?.default_path,
      ...Object.values(manifest.chrome_url_overrides ?? {}),
    ].filter((p): p is string => typeof p === "string" && !!p)
    for (const file of new Set(pages)) {
      const page = await context.newPage()
      const problems: string[] = []
      // Uncaught errors and missing files of the extension's own fail the
      // check; anything a page merely logs is passed on as a warning.
      page.on("pageerror", (e: Error) => problems.push(e.message))
      const own = `chrome-extension://${id}/`
      page.on("console", (m: any) => {
        if (m.type() !== "error") return
        const url: string = m.location()?.url ?? ""
        if (/net::ERR_|Failed to load resource/.test(m.text()) && url.startsWith(own))
          problems.push(`can't load ${url.slice(own.length)} (${m.text()})`)
        else warnings.push(`${file}: console error: ${m.text()} ${url}`.trim())
      })
      try {
        await page.goto(`chrome-extension://${id}/${file.replace(/^\//, "")}`, { waitUntil: "load", timeout: 15_000 })
        await page.waitForTimeout(1500)
        if (!(await page.locator("body *").count())) warnings.push(`${file}: the page shows nothing`)
      } catch (error) {
        problems.push((error as Error).message.split("\n")[0])
      }
      for (const p of problems) errors.push(`${file}: ${p}`)
      await page.close()
    }
  } finally {
    await context.close()
  }
}
