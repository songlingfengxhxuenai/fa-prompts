import findDay from "./findDay.svg"
import findNight from "./findNight.svg"
import fileDay from "./fileDay.svg"
import fileNight from "./fileNight.svg"
import sidebarDay from "./sidebarDay.svg"
import sidebarNight from "./sidebarNight.svg"
import folderDay from "./folderDay.svg"
import folderNight from "./folderNight.svg"
import penDay from "./penDay.svg"
import penNight from "./penNight.svg"
import infoDay from "./infoDay.svg"
import infoNight from "./infoNight.svg"
import lakeDay from "./lakeDay.svg"
import lakeNight from "./lakeNight.svg"
import tuneDay from "./tuneDay.svg"
import tuneNight from "./tuneNight.svg"
import copyIconDay from "./copyIconDay.svg"
import copyIconNight from "./copyIconNight.svg"
import { mount, signal, computed, Text, View, Clipboard, setColorScheme, keymap, Scroll, Image } from "nsh"
import { Input, ResizablePanelGroup, ResizablePanel } from "nsh/base"
import markLight from "./markLight.svg"
import markDark from "./markDark.svg"
import nameLight from "./nameLight.svg"
import nameDark from "./nameDark.svg"
import { Window, displays } from "nsh/desktop"
import rows from "./library"
import { search, fill } from "./model"

const studio = signal(true)
const quick = { width: 640, height: 360 }
function fit(area?: { width: number; height: number }) {
  return {
    width: Math.max(560, Math.min(1100, Math.floor((area?.width ?? 1124) - 24))),
    height: Math.max(350, Math.min(720, Math.floor((area?.height ?? 776) - 56))),
  }
}
const initial = fit(displays().find((d) => d.primary)?.visibleBounds.size)

function toggle() {
  const w = Window.get("main"),
    state = w?.state()
  if (!w || !state) {
    studio.set(!studio())
    return
  }
  const next = !studio()
  if (state.mode !== "normal") w.setMode("normal")
  const target = next ? fit(state.display?.visibleBounds.size) : quick
  const outer = state.bounds.size,
    client = state.contentBounds.size
  w.setBounds({
    size: {
      width: target.width + outer.width - client.width,
      height: target.height + outer.height - client.height,
    },
  })
  w.center()
  studio.set(next)
}
const ink = "text-[#1E2C3D] dark:text-[#F2F6FA]"
const sub = "text-[#4A6580] dark:text-[#A9BBCD]" // 6F8AA6 darkened/lightened to pass 4.5:1 on paper
const line = "border-[#C9D6E3] dark:border-[#33475C]"
const muted = "text-xs " + sub
const panel = "bg-[#F2F6FA] dark:bg-[#192635] "
const page = "bg-[#FCFDFE] dark:bg-[#1E2C3D] "
const hover = " hover:bg-[#E7EEF5] dark:hover:bg-[#293E54]"
const selected = " border-l-[3px] border-[#456B91] dark:border-[#A9BBCD] bg-[#DFE9F3] dark:bg-[#344C65]"
const field = "flex-1 h-8 px-2 text-sm bg-transparent border-0 " + ink
const box =
  "flex-row items-center h-9 rounded-md border " + line + " " + page + "focus-within:border-[#6F8AA6]"
