import { BunRuntime } from "@effect/platform-bun"
import { Config, Console, Data, Effect, Schedule } from "effect"

import { EncodeKey } from "@/shared/dto/key.dto"

import { MakeOrigin } from "./origin.bun"
import { Sample } from "./sample.bun"

/**
 * Uses the real page of the running container the way a person does, in WebKit. `deploy/page.sh` starts everything.
 * Pictures go to .eval/smoke/, and any report of the page's content security policy fails the run.
 */

class PageError extends Data.TaggedError("PageError")<{ readonly message: string }> {}

const Setting = Config.all({
  base: Config.String("PAGE_URL"),
  password: Config.String("PAGE_PASSWORD"),
  out: Config.String("PAGE_OUT")
})
const garage = {
  endpoint: "http://127.0.0.1:3900",
  inside: "http://find3r-garage:3900",
  region: "garage",
  accessKeyId: "GKf1ad3ef1ad3ef1ad3ef1ad3e",
  secretAccessKey: "f1ad3e00".repeat(8)
}
const versity = {
  endpoint: "http://127.0.0.1:7070",
  inside: "http://find3r-versity:7070",
  region: "us-east-1",
  accessKeyId: "find3r-local-test",
  secretAccessKey: "find3r-local-test-secret"
}
const folder = `page-${crypto.randomUUID().slice(0, 8)}`
const longName = `${"รายงานสรุปผลการดำเนินงานประจำปี".repeat(2)}.txt`

