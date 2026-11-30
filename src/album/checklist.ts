// Чек-лист применимости листов альбома по модели (этап 470, P2).
//
// Применимость строится по компактной модели (compactModel, мм): есть ли в
// модели сущности соответствующего вида. Это словарь имён каталога и счётчики
// коллекций, а не норма. Ревью 474 №8: принадлежность предмета листу берётся
// из явных коллекций и словаря имён; предмет с НЕизвестным именем не считается
// мебелью по умолчанию — при таких предметах применимость листа «Мебель» —
// unknown, а не догадка. Вентиляционные приборы (например, ventilation_hole,
// docs/remplanner-features.md) относятся к листу «Вентиляция» даже без трасс;
// подстрока «vent» больше не приписывает их кондиционерам.
import type { CompactItem, CompactModel } from "../model/compact.ts";
import { PRINTER_SHEETS, SHEET_TITLE_ALIASES } from "./sheets.ts";
import type { SheetApplicability, SheetRow } from "./types.ts";

// Классификация предметов по имени каталога (как ROLE_PATTERNS аудита, но шире:
// вопрос «на каком листе предмет показан», а не роль в проверке кухни/санузла).
const RE = {
  radiator: /radiator/,
  fixture: /toilet|bidet|bathtub|_bath\b|bath$|shower|sink|washbasin|washing_machine|dishwasher|urinal/,
  waterpoint: /waterspot|water_column|drainage_column|ceiling_water|water_filter|water_heater|manifold|collector/,
  // «vent» убран (ревью 474 №8): вентиляционные приборы — отдельная группа,
  // подстрока vent приписывала ventilation_hole листу «Кондиционеры»
  climate: /conditioner(?!_cage)|air_curtain|breather|recuperator|_fan\b|fan$/,
  // приборы вентиляции по имени каталога (ventilation_hole и вентиляционные решётки)
  ventilation: /ventilation/,
  shield: /shield/,
  security: /security|alarm|camera|leak_sensor|motion_sensor|_gsm\b/,
  gas: /gas_/,
  electricPoint: /socket|switch|thermostat|thermo_socket|dimmer/,
  // трек-светильники track_single/track_double/track_triple — освещение
  // (эталон UI ui-ref-light-track_single.json: plan {light: 10}; ревью 482 №8)
  lamp: /lamp|chandelier|sconce|spotlight|_spot\b|pendant|candelabra|ceiling_light|wall_light|led_lamp|track/,
  // предметы без собственного листа: показываются только на «Исходном плане»
  // (эталон UI ui-ref-comm-conditioner_cage.json: plan {a: 1}; ревью 482 №8)
  planOnly: /conditioner_cage/,
  // мебель/техника каталога — известные имена; неизвестные имена НЕ мебель
  // (ревью 474 №8), они дают unknown, а не счётчик мебели по умолчанию.
  // Ревью 479 №8: тепловая завеса air_curtain — прибор климата (лист
  // «Кондиционеры», эталон UI tests/fixtures/ui-ref-climate-air_curtain.json:
  // plan содержит только conditioners), а не мебель по подстроке curtain —
  // явное исключение (?<!air_) для приборов климата.
  // Ревью 482 №8: «rack» больше не ловит track_* (подстрока внутри «track») —
  // негативный взгляд назад (?<!t)rack
  furniture:
    /table|chair|stool|sofa|couch|armchair|bed_|_bed\b|wardrobe|cabinet|dresser|sideboard|shelf|(?<!t)rack|shelving|desk|refrigerator|fridge|freezer|oven|stove|cooktop|hood|dishwasher|washing_machine|dryer|microwave|fireplace|carpet|(?<!air_)curtain|blinds|mirror|ladder|stair/,
} as const;

const DEMOUNTABLE = /radiator_old|electric_shield_old|water$|water_column_/;

function matches(item: CompactItem, re: RegExp): boolean {
  return re.test(item.name.toLowerCase());
}

