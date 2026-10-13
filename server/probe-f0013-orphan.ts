// F-0013: воспроизведение подписи инцидента владельца 2026-08-10.
// Гипотеза: состояние хранилища в памяти переживает исчезновение каталога лога на диске, и
// следующий append проходит проверку родителя ПО ПАМЯТИ, создавая файл, который начинается с
// осиротевшего коммита. При следующей загрузке такой сегмент отправляется в карантин целиком —
// журнал становится пустым.
import { mkdtemp, rm, readdir, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createVersionLogStore } from "./version-log-store"

const root = await mkdtemp(join(tmpdir(), "f0013-"))
const dir = join(root, "undo-log")
const store = createVersionLogStore()

const commit = (cid: string, parent: string | null, type: "snapshot" | "delta", atMs: number) =>
  ({ cid, parent, type, atMs, payload: { sig: cid, schedule: {} } })

console.log("1) обычная работа: базовый снимок + две дельты")
await store.append(dir, [commit("s-base", null, "snapshot", 1)], { advanceMain: true })
await store.append(dir, [commit("d-1", "s-base", "delta", 2)], { advanceMain: true })
await store.append(dir, [commit("d-2", "d-1", "delta", 3)], { advanceMain: true })
console.log("   на диске:", (await readdir(dir)).join(", "), "| коммитов:", (await store.stats(dir)).commits)

console.log("2) каталог лога исчезает с диска (как у владельца в 12:09), состояние в памяти НЕ трогаем")
await rm(dir, { recursive: true, force: true })
console.log("   каталог существует:", (await readdir(root)).includes("undo-log"))

console.log("3) следующая правка: append дельты, родитель которой есть только В ПАМЯТИ")
const res = await store.append(dir, [commit("d-3", "d-2", "delta", 4)], { advanceMain: true })
console.log("   rejectedFrom:", res.rejectedFrom, "| принято:", JSON.stringify(res).slice(0, 120))
const files = await readdir(dir).catch(() => [] as string[])
console.log("   файлы после append:", files.join(", "));
  if (files.length === 0) console.log("   (файла нет — append отвергнут: это и есть починка)")
for (const f of files.filter((n) => n.endsWith(".jsonl"))) {
  const text = await readFile(join(dir, f), "utf8")
  const lines = text.split("\n").filter((l) => l.trim() !== "")
  console.log(`   ${f}: строк ${lines.length}; первая строка parent=${JSON.parse(lines[0] ?? "{}").parent ?? "?"}, seq=${JSON.parse(lines[0] ?? "{}").seq ?? "?"}`)
}

console.log("4) перезапуск программы: свежее хранилище читает то, что лежит на диске")
const fresh = createVersionLogStore()
const chain = await fresh.readChain(dir, { from: "main", limit: 100 })
const after = await readdir(dir).catch(() => [] as string[])
console.log("   коммитов в цепочке:", chain.commits.length, "| refs:", JSON.stringify(chain.refs))
console.log("   файлы:", after.join(", "))
console.log(
  after.some((n) => n.includes(".broken"))
    ? "\n[probe] ВОСПРОИЗВЕДЕНО: сегмент отправлен в карантин, журнал пуст — подпись инцидента владельца."
    : "\n[probe] не воспроизвелось: карантина нет.",
)
await rm(root, { recursive: true, force: true })