const Page = Effect.gen(function* () {
  const { base, out, password } = yield* Setting
  const [from, to] = [MakeOrigin(garage), MakeOrigin(versity)]
  yield* from.put("archive", `${folder}/`, "")
  yield* to.put("archive", `${folder}/`, "")

  const view = yield* Effect.acquireRelease(
    Effect.sync(() => new Bun.WebView({ width: 1280, height: 800, dataStore: "ephemeral" })),
    (open) => Effect.sync(() => open.close())
  )
  yield* Effect.addFinalizer((exit) =>
    exit._tag === "Success"
      ? Effect.void
      : Effect.promise(async () => {
          await Bun.write(`${out}/page-failed.png`, await view.screenshot({ encoding: "buffer" }))
        })
  )
  const act = <A>(what: string, work: () => Promise<A>) =>
    Effect.tryPromise({ try: work, catch: (cause) => new PageError({ message: `${what}: ${String(cause)}` }) })
  const js = (script: string) => act("script", () => view.evaluate(script))
  const seen = (what: string, script: string) =>
    js(`!!(${script})`).pipe(
      Effect.filterOrFail(
        (found) => found === true,
        () => new PageError({ message: `never saw ${what}` })
      ),
      Effect.retry(Schedule.max([Schedule.spaced("40 millis"), Schedule.recurs(200)]))
    )
  /** An element by its visible or accessible text. */
  const find = (selector: string, text: string) =>
    `[...document.querySelectorAll(${JSON.stringify(selector)})].find((one) => (one.getAttribute("aria-label") ?? one.textContent).trim().startsWith(${JSON.stringify(text)}))`
  const click = Effect.fnUntraced(function* (selector: string, text: string, count: 1 | 2 = 1) {
    yield* seen(`${selector} "${text}"`, find(selector, text))
    const box = yield* js(
      `(() => { const one = ${find(selector, text)}; one.scrollIntoView({ block: "nearest" }); const { x, y, width, height } = one.getBoundingClientRect(); return [x + Math.min(width / 2, 60), y + height / 2] })()`
    )
    if (!Array.isArray(box)) return yield* new PageError({ message: `no place for ${text}` })
    const [x, y] = box.map(Number)
    // A mouse sends the first click of a double click too.
    if (count === 2) yield* act(`click ${text}`, () => view.click(x ?? 0, y ?? 0))
    yield* act(`click ${text}`, () => view.click(x ?? 0, y ?? 0, { clickCount: count }))
  })
  const key = (name: string) => act(`key ${name}`, () => view.press(name))
  /**
   * A key event for the file list. `press` turns plain arrows and Return into editing commands, which a list never
   * sees, and gives every letter the code of A.
   */
  const listKey = (
    name: string,
    option: { readonly code?: string; readonly alt?: boolean; readonly meta?: boolean } = {}
  ) =>
    js(
      `(() => { document.activeElement.dispatchEvent(new KeyboardEvent("keydown", ${JSON.stringify({
        key: name,
        code: option.code ?? name,
        altKey: option.alt ?? false,
        metaKey: option.meta ?? false,
        bubbles: true,
        cancelable: true
      })})); return true })()`
    )
  const fill = (id: string, value: string) =>
    Effect.gen(function* () {
      yield* act(`field ${id}`, () => view.click(`#${id}`))
      yield* js(`document.getElementById(${JSON.stringify(id)}).select?.()`)
      yield* act(`type ${id}`, () => view.type(value))
    })
  let serial = 0
  const shot = Effect.fnUntraced(function* (name: string) {
    yield* Effect.sleep("350 millis")
    const image = yield* act("screenshot", () => view.screenshot({ encoding: "buffer" }))
    const file = `${out}/page-${String(++serial).padStart(2, "0")}-${name}.png`
    yield* act("save", () => Bun.write(file, image))
    yield* Console.log(`ok   ${name}`)
  })
  const row = (name: string) => find(".files [role=row], .files [role=option]", name)
  const open = Effect.fnUntraced(function* (remote: string) {
    // Both remotes hold a bucket of this name, so the click looks below the right one.
    const bucket = `[...document.querySelectorAll(".bucket")].filter((one) => one.title === "archive")[${remote === "Garage" ? 0 : 1}]`
    yield* seen(`${remote}'s bucket`, bucket)
    yield* js(`${bucket}.click()`)
    yield* seen("the folder", row(folder))
    yield* click(".files [role=row]", folder, 2)
    yield* seen("the open folder", `document.querySelector(".title")?.textContent.includes(${JSON.stringify(folder)})`)
  })

  // ---- Sign in ------------------------------------------------------------------------------------------------

  yield* act("navigate", () => view.navigate(base))
  yield* seen("the login page", 'document.querySelector("#password")')
  // Reports from before this line are buffered by the browser.
  yield* js(
    '(() => { window.reported = []; new ReportingObserver((list) => window.reported.push(...list.map(({ body, type }) => `${type} ${body?.effectiveDirective} ${body?.blockedURL}`)), { buffered: true }).observe(); document.addEventListener("securitypolicyviolation", (event) => window.reported.push(`event ${event.effectiveDirective} ${event.blockedURI}`)); return true })()'
  )
  yield* shot("login")
  yield* fill("password", "not the password")
  yield* key("Enter")
  yield* seen("a refusal", 'document.querySelector("#login-problem")?.textContent')
  yield* fill("password", password)
  yield* key("Enter")
  yield* seen("the window", `${find("button", "Add remote")}`)
  yield* shot("signed-in")

  // ---- Remotes ------------------------------------------------------------------------------------------------

  for (const [name, preset, remote] of [
    ["Garage", "garage", garage],
    ["Versity", "custom", versity]
  ] as const) {
    yield* click("button", "Add remote")
    yield* seen("the form", 'document.querySelector("#provider")')
    yield* js(
      `(() => { const one = document.querySelector("#provider"); one.value = ${JSON.stringify(preset)}; one.dispatchEvent(new Event("change", { bubbles: true })); return true })()`
    )
    yield* fill("name", name)
    yield* fill("endpoint", remote.inside)
    // Garage's own is known, so it is not asked for.
    if (preset === "custom") yield* fill("region", remote.region)
    yield* fill("accessKeyId", remote.accessKeyId)
    yield* fill("secretAccessKey", "0".repeat(64))
    yield* click(".remote-form button", "Connect")
    yield* seen("the refusal", '/did not accept this key/.test(document.querySelector(".form-result")?.textContent)')
    yield* seen("another way", find(".remote-form button", "Save Anyway"))
    yield* shot(`remote-${name.toLowerCase()}`)
    yield* fill("secretAccessKey", remote.secretAccessKey)
    yield* click(".remote-form button", "Connect")
    yield* seen("the closed form", '!document.querySelector(".remote-form")')
  }

  // ---- Files --------------------------------------------------------------------------------------------------

  yield* open("Garage")
  const body = (name: string) => Sample.file.find(({ key }) => key === name)?.body ?? new Uint8Array()
  const upload = [
    ["gradient.png", "image/png", body("image/gradient.png")],
    ["note.txt", "text/plain", new TextEncoder().encode("สวัสดี Find3r\n".repeat(40))],
    ["sample.pdf", "application/pdf", body("document/sample.pdf")]
  ] as const
  // The system's panel cannot be operated from here, so its answer is given to the page's own file field.
  yield* js(`(() => {
    const answer = function () {
      const data = new DataTransfer()
      for (const [name, type, text] of ${JSON.stringify(upload.map(([name, type, byte]) => [name, type, Buffer.from(byte).toString("base64")]))})
        data.items.add(new File([Uint8Array.from(atob(text), (one) => one.charCodeAt(0))], name, { type }))
      this.files = data.files
      this.dispatchEvent(new Event("input", { bubbles: true }))
      this.dispatchEvent(new Event("change", { bubbles: true }))
    }
    HTMLInputElement.prototype.click = answer
    HTMLInputElement.prototype.showPicker = answer
    return true
  })()`)
  yield* click("button", "Upload Files")
  for (const [name] of upload) yield* seen(name, row(name))
  yield* shot("uploaded")
  for (const [name, , byte] of upload) {
    const stored = yield* from.get("archive", `${folder}/${name}`)
    if (Buffer.compare(stored.body, byte) !== 0) return yield* new PageError({ message: `${name} differs` })
  }
  yield* js('document.querySelector("[aria-label=\\"Close Activity\\"]")?.click()')

  yield* click(".files [role=row]", "gradient.png")
  yield* key("Space")
  yield* seen("the picture", 'document.querySelector(".look img")?.naturalWidth === 640')
  yield* shot("look-image")
  yield* listKey("ArrowDown")
  yield* seen("the text", '/สวัสดี/.test(document.querySelector(".look pre")?.textContent)')
  yield* shot("look-text")
  yield* listKey("ArrowDown")
  yield* seen("the PDF", 'document.querySelector(".look iframe")')
  yield* Effect.sleep("700 millis")
  yield* shot("look-pdf")
  yield* key("Space")
  yield* seen("no Quick Look", '!document.querySelector(".look")')

  yield* click(".files [role=row]", "note.txt")
  yield* listKey("Enter")
  yield* seen("the name field", 'document.activeElement?.getAttribute("aria-label")?.startsWith("New name")')
  yield* js("document.activeElement.select()")
  yield* act("type", () => view.type(longName))
  yield* listKey("Enter")
  // A copy inside one remote cannot guard its destination, so the page asks first.
  yield* seen("a question or the new name", `${find("[role=dialog] button", "Rename")} || ${row(longName)}`)
  yield* shot("rename")
  if ((yield* js(`!!(${find("[role=dialog] button", "Rename")})`)) === true) {
    yield* click("[role=dialog] button", "Rename")
  }
  yield* seen("the new name", row(longName))
  yield* click(".files [role=row]", longName)
  yield* click("button", "Get Info")
  yield* seen("its facts", '/ETag/.test(document.querySelector(".info")?.textContent)')
  yield* shot("info")
  yield* click(".info-panel button", "Close")

  // ---- Move ---------------------------------------------------------------------------------------------------

  yield* click(".files [role=row]", longName)
  yield* listKey("c", { code: "KeyC", meta: true })
  yield* open("Versity")
  yield* listKey("v", { code: "KeyV", meta: true, alt: true })
  yield* seen("the question", find("[role=dialog] button", "Move"))
  yield* shot("move-question")
  yield* click("[role=dialog] button", "Move")
  yield* seen("the moved file", row(longName))
  yield* shot("moved")
  const moved = yield* to.get("archive", EncodeKey(`${folder}/${longName}`))
  if (Buffer.compare(moved.body, upload[1][2]) !== 0) return yield* new PageError({ message: "the move changed it" })
  const left = yield* from.list("archive", `${folder}/`)
  if (left.some((one) => one.endsWith(longName))) return yield* new PageError({ message: "the source is still there" })

  yield* click(".files [role=row]", longName)
  yield* listKey("Backspace", { meta: true })
  yield* seen("the question", find("[role=dialog] button", "Delete"))
  yield* shot("delete-question")
  yield* click("[role=dialog] button", "Delete")
  yield* seen("an empty folder", `!(${row(longName)})`)
  const rest = yield* to.list("archive", `${folder}/`)
  if (rest.length > 1) return yield* new PageError({ message: `left behind: ${rest.join(", ")}` })
  yield* shot("deleted")

  // ---- Settings ----------------------------------------------------------------------------------------------

  yield* seen("the question about new versions", find(".side-offer button", "Look"))
  yield* shot("offer")
  yield* js(`(() => { ${find(".side-offer button", "No")}.click(); return true })()`)
  yield* seen("the answer kept", '!document.querySelector(".side-offer")')
  yield* js(`(() => { ${find("button", "Settings")}.click(); return true })()`)
  yield* seen("what the cache holds", '/used/.test(document.querySelector(".setting")?.textContent)')
  yield* shot("setting")
  yield* click(".setting button", "Check Now")
  // The server asks the real download page, so any answer will do.
  yield* seen(
    "an answer",
    '/newest version|is available|could not/.test(document.querySelector(".setting [role=status]")?.textContent)'
  )
  yield* click(".setting button", "Clear")
  yield* seen("an empty cache", '/Cleared/.test(document.querySelector(".setting")?.textContent)')
  yield* shot("setting-after")
  yield* key("Escape")
  yield* seen("no Settings", '!document.querySelector(".setting")')

  // ---- Sign out -----------------------------------------------------------------------------------------------

  const reported = yield* js("window.reported")
  yield* js(
    '(() => { const one = document.createElement("script"); one.textContent = "window.ran = true"; document.body.append(one); return true })()'
  )
  // Proves that a violation would have been seen.
  yield* seen("the report of an inline script", "window.reported.length > 0 && window.ran === undefined")
  if (!Array.isArray(reported) || reported.length > 0) {
    return yield* new PageError({ message: `the policy reported ${JSON.stringify(reported)}` })
  }
  yield* click("button", "Sign Out")
  yield* seen("the login page", 'document.querySelector("#password")')
  yield* shot("signed-out")
  yield* Console.log("The page passed, and its policy reported nothing.")
}).pipe(Effect.scoped)

BunRuntime.runMain(
  Effect.tapCause(Page, (cause) => Console.error(String(cause))),
  { disableErrorReporting: true }
)