function countItems(cm: CompactModel, re: RegExp, opts: { skipDemount?: boolean } = {}): number {
  return cm.items.filter((it) => matches(it, re) && (!opts.skipDemount || !it.demount)).length;
}

type Expectation = { key: string; title: string; applicable: SheetApplicability; basis: string };

function builtinSheets(cm: CompactModel): Expectation[] {
  const demountWalls = cm.walls.filter((w) => w.demount || (w.sectors?.length ?? 0) > 0 || w.openings.some((o) => o.demount)).length;
  const demountItems = cm.items.filter((it) => it.demount).length;
  const partitionWalls = cm.walls.filter((w) => w.plan === "c").length;
  const radiators = countItems(cm, RE.radiator, { skipDemount: true });
  const fixtures = countItems(cm, RE.fixture, { skipDemount: true });
  const waterpoints = countItems(cm, RE.waterpoint, { skipDemount: true });
  const waterPipes = cm.pipes.filter((p) => /^(water_pipe|water_hot_pipe|drainage_pipe)$/.test(p.type)).length;
  const electricPoints = countItems(cm, RE.electricPoint, { skipDemount: true });
  const lamps = countItems(cm, RE.lamp, { skipDemount: true });
  const lightLines = cm.led_strips.length + cm.stripes_light.length + cm.line_strips.length;
  const climateItems = countItems(cm, RE.climate, { skipDemount: true });
  const ventAppliances = countItems(cm, RE.ventilation, { skipDemount: true });
  const shieldItems = countItems(cm, RE.shield, { skipDemount: true });
  const securityItems = countItems(cm, RE.security, { skipDemount: true });
  // мебель — только предметы с ИЗВЕСТНЫМИ именами (ревью 474 №8); предмет вне
  // служебных и инженерных групп с незнакомым именем — «неизвестный предмет»
  const furnitureItems = countItems(cm, RE.furniture, { skipDemount: true });
  const unknownItems = cm.items.filter(
    (it) =>
      !it.demount &&
      !DEMOUNTABLE.test(it.name.toLowerCase()) &&
      !Object.values(RE).some((re) => matches(it, re)),
  ).length;
  const floors = cm.rooms.filter((r) => r.floor !== null && r.floor !== undefined).length;
  const ceilings =
    cm.rooms.filter((r) => r.ceiling !== null && r.ceiling !== undefined).length +
    cm.ceiling_rigels.length +
    cm.rigels.length +
    cm.zone_delimiters.filter((z) => z.type === "zone_ceiling").length;
  const hydro = cm.zone_delimiters.filter((z) => z.type === "zone_hydroisolation").length;
  // стяжка (этап 495): зоны-делители И живые записи rooms2[].caps
  const floorCapZones = cm.zone_delimiters.filter((z) => z.type === "zone_floor_cap").length;
  const floorCapRooms = cm.rooms.filter((r) => (r.caps?.length ?? 0) > 0).length;
  const floorCap = floorCapZones + floorCapRooms;
  const isolationRooms = cm.rooms.filter((r) => (r.isolations?.walls?.length ?? 0) > 0).length;
  const plasterRooms = cm.rooms.filter((r) => (r.plasters?.walls?.length ?? 0) > 0 || r.plasters?.ceiling !== undefined).length;
  const projectionsRooms = cm.rooms.filter((r) => r.prs && !r.prs.hidden).length;
  const prsFigures = cm.wall_moldings.length + cm.wall_niches.length;

  // yes/no — читаемые маркеры применимости в тернарниках ниже
  const yes = (): SheetApplicability => "yes";
  const no = (): SheetApplicability => "no";

  return [
    {
      key: "a", title: title("a"),
      applicable: cm.walls.length > 0 || cm.rooms.length > 0 || cm.items.length > 0 || cm.pillars.length > 0 ? "yes" : "no",
      basis: `стены: ${cm.walls.length}, помещения: ${cm.rooms.length}, предметы: ${cm.items.length}`,
    },
    {
      key: "b", title: title("b"),
      applicable: demountWalls > 0 || demountItems > 0 ? yes() : no(),
      basis: `демонтаж: участков стен ${demountWalls}, предметов старого фонда ${demountItems}`,
    },
    {
      key: "c", title: title("c"),
      applicable: partitionWalls > 0 ? yes() : no(),
      basis: `перегородки (plan c): ${partitionWalls}`,
    },
    {
      key: "rooms", title: title("rooms"),
      applicable: cm.rooms.length > 0 ? yes() : no(),
      basis: `помещения: ${cm.rooms.length}`,
    },
    {
      key: "radiators", title: title("radiators"),
      applicable: radiators > 0 || cm.pipes_heat.length > 0 ? yes() : no(),
      basis: `радиаторы: ${radiators}, трубы отопления: ${cm.pipes_heat.length}`,
    },
    {
      key: "furniture", title: title("furniture"),
      applicable: furnitureItems > 0 ? yes() : unknownItems > 0 ? "unknown" : no(),
      basis: furnitureItems > 0
        ? `предметы мебели/техники: ${furnitureItems}${unknownItems > 0 ? `, предметы не из известных групп: ${unknownItems}` : ""}`
        : unknownItems > 0
          ? `предметы не из известных групп: ${unknownItems} (принадлежность листу по имени не определяется)`
          : "предметы мебели/техники: 0",
    },
    {
      key: "santeh", title: title("santeh"),
      applicable: fixtures > 0 ? yes() : no(),
      basis: `приборы сантехники: ${fixtures}`,
    },
    {
      key: "water", title: title("water"),
      applicable: waterPipes > 0 || waterpoints > 0 ? yes() : no(),
      basis: `трубы воды/канализации: ${waterPipes}, точки воды: ${waterpoints}`,
    },
    {
      key: "sockets", title: title("sockets"),
      applicable: electricPoints > 0 ? yes() : no(),
      basis: `розетки/выключатели (предметы): ${electricPoints}`,
    },
    {
      key: "light", title: title("light"),
      applicable: lamps > 0 || lightLines > 0 ? yes() : no(),
      basis: `светильники: ${lamps}, световые линии: ${lightLines}`,
    },
    {
      key: "light_connections", title: title("light_connections"),
      applicable: cm.cables.length > 0 ? yes() : no(),
      basis: `связи выключатель→светильник: ${cm.cables.length}`,
    },
    {
      key: "warm_floor", title: title("warm_floor"),
      applicable: cm.warm_floors.length > 0 || cm.pipes_warm_floor.length > 0 || cm.cables_warm_floor.length > 0
        ? yes()
        : no(),
      basis: `контуры ТП: ${cm.warm_floors.length}, трубы: ${cm.pipes_warm_floor.length}, кабели: ${cm.cables_warm_floor.length}`,
    },
    {
      key: "conditioners", title: title("conditioners"),
      applicable: climateItems > 0 || cm.cables_conditioner.length > 0 || cm.pipes_conditioner.length > 0
        ? yes()
        : no(),
      basis: `приборы климата: ${climateItems}, кабели: ${cm.cables_conditioner.length}, трубы: ${cm.pipes_conditioner.length}`,
    },
    {
      key: "shield", title: title("shield"),
      applicable: cm.shields.length > 0 || shieldItems > 0 ? yes() : no(),
      basis: `щитки (конструктор): ${cm.shields.length}, предметы: ${shieldItems}`,
    },
    {
      key: "security", title: title("security"),
      applicable: securityItems > 0 ? yes() : no(),
      basis: `предметы безопасности: ${securityItems}`,
    },
    {
      // ревью 474 №8: прибор вентиляции (ventilation_hole) относится к листу
      // «Вентиляция» и без трасс — известная принадлежность прибора к листу
      key: "ventilation", title: title("ventilation"),
      applicable: cm.pipes_ventilation.length > 0 || ventAppliances > 0 ? yes() : no(),
      basis: `трубы вентиляции: ${cm.pipes_ventilation.length}, приборы вентиляции: ${ventAppliances}`,
    },
    {
      key: "cables", title: title("cables"),
      applicable: cm.cables_socket.length > 0 || cm.cables_conditioner.length > 0
        ? yes()
        : no(),
      basis: `кабели-проводка: ${cm.cables_socket.length + cm.cables_conditioner.length}`,
    },
    {
      key: "floor", title: title("floor"),
      applicable: floors > 0 ? yes() : no(),
      basis: `помещения с покрытием пола: ${floors} из ${cm.rooms.length}`,
    },
    {
      // отделка стен в компактной модели не видна (клэддинги/финишные слои стен
      // не входят в compactModel) — применимость неизвестна, не догадка
      key: "walls", title: title("walls"),
      applicable: "unknown",
      basis: "в компактном представлении модели отделка стен не видна",
    },
    {
      key: "ceiling", title: title("ceiling"),
      applicable: ceilings > 0 ? yes() : no(),
      basis: `потолки: покрытие в ${cm.rooms.filter((r) => r.ceiling).length} помещениях, закладные/ригели: ${cm.ceiling_rigels.length + cm.rigels.length}, зоны: ${cm.zone_delimiters.filter((z) => z.type === "zone_ceiling").length}`,
    },
    {
      key: "hydroisolation", title: title("hydroisolation"),
      applicable: hydro > 0 ? yes() : no(),
      basis: `зоны гидроизоляции: ${hydro} (зоны — не пирог и не узлы примыканий)`,
    },
    {
      key: "isolation", title: title("isolation"),
      applicable: isolationRooms > 0 ? yes() : no(),
      basis: `помещения с изоляцией стен: ${isolationRooms}`,
    },
    {
      key: "plaster", title: title("plaster"),
      applicable: plasterRooms > 0 ? yes() : no(),
      basis: `помещения со штукатуркой: ${plasterRooms}`,
    },
    {
      key: "floor_cap", title: title("floor_cap"),
      applicable: floorCap > 0 ? yes() : no(),
      basis: `зоны стяжки: ${floorCapZones}, помещения со стяжкой: ${floorCapRooms}`,
    },
    {
      key: "projections", title: title("projections"),
      applicable: projectionsRooms > 0 || prsFigures > 0 ? yes() : no(),
      basis: `помещения с развёртками: ${projectionsRooms}, молдинги/ниши: ${prsFigures}`,
    },
  ];
}

