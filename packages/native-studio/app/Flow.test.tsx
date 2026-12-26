import { test, open, expect } from "nsh/test"
test("quick variables survive round trip", async () => {
  const app = await open("./App.tsx", { width: 1100, height: 720 })
  await app.keyboard.press("f3")
  expect(app.texts()).toContain("F3  工作室")
  await app.type("field0", "杭州湾")
  await app.keyboard.press("enter")
  expect(app.clipboard()?.startsWith("以杭州湾为背景")).toBe(true)
  await app.keyboard.press("f3")
  expect(app.texts()).toContain("以杭州湾为背景，写一段关于春雨的旅行手记。从一种声音写起，结尾留一个近景。")
  for (let i = 0; i < 15; i++) await app.keyboard.press("down")
  expect(app.texts()).toContain("研究    ›    question")
})
