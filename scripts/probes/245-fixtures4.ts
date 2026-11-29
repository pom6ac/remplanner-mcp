// 245: эталоны «Отделка» ч.2 — один evaluate: редакторские части через $-менеджеры.
// Запуск по явному аргументу run (ревью 246 №8): код не выполняется при импорте.
//
// 477 (финальный фикс, rev. major №2 + blocker №1): наружу (stdout и файлы
// .orca-reports) идут ТОЛЬКО белые списки:
//  - geo — только агрегаты (счётчик рёбер, округлённая длина, признаки); сырые
//    id и вершины полигона комнаты наружу не идут;
//  - steps — имя шага, признак ok и ЧИСЛО полей части; элемент потолочного
//    плинтуса целиком (и любое добавленное поле) наружу не идёт;
//  - исключения редактора — фиксированный код editor_error, текст (до 250
//    символов) за пределы страницы не выходит;
//  - post/server — только счётчики коллекций комнаты; полная комната и полная
//    копия project.copy("server") не сохраняются.
// Проекция — чистыми экспортируемыми функциями (офлайн-тесты с вложенным
// искусственным маркером проверяют stdout/steps/post/server).
import { launch, newAnonProject, buildBase, switchSheet, pickTool, clickAt, escape, writeOut } from "./phase2-lib.ts";
import { writeFileSync } from "node:fs";

// ---------------------------------------------------------------- белые списки (чистые функции)

/** Сырой шаг evaluate: имя, ok/часть или ошибка (что вернула страница). */
export type RawStep = { step: string; ok?: unknown; part?: unknown; error?: unknown };

/** Разрешённые типы значений в агрегате (ревью 477 major №2: поля и типы модели). */
export type StepSummary = { step: string; ok: boolean; part_fields: number; error: "editor_error" | null };

/** Шаги: только имя шага, булев ok и число полей части; текст ошибки заменяется
 *  фиксированным кодом editor_error — произвольный текст наружу не идёт. */
export function summarizeSteps(steps: RawStep[]): StepSummary[] {
  return steps.map((s) => ({
    step: String(s.step),
    ok: s.ok === true,
    part_fields: s.part !== null && typeof s.part === "object" && !Array.isArray(s.part) ? Object.keys(s.part).length : 0,
    error: s.error !== undefined ? "editor_error" : null,
  }));
}

/** Сырой geo из evaluate: вершины, id комнаты/потолка, длина ребра. */
export type RawGeo = {
  nEdges?: unknown;
  len?: unknown;
  ceilId?: unknown;
  hasCeil?: unknown;
  sgn?: unknown;
};

/** geo — только агрегаты: счётчик рёбер, округлённая длина (мм), признаки.
 *  id комнаты/потолка и вершины полигона наружу не идут. */
export function summarizeGeo(g: RawGeo): { edges: number; edge_len_mm: number; has_ceil: boolean } {
  return {
    edges: Number(g.nEdges) || 0,
    edge_len_mm: Math.round(Number(g.len) || 0),
    has_ceil: g.hasCeil === true || (g.ceilId !== undefined && g.ceilId !== null && g.ceilId !== ""),
  };
}

/** Сырая копия project.copy("server"). */
export type RawServerCopy = { rooms2?: Record<string, Record<string, unknown>> | null };

/** post/server — только счётчики коллекций КОМНАТЫ (ревью 477 major №2):
 *  полная комната и полная копия модели наружу не идут. */
export function summarizeServerCopy(post: RawServerCopy, roomId: string): {
  rooms: number; room_present: boolean;
  ceiling_moldings: number; floor_moldings: number; decors: number;
} {
  const rooms2 = post.rooms2 ?? {};
  const room = typeof roomId === "string" ? rooms2[roomId] : undefined;
  const count = (v: unknown): number => (Array.isArray(v) ? v.length : v !== null && typeof v === "object" ? Object.keys(v).length : 0);
  return {
    rooms: Object.keys(rooms2).length,
    room_present: room !== undefined,
    ceiling_moldings: count(room?.["ceilingMoldings"]),
    floor_moldings: count(room?.["floorMoldings"]),
    decors: count(room?.["decors"]),
  };
}

