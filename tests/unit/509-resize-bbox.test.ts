// 508 F6 (minor): после resize ожидание переразложения сравнивает ширину
// #main_svg с viewport. Боковая панель может сохранять разницу больше 2px и
// после УСПЕШНОЙ раскладки — тогда каждый resize ждал таймаут 3с, а подавление
// ошибки (.catch) не подтверждало стабильность геометрии. Теперь ожидание —
// СТАБИЛЬНЫЙ ненулевой bbox (два одинаковых ненулевых замера подряд), без
// привязки к ширине viewport.
import "./helpers/tmp-home.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { renderPlan } from "../../src/editor/adapter.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

type Bbox = { width: number; height: number };

/** Страница: predicate resize-ожидания исполняется по моку документа. */
function mockResizePage(opts: { bboxSequence: (Bbox | null)[] }) {
  const calls = { resizeWaitResolved: false, resizePredicateCalls: 0, screenshots: 0, resized: 0 };
  let poll = 0;
  let current: Bbox | null = null;
  const g = globalThis as unknown as { document?: unknown; __renderBboxStableKey?: string };
  const page = {
    async evaluate(fn: string | ((a?: unknown) => unknown), a?: unknown): Promise<unknown> {
      const src = String(fn);
      if (src.includes("groups_navi_item")) return "click";
      if (src.includes("getBoundingClientRect") && src.includes("canvas_v2_wrapper")) {
        return { selector: "#canvas_v2_wrapper svg", index: 0 };
      }
      return {}; // fog, dimensions, focus
    },
    async waitForFunction(fn: unknown, arg: unknown, _o?: unknown): Promise<void> {
      if (arg === undefined) {
        // resize-ожидание: исполняем predicate по последовательности bbox
        calls.resizePredicateCalls = 0;
        const predicate = fn as () => boolean;
        g.document = {
          querySelector: (sel: string) => (sel === "#main_svg" && current !== null ? { getBoundingClientRect: () => current } : null),
        };
        try {
          // имитация polling: не больше длины последовательности замеров
          for (let i = 0; i < opts.bboxSequence.length + 2; i++) {
            calls.resizePredicateCalls++;
            current = poll < opts.bboxSequence.length ? (opts.bboxSequence[poll] ?? current) : current;
            poll++;
            if (predicate()) {
              calls.resizePredicateCalls = i + 1;
              return;
            }
          }
        } finally {
          g.document = undefined;
          g.__renderBboxStableKey = undefined;
        }
        throw new Error(`Timeout 3000ms exceeded (resize bbox)`);
      }
      throw new Error(`Timeout 30000ms exceeded (items)`);
    },
    async waitForTimeout(_ms: number) {},
    viewportSize() { return { width: 1600, height: 1000 }; },
    async setViewportSize(_vp: { width: number; height: number }) { calls.screenshots = calls.screenshots; },
    locator(_selector: string) {
      return {
        nth(_i: number) {
          return { async screenshot(): Promise<Buffer> { return PNG; } };
        },
      };
    },
  };
  return { page: page as never, calls };
}

test("508 F6: resize ждёт стабильный ненулевой bbox — расхождение с viewport больше 2px не таймаут", async () => {
  // bbox сходится к 805x600 и стабилен: от viewport 1200 отличается на 395px —
  // прежний предикат (сравнение с шириной viewport) никогда не был бы истинным
  const { page, calls } = mockResizePage({
    bboxSequence: [{ width: 800, height: 590 }, { width: 805, height: 600 }, { width: 805, height: 600 }],
  });
  const buf = await renderPlan(page, { widthPx: 1200 });
  assert.ok(Buffer.isBuffer(buf));
  assert.equal(calls.resizePredicateCalls, 3, "предикат завершён не первым замером (стабильность)");
});

test("508 F6: нулевой bbox не считается стабильным — ожидание не проходит", async () => {
  const { page, calls } = mockResizePage({
    bboxSequence: [{ width: 0, height: 0 }, { width: 0, height: 0 }, { width: 0, height: 0 }, { width: 0, height: 0 }],
  });
  // ожидание завершится таймаутом и ПОДАВИТСЯ (.catch) — PNG всё равно
  // возвращается, но факт таймаута виден по числу вызовов предиката
  const buf = await renderPlan(page, { widthPx: 1200 });
  assert.ok(Buffer.isBuffer(buf));
  assert.ok(calls.resizePredicateCalls >= 4, "нулевой bbox признан стабильным раньше конца последовательности");
});