const cats = ["写作", "开发", "策划", "研究"]
function Lookup() {
  const dark = signal(false),
    narrow = signal(false),
    drawer = signal(false),
    width = signal(235),
    hidden = signal(false),
    propsOpen = signal(false)
  const query = signal(""),
    slug = signal("01-trip"),
    status = signal(""),
    fav = signal(false)
  const closed = signal<string[]>([]),
    editing = signal(false),
    composing = signal(false)
  const data = signal(rows),
    answers = signal<Record<string, string[]>>({})
  // Keep the current result set stable while editing a matching passage.
  const matches = signal(rows.map((r) => r.slug))
  const results = computed(() =>
    matches()
      .map((id) => data().find((r) => r.slug === id)!)
      .filter((r) => !fav() || r.pinned),
  )
  const group = (c: string) => results().filter((r) => r.category === c)
  const list = computed(() =>
    studio() ? cats.flatMap((c) => (closed().includes(c) ? [] : group(c))) : results(),
  )
  const row = computed(() => list().find((r) => r.slug === slug()) || list()[0])
  const vals = () => answers()[row()?.slug] || []
  const preview = computed(() => fill(row(), vals()))
  const directory = computed(() => (narrow() ? drawer() : !hidden()))
  const compact = signal(false)
  function openSearch() {
    editing.set(false)
    hidden.set(false)
    drawer.set(narrow())
    refs[0]?.focus()
  }
  const refs: any[] = [],
    items: any = {},
    hits: any = {}
  let paper: any, editor: any
  function reveal() {
    const id = row()?.slug
    if (!id) return
    ;(studio() ? items : hits)[studio() ? id : list().indexOf(row())]?.reveal({
      vertical: "nearest",
      animated: false,
    })
  }
  function reset() {
    status.set("")
    editing.set(false)
    paper?.scrollTo({ y: 0, animated: false })
    reveal()
  }
  function select(r: any) {
    if (!r) return
    slug.set(r.slug)
    reset()
  }
  function change(q: string) {
    matches.set(search(data(), q).map((r) => r.slug))
    query.set(q)
    closed.set([])
    slug.set(matches().find((id) => results().some((r) => r.slug === id)) || "")
    reset()
  }
  function fold(c: string) {
    editing.set(false)
    status.set("")
    const old = row()?.slug
    closed.set(closed().includes(c) ? closed().filter((x) => x !== c) : [...closed(), c])
    if (old !== row()?.slug) select(row())
  }
  function star() {
    const r = row()
    if (!r) return
    status.set("")
    data.set(data().map((x) => (x === r ? { ...x, pinned: !x.pinned } : x)))
    if (fav()) reset()
  }
  function edit() {
    editing.set(!editing())
    status.set("")
    if (editing()) editor?.focus()
    else refs[0]?.focus()
  }
  function mode() {
    if (composing()) return
    editing.set(false)
    drawer.set(false)
    closed.set([])
    toggle()
  }
  function theme() {
    dark.set(!dark())
    setColorScheme(dark() ? "dark" : "light")
  }
  setColorScheme("light")
  const ime = (e: any) => composing.set(e.composing)
  async function copy() {
    const r = row()
    if (!r || composing()) return
    drawer.set(false)
    const i = r.specs.findIndex((s: any, i: number) => s.required && !vals()[i]?.trim())
    if (i >= 0) {
      refs[i + 1]?.focus()
      status.set("请填写" + r.specs[i].name)
      return
    }
    const text = preview()
    if (!text.trim()) {
      status.set("正文为空")
      return
    }
    try {
      const ok = await Clipboard.writeText(text)
      if (text === preview())
        status.set(ok === "written" ? "已复制" : ok === "requested" ? "已请求复制" : "复制失败")
    } catch {
      status.set("复制失败")
    }
  }
  function step(n: number) {
    if (!composing() && !editing()) select(list()[list().indexOf(row()) + n])
  }
  keymap.bind(
    {
      up: () => step(-1),
      down: () => step(1),
      f2: theme,
      f3: mode,
      "ctrl+f": openSearch,
      escape: () => {
        if (composing()) return
        if (editing()) edit()
        else {
          fav.set(false)
          drawer.set(false)
          change("")
          refs[0]?.focus()
        }
      },
    },
    { when: "always", repeat: true },
  )
  function Search() {
    return (
      <View class={studio() ? box + " mx-3 px-2" : "flex-row items-center flex-1"}>
        <Image class="w-4 h-4" src={dark() ? findNight : findDay} />
        <Input
          autoFocus
          ref={(v) => (refs[0] = v)}
          testID="search"
          value={query()}
          placeholder={studio() ? "搜索提示词" : "搜索提示词、分类或正文"}
          onChange={(e) => change(e.value)}
          onCompositionChange={ime}
          submitBehavior="submit"
          onSubmit={copy}
          class={studio() ? field : "flex-1 h-11 px-3 text-base bg-transparent border-0 " + ink}
        />
        <Text class={"pr-3 " + muted}>{studio() ? "Ctrl F" : list().length}</Text>
      </View>
    )
  }
  function Fields() {
    return (
      <View class={"flex-row flex-1 gap-4"}>
        {[0, 1].map((i) => (
          <View class={!row()?.specs[i] ? "hidden" : "flex-1 max-w-[178px] flex-row items-center gap-2"}>
            <Text class={muted}>
              {(row()?.specs[i]?.name || "") + (row()?.specs[i]?.required ? " *" : "")}
            </Text>
            <View class={box + " flex-1"}>
              <Input
                ref={(v) => (refs[i + 1] = v)}
                testID={"field" + i}
                class={field}
                value={vals()[i] || ""}
                placeholder={row()?.specs[i]?.defaultValue || "必填"}
                onCompositionChange={ime}
                onChange={(e) => {
                  const a = vals().slice()
                  a[i] = e.value
                  answers.set({ ...answers(), [row().slug]: a })
                  status.set("")
                }}
                submitBehavior="submit"
                onSubmit={copy}
              />
            </View>
          </View>
        ))}
      </View>
    )
  }
  function Tools() {
    return (
      <View class="flex-row justify-between gap-4 items-center">
        <View focusable={false} onPress={mode}>
          <Text class={muted}>{studio() ? "ϟ  快捷窗   F3" : "F3  工作室"}</Text>
        </View>
        <View focusable={false} onPress={theme}>
          <Text class={muted}>{dark() ? "☼   F2" : "☾   F2"}</Text>
        </View>
      </View>
    )
  }
  function Directory() {
    return (
      <View class={"flex-1 " + panel}>
        <View class="flex-row items-center h-[70px] px-4 gap-2">
          <Image class="w-[26px] h-[26px]" src={dark() ? markDark : markLight} />
          <Image class="w-[154px] h-[20px] object-contain" src={dark() ? nameDark : nameLight} />
        </View>
        <Search />
        <View
          focusable={false}
          testID="favorites"
          onPress={() => {
            fav.set(!fav())
            change(query())
          }}
          class={"mx-3 px-3 mt-3 mb-2 h-[34px] rounded-md flex-row items-center" + (fav() ? selected : hover)}
        >
          <Text class={"flex-1 text-sm " + ink}>{fav() ? "★   仅看收藏" : "☆   我的收藏"}</Text>
          <Text class={muted}>{data().filter((r) => r.pinned).length}</Text>
        </View>
        <Scroll class="flex-1 px-3" onLayout={reveal}>
          {cats.map((c) => (
            <View class={group(c).length ? "pb-2" : "hidden"}>
              <View
                focusable={false}
                testID={"fold" + c}
                onPress={() => fold(c)}
                class="flex-row h-[34px] px-3 items-center"
              >
                <Text class={"flex-1 font-semibold " + muted}>
                  {(closed().includes(c) ? "›    " : "⌄   ") + c}
                </Text>
                <Text class={muted}>{group(c).length}</Text>
              </View>
              {rows
                .filter((r) => r.category === c)
                .map((r) => (
                  <View
                    ref={(v) => (items[r.slug] = v)}
                    focusable={false}
                    onPress={() => {
                      select(r)
                      drawer.set(false)
                    }}
                    class={
                      !list().some((x) => x.slug === r.slug)
                        ? "hidden"
                        : "flex-row items-center pl-6 pr-3 gap-2 rounded-md h-[30px]" +
                          (row()?.slug === r.slug ? selected : hover)
                    }
                  >
                    <Image class="w-4 h-4" src={dark() ? fileNight : fileDay} />
                    <Text class={"flex-1 text-sm " + ink + (row()?.slug === r.slug ? " font-semibold" : "")}>
                      {r.title}
                    </Text>
                    <Text class={muted}>{data().find((x) => x.slug === r.slug)?.pinned ? "★" : ""}</Text>
                  </View>
                ))}
            </View>
          ))}
        </Scroll>
        <View class={"h-11 px-5 justify-center border-t " + line}>
          <Tools />
        </View>
      </View>
    )
  }
  function ActionBar() {
    const tight = () => !studio() || narrow()
    return (
      <View
        class={
          !row()
            ? "hidden"
            : (tight() ? "h-[60px] px-4 " : "h-[78px] px-7 ") +
              (row()?.specs.length ? "border-t " + line + " " + panel : page) +
              " flex-row items-center gap-4"
        }
      >
        <View class={tight() || !row()?.specs.length ? "hidden" : "flex-row gap-2 items-center"}>
          <Image class="w-4 h-4" src={dark() ? tuneNight : tuneDay} />
          <Text class={"text-sm font-semibold " + ink}>变量</Text>
        </View>
        <Fields />
        <View
          testID="copy"
          focusable={false}
          onPress={copy}
          class="rounded-md h-10 px-4 gap-2 flex-row justify-center items-center bg-[#1E2C3D] dark:bg-[#C9D6E3]"
        >
          <Image class="w-4 h-4" src={dark() ? copyIconDay : copyIconNight} />
          <Text class="text-sm font-semibold text-[#F2F6FA] dark:text-[#1E2C3D]">复制全文</Text>
          <View class="rounded border border-[#8296AA] px-1">
            <Text class="text-xs text-[#F2F6FA] dark:text-[#1E2C3D]">Enter</Text>
          </View>
        </View>
      </View>
    )
  }
  function Hint({ keys, label }: { keys: string; label: string }) {
    return (
      <View class="flex-row items-center gap-1">
        <View class={"px-1 rounded border " + line}>
          <Text class={muted}>{keys}</Text>
        </View>
        <Text class={muted}>{label}</Text>
      </View>
    )
  }
  function Footer() {
    return (
      <View
        class={
          "flex-row px-5 items-center border-t " + (studio() ? "h-11 " : "h-[34px] ") + "" + line + " " + page
        }
      >
        <View class="flex-1 flex-row gap-3">
          {editing() ? (
            <Hint keys="Esc" label="完成编辑" />
          ) : (
            <View class="flex-row gap-3">
              <Hint keys="↑ ↓" label="选择" />
              {row()?.specs.length ? <Hint keys="Tab" label="填空" /> : null}
              {studio() ? null : <Hint keys="Esc" label="清空" />}
              <Hint keys="Ctrl F" label="搜索" />
            </View>
          )}
        </View>
        <Text class={muted}>
          {composing()
            ? "输入中"
            : status() || (studio() ? "示例  ·  仅本次会话，不写库" : "示例  ·  不写库")}
        </Text>
      </View>
    )
  }
  function Reader() {
    const serif = { fontFamily: "'SimSun', 'Microsoft YaHei UI', serif" }
    return (
      <View class={"flex-1 " + page}>
        <View
          class={(narrow() ? "h-11 " : "h-[54px] ") + "flex-row items-center px-6 gap-4 border-b " + line}
        >
          <View
            testID="directory"
            focusable={false}
            onPress={() => (narrow() ? drawer.set(!drawer()) : hidden.set(!hidden()))}
            class="w-6 h-9 justify-center"
          >
            <Image class="w-[18px] h-[18px]" src={dark() ? sidebarNight : sidebarDay} />
          </View>
          <View class={"flex-1 flex-row gap-2 items-center border-l pl-4 " + line}>
            <Image
              class="w-4 h-4"
              src={narrow() ? (dark() ? markDark : markLight) : dark() ? folderNight : folderDay}
            />
            {narrow() ? (
              <Image class="w-[138px] h-[18px] object-contain" src={dark() ? nameDark : nameLight} />
            ) : (
              <Text class={muted}>{row() ? row()?.category + "    ›    " + row()?.slug : "提示词仓"}</Text>
            )}
          </View>
          <View class={row() ? "flex-row items-center gap-4" : "hidden"}>
            <View testID="star" focusable={false} onPress={star}>
              <Text class={"text-lg " + sub}>{row()?.pinned ? "★" : "☆"}</Text>
            </View>
            <View
              testID="edit"
              focusable={false}
              onPress={edit}
              class={"flex-row gap-2 items-center pl-4 border-l " + line}
            >
              <Image class="w-4 h-4" src={dark() ? penNight : penDay} />
              <Text class={muted}>{editing() ? "完成" : "编辑"}</Text>
            </View>
            <View
              testID="properties"
              focusable={false}
              onPress={() => propsOpen.set(!propsOpen())}
              class={"flex-row gap-2 items-center pl-4 border-l " + line}
            >
              <Image class="w-4 h-4" src={dark() ? infoNight : infoDay} />
              <Text class={muted}>{propsOpen() ? "属性  ⌃" : "属性  ⌄"}</Text>
            </View>
          </View>
        </View>
        <View
          class={propsOpen() && row() ? "h-9 px-6 justify-center border-b " + line + " " + panel : "hidden"}
        >
          <Text class={muted}>
            {"分类    " +
              row()?.category +
              "        短名    " +
              row()?.slug +
              "        字数    " +
              preview().trim().length}
          </Text>
        </View>
        <View class="flex-1 items-center px-7">
          <View class="flex-1 w-full max-w-[710px]">
            <Scroll ref={(v) => (paper = v)} class={editing() ? "hidden" : "flex-1"}>
              <View
                class={
                  (compact() ? "mt-3 h-[52px] mb-3 " : "mt-9 h-[68px] mb-5 ") +
                  "flex-row items-center border-b " +
                  line
                }
              >
                <Text
                  style={serif}
                  class={(compact() ? "text-[26px] " : "text-[34px] ") + "font-bold flex-1 " + ink}
                >
                  {row()?.title || (results().length ? "分类已收起" : "没有匹配的提示词")}
                </Text>
                <Image
                  class={
                    !preview().includes("\n\n")
                      ? "hidden"
                      : compact()
                        ? "w-[168px] h-11 object-contain"
                        : "w-[244px] h-16 object-contain"
                  }
                  src={dark() ? lakeNight : lakeDay}
                />
              </View>
              {preview()
                .trim()
                .split(/\n\s*\n/)
                .map((part, i) => {
                  const lines = part.split("\n")
                  const section = i > 0 && lines.length > 1
                  return (
                    <View class={compact() ? "pb-4 flex-row" : "pb-6"}>
                      {section ? (
                        <View
                          class={compact() ? "flex-row gap-2 w-[96px]" : "flex-row gap-3 items-center pb-2"}
                        >
                          <Text class={muted}>
                            {String(i).padStart(2, "0") + (compact() ? "  ─" : "   ───")}
                          </Text>
                          <Text
                            style={serif}
                            class={(compact() ? "text-base " : "text-xl ") + "font-bold " + ink}
                          >
                            {lines[0].replace(/^\d+\s+/, "")}
                          </Text>
                        </View>
                      ) : null}
                      <Text
                        class={
                          (compact() ? "flex-1 text-sm leading-6 " : "text-[16px] leading-[30px] ") +
                          (!i && lines.length === 1 && preview().includes("\n\n") ? "font-medium " : "") +
                          ink
                        }
                      >
                        {section ? lines.slice(1).join("\n") : part}
                      </Text>
                    </View>
                  )
                })}
            </Scroll>
            <Input
              testID="editor"
              multiline
              ref={(v) => (editor = v)}
              class={editing() ? "flex-1 p-3 text-base " + ink : "hidden"}
              value={row()?.body || ""}
              onCompositionChange={ime}
              onChange={(e) => {
                const r = row()
                data.set(data().map((x) => (x === r ? { ...x, body: e.value } : x)))
                status.set("")
              }}
            />
          </View>
        </View>
        <ActionBar />
        <Footer />
      </View>
    )
  }
  function Quick() {
    return (
      <View class={"flex-1 " + page}>
        <View class={"h-[54px] flex-row items-center px-4 gap-4 border-b " + line}>
          <Image class="w-5 h-5" src={dark() ? markDark : markLight} />
          <Search />
          <Tools />
        </View>
        <Scroll class="flex-1 px-3 py-[6px]" onLayout={reveal}>
          <Text class={list().length ? "hidden" : "p-5 " + muted}>没有匹配的提示词</Text>
          {rows.map((_, i) => {
            const r = () => list()[i],
              on = () => r()?.slug === row()?.slug
            return (
              <View
                focusable={false}
                ref={(v) => (hits[i] = v)}
                onPress={() => select(r())}
                class={
                  !r()
                    ? "hidden"
                    : "h-[50px] rounded-lg justify-center px-3 gap-1" + (on() ? selected : hover)
                }
              >
                <View class="flex-row items-center">
                  <Text class={"flex-1 font-semibold text-sm " + ink}>{r()?.title}</Text>
                  <Text class={muted}>
                    {(r()?.pinned ? "★    " : "") + (r()?.category || "") + "   ›   " + (r()?.slug || "")}
                  </Text>
                </View>
                <Text class={"h-[18px] overflow-hidden " + muted}>
                  {fill(r(), answers()[r()?.slug] || []).split("\n")[0]}
                </Text>
              </View>
            )
          })}
        </Scroll>
        <ActionBar />
        <Footer />
      </View>
    )
  }
  return (
    <View
      class={"flex-1 " + ink}
      onLayout={(e) => {
        narrow.set(e.bounds.size.width < 900)
        compact.set(e.bounds.size.width < 900 || e.bounds.size.height < 620)
      }}
    >
      {studio() ? (
        directory() && !narrow() ? (
          <ResizablePanelGroup class="flex-1" handleClass="bg-[#C9D6E3] dark:bg-[#33475C]">
            <ResizablePanel size={width()} minSize={220} maxSize={260} onResize={(e) => width.set(e.size)}>
              <Directory />
            </ResizablePanel>
            <ResizablePanel>
              <Reader />
            </ResizablePanel>
          </ResizablePanelGroup>
        ) : (
          <View class="flex-1">
            <Reader />
            {directory() ? (
              <View class="absolute inset-0 flex-row">
                <View class={"w-[235px] border-r " + line}>
                  <Directory />
                </View>
                <View class="flex-1" onPress={() => drawer.set(false)} />
              </View>
            ) : null}
          </View>
        )
      ) : (
        <Quick />
      )}
    </View>
  )
}
function App() {
  return (
    <Window
      id="main"
      title="FA Prompt Studio  ·  速查"
      defaultSize={initial}
      resizable={true}
      restoreBounds={false}
      minSize={{ width: 560, height: 350 }}
      defaultPosition="center"
    >
      <Lookup />
    </Window>
  )
}
mount(App)