/** Полная проверка вывода пробы на вложенный посторонний маркер (тест 478):
 *  stdout-агрегаты, steps, post и server не содержат ни одного значения,
 *  которого нет в белых списках. */
export function fixtureOutputWhitelisted(raw: { steps: RawStep[]; geo: RawGeo; post: RawServerCopy; server: RawServerCopy }, roomId: string, probe: string): boolean {
  const out = JSON.stringify({
    geo: summarizeGeo(raw.geo),
    steps: summarizeSteps(raw.steps),
    post: summarizeServerCopy(raw.post, roomId),
    server: summarizeServerCopy(raw.server, roomId),
  });
  return !out.includes(probe);
}

async function main(): Promise<void> {
  const browser = await launch();
  const page = await newAnonProject(browser);
  await buildBase(page);

  await switchSheet(page, "ceiling");
  console.log("gypsum pick:", await pickTool(page, "gypsum_ceiling"));
  await clickAt(page, { x: 150, y: -150 });
  await escape(page);

  // geo остаётся ВНУТРИ страницы (нужен для постановки частей); наружу — только агрегаты
  const geoRaw = await page.evaluate(() => {
    const rooms = Object.values<any>((window as any).ROOMS2 ?? {});
    const room = rooms.find((r: any) => {
      const poly: any[] = r.polygon ?? [];
      if (poly.length < 3) return false;
      const cx = poly.reduce((s: number, p: any) => s + p.x, 0) / poly.length;
      const cy = poly.reduce((s: number, p: any) => s + p.y, 0) / poly.length;
      return cx > 100 && cx < 200 && cy > -200 && cy < -100;
    });
    if (!room) return null;
    const poly = room.polygon;
    let best = { len: -1, i: 0 };
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const l = Math.hypot(b.x - a.x, b.y - a.y);
      if (l > best.len) best = { len: l, i };
    }
    const a = poly[best.i], b = poly[(best.i + 1) % poly.length];
    const nx = (b.y - a.y) / best.len, ny = -(b.x - a.x) / best.len;
    const cx = poly.reduce((s: number, p: any) => s + p.x, 0) / poly.length;
    const cy = poly.reduce((s: number, p: any) => s + p.y, 0) / poly.length;
    return { id: room.id, a, b, len: best.len, nx, ny, sgn: nx * (cx - (a.x + b.x) / 2) + ny * (cy - (a.y + b.y) / 2) > 0 ? 1 : -1,
      nEdges: poly.length, ceilId: room.ceilings?.[0]?.id ?? null };
  });
  if (!geoRaw) { console.log("FATAL: комната не найдена"); await browser.close(); process.exit(1); }
  const geoSummary = summarizeGeo({ nEdges: geoRaw.nEdges, len: geoRaw.len, ceilId: geoRaw.ceilId });
  console.log("geo:", JSON.stringify(geoSummary));
  if (!geoSummary.has_ceil) { console.log("FATAL: потолок не создан"); await browser.close(); process.exit(1); }

  // страница возвращает ТОЛЬКО белые списки: ok/счётчик полей, ошибки — кодом
  const res = await page.evaluate((g) => {
    const w: any = window as any;
    const room = w.ROOMS2[g.id];
    const out: any = { steps: [] };
    const along = (t: number) => ({ x: g.a.x + (g.b.x - g.a.x) * t, y: g.a.y + (g.b.y - g.a.y) * t });
    const ins = (t: number, d: number) => { const p = along(t); return { x: p.x + g.nx * d * g.sgn, y: p.y + g.ny * d * g.sgn }; };
    const mat = (a: any, n: number) => { const x = Array.isArray(a) ? a : []; while (x.length < n) x.push({ exist: false }); return x; };
    const tryStep = (name: string, fn: () => unknown) => {
      try {
        const part = fn() as { ok?: unknown; part?: unknown };
        // наружу — только ok и ЧИСЛО полей части (rev. 477 major №2):
        // элемент плинтуса целиком (и любые доп. поля) не покидает страницу
        const p = part?.part;
        out.steps.push({ step: name, ok: part?.ok === true, part_fields: p !== null && typeof p === "object" ? Object.keys(p).length : 0 });
      } catch {
        // текст исключения (может содержать чувствительное) наружу не идёт —
        // фиксированный код (rev. 477 blocker №1)
        out.steps.push({ step: name, error: "editor_error" });
      }
    };

    tryStep("ceiling-molding", () => {
      room.ceilingMoldings = mat(room.ceilingMoldings, room.edges.length);
      w.tool = "molding";
      const ok = w.$CeilingLining.create_line(ins(0.3, 5), ins(0.7, 5), { ...room.edges[0], index: 0 }, g.id, 1, 0, "gray", "part", false);
      return { ok, part: JSON.parse(JSON.stringify(room.ceilingMoldings[0])) };
    });
    tryStep("floor-molding", () => {
      room.floorMoldings = mat(room.floorMoldings, room.edges.length);
      w.tool = "floor_molding_plastic";
      const ok = w.$FloorLining.create_line(ins(0.3, 6), ins(0.7, 6), { ...room.edges[0], index: 0 }, g.id, 1, 0, "gray", "part", false);
      return { ok, part: JSON.parse(JSON.stringify(room.floorMoldings[0])) };
    });
    tryStep("wall-apron", () => {
      room.decors = mat(room.decors, room.edges.length);
      w.tool = "wall_apron";
      const ok = w.$DecorLining.create_line(ins(0.3, 5), ins(0.7, 5), { ...room.edges[0], index: 0 }, g.id, 1, 0, "gray", "part", false);
      return { ok, part: JSON.parse(JSON.stringify(room.decors[0])) };
    });
    tryStep("painting-tile", () => {
      w.tool = "painting_tile";
      const ok = w.$DecorLining.create_line(ins(0.3, 5), ins(0.7, 5), { ...room.edges[1], index: 1 }, g.id, 1, 1, "gray", "part", false);
      return { ok, part: JSON.parse(JSON.stringify(room.decors[1])) };
    });
    tryStep("wallpaper-tiles", () => {
      w.tool = "wallpaper_tiles";
      const ok = w.$DecorLining.create_line(ins(0.3, 5), ins(0.7, 5), { ...room.edges[2], index: 2 }, g.id, 1, 2, "gray", "part", false);
      return { ok, part: JSON.parse(JSON.stringify(room.decors[2])) };
    });
    return out;
  }, geoRaw);
  const stepsSummary = summarizeSteps(res.steps as RawStep[]);
  console.log(JSON.stringify(stepsSummary, null, 1));
  writeOut("245f4-steps", stepsSummary);

  const resp = page.waitForResponse((r) => r.url().includes("/save/"), { timeout: 30000 }).catch(() => null);
  await page.evaluate(() => { const w: any = window as any; try { w.project.localSave(); } catch { /* */ } w.project.save(false, true); });
  const r = await resp;
  { const t = r ? await r.text() : ""; let ok = false; try { ok = JSON.parse(t).result === "success"; } catch { /* не JSON */ } console.log("save:", r ? `result_success=${ok} bytes=${t.length}` : "none"); }
  await page.waitForTimeout(5500);
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => (window as any).WALLS && (window as any).$Project, null, { timeout: 60000 });
  await page.waitForTimeout(3000);
  // post/server — только счётчики коллекций комнаты (полная комната и полная
  // копия project.copy("server") наружу не идут — rev. 477 major №2)
  const post = await page.evaluate(() => {
    const rooms2: Record<string, Record<string, unknown>> = (window as any).project?.copy("server")?.rooms2 ?? {};
    const out: Record<string, unknown> = {};
    for (const [id, room] of Object.entries(rooms2)) {
      const count = (v: unknown): number => (Array.isArray(v) ? v.length : v !== null && typeof v === "object" ? Object.keys(v).length : 0);
      out[id] = {
        ceiling_moldings: count(room["ceilingMoldings"]),
        floor_moldings: count(room["floorMoldings"]),
        decors: count(room["decors"]),
      };
    }
    return out;
  });
  writeOut("245f4-post", post);
  writeFileSync(".orca-reports/tmp/245f4-server.json", JSON.stringify({ rooms: post }, null, 1));
  await browser.close();
  process.exit(0);
}

if (process.argv[2] !== "run") {
  console.error("запуск по явному аргументу: … " + process.argv[1] + " run");
  process.exit(0);
}
await main();