function title(key: string): string {
  return PRINTER_SHEETS.find((s) => s.key === key)?.title ?? key;
}

/**
 * Чек-лист применимости: встроенные листы альбома + пользовательские листы
 * (custom_plans — они всегда «нужны»: лист заведён в модели).
 */
export function sheetChecklist(cm: CompactModel): SheetRow[] {
  const rows: SheetRow[] = builtinSheets(cm).map((e) => {
    const row: SheetRow = {
      ...e,
      present: null,
      pages: [],
      status: e.applicable === "yes" ? "unknown" : e.applicable === "unknown" ? "unknown" : "not_applicable",
      criterion: "лист нужен, если в модели есть сущности соответствующего вида; наличие листа — по заголовкам страниц PDF",
      explanation: "лист не искали: нет сведений о страницах файла",
    };
    const aliases = SHEET_TITLE_ALIASES[e.key];
    if (aliases) {
      row.basis += ` (в штампе альбома может печататься как «${aliases.join("», «")}»)`;
    }
    return row;
  });
  for (const sheet of cm.custom_plans) {
    rows.push({
      key: `custom:${sheet.site_id}`,
      title: sheet.name,
      applicable: "yes",
      basis: `пользовательский лист (custom_plans), после листа «${sheet.after_plan}»`,
      present: null,
      pages: [],
      status: "unknown",
      criterion: "пользовательский лист заведён в модели — ожидается в альбоме по своему названию",
      explanation: "лист не искали: нет сведений о страницах файла",
    });
  }
  return rows;
}
