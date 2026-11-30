// Листы PDF-альбома $Printer.plans (бандл 429/769) — вынесено из src/export.ts
// (этап 470): модуль проверки альбома (src/album) и CLI используют те же
// названия листов, не дублируя список, а export.ts реэкспортирует его.
// Ключи сверены с бандлом на этапе 433: класс Printer,
// plans=[{n,ru,sys,print}]. Порядок — как в бандле.
export const PRINTER_SHEETS: readonly { key: string; title: string; n: number }[] = [
  { key: "a", title: "Исходный план", n: 1 },
  { key: "b", title: "Демонтаж", n: 2 },
  { key: "c", title: "Перегородки", n: 3 },
  { key: "rooms", title: "Помещения", n: 4 },
  { key: "radiators", title: "Отопление", n: 5 },
  { key: "furniture", title: "Мебель", n: 6 },
  { key: "santeh", title: "Сантехника", n: 7 },
  { key: "water", title: "Водоснабжение", n: 8 },
  { key: "sockets", title: "Розетки", n: 9 },
  { key: "light", title: "Освещение", n: 10 },
  { key: "light_connections", title: "Выключатели", n: 11 },
  { key: "warm_floor", title: "Теплые полы", n: 12 },
  { key: "conditioners", title: "Кондиционеры", n: 13 },
  { key: "shield", title: "Электрощиток", n: 24 },
  { key: "security", title: "Безопасность", n: 23 },
  { key: "ventilation", title: "Вентиляция", n: 22 },
  { key: "cables", title: "Электропроводка", n: 14 },
  { key: "floor", title: "Напольные покрытия", n: 15 },
  { key: "walls", title: "Отделка стен", n: 16 },
  { key: "ceiling", title: "Потолки", n: 17 },
  { key: "hydroisolation", title: "Гидроизоляция", n: 18 },
  { key: "isolation", title: "Звукоизоляция", n: 19 },
  { key: "plaster", title: "Штукатурка", n: 20 },
  { key: "floor_cap", title: "Стяжка", n: 21 },
  { key: "projections", title: "Развертки стен", n: 0 },
];

export const PRINTER_SHEET_KEYS: readonly string[] = PRINTER_SHEETS.map((s) => s.key);

/**
 * Альтернативные названия листа в штампе страницы (этап 470): название в штампе
 * альбома печатается из имени плана редактора и может отличаться от ru-метки
 * $Printer.plans. Наблюдения на живых альбомах (отчёт .orca-reports/470-p2.md):
 * лист radiators печатается как «Радиаторы», а не «Отопление». Прочие —
 * разговорные варианты из задания P2; совпадение идёт по префиксу с границей,
 * лишний алиас не вредит.
 */
export const SHEET_TITLE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  radiators: ["Радиаторы"],
  warm_floor: ["Тёплые полы"],
  floor: ["Полы"],
  walls: ["Отделка"],
  isolation: ["Изоляция"],
  projections: ["Развёртки стен"],
  cables: ["Проводка"],
  shield: ["Щиток"],
};
