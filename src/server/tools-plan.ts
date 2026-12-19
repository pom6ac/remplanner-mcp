import { createHash } from "node:crypto";
import { z } from "zod";
import { SCENARIO_HINT } from "./context.ts";
import type { ServerContext } from "./context.ts";
import { ok, tool, type ToolDefLike } from "./toolkit.ts";
import {
  addWall, addPolyline, addRoomRect, addRoomPolygon, updateWall, moveWall, splitWall, deleteWall,
  type MmPoint,
} from "../model/walls.ts";
import { addOpening, updateOpening, deleteOpening, OPENING_KINDS, KIND_BY_HOLE_TYPE } from "../model/openings.ts";
import { addPillar, updatePillar, deletePillar } from "../model/pillars.ts";
import { demolish, demolishCancel } from "../model/demolition.ts";
import { projectSetHeight } from "../model/height.ts";
import { McpError } from "../errors.ts";
import { addRigel, updateRigel, deleteRigel } from "../model/rigels.ts";
import { addGasLine, updateGasLine, deleteGasLine, addPipe, updatePipe, deletePipe, MAX_PIPE_PATH_NODES, type PipeKind, type ClimatePipeKind } from "../model/pipes.ts";
import { mergeWaterSpot, unsetWaterSpot, removePipeVertex, waterSpotMergeResult, waterSpotMergeError, waterSpotUnsetResult, waterSpotUnsetError } from "../model/waterspots.ts";
import { addWarmFloor, updateWarmFloor, deleteWarmFloor } from "../model/climate.ts";
import { warmWallAdd, warmWallUpdate, warmWallDelete, warmWallList, warmWallEntries } from "../model/warmwall.ts";
import { addLightLine, updateLightLine, deleteLightLine, MAX_LIGHT_PATH_NODES, type LightKind } from "../model/lighting.ts";
import { addCable, deleteCable, MAX_CABLE_PATH_NODES } from "../model/electric.ts";
import { addElecCable, updateElecCable, deleteElecCable, MAX_ELEC_PATH_NODES, SOCKET_CABLE_TOOLS, type ElecPathElement } from "../model/electric2.ts";
import {
  addShieldRail, deleteShieldRail, addShieldModule, updateShieldModule, deleteShieldModule,
  addShieldWire, deleteShieldWire, SHIELD_MODULE_TYPES, SHIELD_WIRE_TYPES, SHIELD_RAIL_MAX_DIN, type ShieldPortRef,
  addShieldBus, updateShieldBus, deleteShieldBus, SHIELD_BUS_MIN_SOCKETS, SHIELD_BUS_MAX_SOCKETS,
  addShieldCollector, updateShieldCollector, deleteShieldCollector,
} from "../model/shield.ts";
import {
  addRuler, updateRuler, deleteRuler, addComment, updateComment, deleteComment,
  dimsList, commentsList, resolveRuler, resolveComment, unescapeCommentText,
} from "../model/dims.ts";
import { cmToMm, mmToCm } from "../model/units.ts";
import type { LedStrip, StripLight, LineStrip } from "../model/types.ts";
import { addFloorHole, updateFloorHole, deleteFloorHole, addCeilingHole, updateCeilingHole, deleteCeilingHole } from "../model/floorhole.ts";
import {
  MAX_POLYLINE_POINTS,
  MAX_POLYGON_VERTICES,
  MAX_RENDER_WIDTH_PX,
  MAX_NAME_CHARS,
  MAX_KEY_CHARS,
  MAX_QUERY_CHARS,
  MAX_SERVICE_COMMENT_CHARS,
  SHEET_NAME_PATTERN,
} from "../limits.ts";
import {
  setFloorFinish, removeFloorFinish, setWallFinish, removeWallFinish, setCeilingFinish, removeCeilingFinish,
  resolveRoom as resolveRoomFinish, finishList,
  FLOOR_MOLDING_TYPES, setFloorMolding, removeFloorMolding, setCeilingMolding, removeCeilingMolding,
  addCeilingNiche, removeCeilingNiche,
  setFloorOffset, setFloorAnchor,
  CAP_KINDS, setCapFinish, removeCapFinish,
} from "../model/finish.ts";
import { setRoomName, setRoomColor } from "../model/room-fields.ts";
import {
  applyPlaster, removePlaster, applyIsolation, removeIsolation,
  PLASTER_KINDS, ISOLATION_KINDS, liningPartsOfRoom, ceilingLiningOfRoom,
} from "../model/plaster.ts";
import { addZoneDelimiter, removeZoneDelimiter, zoneDelimiterList, ZONE_DELIMITER_PLANS, type ZoneDelimiterType } from "../model/zone.ts";
import { addCeilingRigel, updateCeilingRigel, deleteCeilingRigel, ceilingRigelList, type CeilingRigelRec } from "../model/ceiling-rigels.ts";
import { setCeilingComplex } from "../model/ceiling-complex.ts";
import {
  addBorderRing, updateBorder, deleteBorder, addTerraceFence, addTerraceColumn, updateTerraceColumn, deleteTerraceColumn,
} from "../model/terraces.ts";
import { addBalcony, updateBalcony, deleteBalcony, balconyWall } from "../model/balcony.ts";
import { addItem, updateItem, deleteItem, socketGroupAngleDeg } from "../model/items.ts";
import { compactModel, wallLengthMm } from "../model/compact.ts";
import { validateModel } from "../model/validate.ts";
import { renderPlanToFile } from "../render.ts";
import { capture3d, publish3d, type Render3dPreset } from "../render3d.ts";
import { modelHash } from "../model/canonical.ts";
import type { Model, ItemProps } from "../model/types.ts";
// DTO-слой (аудит 65 C4): zod-примитивы, ссылки/метки model_get и преобразования
// editor↔public вынесены в src/dto; tools-*.ts — регистрация + workspace + DTO.
import { mmInt, mmIntSigned, mm, mmPoint } from "../dto/units.ts";
import { throwNotFound } from "../dto/common.ts";
import { resolveWall, wallRef, thickness, resolveWallMaterial } from "../dto/walls.ts";
import { swing, resolveOpeningWall, openingAddArgs, openingUpdateParams } from "../dto/openings.ts";
import { position, positionMove, resolveItem, normalizePosition, againstWallCenter, itemsInRoom, catalogFoundView, catalogEntryView } from "../dto/items.ts";
import { resolvePillar, resolveRigel, ceilingType, ceilingTypeNoDesc, resolveGasLine, resolvePipe, resolveWarmFloor, resolveWarmWall, resolveLightLine, resolveFloorHole, resolveCeilingHole, resolveCableLamp } from "../dto/structures.ts";
import { resolveBorder, borderResponse } from "../dto/borders.ts";
import { dimOffsetSide, dimSheet, offsetSideInternal, offsetSidePublic, sheetInternal, sheetPublic, commentTextWarnings, drawPlanInternal, drawPlanPublic } from "../dto/dims.ts";
import { addSheet, updateSheet, deleteSheet, sheetPlanKey, sheetByName, SHEET_AFTER_PLANS, SHEET_CONTENT_KEYS, SHEET_DEFAULT_AFTER_PLAN } from "../model/sheets.ts";
import { addFreeline, addThickLine, addFigure, updateLine, updateFigure, deleteLine, deleteFigure, resolveLine, resolveFigure, validateDrawPlan, FREE_FIGURE_TYPES, THICK_LINE_WIDTH_MM_MIN, THICK_LINE_WIDTH_MM_MAX } from "../model/draw.ts";
import { addPicture, updatePicture, resolvePicture, deletePicture, parseImageSize, pictureTextWarnings, type PictureEntity } from "../model/pictures.ts";
import { addPrsFigure, updatePrsFigure, deletePrsFigure, setPrsSettings, setWallDecorAnchor, prsFigureLabel, prsFigurePublic } from "../model/projections.ts";
import { socketCatalogType } from "../model/electric.ts";
import { uploadPicture } from "../api.ts";
import { PICTURE_MAX_BYTES } from "../limits.ts";
import { rawEditorPayload } from "../dto/model-payload.ts";
import { PRO_TOOL_GROUPS, assertProToolAllowed, assertProPartialAllowed, type ProToolGroup } from "./pro.ts";

// T19: инструменты стен, проёмов, предметов, каталога и чтения (design §7.2–7.4, §7.6).

// T19: инструменты стен, проёмов, предметов, каталога и чтения (design §7.2–7.4, §7.6).

// ---------- Публичные enum и преобразования editor↔public вынесены в src/dto ----------
// units.ts — мм-примитивы; walls.ts — wallRef/thickness/материалы; openings.ts —
// swing и аргументы проёмов; items.ts — позиции/каталог; structures.ts —
// колонны/ригели/трубы/свет/проёмы пола; borders.ts — терраса и участок;
// dims.ts — размеры/комментарии; model-payload.ts — сырой payload редактора.

// Ревью 285 №1: index у shield_module_update — позиция в DIN на сетке 0.5, не мм
// (mmInt): перенос вправо требует позицию «конец соседа − 0.5», для соседа
// шириной ≥ 1 DIN это всегда дробное число, и mmInt делал перенос вправо
// невозможным.
const shieldIndexDin = z.number().finite().min(0).max(SHIELD_RAIL_MAX_DIN).multipleOf(0.5)
  .describe("DIN-позиция на рейке, сетка 0.5 (0..48)");

/**
 * Тексты инструментов zone_<t>_add/remove по типу разделителя (ревью 298 №11:
 * один источник — из него же генерируются и метки, и подсказки; снапшот c4
 * байт-в-байт совпадает с прежними литералами).
 */
const ZONE_TOOL_TEXTS: Record<ZoneDelimiterType, { add: string; remove: string }> = {
  zone_ceiling: {
    add:
      "Провести линию-разделитель зон потолка в комнате (лист «Потолки», инструмент " +
      "«Зонировать потолок»; PRO). Линия делит потолок комнаты на зоны с разной отделкой. " +
      "from_mm/to_mm — концы линии (мм); каждый конец магнитится к ребру комнаты (в 150 мм) " +
      "или к грани потолочного ригеля/закладной (в 100 мм), как в редакторе: линия строится " +
      "внутри одной комнаты от одной внешней стены до другой и не пересекает стены, колонны, " +
      "ригели и другие разделители зон потолка. id — метка ZD<n> для zone_ceiling_remove и finish_get. " +
      "После правки вызывайте model_validate и project_save.",
    remove:
      "Удалить линию-разделитель зон потолка (инструмент «ластик» на линии). " +
      "delimiter_id — метка ZD<n> из finish_get или id сайта из zone_ceiling_add.",
  },
  zone_floor: {
    add:
      "Провести линию-разделитель зон пола в комнате (лист «Напольные покрытия», инструмент " +
      "«Зонирование»; PRO). Линия делит пол комнаты на зоны с разным покрытием. " +
      "from_mm/to_mm — концы линии (мм); каждый конец магнитится к ребру комнаты (в 150 мм), как в редакторе: " +
      "линия строится внутри одной комнаты от одной внешней стены до другой и не пересекает стены, колонны " +
      "и другие разделители зон пола (разделители других листов — потолка — пересекать можно). " +
      "id — метка ZD<n> для zone_floor_remove и finish_get. После правки вызывайте model_validate и project_save.",
    remove:
      "Удалить линию-разделитель зон пола (инструмент «ластик» на линии). " +
      "delimiter_id — метка ZD<n> из finish_get или id сайта из zone_floor_add.",
  },
  zone_hydroisolation: {
    add:
      "Провести линию-разделитель зон гидроизоляции в комнате (лист «Гидроизоляция», инструмент " +
      "«Зонирование»; PRO). from_mm/to_mm — концы линии (мм); каждый конец магнитится к ребру комнаты (в 150 мм), " +
      "как в редакторе: линия строится внутри одной комнаты от одной внешней стены до другой и не пересекает " +
      "стены, колонны и другие разделители зон гидроизоляции (разделители других листов пересекать можно). " +
      "id — метка ZD<n> для zone_hydroisolation_remove и finish_get. После правки вызывайте model_validate и project_save.",
    remove:
      "Удалить линию-разделитель зон гидроизоляции (инструмент «ластик» на линии). " +
      "delimiter_id — метка ZD<n> из finish_get или id сайта из zone_hydroisolation_add.",
  },
  zone_floor_cap: {
    add:
      "Провести линию-разделитель зон стяжки в комнате (лист «Стяжка», инструмент «Зонирование»; PRO). " +
      "from_mm/to_mm — концы линии (мм); каждый конец магнитится к ребру комнаты (в 150 мм), как в редакторе: " +
      "линия строится внутри одной комнаты от одной внешней стены до другой и не пересекает стены, колонны " +
      "и другие разделители зон стяжки (разделители других листов пересекать можно). " +
      "id — метка ZD<n> для zone_floor_cap_remove и finish_get. После правки вызывайте model_validate и project_save.",
    remove:
      "Удалить линию-разделитель зон стяжки (инструмент «ластик» на линии). " +
      "delimiter_id — метка ZD<n> из finish_get или id сайта из zone_floor_cap_add.",
  },
  zone_c: {
    add:
      "Провести линию-разделитель зон комнаты (лист «Перегородки», инструмент «Зонирование»). " +
      "Линия делит зоны комнаты (rooms2[].zones); имя помещения хранится в комнате и не теряется, " +
      "а имена/флаги зон-родителей редактор при делении сбрасывает (безымянные зоны-наследники — стандарт редактора). " +
      "from_mm/to_mm — концы линии (мм); каждый конец магнитится к ребру комнаты (в 150 мм), как в редакторе: " +
      "линия строится внутри одной комнаты от одной внешней стены до другой и не пересекает стены, колонны " +
      "и другие разделители зон того же листа (разделители других листов пересекать можно). " +
      "id — метка ZD<n> для zone_c_remove и finish_get. После правки вызывайте model_validate и project_save.",
    remove:
      "Удалить линию-разделитель зон комнаты (инструмент «ластик» на линии, лист «Перегородки»). " +
      "delimiter_id — метка ZD<n> из finish_get или id сайта из zone_c_add.",
  },
};

export function planTools(ctx: ServerContext, render3d = capture3d): Record<string, ToolDefLike> {
  const wsOf = () => ctx.workspace();
  // Дополнительная защита от застывшего canvas между вызовами. Храним только
  // отпечатки PNG по ревизиям до завершения сессии MCP, в том числе при возврате к плану.
  const frameViews = new Map<string, string>();

  // Тарифный гейт PRO-инструментов (этап 328, единое правило — реестр src/server/pro.ts):
  // инструмент, помеченный is_pro в разметке редактора, на тарифе без PRO отклоняется
  // гейтом тарифа. Анонимный проект равен бесплатному тарифу (design §4),
  // неизвестный тариф трактуется как бесплатный. Ревью 329 №1: копии гейтов
  // (assertProMaterialAllowed/assertShieldAllowed) удалены — текст ошибки живёт
  // только в pro.ts (проверяется тестом).
  const PRO_BY_TOOL = new Map<string, ProToolGroup>(PRO_TOOL_GROUPS.flatMap((g) => g.tools.map((t) => [t, g])));
  const proGate = async (tool: string): Promise<void> => {
    const g = PRO_BY_TOOL.get(tool);
    if (!g) throw new McpError("INTERNAL", `инструмент ${tool} отсутствует в реестре PRO (src/server/pro.ts)`);
    await assertProToolAllowed(ctx, wsOf().project, tool, g.label);
  };

  // Частичные гейты (PRO_PARTIAL_TOOLS): инструмент гейтится только по
  // is_pro-ключу (материал/покрытие/позиция каталога) — ревью 329 №1/№2.
  const proGateKey = async (tool: string, key: string, hint?: string): Promise<void> => {
    await assertProPartialAllowed(ctx, wsOf().project, tool, key, hint);
  };

  /**
   * Выбор материала и плана по kind — чистая часть в src/dto/walls.ts
   * (ревью 129 C7a/C4); здесь — только PRO-гейт тарифа по флагу resolved.pro.
   */


  // ---------- нижняя панель и листы (этап 375): помощники ----------

  /** Лист по публичной ссылке: site_id, метка S<n> или имя. */
  const resolveSheetRef = (m: Model, ref: string): string => {
    const map = (m.custom_plans ?? {}) as Record<string, { id: string; name: string }>;
    if (map[ref]) return map[ref]!.id;
    if (ref.startsWith("S") && /^\d+$/.test(ref.slice(1))) {
      const at = Object.values(map)[Number(ref.slice(1)) - 1];
      if (at) return at.id;
    }
    const byName = sheetByName(m, ref);
    if (byName) return byName.id;
    throw new McpError("NOT_FOUND", `лист ${ref} не найден`);
  };

  /** Ответ изображения в публичном формате (мм); подпись — видимым текстом
   *  (unescape server-формы, major 376 №2). Payload — обёртку ok() ставит caller. */
  const pictureView = (pic: PictureEntity, planPublic: (v: string) => string) => ({
    id: pic.id,
    url: pic.url,
    plan: planPublic(String(pic.plan ?? "a")),
    center_mm: [Math.round(Number(pic.pc?.x ?? 0) * 10), Math.round(Number(pic.pc?.y ?? 0) * 10)],
    width_mm: Math.round(Number(pic.width) * 10 * 100) / 100,
    height_mm: Math.round(Number(pic.height) * 10 * 100) / 100,
    ...(pic.text ? { text: unescapeCommentText(pic.text) } : {}),
    hint: SCENARIO_HINT,
  });

  /** minor 376 №12: флаг can_move_between_walls из записи каталога (как в бандле
   *  canMoveBetweenWalls(){return!!this.model().can_move_between_walls});
   *  каталог недоступен — undefined (офлайн-фолбэк CAN_MOVE_BETWEEN_WALLS).
   *  Ревью 378 №19: только из УЖЕ загруженного каталога (toolsIfLoaded) —
   *  без запуска редактора и сети внутри item_update. */
  const catalogCanMoveBetweenWalls = async (item: ItemProps): Promise<boolean | undefined> => {
    const type = socketCatalogType(item);
    if (!type) return undefined;
    try {
      const tools = await ctx.toolsIfLoaded();
      const raw = tools === null ? undefined : tools[type];
      return raw ? raw["can_move_between_walls"] === true : undefined;
    } catch {
      return undefined;
    }
  };

  const compactEntity = (model: Model, predicate: (c: ReturnType<typeof compactModel>) => unknown) => {
    // комнаты — из кеша workspace (нормализованная модель), если в model.rooms2 их ещё нет
    const compact = compactModel(model, wsOf().rooms());
    return { hint: SCENARIO_HINT, entity: predicate(compact) };
  };

  // Конструктор электрощитка (лист «Электрощиток») — «старшие тарифы PRO»
  // (анонс 24.12.2025; реестр PRO_TOOL_GROUPS seniorOnly): анонимный проект
  // равен бесплатному тарифу (design §4), неизвестный тариф трактуется как
  // бесплатный. На бесплатном тарифе поведение сервера не проверялось —
  // открытый вопрос этапа 255. Ревью 329 №1: гейт через общий proGate.

  // Зонирование (класс ZoneDelimitering, этапы 260/296, PRO): обработчики
  // zone_<t>_add/remove генерируются из одной таблицы типов ZONE_TOOL_TEXTS
  // (ревью 298 №11); модельный слой один — addZoneDelimiter/removeZoneDelimiter
  // с типом. Метки ZD сквозные. Разделители разных листов (plan) в одной
  // комнате могут пересекаться; магнит к ригелям и проверка ригелей — только
  // у зоны потолка.
  const zoneTools: Record<string, ToolDefLike> = {};
  for (const t of Object.keys(ZONE_DELIMITER_PLANS) as ZoneDelimiterType[]) {
    const texts = ZONE_TOOL_TEXTS[t];
    zoneTools[`${t}_add`] = tool(
      texts.add,
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        from_mm: mmPoint.describe("начало линии, мм"),
        to_mm: mmPoint.describe("конец линии, мм"),
      },
      async (a) => {
        const ws = wsOf();
        // PRO-гейт (этап 328, реестр): zone_c не в реестре — без гейта, как в редакторе
        if (t !== "zone_c") await proGate(`${t}_add`);
        const res = ws.apply(`${t}_add`, (m) => addZoneDelimiter(m, a["room_id"] as string, {
          type: t,
          fromMm: a["from_mm"] as MmPoint,
          toMm: a["to_mm"] as MmPoint,
        }));
        const n = zoneDelimiterList(ws.model).findIndex((d) => d["site_id"] === res.id);
        return ok({ room_id: a["room_id"], id: `ZD${n + 1}`, site_id: res.id, length_mm: res.length_mm, hint: SCENARIO_HINT });
      },
    );
    zoneTools[`${t}_remove`] = tool(
      texts.remove,
      { delimiter_id: z.string().min(1).describe("метка ZD<n> из finish_get или id разделителя") },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply(`${t}_remove`, (m) => removeZoneDelimiter(m, a["delimiter_id"] as string, { expectedType: t }));
        return ok({ delimiter_id: a["delimiter_id"], room_id: res.room_id, removed: res.removed, hint: SCENARIO_HINT });
      },
    );
  }

  // Потолочные закладные (класс CeilingRigel, rooms2[rid].rigels, этап 303, PRO):
  // полоса «от стены до стены» внутри комнаты; концы магнитятся к боковым граням
  // стен/граням колонн; ось не пересекает разделители зон потолка и ригели.
  // Метки CR<n> сквозные (ceilingRigelList).
  const resolveCeilingRigel = (model: Model, ref: string): { rec: CeilingRigelRec; roomId: string } => {
    const rooms = (model.rooms2 ?? model.rooms1 ?? {}) as Record<string, Record<string, unknown>>;
    for (const [rid, room] of Object.entries(rooms)) {
      const rigels = room.rigels as Record<string, CeilingRigelRec> | undefined;
      if (rigels && rigels[ref]) return { rec: rigels[ref]!, roomId: rid };
    }
    const m = /^CR(\d+)$/.exec(ref);
    if (m) {
      const entry = ceilingRigelList(model)[Number(m[1]) - 1];
      if (entry) return resolveCeilingRigel(model, String(entry["site_id"]));
    }
    return throwNotFound(`закладная ${ref} не найдена (id сайта или метка CR<n> из model_get/finish_get)`);
  };

  const ceilingRigelTools: Record<string, ToolDefLike> = {
    ceiling_rigel_add: tool(
      "Поставить потолочную закладную (лист «Потолки», инструмент «Потолочная закладная»; PRO). " +
        "Полоса от стены до стены внутри комнаты: start/end — концы оси (мм); каждый конец " +
        "магнитится к боковой грани стены, её торцу или грани колонны (в 30 мм; в редакторе радиус " +
        "магнита равен ширине полосы — по умолчанию 10 см, до 100 см), " +
        "угол оси к грани 45–135°, как в редакторе. Ось не пересекает разделители зон потолка, " +
        "ригели и другие закладные комнаты. " +
        "width_mm — толщина полосы (по умолчанию 100, панель 100..1000 мм). ceiling_type — отделка " +
        "потолка на закладной. id — метка CR<n> для ceiling_rigel_update/delete. " +
        "После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        start: mmPoint.describe("начало оси (на стене), мм"),
        end: mmPoint.describe("конец оси (на другой стене), мм"),
        width_mm: mmInt.optional().describe("толщина полосы, мм (по умолчанию 100)"),
        ceiling_type: ceilingType,
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("ceiling_rigel_add", (m) => addCeilingRigel(m, a["room_id"] as string, {
          start: a["start"] as MmPoint,
          end: a["end"] as MmPoint,
          widthMm: a["width_mm"] as number | undefined,
          ceilingType: a["ceiling_type"] as string | undefined,
        }));
        const n = ceilingRigelList(ws.model).findIndex((r) => r["site_id"] === res.id);
        return ok({ room_id: a["room_id"], id: `CR${n + 1}`, site_id: res.id, hint: SCENARIO_HINT });
      },
    ),
    ceiling_rigel_update: tool(
      "Изменить потолочную закладную: толщину полосы и/или отделку потолка (контекстное меню закладной " +
        "в редакторе). Перенос закладной редактором не поддержан — чтобы передвинуть, удалите закладную " +
        "и создайте новую (ceiling_rigel_delete + ceiling_rigel_add). " +
        "rigel_id — метка CR<n> из finish_get/model_get или id сайта.",
      {
        rigel_id: z.string().min(1).describe("метка CR<n> из finish_get/model_get или id закладной"),
        width_mm: mmInt.optional().describe("толщина полосы, мм (100..1000)"),
        ceiling_type: ceilingType,
      },
      async (a) => {
        const ws = wsOf();
        const { rec } = resolveCeilingRigel(ws.model, a["rigel_id"] as string);
        const res = ws.apply("ceiling_rigel_update", (m) => updateCeilingRigel(m, rec.id, {
          widthMm: a["width_mm"] as number | undefined,
          ceilingType: a["ceiling_type"] as string | undefined,
        }));
        return ok({ rigel_id: a["rigel_id"], site_id: res.id, width_mm: Math.round(res.width * 10), ceiling_type: res.ceiling_type ?? "", hint: SCENARIO_HINT });
      },
    ),
    ceiling_rigel_delete: tool(
      "Удалить потолочную закладную (контекстное меню закладной). Разделители зон потолка, чьи концы " +
        "стояли на её грани, не удаляются — как в редакторе (привязка узлов зон пересчитывается " +
        "редактором при открытии). rigel_id — метка CR<n> из finish_get/model_get или id сайта.",
      {
        rigel_id: z.string().min(1).describe("метка CR<n> из finish_get/model_get или id закладной"),
      },
      async (a) => {
        const ws = wsOf();
        const { rec } = resolveCeilingRigel(ws.model, a["rigel_id"] as string);
        const res = ws.apply("ceiling_rigel_delete", (m) => deleteCeilingRigel(m, rec.id));
        return ok({ rigel_id: a["rigel_id"], site_id: rec.id, room_id: res.room_id, removed: true, hint: SCENARIO_HINT });
      },
    ),
  };

  return {
    ...ceilingRigelTools,
    // ---------- Стены и помещения (§7.2) ----------
    wall_add: tool(
      "Добавить стену по осевой линии (координаты в мм; X вправо, Y вниз; толщина по умолчанию 200). " +
        "Для отдельной перегородки используйте kind=partition (тонкая, план «Перегородки»; толщина по умолчанию 100, " +
        "материал pgb|foam_block|brick|gypsum — коды c_*; стеклянная (glass) и реечная (bar) — только PRO). " +
        "Свободные (несоединённые) концы допустимы, как в редакторе: ответ содержит предупреждение wall_free_ends " +
        "со списком концов в мм; помещение образует только замкнутый контур стен. " +
        "Концы стен должны совпадать с концами соседних стен — " +
        "примыкание узла к середине стены не поддерживается (UNSUPPORTED_JUNCTION; используйте wall_split). " +
        SCENARIO_HINT,
      {
        start: mmPoint, end: mmPoint,
        thickness_mm: mmInt.optional(),
        material: z.string().max(MAX_KEY_CHARS).optional().describe("исходные стены: a_block (по умолчанию) и др.; для kind=partition: pgb (по умолчанию), foam_block, brick, gypsum, glass (PRO), bar (PRO)"),
        kind: z.enum(["initial", "partition"]).optional(),
        role: z.enum(["wall", "balcony"]).optional(),
      },
      async (a) => {
        const ws = wsOf();
        const isPartition = a["kind"] === "partition";
        const resolved = resolveWallMaterial(a["kind"] as "initial" | "partition" | undefined, a["material"] as string | undefined);
        if (resolved.pro) await proGateKey("wall_add", resolved.material, "откройте проект PRO-аккаунта (project_open после входа) или используйте pgb/foam_block/brick/gypsum");
        const { result: wall, warnings } = await ws.applyWalls("wall_add", (m) => addWall(m, {
          start: a["start"] as MmPoint, end: a["end"] as MmPoint,
          thicknessMm: (a["thickness_mm"] as number | undefined) ?? (isPartition ? 100 : undefined),
          material: resolved.material,
          plan: resolved.plan,
          role: a["role"] as "wall" | "balcony" | undefined,
        }));
        return ok({ ...compactEntity(ws.model, (c) => c.walls.find((w) => w.site_id === wall.id) ?? null), ...(warnings.length ? { warnings } : {}) });
      },
    ),

    walls_add_polyline: tool(
      "Добавить ломаную из связанных стен (и замкнутый контур при closed: true). Точки в мм, узлы связываются автоматически. " +
        "Для перегородок — kind=partition (толщина по умолчанию 100, материалы как у wall_add). " +
        "Свободные (несоединённые) концы допустимы, как в редакторе: ответ содержит предупреждение wall_free_ends (список концов в мм); " +
        "помещение образует только замкнутый контур (closed: true).",
      {
        points: z.array(mmPoint).min(2).max(MAX_POLYLINE_POINTS),
        closed: z.boolean().optional(),
        thickness_mm: mmInt.optional(),
        material: z.string().max(MAX_KEY_CHARS).optional(),
        kind: z.enum(["initial", "partition"]).optional(),
      },
      async (a) => {
        const ws = wsOf();
        const isPartition = a["kind"] === "partition";
        const resolved = resolveWallMaterial(a["kind"] as "initial" | "partition" | undefined, a["material"] as string | undefined);
        if (resolved.pro) await proGateKey("wall_add", resolved.material, "откройте проект PRO-аккаунта (project_open после входа) или используйте pgb/foam_block/brick/gypsum");
        const { result: walls, warnings } = await ws.applyWalls("walls_add_polyline", (m) => addPolyline(m, {
          points: a["points"] as MmPoint[],
          closed: a["closed"] as boolean | undefined,
          thicknessMm: (a["thickness_mm"] as number | undefined) ?? (isPartition ? 100 : undefined),
          material: resolved.material,
          plan: resolved.plan,
        }));
        return ok({ ...compactEntity(ws.model, (c) => c.walls.filter((w) => walls.some((x) => x.id === w.site_id))), ...(warnings.length ? { warnings } : {}) });
      },
    ),

    room_add_rect: tool(
      "Добавить прямоугольную комнату. dimensions=inner (по умолчанию): width/depth — чистые внутренние размеры " +
        "(как в замерах квартиры), origin — внутренний левый верхний угол. Толщина — одно число или по сторонам. " +
        "Если сторона совпадает со стеной соседней комнаты, общая стена переиспользуется (не дублируется). " +
        "Возвращает созданные стены. После добавления комнат вызываете model_validate и render_plan.",
      {
        origin: mmPoint,
        width: mmInt.describe("мм по X"),
        depth: mmInt.describe("мм по Y"),
        wall_thickness: thickness.optional(),
        dimensions: z.enum(["inner", "axis"]).optional(),
        name: z.string().max(MAX_NAME_CHARS).optional().describe("имя помещения (фаза 2 — сейчас игнорируется)"),
      },
      async (a) => {
        const ws = wsOf();
        void a["name"];
        const { result: walls, warnings } = await ws.applyWalls("room_add_rect", (m) => addRoomRect(m, {
          origin: a["origin"] as MmPoint,
          widthMm: a["width"] as number,
          depthMm: a["depth"] as number,
          thicknessMm: a["wall_thickness"] as number | undefined,
          dimensions: a["dimensions"] as "inner" | "axis" | undefined,
        }));
        return ok({
          ...compactEntity(ws.model, (c) => ({ walls: c.walls.filter((w) => walls.some((x) => x.id === w.site_id)), rooms: c.rooms })),
          ...(warnings.length ? { warnings } : {}),
        });
      },
    ),

    room_add_polygon: tool(
      "Добавить комнату-полигон: точки внутреннего контура по часовой стрелке (мм). Для Г- и П-образных комнат.",
      {
        points: z.array(mmPoint).min(3).max(MAX_POLYGON_VERTICES).describe("обход по часовой стрелке, Y вниз"),
        wall_thickness: mmInt.optional(),
        dimensions: z.enum(["inner", "axis"]).optional(),
        name: z.string().max(MAX_NAME_CHARS).optional(),
      },
      async (a) => {
        const ws = wsOf();
        void a["name"];
        const { result: walls, warnings } = await ws.applyWalls("room_add_polygon", (m) => addRoomPolygon(m, {
          points: a["points"] as MmPoint[],
          thicknessMm: a["wall_thickness"] as number | undefined,
          dimensions: a["dimensions"] as "inner" | "axis" | undefined,
        }));
        return ok({
          ...compactEntity(ws.model, (c) => ({ walls: c.walls.filter((w) => walls.some((x) => x.id === w.site_id)), rooms: c.rooms })),
          ...(warnings.length ? { warnings } : {}),
        });
      },
    ),

    wall_update: tool(
      "Изменить стену: длину (anchor — какой конец на месте), толщину (side: both/left/right), материал или положение концов. " +
        "Перенос узла тянет связанные стены; проёмы на стене переезжают автоматически.",
      {
        wall_id: wallRef,
        length_mm: mmInt.optional(),
        anchor: z.enum(["start", "end"]).optional(),
        thickness_mm: mmInt.optional(),
        side: z.enum(["both", "left", "right"]).optional(),
        material: z.string().max(MAX_KEY_CHARS).optional(),
        start: mmPoint.optional(),
        end: mmPoint.optional(),
      },
      async (a) => {
        const ws = wsOf();
        // ревью 105 R6: материал перегородки (plan:c) — тот же строгий enum и PRO-гейт,
        // что у wall_add; ревью 129 C4/C7a: материал c_* на исходной стене отклоняется
        const targetPlan = resolveWall(ws.model, a["wall_id"] as string).plan;
        let material = a["material"] as string | undefined;
        if (material !== undefined) {
          if (targetPlan === "c") {
            const resolved = resolveWallMaterial("partition", material);
            if (resolved.pro) await proGateKey("wall_add", resolved.material, "откройте проект PRO-аккаунта (project_open после входа) или используйте pgb/foam_block/brick/gypsum");
            material = resolved.material;
          } else {
            resolveWallMaterial("initial", material);
          }
        }
        const { result: wall, warnings } = await ws.applyWalls("wall_update", (m) => updateWall(m, {
          wallId: resolveWall(m, a["wall_id"] as string).id,
          lengthMm: a["length_mm"] as number | undefined,
          anchor: a["anchor"] as "start" | "end" | undefined,
          thicknessMm: a["thickness_mm"] as number | undefined,
          side: a["side"] as "both" | "left" | "right" | undefined,
          material,
          start: a["start"] as MmPoint | undefined,
          end: a["end"] as MmPoint | undefined,
        }));
        return ok({ ...compactEntity(ws.model, (c) => c.walls.find((w) => w.site_id === wall.id) ?? null), ...(warnings.length ? { warnings } : {}) });
      },
    ),

    wall_move: tool(
      "Параллельно перенести стену на offset_mm перпендикулярно (вправо от направления p1→p2 — положительное). " +
        "Соседние стены удлиняются/укорачиваются сами. Проёмы едут вместе со стеной.",
      { wall_id: wallRef, offset_mm: mm.describe("мм; + вправо от оси, − влево") },
      async (a) => {
        const ws = wsOf();
        const { result: wall, warnings } = await ws.applyWalls("wall_move", (m) => moveWall(m, {
          wallId: resolveWall(m, a["wall_id"] as string).id,
          offsetMm: a["offset_mm"] as number,
        }));
        return ok({ ...compactEntity(ws.model, (c) => c.walls.find((w) => w.site_id === wall.id) ?? null), ...(warnings.length ? { warnings } : {}) });
      },
    ),

    wall_split: tool(
      "Разрезать стену на две в точке at_mm от начала оси (нужно для Т-примыканий: разрежьте стену и приведите конец новой стены к точке разреза). " +
        "Разрез через проём запрещён (GEOMETRY_CONFLICT).",
      { wall_id: wallRef, at_mm: mmInt },
      async (a) => {
        const ws = wsOf();
        const { result: parts, warnings } = await ws.applyWalls("wall_split", (m) => splitWall(m, resolveWall(m, a["wall_id"] as string).id, a["at_mm"] as number));
        const ids = [parts.first.id, parts.second.id];
        return ok({ ...compactEntity(ws.model, (c) => c.walls.filter((w) => ids.includes(w.site_id))), ...(warnings.length ? { warnings } : {}) });
      },
    ),

    wall_delete: tool(
      "Удалить стену вместе с её проёмами (в ответе — число удалённых проёмов). Связанные стены теряют связь в узле. " +
        "Если у исчезающей или сливаемой комнаты есть отделка (пол, потолок, стороны стен, плинтусы, ниши), операция отклоняется — " +
        "отделка не переживает удаление стены: снимите её до операции (пол — finish_floor_remove, стороны стен — finish_wall_remove, " +
        "покрытие потолка — finish_ceiling_remove, плинтус пола — finish_floor_molding_remove, потолочный плинтус — " +
        "finish_ceiling_molding_remove, закарнизная ниша — finish_ceiling_niche_remove; двухуровневый потолок — сначала " +
        "finish_ceiling_set другим покрытием, затем finish_ceiling_remove; ниша и плинтусы — раньше ластиков) и повторите.",
      { wall_id: wallRef },
      async (a) => {
        const ws = wsOf();
        const { result: res, warnings } = await ws.applyWalls("wall_delete", (m) => deleteWall(m, resolveWall(m, a["wall_id"] as string).id));
        return ok({ ...res, hint: SCENARIO_HINT, ...(warnings.length ? { warnings } : {}) });
      },
    ),

    // ---------- Перепланировка: демонтаж (этап 103) ----------
    demolish: tool(
      "Пометка демонтажа (лист «Демонтаж», план «до/после») — стена, проём или предмет остаются в модели с флагами, " +
        "комнаты «после» редактор перестраивает сам. target=wall: без range — стена целиком " +
        "(demount=1, участки сбрасываются); с range {from: start|end, offset_mm, length_mm} — участок стены " +
        "(sectors); range не должен пересекать проёмы и другие участки. target=opening: id проёма — " +
        "пометка demount на проёме (заменённый hasReplacement и проём листа «Перегородок» plan:c не демонтируются). " +
        "target=item: демонтаж предмета старого фонда — только radiator_old или electric_shield_old " +
        "(при любом props.plan, как break_radiator/break_electric_shield редактора): " +
        "props.demount=1; остальные предметы — INVALID_ARGUMENT (обычные предметы, в т.ч. современные " +
        "радиаторы, удаляются item_delete), несуществующий id — NOT_FOUND. " +
        "Перегородки (plan:c) и ограждения (balcony/terrace_fence) не демонтируются. " +
        "Отмена — demolish_cancel. После правок: model_validate → render_plan break_walls → project_save.",
      {
        target: z.enum(["wall", "opening", "item"]),
        id: z.string().min(1).describe("id стены (W<n>/site_id), проёма или предмета (site_id из model_get)"),
        range: z.object({
          from: z.enum(["start", "end"]).optional(),
          offset_mm: mmInt.describe("отступ участка от края стены, мм"),
          length_mm: mmInt.describe("длина участка, мм"),
        }).optional().describe("только target=wall: демонтаж участка вместо всей стены"),
      },
      async (a) => {
        const ws = wsOf();
        const target = a["target"] as "wall" | "opening" | "item";
        const { result, warnings } = await ws.applyWalls("demolish", (m) => {
          const id = target === "wall"
            ? resolveWall(m, a["id"] as string).id
            : target === "item"
              ? resolveItem(m, a["id"] as string).id
              : (a["id"] as string);
          return demolish(m, { target, id, range: a["range"] as { from: "start" | "end"; offset_mm: number; length_mm: number } | undefined });
        });
        return ok({ ...result, hint: SCENARIO_HINT, ...(warnings.length ? { warnings } : {}) });
      },
    ),

    demolish_cancel: tool(
      "Отменить пометку демонтажа: стены целиком (target=wall, без sector_id — вместе со всеми участками), " +
        "одного участка (target=wall + sector_id), проёма (target=opening) или предмета старого фонда " +
        "(target=item — только radiator_old/electric_shield_old (при любом props.plan), props.demount=0, " +
        "как eraser в редакторе). Не демонтированный объект — INVALID_ARGUMENT (нечего отменять).",
      {
        target: z.enum(["wall", "opening", "item"]),
        id: z.string().min(1).describe("id стены (W<n>/site_id), проёма или предмета"),
        sector_id: z.string().optional().describe("только target=wall: отменить один участок демонтажа"),
      },
      async (a) => {
        const ws = wsOf();
        const target = a["target"] as "wall" | "opening" | "item";
        const { result, warnings } = await ws.applyWalls("demolish_cancel", (m) => {
          const id = target === "wall"
            ? resolveWall(m, a["id"] as string).id
            : target === "item"
              ? resolveItem(m, a["id"] as string).id
              : (a["id"] as string);
          return demolishCancel(m, { target, id, sector_id: a["sector_id"] as string | undefined });
        });
        return ok({ ...result, hint: SCENARIO_HINT, ...(warnings.length ? { warnings } : {}) });
      },
    ),

    rooms_list: tool(
      "Список комнат с площадями (по внутренним граням, как показывает редактор), периметром, именами и " +
        "рёбрами контура (edges: индекс, вершины и длина в мм, в порядке rooms2.edges — для выбора edge в " +
        "warm_wall_add). Комнаты считает редактор (rooms2 нормализованной модели). Если модель ещё не " +
        "нормализовалась (нет редактора) — список пуст: добавьте комнату и сохраните.",
      {},
      async () => {
        const ws = wsOf();
        return ok(compactModel(ws.model, ws.rooms()).rooms);
      },
    ),

    room_set_name: tool(
      "Задать имя помещения (контекстное меню комнаты, поле «Имя»; этап 347). name=null или \"\" " +
        "снимает имя (в редакторе — «none»). Длина до 100 символов, управляющие символы и " +
        "переводы строк запрещены. Имя хранится в первой зоне комнаты (zones[0].name) и " +
        "видно в rooms_list/model_get. Имена и цвета зон переживают деление комнаты стеной " +
        "(переносятся по совпадению контура зон, как в редакторе). После правки вызывайте " +
        "model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        name: z.string().max(100).nullable().describe("имя помещения (null — снять имя)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("room_set_name", (m) => setRoomName(m, a["room_id"] as string, a["name"] as string | null));
        ws.markRoomFieldEdited(res.id);
        return ok({ room_id: a["room_id"], name: res.name, hint: SCENARIO_HINT });
      },
    ),

    room_set_color: tool(
      "Задать цвет зоны помещения (палитра в контекстном меню комнаты; этап 347). color — " +
        "hex #rrggbb (например #f5e9d0); null и #ffffff снимают цвет (как белый в палитре " +
        "редактора). Цвет хранится в первой зоне комнаты (zones[0].color) и виден в " +
        "rooms_list/model_get. После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        color: z.string().max(7).nullable().describe("hex-цвет #rrggbb (null или #ffffff — снять цвет)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("room_set_color", (m) => setRoomColor(m, a["room_id"] as string, a["color"] as string | null));
        ws.markRoomFieldEdited(res.id);
        return ok({ room_id: a["room_id"], color: res.color, hint: SCENARIO_HINT });
      },
    ),

    project_set_height: tool(
      "Высота стен и потолков проекта (мм, по умолчанию 2700). Пишется как в редакторе " +
        "($Project.setHeigth): params.total_height, высота каждой комнаты rooms2[*].height " +
        "(сохранённая высота комнаты при reopen побеждает общую — поэтому без этой операции " +
        "комнаты держали бы старую высоту) и высота каждой стены walls[*].height, кроме " +
        "ограждений балконов (role:balcony). Проёмы поджимаются под новую высоту, как в " +
        "редакторе: окна (окно выше new_total − подоконник) — до new_total − подоконник, " +
        "но не ниже 300 мм; у балконных блоков (window_balcony) окно и дверь — до new_total; " +
        "двери (группа doors) выше new_total — до new_total. Колонны (pillars) получают новую " +
        "высоту, кроме ГКЛ-коробов (role:gypsum) со «своей» меньшей высотой — как в редакторе. " +
        "Раскладка обшивки стен (wall_tile/wall_woodbatten с type_laying) сбрасывается — " +
        "редактор пересобирает её при сохранении под новую высоту (замена rebuildDecorPrs). " +
        "Вне диапазона редактора 500..9990 мм — INVALID_ARGUMENT (редактор молча обрезает, " +
        "MCP отклоняет). После правки вызывайте model_validate и project_save.",
      { height_mm: mmInt },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("project_set_height", (m) => projectSetHeight(m, a["height_mm"] as number));
        return ok({
          height_mm: a["height_mm"], rooms: res.rooms, walls: res.walls,
          windows_clamped: res.windows_clamped, windoors_clamped: res.windoors_clamped,
          doors_clamped: res.doors_clamped, pillars: res.pillars, decors_layouts_reset: res.decors_layouts_reset,
          hint: SCENARIO_HINT,
        });
      },
    ),

    // ---------- Проёмы (§7.3) ----------
    opening_add: tool(
      "Добавить проём на стену. Двери (пункты меню «Двери и проемы»): doorway (Проем без двери 80×210), " +
        "door (Дверь стандартная 80×210), door_double (Дверь 2-створчатая 120), door_coupe (Дверь-купе сдвижная 80), " +
        "door_coupe_double (Дверь-купе 2-створчатая 160), door_penal (Дверь-пенал раздвижная 80), " +
        "door_penal_double (Дверь-пенал 2-створчатая 160), door_roto (Рото-дверь 80), door_roto_double (Рото-дверь 160), " +
        "door_book (Дверь-книжка 80), door_book_double (Дверь-книжка 160), door_bellows (Дверь-гармошка 120), " +
        "door_glass (Стеклянная дверь 80), door_garage (Гаражные ворота 300×225), " +
        "door_system_x2/x3/x4 (Каскадная система 2/3/4-створчатая 160/240/320), " +
        "door_system_penal_x2/x3/x4 (Раздвижная система 2/3/4-створчатая 160/240/320). " +
        "PRO (is_pro, эталон 328-pro-anon.json): door_roto/_double, door_book/_double, door_bellows, door_glass, " +
        "door_garage, door_system_x2/x3/x4, door_system_penal_x2/x3/x4 — на тарифе без PRO отказ " +
        "гейта тарифа (единый реестр src/server/pro.ts); doorway, door, door_double, купе и пенал — не PRO. " +
        "Пункты меню «Двери-купе 2/3/4-дверные» (doors_coupe_2x/3x/4x), «Домофон» (door_remote) и «Видеодомофон» " +
        "(door_videoremote) — предметы каталога, ставятся item_add, а не opening_add. " +
        "Окна (пункты меню «Окна»): windowway (Проем без окна 120×150), window (Стандартное окно 120×150, подоконник 85), " +
        "window_balcony (Балконный блок 180: окно+дверь, параметры window_*_mm/door_*_mm/door_position), " +
        "window_door (Балконная дверь 80×225), french_window (Французское окно распашное 120×250), " +
        "french_window_coupe (Французское окно раздвижное 120×250), french_window_double (Французское окно 4-створчатое 180×250). " +
        "Положение: offset_mm + from (смещение края проёма от угла комнаты; from=end — от противоположного конца) " +
        "или center_mm (центр от начала оси стены). Размеры в мм; двери: swing (сторона петель/открывания), " +
        "casing (короб с наличниками; по умолчанию включён, у doorway и door_garage выключен); " +
        "окна: sill_height_mm (подоконник), casements (створки), slope_angle_deg (угол рассвета), " +
        "sill_thickness_mm/sill_overhang_mm/sill_overmeasure_mm (подоконник). " +
        "Параметры применяются строго по типу: sill_height_mm и sill-параметры — только окна, " +
        "части балконного блока (window_*_mm, door_*_mm, door_position) — только window_balcony, " +
        "impost_height_mm — только window_door, casements у французских окон не принимается; " +
        "door_position поддерживает только left (редактор сохраняет лишь левую дверь). " +
        "Ширина/высота проверяются по лимитам типа из панели редактора. " +
        "Проём должен целиком помещаться на стене и не пересекать другие проёмы и примыкания стен (GEOMETRY_CONFLICT).",
      {
        wall_id: wallRef,
        type: z.string().refine((t) => t in OPENING_KINDS, { message: "неизвестный тип проёма" })
          .describe(`door, door_double, doorway, door_coupe, door_penal, door_roto, door_book, door_bellows, door_glass, door_garage, door_system_*, window, windowway, window_balcony, window_door, french_window, french_window_coupe, french_window_double (всего ${Object.keys(OPENING_KINDS).length} типов)`),
        offset_mm: mmInt.optional(),
        from: z.enum(["start", "end"]).optional(),
        center_mm: mmInt.optional(),
        width_mm: mmInt.optional(),
        height_mm: mmInt.optional(),
        sill_height_mm: mmInt.optional().describe("окна: высота подоконника над полом"),
        swing: swing.optional().describe("двери: петля и сторона открывания"),
        casing: z.boolean().optional().describe("короб с наличниками (двери и окна); по умолчанию включён, у doorway и door_garage выключен"),
        casements: z.number().int().min(0).max(6).optional().describe("окна и двери: число створок (кроме французских окон)"),
        slope_angle_deg: z.number().min(0).max(45).optional().describe("окна: угол рассвета (откосов), градусы"),
        sill_thickness_mm: mmInt.optional().describe("окна: толщина подоконника"),
        sill_overhang_mm: mmInt.optional().describe("окна: вылет подоконника"),
        sill_overmeasure_mm: mmInt.optional().describe("окна: выпуски подоконника вбок"),
        window_width_mm: mmInt.optional().describe("только балконный блок (window_balcony): ширина окна (итог = окно + дверь, обе > 0)"),
        window_height_mm: mmInt.optional().describe("только балконный блок: высота окна"),
        door_width_mm: mmInt.optional().describe("только балконный блок: ширина двери (итог = окно + дверь, обе > 0)"),
        door_height_mm: mmInt.optional().describe("только балконный блок: высота двери"),
        door_position: z.enum(["left", "right"]).optional()
          .describe("только балконный блок: сторона двери; поддерживается только left — right вернёт INVALID_ARGUMENT"),
        impost_height_mm: mmInt.optional().describe("только балконная дверь (window_door): высота импоста от пола, в пределах высоты двери"),
        replaces: z.string().optional().describe("замена исходного проёма (лист «Перегородки»): id исходного проёма (plan:a) на той же стене; новый проём пишется plan:c по центру исходного, исходный получает hasReplacement. Демонтированный и уже заменённый проём — INVALID_ARGUMENT"),
      },
      async (a) => {
        const ws = wsOf();
        // PRO-гейт по типу проёма (ревью 331 Н1): 13 PRO-типов дверей (roto,
        // книжка, гармошка, стеклянная, гаражные, каскадные/раздвижные системы)
        // — is_pro в разметке редактора (единый список PRO_EDITOR_KEYS)
        await proGateKey("opening_add", a["type"] as string);
        const hole = ws.apply("opening_add", (m) =>
          addOpening(m, openingAddArgs(resolveWall(m, a["wall_id"] as string).id, a)));
        return ok(compactEntity(ws.model, (c) =>
          c.walls.flatMap((w) => w.openings).find((o) => o.id === hole.id) ?? { id: hole.id, type: hole.type }));
      },
    ),

    opening_update: tool(
      "Изменить проём: размеры, положение (offset_mm/from или center_mm), сторону открывания (swing), " +
        "короб с наличниками (casing); у окон — подоконник, створки, угол рассвета; у балконного блока — " +
        "window_*_mm/door_*_mm/door_position, у балконной двери impost_height_mm. " +
        "Параметры применяются строго по типу проёма: sill_height_mm и sill-параметры — только окна, " +
        "части балконного блока — только window_balcony, impost_height_mm — только window_door, " +
        "casements у французских окон не принимается, door_position — только left; " +
        "ширина/высота проверяются по лимитам типа из панели редактора. " +
        "Смена типа не поддерживается: переданный type, отличный от текущего, вернёт INVALID_ARGUMENT — " +
        "удалите проём (opening_delete) и добавьте новый (opening_add) с нужным типом; передача текущего типа — no-op. " +
        "Поля не указанные — не меняются. opening_id — id проёма (site_id) из model_get.",
      {
        opening_id: z.string().min(1).describe("id проёма из model_get (поле id у openings)"),
        wall_id: wallRef.optional().describe("если известен; иначе находится автоматически"),
        type: z.string().refine((t) => t in OPENING_KINDS || t in KIND_BY_HOLE_TYPE).optional()
          .describe("передача текущего типа проёма допустима (no-op); смена типа не поддерживается — удалите проём (opening_delete) и добавьте новый (opening_add)"),
        offset_mm: mmInt.optional(),
        from: z.enum(["start", "end"]).optional(),
        center_mm: mmInt.optional(),
        width_mm: mmInt.optional(),
        height_mm: mmInt.optional(),
        sill_height_mm: mmInt.optional(),
        swing: swing.optional(),
        casing: z.boolean().optional().describe("короб с наличниками (двери и окна)"),
        casements: z.number().int().min(0).max(6).optional().describe("окна и двери: число створок (кроме французских окон)"),
        slope_angle_deg: z.number().min(0).max(45).optional().describe("окна: угол рассвета, градусы"),
        sill_thickness_mm: mmInt.optional(),
        sill_overhang_mm: mmInt.optional(),
        sill_overmeasure_mm: mmInt.optional(),
        window_width_mm: mmInt.optional().describe("только балконный блок: ширина окна (итог = окно + дверь, обе > 0)"),
        window_height_mm: mmInt.optional().describe("только балконный блок: высота окна"),
        door_width_mm: mmInt.optional().describe("только балконный блок: ширина двери (итог = окно + дверь, обе > 0)"),
        door_height_mm: mmInt.optional().describe("только балконный блок: высота двери"),
        door_position: z.enum(["left", "right"]).optional()
          .describe("только балконный блок: сторона двери; поддерживается только left — right вернёт INVALID_ARGUMENT"),
        impost_height_mm: mmInt.optional().describe("только балконная дверь (window_door): высота импоста от пола, в пределах высоты двери"),
      },
      async (a) => {
        const ws = wsOf();
        const openingId = a["opening_id"] as string;
        const hole = ws.apply("opening_update", (m) => {
          let wallId = a["wall_id"] as string | undefined;
          if (!wallId) {
            wallId = resolveOpeningWall(m, openingId);
          }
          return updateOpening(m, openingUpdateParams(resolveWall(m, wallId).id, openingId, a));
        });
        return ok(compactEntity(ws.model, (c) =>
          c.walls.flatMap((w) => w.openings).find((o) => o.id === hole.id) ?? null));
      },
    ),

    opening_delete: tool(
      "Удалить проём (дверь/окно) со стены. Если проём — исходный, у которого есть замена " +
        "(проём листа «Перегородки», plan:c), замена удаляется вместе с ним (каскад): ответ " +
        "возвращает все удалённые ID (deleted) и предупреждение (warning). Удаление замены " +
        "снимает у исходного флаг hasReplacement — повторная замена снова возможна.",
      { opening_id: z.string().min(1) },
      async (a) => {
        const ws = wsOf();
        const openingId = a["opening_id"] as string;
        const result = ws.apply("opening_delete", (m) => {
          const found = Object.values(m.walls).find((w) => (w.holes ?? {})[openingId]);
          if (!found) throwNotFound(`проём ${openingId} не найден`);
          return deleteOpening(m, found.id, openingId);
        });
        const cascade = result.deleted.length > 1;
        return ok({
          deleted: result.deleted,
          ...(cascade ? { warning: `вместе с проёмом ${openingId} удалена его замена (каскад): ${result.deleted.filter((id: string) => id !== openingId).join(", ")}` } : {}),
          hint: SCENARIO_HINT,
        });
      },
    ),

    // ---------- Каталог и предметы (§7.4) ----------
    catalog_search: tool(
      "Поиск по каталогу мебели/сантехники remplanner (русский или английский запрос; ё=е, регистр не важен). " +
        "Возвращает name (точное имя для item_add), title, размеры в мм, resizable. Примеры запросов: «диван», «унитаз», «кровать», «лестница», «стояк». " +
        "Лестницы — группа stairs (21 позиция меню «Лестницы»: ladder_march, spiral_staircase, …) — это предметы каталога, ставятся item_add, а не отдельная сущность. " +
        "«Коммуникации» (меню на исходном плане) — тоже предметы каталога: стояки water, water_column_hot, water_column_cold, drainage_column, " +
        "вентиляция air, отопление radiator_old, heat_pipe, газ gas_pipe, gas_boiler, gas_meter, пожарный датчик fire_detector и др.; " +
        "исключения — линии-графы: газовая линия gas_line (gas_line_add) и трубы водоснабжения water_pipe, water_hot_pipe, drainage_pipe (pipe_add). " +
        "Сантехника — группа santeh_furniture (140 позиций листа «Сантехника»: ванны, унитазы, раковины, душевые, бойлеры — plan santeh, item_add). " +
        "Точки воды — группа waterspots (лист «Водоснабжение»): комбинированные выводы waterspot_cold_hot, waterspot_drainage_cold, " +
        "waterspot_drainage_hot, waterspot_drainage_cold_hot — предметы каталога (item_add, высота вывода по умолчанию 500 мм от пола); " +
        "одиночные waterspot_cold/hot/drainage и коллектор waterspot_collector — PRO; подключение труб к выводам — pipe_add. " +
        "Освещение — группа lights (лист «Освещение», 49 позиций: люстры chandelier*, светильники lightspot*, бра bra*, настенные wall_*, " +
        "лампы led_lamp и др.) — предметы каталога, ставятся item_add; потолочные — свободно (центр комнаты — in_room center), " +
        "настенные (bra, led_lamp, wall_spot, …) — только against_wall. Исключения-линии: led_strip (led_strip_add), " +
        "recessed_strip/surface_stripe/pendent_strip (stripe_add), line_light (line_light_add); трековые споты " +
        "track_spot/track_pendent_spot/track_panel_spot/track_line_spot ставятся на шину (MCP пока не поддерживает). " +
        "Меню «Терраса и участок» (исходный план): террасная мебель — предметы каталога; контуры террасы/участка, " +
        "ограждение и опорный столб — отдельные сущности (terrace_add, terrace_fence_add, terrace_column_add, territory_add); " +
        "«Террасная доска» — покрытие листа «Полы» (не предмет).",
      {
        query: z.string().min(1).max(MAX_QUERY_CHARS),
        group: z.string().max(MAX_KEY_CHARS).optional().describe("furniture, santeh_furniture, lights, stairs, sockets, …"),
        sheet: z.string().regex(SHEET_NAME_PATTERN).optional().describe("лист: furniture, santeh, …"),
        limit: mmInt.optional().describe("сколько позиций (по умолчанию 20)"),
      },
      async (a) => {
        const tools = await ctx.tools();
        const { searchTools: search } = await import("../catalog.ts");
        const found = search(tools, a["query"] as string, {
          group: a["group"] as string | undefined,
          sheet: a["sheet"] as string | undefined,
          limit: (a["limit"] as number | undefined) ?? 20,
        });
        return ok(found.map(catalogFoundView));
      },
    ),

    catalog_get: tool(
      "Все параметры позиции каталога по точному name (из catalog_search).",
      { name: z.string().min(1).max(MAX_NAME_CHARS) },
      async (a) => {
        const entry = await ctx.toolEntry(a["name"] as string);
        return ok(catalogEntryView(entry));
      },
    ),

    item_add: tool(
      "Поставить предмет из каталога (name — точное имя из catalog_search). Позиция: center (координаты в мм, точка внутри комнаты) " +
        "ИЛИ against_wall (у стены, вплотную к внутренней грани при gap_mm=0) ИЛИ in_room (угол комнаты R<n>). " +
        "У коллекторных узлов (radiator_collector, ext_manifold_box, int_manifold_box) точка привязки по виду, как в редакторе: " +
        "int_manifold_box утоплен в стену (pc на 55 мм в стену от внутренней грани), radiator_collector на 45.5 мм от грани, " +
        "ext_manifold_box вплотную; смещение снято для каталожной глубины — depth_mm на точку привязки не влияет; " +
        "gap_mm для них не применяется (gap_mm ≠ 0 — INVALID_ARGUMENT). " +
        "Точка вне помещений → OUTSIDE_ROOM. Размеры берутся из каталога; width_mm/depth_mm/height_mm переопределяют (если resizable). " +
        "Лестницы (меню «Лестницы»: ladder_march, ladder_console, ladder_2march, ladder_2march-fan, ladder_2march_console-fan, " +
        "ladder_2march_console, ladder_trapeze, rounded_staircase, ladder_march_double, ladder_fan_2march, ladder_3march, ladder_3march_fan, " +
        "spiral_staircase, upper_march, ladder_circle, porch, attic_staircase, step_ladder, escalator, elevator, floor_hatch) — " +
        "предметы каталога, а не отдельная сущность; марши/ступени/ограждение в модель не пишутся (отрисовка вида). " +
        "Как в UI, план предмета получает видимость на исходном плане (a:1). У stair_spot над полом 20 см — передайте elevation_mm=200. " +
        "porch и stair_spot в редакторе ставятся только у стены — используйте against_wall. " +
        "Раздел «Коммуникации» (исходный план): стояки водоснабжения/канализации water, water_column_hot, water_column_cold, drainage_column, " +
        "вентиляционный короб air, радиатор radiator_old, стояк отопления heat_pipe, газовый стояк gas_pipe, колонка gas_boiler, счётчик gas_meter, " +
        "пожарный датчик fire_detector — предметы каталога (ставятся item_add, размеры из каталога). " +
        "У ceiling_water (ввод водоснабжения) и conditioner_cage (корзина кондиционера) постановка только у стены — against_wall. " +
        "Сантехника (лист «Сантехника», группа santeh_furniture — ванны, унитазы, раковины, душевые, полотенцесушители, бойлеры) и " +
        "точки воды (лист «Водоснабжение», группа waterspots — комбинированные выводы waterspot_cold_hot, waterspot_drainage_cold, " +
        "waterspot_drainage_hot, waterspot_drainage_cold_hot) — предметы каталога; у точек воды высота вывода по умолчанию 500 мм " +
        "(elevation_mm переопределяет); одиночные waterspot_cold/hot/drainage и коллектор waterspot_collector — PRO-функция. " +
        "Линии-графы — НЕ предметы: газовая линия gas_line → gas_line_add, трубы водоснабжения " +
        "water_pipe/water_hot_pipe/drainage_pipe → pipe_add, световые линии листа «Освещение» led_strip → led_strip_add, " +
        "recessed_strip/surface_stripe/pendent_strip → stripe_add, line_light → line_light_add. " +
        "Освещение (лист «Освещение», группа lights — 40 предметов из 49; остальные 5 — световые линии " +
        "(led_strip/recessed_strip/surface_stripe/pendent_strip/line_light) и 4 — трековые споты track_spot/track_pendent_spot/" +
        "track_panel_spot/track_line_spot на шину, оба вида не item_add): люстры chandelier, hanging_chandelier, потолочные " +
        "светильники lightspot, lightspot_surface, подвесные hanging_light*, рейлинговые track_single/double/triple, " +
        "светильник Армстронг armstrong_light, бра bra, bra_shades, лампы led_lamp, light_stick, настенные wall_spot, wall_lamp, " +
        "подсветка для картин painting_lighting и др. — предметы каталога (item_add, размеры/высота из каталога). " +
        "Потолочные ставятся свободно (in_room center — «люстра по центру комнаты»), настенные (bra, led_lamp, wall_spot, " +
        "wall_lamp, painting_lighting, light_stick) — только against_wall, высота по умолчанию 140 см из каталога (elevation_mm переопределяет). " +
        "Трековые споты track_spot/track_pendent_spot/track_panel_spot/track_line_spot ставятся НА трековую шину — " +
        "MCP пока не поддерживает подключение к шине. " +
        "Электрика (листы «Розетки» и «Выключатели», этап 88): пристенные розетки socket, socket_ip44, socket_power, " +
        "socket_380, socket_tv, socket_usb, socket_hdmi, socket_phone, socket_audio, socket_ip (поз. PRO: floor_socket, " +
        "ceiling_socket, furniture_socket) и выключатели light_switch, light_switch_double (поз. PRO: light_switch_triple, " +
        "light_dimmer, light_switch_through, light_switch_through_double, light_switch_cross, light_switch_cross_double, " +
        "light_switch_master) — предметы каталога item_add у стены (against_wall; высота установки по умолчанию 30 см у " +
        "розеток и 90 см у выключателей из каталога, elevation_mm переопределяет). Редактор пишет их группой " +
        "socket_group (одна под-розетка) — model_get показывает items[] с socket_group[]. Группа розеток — несколько " +
        "под-розеток на одной пластине (как клик рядом в редакторе) — пока одиночными item_add. " +
        "Связь «выключатель → светильник» — cable_add (выключатель item_add, светильник item_add, затем cable_add); " +
        "cable (Соединительная линия) — не item_add. Потолочная ceiling_socket и напольная floor_socket розетки ставятся " +
        "свободно (center/in_room). Выводы проводов (wire*, группа wires) и электрощит — отдельные этапы. " +
        "Меню «Терраса и участок»: диваны terrace-серии (sofa_pottery_barn_malibu_wicker, sofa_coup_detat_campanha, " +
        "armchair_solana_papasan) — предметы каталога (item_add, план furniture); сами терраса/ограждение/столб — " +
        "отдельные сущности (terrace_add, terrace_fence_add, terrace_column_add), «Террасная доска» terrace_board — " +
        "покрытие листа «Полы» (MCP пока не покрывает). " +
        "Климат (этап 122): терморегулятор socket_thermo (лист «Тёплые полы», у стены, высота 90 см из каталога), " +
        "кондиционеры листа «Кондиционеры» — conditioner и conditioner_engine (внешний блок; оба у стены — against_wall; " +
        "высоты 210/20 см из каталога), floor_conditioner (напольный) и air_curtain (тепловая завеса, 250 см) — свободно, " +
        "радиаторы листа «Радиаторы» (radiator_bimetal, radiator_steel, radiator_iron, radiator_tubular_vert, " +
        "radiator_tubular_horizontal, vertical_radiator, floor_convector, convector_on_floor, electro_convector — у стены), " +
        "вентиляция листа «Вентиляция» — вентиляторы fan, fan_wall, fan_channel (свободно; решётки ventilation_gate*, " +
        "диффузоры ventilation_diffusor*, приточно-вытяжная установка ventilation_system и др. — PRO-группа). " +
        "Коллекторные узлы (PRO-группа меню «Коллекторные узлы», климат ч.3): отопительный коллектор radiator_collector, " +
        "коллекторный шкаф внешний ext_manifold_box и встроенный int_manifold_box (листы «Радиаторы» и «Тёплые полы») — " +
        "предметы каталога, ставятся только у стены (against_wall); подключаются к магистралям отопления и тёплого пола " +
        "(pipe_add, у коллектора несколько подключений — multi). " +
        "Контуры тёплого пола и трубы климата — НЕ предметы: warm_floor/warm_floor_ir/warm_floor_water → warm_floor_add, " +
        "warm_floor_pipe/conditioner_drainage/heat_pipe_hot/heat_pipe_cold/ventpipe_out/ventpipe_in → pipe_add.",
      {
        name: z.string().min(1).max(MAX_NAME_CHARS).describe("точное имя позиции каталога"),
        position,
        angle_deg: mm.optional().describe("поворот в градусах, по часовой стрелке"),
        width_mm: mmInt.optional(),
        depth_mm: mmInt.optional(),
        height_mm: mmInt.optional(),
        elevation_mm: mmInt.optional().describe("подъём над полом (настенные полки, ТВ)"),
      },
      async (a) => {
        const ws = wsOf();
        const entry = await ctx.toolEntry(a["name"] as string);
        // PRO-гейт по ключу каталога (ревью 329 №2): is_pro-позиции (точки воды,
        // розетки, выключатели, коробки, датчики — эталоны 328-pro-anon/sheets)
        await proGateKey("item_add", entry.name);
        const item = ws.apply("item_add", (m) => addItem(m, {
          name: entry.name,
          position: normalizePosition(a["position"] as Record<string, unknown>, m, ws.rooms()),
          angleDeg: a["angle_deg"] as number | undefined,
          widthMm: a["width_mm"] as number | undefined,
          depthMm: a["depth_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          elevationMm: a["elevation_mm"] as number | undefined,
          catalogEntry: entry,
        }, ws.rooms()));
        // точная метка по id сайта: у электрических групп name общий ("socket_group"),
        // поиск по имени возвращал метку первой группы (240, живая проверка)
        return ok(compactEntity(ws.model, (c) => {
          const idx = Object.values(ws.model.items).findIndex((it) => it.id === item.id);
          return idx >= 0 ? c.items[idx] ?? null : (c.items.find((i) => i.name === item.name) ?? null);
        }));
      },
    ),

    item_update: tool(
      "Изменить предмет: переместить (center или against_wall), повернуть (angle_deg), изменить размеры. " +
        "При against_wall угол задаёт стена (у пристенной электрики socket_group — «ось + 180», как в item_add), " +
        "переданный angle_deg игнорируется — то же правило, что в item_add. " +
        "У коллекторных узлов (radiator_collector, ext/int_manifold_box) точка привязки по виду — как в item_add. " +
        "layer — вертикальный блок пристенной электрики («друг над другом»: розетки/выключатели на одной стене " +
        "друг над другом, как при перетаскивании в редакторе): 2 или 3 — поставить слой (центр уходит от оси стены " +
        "на 26/52 см, у скосов 22/44), 1 — вернуть к стене; под-розетки и подключения следуют за центром. " +
        "layer — явное поле MCP, редактору оно не передаётся: при against_wall у розеток и бра (типы каталога " +
        "с can_move_between_walls — socket, socket_thermo, furniture_socket, bra, bra_shades) слой без явного layer " +
        "снимается — редактор при перетаскивании слой снимает и ставит заново только сцепкой с другой розеткой " +
        "(в MCP сцепка задаётся явным layer: 2/3); у прочей пристенной электрики (выключатели) смещение слоя " +
        "при against_wall сохраняется. Снять слой — layer: 1. " +
        "При переносе/повороте привязанные размеры (dim_add attach) и комментарии предмета следуют за ним.",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        position: positionMove.optional(),
        angle_deg: mm.optional(),
        width_mm: mmInt.optional(),
        depth_mm: mmInt.optional(),
        height_mm: mmInt.optional(),
        elevation_mm: mmInt.optional(),
        layer: z.number().int().min(1).max(3).optional()
          .describe("слой вертикального блока пристенной электрики: 2/3 — над стеной, 1 — у стены"),
      },
      async (a) => {
        const ws = wsOf();
        // minor 376 №12 + ревью 378 №19: флаг can_move_between_walls из каталога
        // — до ws.apply (мутация синхронная), НО только когда он реально нужен
        // (перенос against_wall) и только из уже загруженного каталога
        // (toolsIfLoaded) — без запуска редактора на каждый item_update
        const pos0 = a["position"] as Record<string, unknown> | undefined;
        const catalogCanMove = pos0 && "against_wall" in pos0
          ? await catalogCanMoveBetweenWalls(resolveItem(ws.model, a["item_id"] as string))
          : undefined;
        const item = ws.apply("item_update", (m) => {
          const target = resolveItem(m, a["item_id"] as string);
          const pos = a["position"] as Record<string, unknown> | undefined;
          if (pos && "center" in pos) {
            return updateItem(m, { itemId: target.id, center: pos["center"] as MmPoint,
              angleDeg: a["angle_deg"] as number | undefined,
              widthMm: a["width_mm"] as number | undefined, depthMm: a["depth_mm"] as number | undefined,
              heightMm: a["height_mm"] as number | undefined, elevationMm: a["elevation_mm"] as number | undefined,
              layer: a["layer"] as number | undefined });
          }
          if (pos && "against_wall" in pos) {
            // перенос к стене: та же формула модельного слоя, что у item_add
            // against_wall (ревью 190/196 — один расчёт, без дубля в DTO)
            const aw = pos["against_wall"] as { wall_id: string; offset_mm: number; from?: "start" | "end"; gap_mm?: number };
            const wall = resolveWall(m, aw.wall_id);
            const widthCm = a["width_mm"] !== undefined ? mmToCm(a["width_mm"] as number) : target.width;
            const depthCm = a["depth_mm"] !== undefined ? mmToCm(a["depth_mm"] as number) : target.height;
            // ревью 269 М1: точка привязки по виду предмета — одно правило с item_add
            const at = againstWallCenter(wall, aw, widthCm, depthCm, ws.rooms(), target.name);
            // ревью 198 №1/№2/№6/№7: как в item_add against_wall — у socket_group
            // угол «ось + 180», id_wall = новая стена, angle_deg с against_wall
            // игнорируется, OUTSIDE_ROOM проверяется по тем же комнатам (кеш
            // workspace), по которым считалась позиция
            const socketGroup = Array.isArray(target.socket_group);
            return updateItem(m, {
              itemId: target.id,
              // точный центр в см модели — правило привязки по виду (ревью 269 М1)
              // не искажается округлением до целых мм публичного API
              centerCm: at.pcCm,
              angleDeg: socketGroup ? socketGroupAngleDeg(at.angleDeg) : at.angleDeg,
              idWall: wall.id,
              // ревью 203 №10: режим пересчёта под-розеток — явный флаг, а не
              // скрытая связь «пришёл idWall»
              resnapToWall: true,
              rooms: ws.rooms(),
              canMoveBetweenWalls: catalogCanMove,
              // ревью 269 М1, 271 N1: у видов с pc в стене (faceOffsetCm !== null)
              // комната по пробной точке на внутренней грани; againstWallCenter
              // отдаёт пробную точку только для них — у обычных видов undefined,
              // как в item_add (pc вне комнат → OUTSIDE_ROOM)
              againstWallProbe: at.probePointCm,
              widthMm: a["width_mm"] as number | undefined, depthMm: a["depth_mm"] as number | undefined,
              heightMm: a["height_mm"] as number | undefined, elevationMm: a["elevation_mm"] as number | undefined,
              layer: a["layer"] as number | undefined,
            });
          }
          return updateItem(m, {
            itemId: target.id,
            angleDeg: a["angle_deg"] as number | undefined,
            widthMm: a["width_mm"] as number | undefined, depthMm: a["depth_mm"] as number | undefined,
            heightMm: a["height_mm"] as number | undefined, elevationMm: a["elevation_mm"] as number | undefined,
            layer: a["layer"] as number | undefined,
          });
        });
        return ok(compactEntity(ws.model, (c) => c.items.find((i) => i.name === item.name) ?? null));
      },
    ),

    item_delete: tool(
      "Удалить предмет (метка I<n> из model_get). Привязанные к предмету размеры (dim_add attach) " +
        "сохраняются с отвязкой концов, комментарий предмета удаляется; у электрощитка конструктор " +
        "удаляется вместе с предметом (deleted_shields). Предмет-вершина трубы (вывод воды, стояк) " +
        "удаляется с каскадом, как в редакторе: труба из двух вершин удаляется целиком, внутренняя " +
        "вершина делит трубу на куски (created_pipes — новые id кусков). Узел waterspot_node — " +
        "обычный предмет, не вершина трубы: каскада у него нет (ревью 364 №6). " +
        "В ответе — deleted_shields/detached_rulers/deleted_comments/deleted_pipes/created_pipes.",
      { item_id: z.string().min(1) },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("item_delete", (m) => {
          const target = resolveItem(m, a["item_id"] as string);
          return deleteItem(m, target.id);
        });
        return ok({
          deleted: a["item_id"],
          ...res,
          hint: SCENARIO_HINT,
        });
      },
    ),

    items_list: tool(
      "Список предметов (все или в конкретной комнате).",
      { room_id: z.string().optional().describe("метка комнаты R<n> — предметы только этой комнаты") },
      async (a) => {
        const ws = wsOf();
        const compact = compactModel(ws.model, ws.rooms());
        if (!a["room_id"]) return ok(compact.items);
        const roomId = a["room_id"] as string;
        const room = compact.rooms.find((r) => r.id === roomId);
        if (!room) throwNotFound(`комната ${roomId} не найдена`);
        const inRoom = itemsInRoom(ws.model, ws.rooms(), compact.rooms.indexOf(room));
        return ok(compact.items.filter((_, i) => inRoom.has(i)));
      },
    ),

    // ---------- Колонны (пункт меню «Несущая колонна», этап 41) ----------
    pillar_add: tool(
      "Поставить колонну или ГКЛ-короб. kind=column (по умолчанию) — несущая колонна исходного плана " +
        "(пункт меню «Несущая колонна»): прямоугольник 20×20 см по умолчанию, центр в мм. Колонна ставится внутри комнаты или вплотную к грани стены (как в UI); " +
        "пересекать стены и другие колонны нельзя (касание грани стены разрешено; если колонна в 30 мм " +
        "от грани стены — прижимается к ней, как в UI). " +
        "Габариты 100..20000 × 100..6000 мм (лимиты панели редактора). Колонна вырезает площадь из комнаты " +
        "редактора (комната пересчитается при сохранении; имя и отделка комнат переживают сохранение — живая проба 43). " +
        "kind=gypsum_box — гипсокартонный короб листа «Перегородки» (этап 103): plan:c, роль gypsum, " +
        "габариты по умолчанию 700×200 мм, ставится внутри комнаты; примыкание к граням стен разрешено " +
        "(короб может стоять в углу), пересечение с телом стены — INVALID_GEOMETRY. " +
        "После добавления вызывайте model_validate и project_save.",
      {
        kind: z.enum(["column", "gypsum_box"]).optional().describe("column (по умолчанию) — несущая колонна; gypsum_box — ГКЛ-короб листа «Перегородки»"),
        center: mmPoint.describe("центр колонны/короба, мм"),
        width_mm: mmInt.optional().describe("габарит по X (колонна: по умолчанию 200; короб: 700)"),
        height_mm: mmInt.optional().describe("габарит по Y (колонна: по умолчанию 200; короб: 200)"),
        angle_deg: mm.optional().describe("поворот в градусах, по часовой стрелке (по умолчанию 0)"),
      },
      async (a) => {
        const ws = wsOf();
        const pillar = ws.apply("pillar_add", (m) => addPillar(m, {
          center: a["center"] as MmPoint,
          widthMm: a["width_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          angleDeg: a["angle_deg"] as number | undefined,
          kind: a["kind"] as "column" | "gypsum_box" | undefined,
        }, ws.rooms()));
        return ok(compactEntity(ws.model, (c) => c.pillars.find((p) => p.site_id === pillar.id) ?? null));
      },
    ),

    pillar_update: tool(
      "Изменить несущую колонну: переместить (center, мм), изменить габариты (width_mm/height_mm) или поворот " +
        "(angle_deg). Правила те же: внутри комнаты, без пересечения стен и колонн; мм→см только для явно " +
        "переданных значений. pillar_id — id колонны (site_id) или метка P<n> из model_get.",
      {
        pillar_id: z.string().min(1).describe("метка P<n> из model_get или id сайта"),
        center: mmPoint.optional().describe("новый центр, мм"),
        width_mm: mmInt.optional(),
        height_mm: mmInt.optional(),
        angle_deg: mm.optional(),
      },
      async (a) => {
        const ws = wsOf();
        const pillar = ws.apply("pillar_update", (m) => updatePillar(m, {
          pillarId: resolvePillar(m, a["pillar_id"] as string).id,
          center: a["center"] as MmPoint | undefined,
          widthMm: a["width_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          angleDeg: a["angle_deg"] as number | undefined,
        }, ws.rooms()));
        return ok(compactEntity(ws.model, (c) => c.pillars.find((p) => p.site_id === pillar.id) ?? null));
      },
    ),

    pillar_delete: tool(
      "Удалить несущую колонну (метка P<n> из model_get).",
      { pillar_id: z.string().min(1).describe("метка P<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("pillar_delete", (m) => {
          deletePillar(m, resolvePillar(m, a["pillar_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["pillar_id"], hint: SCENARIO_HINT });
      },
    ),

    // ---------- Потолочные ригели (пункт меню «Потолочный ригель», этап 47) ----------
    rigel_add: tool(
      "Поставить потолочный ригель (пункт меню «Потолочный ригель»): балка-прямоугольник на плане " +
        "от точки start до точки end (ось, мм). Толщина depth_mm (по умолчанию 300, лимиты " +
        "100..1000 мм) и высота height_mm — опускание от потолка (по умолчанию 300, 100..1000 мм, " +
        "лимиты панели редактора). Концы оси на расстоянии до 30 мм от грани стены, колонны или " +
        "другого ригеля прилипают к ней (конец срезается по линии грани, как в UI). Ригель не " +
        "влияет на комнаты и площадь. После добавления вызывайте model_validate и project_save.",
      {
        start: mmPoint.describe("начало оси ригеля, мм"),
        end: mmPoint.describe("конец оси ригеля, мм"),
        depth_mm: mmInt.optional().describe("толщина на плане, мм (по умолчанию 300)"),
        height_mm: mmInt.optional().describe("опускание от потолка, мм (по умолчанию 300)"),
        ceiling_type: ceilingType,
      },
      async (a) => {
        const ws = wsOf();
        const rigel = ws.apply("rigel_add", (m) => addRigel(m, {
          start: a["start"] as MmPoint,
          end: a["end"] as MmPoint,
          depthMm: a["depth_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          ceilingType: a["ceiling_type"] as string | undefined,
        }));
        return ok(compactEntity(ws.model, (c) => c.rigels.find((r) => r.site_id === rigel.id) ?? null));
      },
    ),

    rigel_update: tool(
      "Изменить потолочный ригель: переместить ось (start/end, мм), изменить толщину (depth_mm), " +
        "высоту (height_mm) или тип отделки (ceiling_type). Мм→см только для явно переданных " +
        "значений. rigel_id — id ригеля (site_id) или метка B<n> из model_get.",
      {
        rigel_id: z.string().min(1).describe("метка B<n> из model_get или id сайта"),
        start: mmPoint.optional().describe("новое начало оси, мм"),
        end: mmPoint.optional().describe("новый конец оси, мм"),
        depth_mm: mmInt.optional(),
        height_mm: mmInt.optional(),
        ceiling_type: ceilingTypeNoDesc,
      },
      async (a) => {
        const ws = wsOf();
        const rigel = ws.apply("rigel_update", (m) => updateRigel(m, {
          rigelId: resolveRigel(m, a["rigel_id"] as string).id,
          start: a["start"] as MmPoint | undefined,
          end: a["end"] as MmPoint | undefined,
          depthMm: a["depth_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          ceilingType: a["ceiling_type"] as string | undefined,
        }));
        return ok(compactEntity(ws.model, (c) => c.rigels.find((r) => r.site_id === rigel.id) ?? null));
      },
    ),

    rigel_delete: tool(
      "Удалить потолочный ригель (метка B<n> из model_get).",
      { rigel_id: z.string().min(1).describe("метка B<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("rigel_delete", (m) => {
          deleteRigel(m, resolveRigel(m, a["rigel_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["rigel_id"], hint: SCENARIO_HINT });
      },
    ),

    // ---------- Газовая линия (пункт меню «Коммуникации», §7.4, этап 57) ----------
    gas_line_add: tool(
      "Поставить газовую линию (пункт меню «Коммуникации» → «Газовый трубопровод»): труба-отрезок " +
        "от точки start до точки end (мм, коллекция gas_lines в model_get — отдельная сущность, не item_add). " +
        "Длина в модели — в метрах, пересчитывается автоматически. Лимитов нет (кроме конечных " +
        "координат). После добавления вызывайте model_validate и project_save.",
      {
        start: mmPoint.describe("начало газовой линии, мм"),
        end: mmPoint.describe("конец газовой линии, мм"),
      },
      async (a) => {
        const ws = wsOf();
        const line = ws.apply("gas_line_add", (m) => addGasLine(m, {
          start: a["start"] as MmPoint,
          end: a["end"] as MmPoint,
        }));
        return ok(compactEntity(ws.model, (c) => c.gas_lines.find((g) => g.site_id === line.id) ?? null));
      },
    ),

    gas_line_update: tool(
      "Изменить газовую линию: переместить начало (start) или конец (end), мм. Мм→см только " +
        "для явно переданных значений. gas_line_id — id линии (site_id) или метка G<n> из model_get.",
      {
        gas_line_id: z.string().min(1).describe("метка G<n> из model_get или id сайта"),
        start: mmPoint.optional().describe("новое начало линии, мм"),
        end: mmPoint.optional().describe("новый конец линии, мм"),
      },
      async (a) => {
        const ws = wsOf();
        const line = ws.apply("gas_line_update", (m) => updateGasLine(m, {
          gasLineId: resolveGasLine(m, a["gas_line_id"] as string).id,
          start: a["start"] as MmPoint | undefined,
          end: a["end"] as MmPoint | undefined,
        }));
        return ok(compactEntity(ws.model, (c) => c.gas_lines.find((g) => g.site_id === line.id) ?? null));
      },
    ),

    gas_line_delete: tool(
      "Удалить газовую линию (метка G<n> из model_get).",
      { gas_line_id: z.string().min(1).describe("метка G<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("gas_line_delete", (m) => {
          deleteGasLine(m, resolveGasLine(m, a["gas_line_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["gas_line_id"], hint: SCENARIO_HINT });
      },
    ),

    // ---------- Трубы водоснабжения/канализации (лист «Водоснабжение», этап 78)
    //            и трубы климата (этап 122: магистрали тёплого пола, дренаж кондиционеров,
    //            магистрали отопления, воздуховоды) ----------
    pipe_add: tool(
      "Провести трубу (листы «Водоснабжение», «Тёплые полы», «Кондиционеры», «Радиаторы», «Вентиляция»): " +
        "kind=water (ХВС, water_pipe), hot (ГВС, water_hot_pipe), drainage (канализация, drainage_pipe) — " +
        "с подключением выводов воды; климат-виды (PRO-инструменты редактора): " +
        "warm_floor (магистрали тёплого пола, warm_floor_pipe), conditioner_drainage (дренаж кондиционера), " +
        "heat_hot/heat_cold (магистрали подачи/обратная отопления), vent_out/vent_in (воздуховод вытяжной/приточный). " +
        "path — цепочка элементов по порядку: {x, y} (узел, мм) или {item_id} (подключение предмета; какие предметы " +
        "к какой трубе подключаются, проверяется как в редакторе: water/hot/drainage — выводы воды waterspot_*, стояки " +
        "water/water_column_hot/water_column_cold/drainage_column, ввод ceiling_water, коллектор waterspot_collector; " +
        "heat_hot/heat_cold — радиаторы radiator_*, конвекторы floor_convector/convector_on_floor, коллекторные узлы " +
        "radiator_collector/ext_manifold_box/int_manifold_box (multi); conditioner_drainage — блоки кондиционера " +
        "conditioner/floor_conditioner, канальные выводы; warm_floor — коллекторные узлы и водяной контур тёплого пола " +
        "({item_id: \"<WF<n> или id контура>\"}); vent_out/vent_in — вентиляторы fan/fan_wall, установка ventilation_system). " +
        "Соседние элементы пути соединяются ребром; у вершин-предметов ставится обратная ссылка в props (у водоснабжения " +
        "pipes.<вид>_id, у климата — props.<коллекция>). Длина в модели — в метрах, пересчитывается автоматически. " +
        "Все трубы — функции PRO-тарифа редактора: на бесплатном тарифе трубы могут не сохраниться — поведение free " +
        "не проверялось. После добавления вызывайте model_validate и project_save.",
      {
        kind: z.enum(["water", "hot", "drainage", "warm_floor", "conditioner_drainage", "heat_hot", "heat_cold", "vent_out", "vent_in"])
          .describe("вид трубы: water — ХВС, hot — ГВС, drainage — канализация, warm_floor — магистрали тёплого пола, conditioner_drainage — дренаж кондиционера, heat_hot/heat_cold — магистрали отопления, vent_out/vent_in — воздуховоды"),
        path: z.array(z.union([
          mmPoint.describe("узел трубы, мм"),
          z.object({ item_id: z.string().min(1).describe("предмет-вершина (вывод воды, стояк, ввод) — метка I<n> или id сайта") }),
        ])).min(2).max(MAX_PIPE_PATH_NODES).describe("путь трубы по порядку: узлы ({x, y}) и подключения предметов ({item_id}); не более 32 точек"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("pipe_add");
        const pipe = ws.apply("pipe_add", (m) => addPipe(m, {
          kind: a["kind"] as PipeKind | ClimatePipeKind,
          path: (a["path"] as unknown[]).map((el) => {
            const e = el as Record<string, unknown>;
            if (!("item_id" in e)) return { x: Number(e["x"]), y: Number(e["y"]) };
            const ref = String(e["item_id"]);
            // вершина-контур магистрали тёплого пола (климат ч.2): метка WF<n> или id контура
            if (a["kind"] === "warm_floor" && ((m.warm_floors ?? {})[ref] || /^WF\d+$/.test(ref))) {
              return { itemId: resolveWarmFloor(m, ref).id };
            }
            return { itemId: resolveItem(m, ref).id };
          }),
        }));
        return ok(compactEntity(ws.model, (c) => [c.pipes, c.pipes_warm_floor, c.pipes_conditioner, c.pipes_heat, c.pipes_ventilation].flat().find((p) => p.site_id === pipe.id) ?? null));
      },
    ),

    pipe_update: tool(
      "Изменить трубу (PRO-функция редактора, как и вся лист «Водоснабжение»): перенести узлы графа. positions — список {vertex, x_mm, y_mm}; vertex — индекс вершины " +
        "в графе трубы (0-based, как в model_get pipes[].vertexes); двигать можно только узлы (type node) — " +
        "вершины-предметы следуют за предметом (item_update). Длина пересчитывается по рёбрам.",
      {
        pipe_id: z.string().min(1).describe("метка TP<n> из model_get или id сайта"),
        positions: z.array(z.object({
          vertex: mmInt.describe("индекс вершины (0-based)"),
          x_mm: mmInt,
          y_mm: mmInt,
        })).min(1).max(MAX_PIPE_PATH_NODES),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("pipe_update");
        const pipe = ws.apply("pipe_update", (m) => updatePipe(m, {
          pipeId: resolvePipe(m, a["pipe_id"] as string).id,
          positions: (a["positions"] as { vertex: number; x_mm: number; y_mm: number }[]).map((p) => ({
            vertex: p.vertex, x: p.x_mm, y: p.y_mm,
          })),
        }));
        return ok(compactEntity(ws.model, (c) => [c.pipes, c.pipes_warm_floor, c.pipes_conditioner, c.pipes_heat, c.pipes_ventilation].flat().find((p) => p.site_id === pipe.id) ?? null));
      },
    ),

    pipe_delete: tool(
      "Удалить трубу (PRO-функция редактора; метка TP/PW/PC/PH/PV<n> из model_get: трубы водоснабжения, магистрали тёплого пола, дренаж кондиционеров, магистрали отопления, воздуховоды). Обратные ссылки подключённых предметов снимаются; " +
        "сами предметы не удаляются.",
      { pipe_id: z.string().min(1).describe("метка TP<n>/PW<n>/PC<n>/PH<n>/PV<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("pipe_delete", (m) => {
          deletePipe(m, resolvePipe(m, a["pipe_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["pipe_id"], hint: SCENARIO_HINT });
      },
    ),

    pipe_node_delete: tool(
      "Удалить узел трубы (контекстное меню узла в редакторе, #cm-tree-node → «Удалить»): pipe_id — метка " +
        "TP/PW/PC/PH/PV<n>, vertex — индекс вершины (0-based, как в model_get pipes[].vertexes), тип вершины — node. " +
        "Каскад как в редакторе (GraphLines.deleteByItem): труба из двух вершин удаляется целиком; удаление " +
        "внутреннего узла делит трубу на куски (в ответе created_pipes — новые id кусков, deleted_pipes — id " +
        "исходной трубы); концевой узел укорачивает трубу. Вершины-предметы удаляются item_delete (тот же каскад).",
      {
        pipe_id: z.string().min(1).describe("метка TP<n>/PW<n>/PC<n>/PH<n>/PV<n> из model_get или id сайта"),
        vertex: mmInt.describe("индекс вершины (0-based)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("pipe_node_delete", (m) => {
          const { pipe } = resolvePipe(m, a["pipe_id"] as string);
          const v = pipe.vertexes[Number(a["vertex"])];
          if (!v) {
            throw new McpError("INVALID_ARGUMENT", `vertex ${String(a["vertex"])}: индекс вне диапазона 0..${pipe.vertexes.length - 1}`);
          }
          if (v.type !== "node") {
            throw new McpError(
              "INVALID_ARGUMENT",
              `вершина ${String(a["vertex"])} — предмет (${v.type}): удаляйте его item_delete (каскад труб тот же)`,
              { details: { kind: "item_vertex", item: v.id } },
            );
          }
          return removePipeVertex(m, pipe.id, v.id);
        });
        return ok({ deleted_pipes: res.deleted, created_pipes: res.created, hint: SCENARIO_HINT });
      },
    ),

    // ---------- Группы выводов воды (GroupWaterSpots, этап 360) ----------
    waterspot_merge: tool(
      "Объединить выводы воды «как в редакторе» (лист «Водоснабжение»): поставить одиночный вывод part на " +
        "существующий вывод item_id — существующий вывод переименовывается в комбинированный (id сохраняется, " +
        "подключённые трубы остаются на месте), габариты берутся из каталога. Допустимые пары — как в редакторе " +
        "(GroupWaterSpots): cold+hot→waterspot_cold_hot, cold+drainage→waterspot_drainage_cold, " +
        "hot+drainage→waterspot_drainage_hot, drainage+hot→waterspot_drainage_hot, drainage+cold→" +
        "waterspot_drainage_cold, cold_hot+drainage→waterspot_drainage_cold_hot, drainage_cold+hot→" +
        "waterspot_drainage_cold_hot, drainage_hot+cold→waterspot_drainage_cold_hot (часть part — имя инструмента: " +
        "waterspot_cold, waterspot_hot, waterspot_drainage, waterspot_cold_hot, waterspot_drainage_cold, " +
        "waterspot_drainage_hot). У пристенного вывода (against_wall) в комбинированном с канализацией появляется " +
        "over_floor.value_2 — высота вывода канализации (умолчание 40 см; у цели-канализации value и value_2 " +
        "меняются местами, value=50); у свободного вывода и результата waterspot_cold_hot высоты не меняются. " +
        "MCP не сдвигает иконку канализации на 3 см (производная UI-подгонка, projection восстанавливает редактор). " +
        "Части waterspot_cold/hot/drainage — PRO-инструменты редактора: на бесплатном тарифе объединение ими " +
        "отклоняется гейтом тарифа. После объединения вызывайте model_validate и project_save.",
      {
        item_id: z.string().min(1).describe("существующий вывод (метка I<n> или id сайта)"),
        part: z.enum(["waterspot_cold", "waterspot_hot", "waterspot_drainage", "waterspot_cold_hot", "waterspot_drainage_cold", "waterspot_drainage_hot"])
          .describe("какой одиночный вывод «ставится» на цель (имя инструмента редактора)"),
      },
      async (a) => {
        const ws = wsOf();
        const part = a["part"] as string;
        await proGateKey("waterspot_merge", part);
        const target = resolveItem(ws.model, a["item_id"] as string);
        const result = waterSpotMergeResult(part, target.name);
        if (!result) throw waterSpotMergeError(part, target.name);
        const entry = await ctx.toolEntry(result);
        const item = ws.apply("waterspot_merge", (m) => mergeWaterSpot(m, {
          itemId: resolveItem(m, a["item_id"] as string).id,
          part,
          widthCm: entry.width,
          heightCm: entry.height,
        }));
        return ok(compactEntity(ws.model, (c) => {
          const idx = Object.values(ws.model.items).findIndex((it) => it.id === item.item.id);
          return idx >= 0 ? c.items[idx] ?? null : (c.items.find((i) => i.name === result) ?? null);
        }));
      },
    ),

    waterspot_unset: tool(
      "Разделить комбинированный вывод воды (контекстное меню точки в редакторе → «Убрать …»): снимаемая часть " +
        "part удаляется — вывод переименовывается в остаток (id сохраняется), габариты — из каталога; у пристенного " +
        "вывода высота канализации возвращается из over_floor.value_2 в value (у остатка-воды value сохраняется). " +
        "Каскад труб — как в редакторе: подключённая труба снимаемой части (props.pipes.<вид>_id) теряет вершину " +
        "предмета: труба из двух вершин удаляется, внутренняя — делится на куски (created_pipes). Снимаемые части: " +
        "waterspot_drainage_cold_hot → hot/cold/drainage; waterspot_drainage_hot → hot/drainage; " +
        "waterspot_drainage_cold → cold/drainage; waterspot_cold_hot → cold/hot (part — имя инструмента снимаемой " +
        "части). После разделения вызывайте model_validate и project_save.",
      {
        item_id: z.string().min(1).describe("комбинированный вывод (метка I<n> или id сайта)"),
        part: z.enum(["waterspot_cold", "waterspot_hot", "waterspot_drainage"])
          .describe("какая часть снимается (имя инструмента редактора)"),
      },
      async (a) => {
        const ws = wsOf();
        const part = a["part"] as string;
        const target = resolveItem(ws.model, a["item_id"] as string);
        const result = waterSpotUnsetResult(target.name, part);
        if (!result) throw waterSpotUnsetError(target.name, part);
        const entry = await ctx.toolEntry(result);
        const item = ws.apply("waterspot_unset", (m) => unsetWaterSpot(m, {
          itemId: resolveItem(m, a["item_id"] as string).id,
          part,
          widthCm: entry.width,
          heightCm: entry.height,
        }));
        return ok({
          pipes: item.pipes,
          entity: compactEntity(ws.model, (c) => {
            const idx = Object.values(ws.model.items).findIndex((it) => it.id === item.item.id);
            return idx >= 0 ? c.items[idx] ?? null : (c.items.find((i) => i.name === result) ?? null);
          }).entity,
          hint: SCENARIO_HINT,
        });
      },
    ),

    // ---------- Тёплый пол: контуры (лист «Тёплые полы», этап 122) ----------
    warm_floor_add: tool(
      "Постелить контур тёплого пола (лист «Тёплые полы»): прямоугольник по двум углам corner1/corner2 " +
        "(мм, оси; контур целиком внутри одной комнаты). kind=cable — кабельный (free), kind=infrared — " +
        "инфракрасный (free), kind=water — водяной (PRO в UI; шаг 10 см, укладка спиралью, длина трубы " +
        "считается по габаритам и шагу). В комнате уже есть контур — INVALID_ARGUMENT (в редакторе протяжка " +
        "заменяет контур; здесь — сначала warm_floor_delete). Коллекция warm_floors — отдельная сущность, " +
        "не item_add. После добавления вызывайте model_validate и project_save.",
      {
        kind: z.enum(["cable", "infrared", "water"]).describe("вид тёплого пола: cable — кабельный, infrared — инфракрасный, water — водяной"),
        corner1: mmPoint.describe("первый угол контура, мм"),
        corner2: mmPoint.describe("второй угол контура (противоположный), мм"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("warm_floor_add");
        const wf = ws.apply("warm_floor_add", (m) => addWarmFloor(m, {
          kind: a["kind"] as "cable" | "infrared" | "water",
          corner1: a["corner1"] as MmPoint,
          corner2: a["corner2"] as MmPoint,
        }));
        return ok(compactEntity(ws.model, (c) => c.warm_floors.find((x) => x.site_id === wf.id) ?? null));
      },
    ),

    warm_floor_update: tool(
      "Изменить контур тёплого пола: новые углы corner1/corner2 (мм — только явно переданные; " +
        "остальные остаются прежними). Контур должен остаться внутри одной комнаты. " +
        "warm_floor_id — метка WF<n> из model_get или id сайта.",
      {
        warm_floor_id: z.string().min(1).describe("метка WF<n> из model_get или id сайта"),
        corner1: mmPoint.optional().describe("новый первый угол контура, мм"),
        corner2: mmPoint.optional().describe("новый второй угол контура, мм"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("warm_floor_update");
        const wf = ws.apply("warm_floor_update", (m) => updateWarmFloor(m, {
          warmFloorId: resolveWarmFloor(m, a["warm_floor_id"] as string).id,
          corner1: a["corner1"] as MmPoint | undefined,
          corner2: a["corner2"] as MmPoint | undefined,
        }));
        return ok(compactEntity(ws.model, (c) => c.warm_floors.find((x) => x.site_id === wf.id) ?? null));
      },
    ),

    warm_floor_delete: tool(
      "Удалить контур тёплого пола (метка WF<n> из model_get).",
      { warm_floor_id: z.string().min(1).describe("метка WF<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("warm_floor_delete", (m) => {
          deleteWarmFloor(m, resolveWarmFloor(m, a["warm_floor_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["warm_floor_id"], hint: SCENARIO_HINT });
      },
    ),

    // ---------- Тёплая стена (лист «Тёплые полы», этап 273) ----------
    warm_wall_add: tool(
      "Протянуть тёплую стену (лист «Тёплые полы» → «Кабельная тёплая стена», тариф «Расширенный»): участок " +
        "на ребре комнаты. room_id — метка R<n> или id комнаты; edge — индекс ребра комнаты (0-based; рёбра " +
        "комнаты с направлением и длиной — в rooms_list, поле edges); start_mm/end_mm — границы участка вдоль " +
        "ребра от его первой вершины (мм). " +
        "Линия кладётся на демолинию ребра (ребро + 5 см внутрь комнаты, сторона «внутрь» по ориентации контура), " +
        "как в редакторе. MCP не подрезает демолинию в углах (редактор подрезает её на пересечениях с демолиниями " +
        "соседних рёбер): у выпуклого угла участок может доходить до грани угла — на ~5 см дальше, чем допускает " +
        "редактор (живо не проверено — открытый вопрос ревью 276 N1). Длина участка — не короче 200 мм с бонусом конца демолинии (правило редактора); " +
        "минимум 200 мм проверяется по НЕПОДРЕЗАННОЙ демолинии: на ребре ~250 мм MCP примет участок, который редактор отвергнет (следствие той же оговорки про углы); " +
        "пересечение существующей тёплой стены на том же ребре — отказ (стык вплотную допустим). Проёмы " +
        "(двери/окна) на ребре не проверяются — как в редакторе: часть на ребре с проёмом сохраняется " +
        "без подрезки (живая проба 275). height_mm " +
        "(умолчание 1350) — высота от пола до верха, height_from_floor_mm (умолчание 150) — отступ нижней кромки; " +
        "MCP ограничивает обе высоты диапазоном 0..5000 мм (редактор принимает любое значение ≥ 0). На одном ребре " +
        "может быть несколько участков (parts), у каждого — не более одного кабеля терморегулятора. Перенос на " +
        "другое ребро не поддерживается — удалите и создайте заново. После добавления вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из rooms_list или id комнаты"),
        edge: mmInt.describe("индекс ребра комнаты (0-based, поле edges в rooms_list)"),
        start_mm: mmIntSigned.describe("начало участка вдоль ребра от его первой вершины, мм"),
        end_mm: mmIntSigned.describe("конец участка вдоль ребра, мм"),
        height_mm: mmInt.optional().describe("высота от пола до верха, мм (умолчание 1350)"),
        height_from_floor_mm: mmInt.optional().describe("отступ нижней кромки от пола, мм (умолчание 150)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("warm_wall_add", (m) => warmWallAdd(m, {
          roomRef: a["room_id"] as string,
          edge: a["edge"] as number,
          startMm: a["start_mm"] as number,
          endMm: a["end_mm"] as number,
          heightMm: a["height_mm"] as number | undefined,
          heightFromFloorMm: a["height_from_floor_mm"] as number | undefined,
        }));
        return ok({ ...res, hint: SCENARIO_HINT });
      },
    ),

    warm_wall_list: tool(
      "Список тёплых стен (участков warm_wall_cable в комнатах): id, комната (метка R<n>), ребро, " +
        "длина/высоты в мм, ссылка на кабель терморегулятора. Метки WW<n> — сквозная нумерация по полному " +
        "списку (фильтр по комнате не перенумеровывает); действуют в warm_wall_update/warm_wall_delete/wiring_add.",
      { room_id: z.string().min(1).optional().describe("фильтр по комнате (метка R<n> или id)") },
      async (a) => {
        const ws = wsOf();
        return ok({ warm_walls: a["room_id"] === undefined ? warmWallList(ws.model) : warmWallList(ws.model, a["room_id"] as string) });
      },
    ),

    warm_wall_update: tool(
      "Изменить тёплую стену: новые границы участка по тому же ребру (start_mm/end_mm — только явно " +
        "переданные) и/или высоты (мм; MCP ограничивает 0..5000 мм — редактор принимает любое ≥ 0). " +
        "Участок не должен пересекать соседние части ребра. Если к стене " +
        "подключён кабель, его вершина следует за центром линии. warm_wall_id — метка WW<n> из warm_wall_list " +
        "или id сайта.",
      {
        warm_wall_id: z.string().min(1).describe("метка WW<n> из warm_wall_list или id сайта"),
        start_mm: mmIntSigned.optional().describe("новое начало участка, мм"),
        end_mm: mmIntSigned.optional().describe("новый конец участка, мм"),
        height_mm: mmInt.optional().describe("высота от пола до верха, мм"),
        height_from_floor_mm: mmInt.optional().describe("отступ нижней кромки от пола, мм"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("warm_wall_update", (m) => warmWallUpdate(m, {
          warmWallId: resolveWarmWall(m, a["warm_wall_id"] as string),
          startMm: a["start_mm"] as number | undefined,
          endMm: a["end_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          heightFromFloorMm: a["height_from_floor_mm"] as number | undefined,
        }));
        return ok({ ...res, hint: SCENARIO_HINT });
      },
    ),

    warm_wall_delete: tool(
      "Удалить тёплую стену (метка WW<n> из warm_wall_list). Подключённый кабель терморегулятора — отказ: " +
        "сначала wiring_delete (в редакторе кабель удаляется вместе с линией; здесь удаление осознанное).",
      { warm_wall_id: z.string().min(1).describe("метка WW<n> из warm_wall_list или id сайта") },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("warm_wall_delete", (m) => warmWallDelete(m, resolveWarmWall(m, a["warm_wall_id"] as string)));
        // ответ идентифицирует объект после сдвига меток (ревью 274 №10)
        return ok({ deleted: res.id, room: res.room, edge: res.edge, hint: SCENARIO_HINT });
      },
    ),

    // ---------- Освещение: световые линии (лист «Освещение», этап 84) ----------
    led_strip_add: tool(
      "Провести светодиодную ленту (лист «Освещение» → «Светодиодная подсветка», PRO): ломаная по точкам path " +
        "(мм, не менее 2; коллекция led_strips — отдельная сущность, не item_add). Соседние точки пути соединяются ребром. " +
        "Длина в модели — в метрах, пересчитывается автоматически. Точки можно двигать led_strip_update. " +
        "После добавления вызывайте model_validate и project_save.",
      {
        path: z.array(mmPoint).min(2).max(MAX_LIGHT_PATH_NODES).describe("точки ленты по порядку, мм; не более 32"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("led_strip_add");
        const line = ws.apply("led_strip_add", (m) => addLightLine(m, { kind: "led", path: a["path"] as MmPoint[] }));
        return ok(compactEntity(ws.model, (c) => c.led_strips.find((g) => g.site_id === line.id) ?? null));
      },
    ),

    led_strip_update: tool(
      "Изменить светодиодную ленту: перенести узлы графа. positions — список {vertex, x_mm, y_mm}; vertex — индекс " +
        "вершины (0-based, как в model_get led_strips[].vertexes). Длина пересчитывается по рёбрам.",
      {
        led_strip_id: z.string().min(1).describe("метка LS<n> из model_get или id сайта"),
        positions: z.array(z.object({
          vertex: mmInt.describe("индекс узла (0-based)"),
          x_mm: mmIntSigned,
          y_mm: mmIntSigned,
        })).min(1).max(MAX_LIGHT_PATH_NODES),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("led_strip_update");
        const line = ws.apply("led_strip_update", (m) => updateLightLine(m, {
          kind: "led",
          lineId: resolveLightLine(m, "led", a["led_strip_id"] as string).id,
          positions: (a["positions"] as { vertex: number; x_mm: number; y_mm: number }[]).map((p) => ({
            vertex: p.vertex, x: p.x_mm, y: p.y_mm,
          })),
        }));
        return ok(compactEntity(ws.model, (c) => c.led_strips.find((g) => g.site_id === line.id) ?? null));
      },
    ),

    led_strip_delete: tool(
      "Удалить светодиодную ленту (метка LS<n> из model_get).",
      { led_strip_id: z.string().min(1).describe("метка LS<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("led_strip_delete", (m) => {
          deleteLightLine(m, "led", resolveLightLine(m, "led", a["led_strip_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["led_strip_id"], hint: SCENARIO_HINT });
      },
    ),

    stripe_add: tool(
      "Провести трековую шину (лист «Освещение», PRO): kind=recessed (встроенная, recessed_strip), kind=surface " +
        "(накладная, surface_stripе), kind=pendent (подвесная, pendent_strip — опускание подвеса 20 см по умолчанию). " +
        "path — ломаная по точкам (мм, не менее 2; коллекция stripes_light). Трековые споты (track_spot и др.) " +
        "на шину MCP пока не ставит. После добавления вызывайте model_validate и project_save.",
      {
        kind: z.enum(["recessed", "surface", "pendent"]).describe("вид шины: recessed — встроенная, surface — накладная, pendent — подвесная"),
        path: z.array(mmPoint).min(2).max(MAX_LIGHT_PATH_NODES).describe("точки шины по порядку, мм; не более 32"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("stripe_add");
        const line = ws.apply("stripe_add", (m) => addLightLine(m, { kind: a["kind"] as LightKind, path: a["path"] as MmPoint[] }));
        return ok(compactEntity(ws.model, (c) => c.stripes_light.find((g) => g.site_id === line.id) ?? null));
      },
    ),

    stripe_update: tool(
      "Изменить трековую шину: перенести узлы графа. positions — список {vertex, x_mm, y_mm}; vertex — индекс вершины " +
        "(0-based, как в model_get stripes_light[].vertexes). Длина пересчитывается по рёбрам.",
      {
        stripe_id: z.string().min(1).describe("метка SL<n> из model_get или id сайта"),
        positions: z.array(z.object({
          vertex: mmInt.describe("индекс узла (0-based)"),
          x_mm: mmIntSigned,
          y_mm: mmIntSigned,
        })).min(1).max(MAX_LIGHT_PATH_NODES),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("stripe_update");
        const line = ws.apply("stripe_update", (m) => {
          const found = resolveLightLine(m, "recessed", a["stripe_id"] as string);
          const kind = found.type === "pendent_strip" ? "pendent" : found.type === "surface_stripe" ? "surface" : "recessed";
          return updateLightLine(m, {
            kind,
            lineId: found.id,
            positions: (a["positions"] as { vertex: number; x_mm: number; y_mm: number }[]).map((p) => ({
              vertex: p.vertex, x: p.x_mm, y: p.y_mm,
            })),
          });
        });
        return ok(compactEntity(ws.model, (c) => c.stripes_light.find((g) => g.site_id === line.id) ?? null));
      },
    ),

    stripe_delete: tool(
      "Удалить трековую шину (метка SL<n> из model_get).",
      { stripe_id: z.string().min(1).describe("метка SL<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("stripe_delete", (m) => {
          const found = resolveLightLine(m, "recessed", a["stripe_id"] as string);
          const kind = found.type === "pendent_strip" ? "pendent" : found.type === "surface_stripe" ? "surface" : "recessed";
          deleteLightLine(m, kind, found.id);
          return true;
        });
        return ok({ deleted: a["stripe_id"], hint: SCENARIO_HINT });
      },
    ),

    line_light_add: tool(
      "Провести линейное освещение (лист «Освещение» → «Линейное освещение», PRO): ломаная по точкам path " +
        "(мм, не менее 2; коллекция line_strips — отдельная сущность, не item_add). Соседние точки пути соединяются ребром. " +
        "Длина в модели — в метрах, пересчитывается автоматически. После добавления вызывайте model_validate и project_save.",
      {
        path: z.array(mmPoint).min(2).max(MAX_LIGHT_PATH_NODES).describe("точки линии по порядку, мм; не более 32"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("line_light_add");
        const line = ws.apply("line_light_add", (m) => addLightLine(m, { kind: "line", path: a["path"] as MmPoint[] }));
        return ok(compactEntity(ws.model, (c) => c.line_strips.find((g) => g.site_id === line.id) ?? null));
      },
    ),

    line_light_update: tool(
      "Изменить линию линейного освещения: перенести узлы графа. positions — список {vertex, x_mm, y_mm}; vertex — " +
        "индекс вершины (0-based, как в model_get line_strips[].vertexes). Длина пересчитывается по рёбрам.",
      {
        line_light_id: z.string().min(1).describe("метка LL<n> из model_get или id сайта"),
        positions: z.array(z.object({
          vertex: mmInt.describe("индекс узла (0-based)"),
          x_mm: mmIntSigned,
          y_mm: mmIntSigned,
        })).min(1).max(MAX_LIGHT_PATH_NODES),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("line_light_update");
        const line = ws.apply("line_light_update", (m) => updateLightLine(m, {
          kind: "line",
          lineId: resolveLightLine(m, "line", a["line_light_id"] as string).id,
          positions: (a["positions"] as { vertex: number; x_mm: number; y_mm: number }[]).map((p) => ({
            vertex: p.vertex, x: p.x_mm, y: p.y_mm,
          })),
        }));
        return ok(compactEntity(ws.model, (c) => c.line_strips.find((g) => g.site_id === line.id) ?? null));
      },
    ),

    line_light_delete: tool(
      "Удалить линию линейного освещения (метка LL<n> из model_get).",
      { line_light_id: z.string().min(1).describe("метка LL<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("line_light_delete", (m) => {
          deleteLightLine(m, "line", resolveLightLine(m, "line", a["line_light_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["line_light_id"], hint: SCENARIO_HINT });
      },
    ),

    // ---------- Электрика: связь «выключатель → светильник/световая линия» (лист «Выключатели», этап 88, часть 2) ----------
    cable_add: tool(
      "Соединить выключатель со светильником или световой линией/шиной (лист «Выключатели», инструмент «Соединительная линия», PRO в UI): " +
        "switch_item_id — предмет-группа с выключателем (light_switch*, item_add), lamp_item_id — светильник " +
        "(люстры, бра, светильники группы lights, вентилятор fan) или световая линия led_strips/stripes_light/" +
        "line_strips (led_strip, recessed_strip, surface_stripe, pendent_strip, line_light — метка LS/SL/LL<n> или id сайта). " +
        "switch_sub_id — id под-розетки-выключателя внутри группы (model_get items[].socket_group[].id); " +
        "по умолчанию первая под-розетка со свободным ключом. path — промежуточные узлы (мм, опционально). " +
        "У выключателя ограничение по клавишам (light_switch — 1 связь, double — 2, triple — 3); у светильника " +
        "и линии одно подключение. Коллекция cables — отдельная сущность; обратные ссылки на предметах и линиях ставятся " +
        "автоматически (cables.cable_id). Ответ — компактная сущность CB: switch_item_id (группа), switch_sub_id " +
        "(под-розетка) и lamp_item_id раздельно. После добавления вызывайте model_validate и project_save.",
      {
        switch_item_id: z.string().min(1).describe("предмет-группа с выключателем (I<n> из model_get или id сайта)"),
        switch_sub_id: z.string().optional().describe("id под-розетки-выключателя (socket_group[].id); по умолчанию первый свободный"),
        lamp_item_id: z.string().min(1).describe("светильник (I<n> из model_get или id сайта) или световая линия (LS/SL/LL<n> из model_get или id сайта)"),
        path: z.array(mmPoint).max(MAX_CABLE_PATH_NODES).optional().describe("промежуточные узлы, мм; не более 32"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("cable_add");
        const cable = ws.apply("cable_add", (m) => addCable(m, {
          switchItemId: resolveItem(m, a["switch_item_id"] as string).id,
          switchSubId: a["switch_sub_id"] as string | undefined,
          lampItemId: resolveCableLamp(m, a["lamp_item_id"] as string),
          path: a["path"] as MmPoint[] | undefined,
        }));
        return ok(compactEntity(ws.model, (c) => c.cables.find((g) => g.site_id === cable.id) ?? null));
      },
    ),

    cable_delete: tool(
      "Удалить связь «выключатель → светильник» (метка CB<n> из model_get): обратные ссылки " +
        "(cables.cable_id у под-розетки выключателя, у светильника и у световых линий) снимаются автоматически.",
      { cable_id: z.string().min(1).describe("метка CB<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("cable_delete", (m) => {
          const id = compactModel(m).cables.find((c) => c.id === (a["cable_id"] as string) || c.site_id === (a["cable_id"] as string))?.site_id
            ?? (a["cable_id"] as string);
          deleteCable(m, id);
          return true;
        });
        return ok({ deleted: a["cable_id"], hint: SCENARIO_HINT });
      },
    ),

    // ---------- Электропроводка, часть 2: кабели-проводка (лист «Электропроводка») ----------
    wiring_add: tool(
      "Провести кабель-проводку (лист «Электропроводка», PRO): path — точки пути по порядку " +
        "(мм; элементы {x, y} — узел или {item_id} — предмет: электрощиток, распредел. коробка/КУП, " +
        "розетка или вывод провода; не менее 2). kind — ключ кабеля из каталога UI: " +
        "wire_2_05…wire_5_100 (2–5 жил), wire_earth_* (заземление), wire_tv/utp/hdmi/audio/phone/optical " +
        "(слаботочные; коллекция cables_socket), warm_floor_wire (cables_warm_floor) — соединяет " +
        "терморегулятор (socket_thermo) с контуром тёплого пола: кабельным или инфракрасным " +
        "({item_id: \"<WF<n> или id контура>\"}; вершина-контур {id, point: polygon[0], type: warm_floor}, " +
        "ссылка в props контура; водяной контур к проводу не подключается — у него магистрали " +
        "pipe_add kind=warm_floor), а также с тёплой стеной ({item_id: \"<WW<n> из warm_wall_list " +
        "или id части>\"}; вершина {id, point: центр линии, type: warm_wall}, ссылка в props части; " +
        "прямой штрих тёплая стена—контур и тёплая стена—тёплая стена редактор не допускает; у тёплой " +
        "стены одно подключение, как у контура; один терморегулятор на кабель; у кабеля не более " +
        "одной тёплой стены или контура — MCP строже редактора), conditioner_wire (cables_conditioner) — " +
        "связывает блоки кондиционера: внутренний/внешний блок, канальные/кассетные блоки, клапан, " +
        "бризер, рекуператор, щиток (коробки, розетки и выводы проводов не подключаются — ревью 253 Н2, " +
        "проба 250-connect4). У multi-предметов (щиток, коробки) допускается несколько " +
        "кабелей; у розеток/выводов/контуров — один кабель на тип (повторное подключение отклоняется). " +
        "Обратные ссылки на предметах и контурах ставятся автоматически. Длину с опусками до точек " +
        "пересчитывает редактор. После добавления вызывайте model_validate и project_save.",
      {
        kind: z.enum([...SOCKET_CABLE_TOOLS, "warm_floor_wire", "conditioner_wire"])
          .describe("ключ кабеля из каталога UI (wire_3_25, warm_floor_wire, conditioner_wire и др.)"),
        path: z.array(z.union([
          mmPoint,
          z.object({ item_id: z.string().min(1).max(MAX_KEY_CHARS) }),
        ])).min(2).max(MAX_ELEC_PATH_NODES).describe("точки пути по порядку, мм; не более 32"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("wiring_add");
        const toolKey = a["kind"] as string;
        const cable = ws.apply("wiring_add", (m) => addElecCable(m, {
          tool: toolKey,
          // DTO: {item_id} публичного API → {itemId} модельного слоя; у
          // warm_floor_wire элемент пути может быть контуром тёплого пола
          // (климат ч.3): метка WF<n> или id контура
          path: (a["path"] as Array<{ x?: number; y?: number; item_id?: string }>).map((p) => {
            if (p["item_id"] === undefined) return { x: p.x!, y: p.y! };
            const ref = String(p["item_id"]);
            if (toolKey === "warm_floor_wire" && ((m.warm_floors ?? {})[ref] || /^WF\d+$/.test(ref))) {
              return { itemId: resolveWarmFloor(m, ref).id };
            }
            // тёплая стена (этап 273): id части WarmLine или метка WW<n> из warm_wall_list
            if (toolKey === "warm_floor_wire" && (/^WW\d+$/.test(ref) || warmWallEntries(m).some((e) => e.part.id === ref))) {
              return { itemId: resolveWarmWall(m, ref) };
            }
            return { itemId: resolveItem(m, ref).id };
          }),
        }));
        return ok(compactEntity(ws.model, (c) => {
          for (const key of ["cables_socket", "cables_warm_floor", "cables_conditioner"] as const) {
            const found = (c[key] as { site_id: string }[] | undefined)?.find((g) => g.site_id === cable.id);
            if (found) return found;
          }
          return null;
        }));
      },
    ),

    wiring_update: tool(
      "Изменить кабель-проводку: перенести узлы графа. positions — список {vertex, x_mm, y_mm}; " +
        "vertex — индекс вершины (0-based) из model_get cables_socket[].vertex_list (там же координаты " +
        "узлов в мм и разбор вершин-предметов на item_id/sub_id); вершины-предметы следуют за своими " +
        "предметами (item_update). Длину с опусками пересчитывает редактор.",
      {
        wiring_id: z.string().min(1).describe("метка CS/CW/CC<n> из model_get или id сайта"),
        positions: z.array(z.object({
          vertex: mmInt.describe("индекс узла (0-based)"),
          x_mm: mmIntSigned,
          y_mm: mmIntSigned,
        })).min(1).max(MAX_ELEC_PATH_NODES),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("wiring_update");
        const cable = ws.apply("wiring_update", (m) => {
          // метка CS/CW/CC<n> из model_get или id сайта (одна карта меток, как в wiring_delete)
          const compact = compactModel(m);
          const labelToSite = new Map(
            [...compact.cables_socket, ...compact.cables_warm_floor, ...compact.cables_conditioner].map((c) => [c.id, c.site_id]),
          );
          const ref = a["wiring_id"] as string;
          const id = labelToSite.get(ref)
            ?? [...compact.cables_socket, ...compact.cables_warm_floor, ...compact.cables_conditioner].find((c) => c.site_id === ref)?.site_id
            ?? ref;
          return updateElecCable(m, {
            wiringId: id,
            positions: (a["positions"] as { vertex: number; x_mm: number; y_mm: number }[]).map((p) => ({
              vertex: p.vertex, x: p.x_mm, y: p.y_mm,
            })),
          });
        });
        return ok(compactEntity(ws.model, (c) => {
          for (const key of ["cables_socket", "cables_warm_floor", "cables_conditioner"] as const) {
            const found = (c[key] as { site_id: string }[] | undefined)?.find((g) => g.site_id === cable.id);
            if (found) return found;
          }
          return null;
        }));
      },
    ),

    wiring_delete: tool(
      "Удалить кабель-проводку (метка CS/CW/CC<n> из model_get): обратные ссылки предметов " +
        "и под-розеток снимаются автоматически.",
      { wiring_id: z.string().min(1).describe("метка CS/CW/CC<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("wiring_delete", (m) => {
          // метка CS/CW/CC<n> из model_get или id сайта (как в wiring_update)
          const compact = compactModel(m);
          const labelToSite = new Map(
            [...compact.cables_socket, ...compact.cables_warm_floor, ...compact.cables_conditioner].map((c) => [c.id, c.site_id]),
          );
          const ref = a["wiring_id"] as string;
          const id = labelToSite.get(ref) ?? ref;
          deleteElecCable(m, id);
          return true;
        });
        return ok({ deleted: a["wiring_id"], hint: SCENARIO_HINT });
      },
    ),

    // ---------- Электрощиток: конструктор (лист «Электрощиток», этап 255) ----------
    // Ядро: рейки + модули + удаление/перенос щитка-предмета без висячих ссылок.
    // Провода между модулями, шины, коллекторы и «Построить автоматически»
    // (клиентский мастер) — следующий этап; при непустых проводах/шинах операции
    // с модулями/рейками отклоняются.

    shield_rail_add: tool(
      "Добавить DIN-рейку в электрощиток (лист «Электрощиток», PRO). item_id — предмет-щиток " +
        "(метка I<n> из model_get или id сайта; electric_shield/electric_shield_internal/electric_shield_old). " +
        "Запись щитка создаётся при отсутствии (как в редакторе при открытии конструктора). " +
        "После добавления вызывайте model_validate и project_save.",
      { item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта") },
      async (a) => {
        await proGate("shield_rail_add");
        const ws = wsOf();
        const shield = ws.apply("shield_rail_add", (m) => addShieldRail(m, resolveItem(m, a["item_id"] as string).id));
        return ok(compactEntity(ws.model, (c) => c.shields.find((s) => s.site_id === shield.id) ?? null));
      },
    ),

    shield_rail_delete: tool(
      "Удалить DIN-рейку электрощитка с модулями на ней (PRO). rail — индекс рейки (0-based, из " +
        "model_get shields[].modules[].rail). Последнюю рейку удалить нельзя (как в редакторе). " +
        "Индексы последующих рейк и позиции модулей пересчитываются автоматически; провода к портам " +
        "модулей рейки и коллекторы с числом модулей меньше двух удаляются каскадом (как в редакторе). " +
        "В ответе — deleted_modules/deleted_wires/deleted_collectors (ненулевые списки id).",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        rail: mmInt.describe("индекс рейки (0-based)"),
      },
      async (a) => {
        await proGate("shield_rail_delete");
        const ws = wsOf();
        const res = ws.apply("shield_rail_delete", (m) =>
          deleteShieldRail(m, resolveItem(m, a["item_id"] as string).id, a["rail"] as number));
        return ok({
          ...(res.deleted_modules.length ? { deleted_modules: res.deleted_modules } : {}),
          ...(res.deleted_wires.length ? { deleted_wires: res.deleted_wires } : {}),
          ...(res.deleted_collectors.length ? { deleted_collectors: res.deleted_collectors } : {}),
          ...compactEntity(ws.model, (c) => c.shields.find((s) => s.site_id === res.shield.id) ?? null),
        });
      },
    ),

    shield_module_add: tool(
      "Добавить модуль на DIN-рейку электрощитка (лист «Электрощиток», PRO). type — ключ модуля " +
        "каталога UI: shield_module (автомат), shield_module_x2_simple/x3/x4_simple (2–4-полюсные " +
        "автоматы), shield_module_x2/x4 (дифавтоматы), shield_module_input* (вводные), " +
        "shield_module_uzo/uzo_x4/uzo_fire/uzo_fire_x4 (УЗО), shield_module_off_switch* (выключатели " +
        "нагрузки), shield_module_uzip* (УЗИП), shield_module_voltage* (реле напряжения), " +
        "shield_module_impulse (импульсное реле), shield_module_contactor* (контакторы), " +
        "shield_module_counter (счётчик), shield_module_socket (щитовая розетка), " +
        "shield_module_terminal* (клеммы), shield_module_din_bus (шина на рейку), " +
        "shield_module_cross* (кросс-модули), shield_module_splitter (разделитель), " +
        "shield_module_uvr (ввод резерва), shield_custom_module (произвольный, умолчания " +
        "микроконструктора). subtype — номинал из списка типа («16A», «16A/30mA», …); " +
        "group_number — номер группы (только у автоматов/УЗО/дифавтоматов); rail — индекс рейки " +
        "(по умолчанию 0). Модуль ставится в конец рейки; лимит рейки — 48 DIN. Провода между портами " +
        "ставятся shield_wire_add; совместимость типа провода и типа порта не проверяется — как в " +
        "редакторе (add_wire_end); петля (провод на тот же порт) — MCP строже редактора. Шины " +
        "(shield_bus_add) и коллекторы (shield_collector_add) — отдельные инструменты.",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        type: z.enum(Object.keys(SHIELD_MODULE_TYPES) as [string, ...string[]]),
        rail: mmInt.optional().describe("индекс рейки (0-based, по умолчанию 0)"),
        subtype: z.string().max(32).optional().describe("номинал из списка типа (по умолчанию — умолчание типа)"),
        group_number: mmInt.optional().describe("номер группы 0..9999 (только у автоматов, УЗО, дифавтоматов)"),
        comment: z.string().max(MAX_SERVICE_COMMENT_CHARS).optional().describe("подпись модуля"),
      },
      async (a) => {
        await proGate("shield_module_add");
        const ws = wsOf();
        const { shield } = ws.apply("shield_module_add", (m) => addShieldModule(m, resolveItem(m, a["item_id"] as string).id, {
          type: a["type"] as string,
          rail: a["rail"] as number | undefined,
          subtype: a["subtype"] as string | undefined,
          group_number: a["group_number"] as number | undefined,
          comment: a["comment"] as string | undefined,
        }));
        return ok(compactEntity(ws.model, (c) => c.shields.find((s) => s.site_id === shield.id) ?? null));
      },
    ),

    shield_module_update: tool(
      "Изменить модуль щитка: номинал (subtype), номер группы, подпись (comment), перенос между " +
        "рейками (rail — индекс 0-based, модуль ставится в конец рейки, как drag в редакторе) и " +
        "изменение порядка (index — целевая DIN-позиция на сетке 0.5, как drag; модуль шире 0.5 DIN " +
        "ставится только к началу соседа, а вправо — index = конец соседа − 0.5, модуль встанет " +
        "сразу за соседом; в bad_slot ошибка подсказывает expected_index). module_id — id модуля " +
        "из model_get shields[].modules[].module_id. " +
        "Провода модуля сохраняются (порты переезжают вместе с модулем).",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        module_id: z.string().min(1).describe("id модуля из model_get"),
        subtype: z.string().max(32).optional(),
        group_number: mmInt.optional(),
        comment: z.string().max(MAX_SERVICE_COMMENT_CHARS).optional(),
        rail: mmInt.optional().describe("перенос: индекс рейки 0-based (модуль встанет в конец рейки)"),
        index: shieldIndexDin.optional().describe("изменение порядка: целевая DIN-позиция на рейке (в DIN, сетка 0.5)"),
      },
      async (a) => {
        await proGate("shield_module_update");
        const ws = wsOf();
        const shield = ws.apply("shield_module_update", (m) =>
          updateShieldModule(m, resolveItem(m, a["item_id"] as string).id, a["module_id"] as string, {
            subtype: a["subtype"] as string | undefined,
            group_number: a["group_number"] as number | undefined,
            comment: a["comment"] as string | undefined,
            rail: a["rail"] as number | undefined,
            index: a["index"] as number | undefined,
          })).shield;
        return ok(compactEntity(ws.model, (c) => c.shields.find((s) => s.site_id === shield.id) ?? null));
      },
    ),

    shield_module_delete: tool(
      "Удалить модуль щитка (module_id из model_get). Позиции модулей правее и длина щитка " +
        "пересчитываются автоматически. Провода к портам модуля удаляются каскадом (как в редакторе), " +
        "коллекторы с числом модулей меньше двух — тоже; в ответе deleted_wires/deleted_collectors.",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        module_id: z.string().min(1).describe("id модуля из model_get"),
      },
      async (a) => {
        await proGate("shield_module_delete");
        const ws = wsOf();
        const res = ws.apply("shield_module_delete", (m) =>
          deleteShieldModule(m, resolveItem(m, a["item_id"] as string).id, a["module_id"] as string));
        return ok({
          deleted: a["module_id"],
          ...(res.deleted_wires.length ? { deleted_wires: res.deleted_wires } : {}),
          ...(res.deleted_collectors.length ? { deleted_collectors: res.deleted_collectors } : {}),
          hint: SCENARIO_HINT,
        });
      },
    ),

    shield_wire_add: tool(
      "Соединить порты щитка проводом (лист «Электрощиток», PRO; в редакторе — инструмент " +
        "shield_wire_* и клик по двум портам). type — shield_wire_phase|shield_wire_phase2|" +
        "shield_wire_phase3 (фаза/фаза 2/фаза 3), shield_wire_null (ноль), shield_wire_earth (земля). " +
        "source/target — порт: {module_id, port} (port обязателен; номер порта модуля 0-based из full-модели " +
        "shields[].rails[].modules[].ports), {input: \"phase\"|\"null\"|\"earth\"} (порт ввода) или " +
        "{bus, port} (гнездо шины 0-based из bus_list; bus.connection = тип провода — как в редакторе, " +
        "к шине с другим connection провод не ставится). " +
        "Провод между двумя гнёздами шин (шина→шина, в том числе два гнезда одной шины) — " +
        "INVALID_ARGUMENT: в редакторе нельзя завершить на гнезде шины провод, начатый с шины. " +
        "Несколько разных проводов на один порт разрешено (как в редакторе); повторный идентичный " +
        "провод (те же порты и тип) — INVALID_ARGUMENT, разорванный провод (is_broken) тоже считается " +
        "дублем — сначала shield_wire_delete; тип провода и тип порта не проверяются (как " +
        "в редакторе). " +
        "После добавления пересчитываются connected портов и connection шин (validate_ports/validate_buses " +
        "редактора); висячие провода/коллекторы чистятся только при операциях с модулями и рейками.",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        type: z.enum(SHIELD_WIRE_TYPES),
        source: z.object({
          module_id: z.string().min(1).optional().describe("id модуля из model_get"),
          port: mmInt.optional().describe("номер порта модуля 0-based"),
          input: z.enum(["phase", "null", "earth"]).optional().describe("порт ввода щитка"),
          bus: z.string().min(1).optional().describe("id шины из model_get bus_list"),
        }).describe("исходный порт: {module_id, port}, {input} или {bus, port}"),
        target: z.object({
          module_id: z.string().min(1).optional().describe("id модуля из model_get"),
          port: mmInt.optional().describe("номер порта модуля 0-based"),
          input: z.enum(["phase", "null", "earth"]).optional().describe("порт ввода щитка"),
          bus: z.string().min(1).optional().describe("id шины из model_get bus_list"),
        }).describe("целевой порт: {module_id, port}, {input} или {bus, port}"),
      },
      async (a) => {
        await proGate("shield_wire_add");
        const ws = wsOf();
        const { shield } = ws.apply("shield_wire_add", (m) => addShieldWire(m, resolveItem(m, a["item_id"] as string).id, {
          type: a["type"] as string,
          source: a["source"] as ShieldPortRef,
          target: a["target"] as ShieldPortRef,
        }));
        return ok(compactEntity(ws.model, (c) => c.shields.find((s) => s.site_id === shield.id) ?? null));
      },
    ),

    shield_wire_delete: tool(
      "Удалить провод щитка (wire_id из model_get shields[].wires[].wire_id). connected портов и " +
        "connection шин пересчитываются автоматически (validate_ports/validate_buses редактора).",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        wire_id: z.string().min(1).describe("id провода из model_get"),
      },
      async (a) => {
        await proGate("shield_wire_delete");
        const ws = wsOf();
        ws.apply("shield_wire_delete", (m) => {
          deleteShieldWire(m, resolveItem(m, a["item_id"] as string).id, a["wire_id"] as string);
          return true;
        });
        return ok({ deleted: a["wire_id"], hint: SCENARIO_HINT });
      },
    ),

    shield_bus_add: tool(
      "Добавить шину (нулевую шину-бар, инструмент shield_busbar в редакторе) над или под щитком (PRO). " +
        "position — T (над) | B (под); align — привязка по горизонтали: L (левый край, distance 0), " +
        "C (центр, по умолчанию), R (правый край). Гнёзд по умолчанию 6 (ShieldDimensions.bus.default_sockets), " +
        "sockets — 4..25. connection шины пуст, тип запомнится первым проводом (shield_wire_add на {bus, port}); " +
        "к шине с connection можно ставить только провод того же типа — как в редакторе. " +
        "После добавления вызывайте model_validate и project_save.",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        position: z.enum(["T", "B"]).describe("ряд: T (над щитком) | B (под)"),
        align: z.enum(["L", "C", "R"]).optional().describe("привязка: L (лево), C (центр, по умолчанию), R (право)"),
        sockets: mmInt.optional().describe("число гнёзд 4..25 (по умолчанию 6)"),
      },
      async (a) => {
        await proGate("shield_bus_add");
        const ws = wsOf();
        const { shield } = ws.apply("shield_bus_add", (m) => addShieldBus(m, resolveItem(m, a["item_id"] as string).id, {
          position: a["position"] as "T" | "B",
          align: a["align"] as "L" | "C" | "R" | undefined,
          sockets: a["sockets"] as number | undefined,
        }));
        return ok(compactEntity(ws.model, (c) => c.shields.find((s) => s.site_id === shield.id) ?? null));
      },
    ),

    shield_bus_update: tool(
      "Изменить шину щитка (bus_id из model_get bus_list): привязка (align/position, distance " +
        "пересчитывается как в редакторе) и число гнёзд (sockets 4..25; добавление в конец, удаление " +
        "с конца — bus_enter_ports редактора; провода удалённых гнёзд удаляются каскадом, в ответе " +
        "deleted_wires).",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        bus_id: z.string().min(1).describe("id шины из model_get bus_list"),
        position: z.enum(["T", "B"]).optional(),
        align: z.enum(["L", "C", "R"]).optional(),
        sockets: mmInt.optional().describe("число гнёзд 4..25"),
      },
      async (a) => {
        await proGate("shield_bus_update");
        const ws = wsOf();
        const res = ws.apply("shield_bus_update", (m) =>
          updateShieldBus(m, resolveItem(m, a["item_id"] as string).id, a["bus_id"] as string, {
            position: a["position"] as "T" | "B" | undefined,
            align: a["align"] as "L" | "C" | "R" | undefined,
            sockets: a["sockets"] as number | undefined,
          }));
        return ok({
          ...(res.deleted_wires.length ? { deleted_wires: res.deleted_wires } : {}),
          ...compactEntity(ws.model, (c) => c.shields.find((s) => s.site_id === res.shield.id) ?? null),
        });
      },
    ),

    shield_bus_delete: tool(
      "Удалить шину щитка (bus_id из model_get bus_list). Провода к её гнёздам удаляются каскадом " +
        "(как в редакторе, delete_bus) — в ответе deleted_wires.",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        bus_id: z.string().min(1).describe("id шины из model_get bus_list"),
      },
      async (a) => {
        await proGate("shield_bus_delete");
        const ws = wsOf();
        const res = ws.apply("shield_bus_delete", (m) =>
          deleteShieldBus(m, resolveItem(m, a["item_id"] as string).id, a["bus_id"] as string));
        return ok({
          deleted: a["bus_id"],
          ...(res.deleted_wires.length ? { deleted_wires: res.deleted_wires } : {}),
          hint: SCENARIO_HINT,
        });
      },
    ),

    shield_collector_add: tool(
      "Добавить коллектор (гребёнку, инструмент shield_collector в редакторе) на модули одной DIN-рейки (PRO). " +
        "modules — список id модулей (из model_get shields[].modules[].module_id) в порядке следования: " +
        "минимум два модуля (коллектор на одном модуле редактор удаляет — validate_collectors), " +
        "все на одной рейке, одной ширины, без чужих модулей внутри диапазона; type модуля — из списка " +
        "коллекторных (автоматы, УЗО, выключатели нагрузки). position в ответе всегда «T» (верхний ряд): " +
        "нижний ряд портов (B) не поддержан. После добавления вызывайте model_validate " +
        "и project_save.",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        modules: z.array(z.string().min(1)).min(2).max(48).describe("id модулей коллектора в порядке следования"),
      },
      async (a) => {
        await proGate("shield_collector_add");
        const ws = wsOf();
        const { shield } = ws.apply("shield_collector_add", (m) => addShieldCollector(m, resolveItem(m, a["item_id"] as string).id, {
          modules: a["modules"] as string[],
        }));
        return ok(compactEntity(ws.model, (c) => c.shields.find((s) => s.site_id === shield.id) ?? null));
      },
    ),

    shield_collector_update: tool(
      "Изменить коллектор щитка (collector_id из model_get collector_list): заменить набор модулей " +
        "(modules — подряд, одна рейка, одна ширина, ≥2 — тот же путь, что переснятие drag).",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        collector_id: z.string().min(1).describe("id коллектора из model_get collector_list"),
        modules: z.array(z.string().min(1)).min(2).max(48).optional().describe("новый набор модулей"),
      },
      async (a) => {
        await proGate("shield_collector_update");
        const ws = wsOf();
        const { shield } = ws.apply("shield_collector_update", (m) =>
          updateShieldCollector(m, resolveItem(m, a["item_id"] as string).id, a["collector_id"] as string, {
            modules: a["modules"] as string[] | undefined,
          }));
        return ok(compactEntity(ws.model, (c) => c.shields.find((s) => s.site_id === shield.id) ?? null));
      },
    ),

    shield_collector_delete: tool(
      "Удалить коллектор щитка (collector_id из model_get collector_list): модули и провода не трогаются " +
        "(как в редакторе, delete_collector).",
      {
        item_id: z.string().min(1).describe("метка I<n> из model_get или id сайта"),
        collector_id: z.string().min(1).describe("id коллектора из model_get collector_list"),
      },
      async (a) => {
        await proGate("shield_collector_delete");
        const ws = wsOf();
        ws.apply("shield_collector_delete", (m) => {
          deleteShieldCollector(m, resolveItem(m, a["item_id"] as string).id, a["collector_id"] as string);
          return true;
        });
        return ok({ deleted: a["collector_id"], hint: SCENARIO_HINT });
      },
    ),

    // ---------- Проем в полу (пункт меню «Проем в полу», этап 64) ----------
    floor_hole_add: tool(
      "Добавить проём в полу (пункт меню «Проем в пола»): прямоугольник по двум противоположным углам " +
        "(мм) внутри одной комнаты — перетаскиванию прямоугольника в редакторе соответствует пара углов. " +
        "Проём должен целиком лежать внутри одной комнаты и не пересекать другие проёмы в полу " +
        "(GEOMETRY_CONFLICT). Лимитов размеров в панели редактора нет — только ненулевой размер. " +
        "После добавления вызывайте model_validate и project_save.",
      {
        corner1: mmPoint.describe("первый угол прямоугольника, мм"),
        corner2: mmPoint.describe("противоположный угол прямоугольника, мм"),
      },
      async (a) => {
        const ws = wsOf();
        const hole = ws.apply("floor_hole_add", (m) => addFloorHole(m, {
          corner1: a["corner1"] as MmPoint,
          corner2: a["corner2"] as MmPoint,
        }, ws.rooms()));
        return ok(compactEntity(ws.model, (c) => c.level_holes.find((h) => h.site_id === hole.id) ?? null));
      },
    ),

    floor_hole_update: tool(
      "Изменить проём в полу: новые углы прямоугольника (corner1/corner2, мм; переданные — " +
        "заменяются, непереданные остаются). Правила те же: внутри одной комнаты, без пересечения " +
        "других проёмов. floor_hole_id — id проёма (site_id) или метка FH<n> из model_get.",
      {
        floor_hole_id: z.string().min(1).describe("метка FH<n> из model_get или id сайта"),
        corner1: mmPoint.optional().describe("новый первый угол, мм"),
        corner2: mmPoint.optional().describe("новый противоположный угол, мм"),
      },
      async (a) => {
        const ws = wsOf();
        const hole = ws.apply("floor_hole_update", (m) => updateFloorHole(m, {
          holeId: resolveFloorHole(m, a["floor_hole_id"] as string).id,
          corner1: a["corner1"] as MmPoint | undefined,
          corner2: a["corner2"] as MmPoint | undefined,
        }, ws.rooms()));
        return ok(compactEntity(ws.model, (c) => c.level_holes.find((h) => h.site_id === hole.id) ?? null));
      },
    ),

    floor_hole_delete: tool(
      "Удалить проём в полу (метка FH<n> из model_get).",
      { floor_hole_id: z.string().min(1).describe("метка FH<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("floor_hole_delete", (m) => {
          deleteFloorHole(m, resolveFloorHole(m, a["floor_hole_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["floor_hole_id"], hint: SCENARIO_HINT });
      },
    ),

    // ---------- Проем в потолке (лист «Потолки», инструмент «Проем в потолке», этап 328) ----------
    // Класс LevelHoling редактора хранит проёмы пола и потолка в одной коллекции
    // level_holes; ceiling_hole — plan "ceiling" (эталон 328-ceilinghole-etalon.json).
    // НЕ PRO (разметка 328-pro-anon.json).
    ceiling_hole_add: tool(
      "Добавить проём в потолке (лист «Потолки», инструмент «Проем в потолке»): прямоугольник по двум " +
        "противоположным углам (мм) внутри одной комнаты. Проём должен целиком лежать внутри одной комнаты " +
        "и не пересекать другие проёмы в потолке (GEOMETRY_CONFLICT; проёмы пола — отдельный лист, " +
        "с ними пересечение допустимо, как в редакторе). Лимитов размеров в панели редактора нет — " +
        "только ненулевой размер. id — метка CH<n> из model_get. " +
        "После добавления вызывайте model_validate и project_save.",
      {
        corner1: mmPoint.describe("первый угол прямоугольника, мм"),
        corner2: mmPoint.describe("противоположный угол прямоугольника, мм"),
      },
      async (a) => {
        const ws = wsOf();
        const hole = ws.apply("ceiling_hole_add", (m) => addCeilingHole(m, {
          corner1: a["corner1"] as MmPoint,
          corner2: a["corner2"] as MmPoint,
        }, ws.rooms()));
        return ok(compactEntity(ws.model, (c) => c.level_holes.find((h) => h.site_id === hole.id) ?? null));
      },
    ),

    ceiling_hole_update: tool(
      "Изменить проём в потолке: новые углы прямоугольника (corner1/corner2, мм; переданные — " +
        "заменяются, непереданные остаются). Правила те же: внутри одной комнаты, без пересечения " +
        "других проёмов потолка. ceiling_hole_id — id проёма (site_id) или метка CH<n> из model_get.",
      {
        ceiling_hole_id: z.string().min(1).describe("метка CH<n> из model_get или id сайта"),
        corner1: mmPoint.optional().describe("новый первый угол, мм"),
        corner2: mmPoint.optional().describe("новый противоположный угол, мм"),
      },
      async (a) => {
        const ws = wsOf();
        const hole = ws.apply("ceiling_hole_update", (m) => updateCeilingHole(m, {
          holeId: resolveCeilingHole(m, a["ceiling_hole_id"] as string).id,
          corner1: a["corner1"] as MmPoint | undefined,
          corner2: a["corner2"] as MmPoint | undefined,
        }, ws.rooms()));
        return ok(compactEntity(ws.model, (c) => c.level_holes.find((h) => h.site_id === hole.id) ?? null));
      },
    ),

    ceiling_hole_delete: tool(
      "Удалить проём в потолке (метка CH<n> из model_get).",
      { ceiling_hole_id: z.string().min(1).describe("метка CH<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("ceiling_hole_delete", (m) => {
          deleteCeilingHole(m, resolveCeilingHole(m, a["ceiling_hole_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["ceiling_hole_id"], hint: SCENARIO_HINT });
      },
    ),

    // ---------- Отделка (листы «Напольные покрытия»/«Отделка стен»/«Потолки», этап 94) ----------
    finish_floor_set: tool(
      "Задать комнате покрытие пола (лист «Напольные покрытия»; отделка хранится по комнате). " +
        "Покрытия: laminate, laminate_corky, laminate_vinyl, laminate_quartz_vinyl, laminate_spc, laminate_pvh, " +
        "parquet_board, engineer_board, wood_board, parquet, terrace_board, floor_tile, stoneware_wood (PRO), " +
        "stoneware_marble (PRO), metlah (PRO), mosaic (PRO), hex_tile (PRO), linoleum, fitted_carpet, corky_floor, floor_3d. " +
        "Неизвестное — INVALID_ARGUMENT. Размеры планок/швы/угол раскладки необязательны (умолчания редактора). " +
        "После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        cover: z.string().min(1).describe("ключ покрытия пола"),
        angle_deg: z.number().finite().optional().describe("угол раскладки, градусы (по умолчанию 0)"),
        plank_length_mm: mmInt.optional().describe("длина планки/стороны плитки, мм"),
        plank_width_mm: mmInt.optional().describe("ширина планки/стороны плитки, мм"),
        stitch_width_mm: mm.optional().describe("ширина шва, мм"),
        type_laying: z.enum(["1/2", "1/3", "tile", "line"]).optional().describe("раскладка: 1/2, 1/3 (доска), tile (плитка), line"),
      },
      async (a) => {
        const ws = wsOf();
        // PRO-гейт по покрытию (ревью 329 №2): PRO-покрытия листа «Напольные покрытия»
        await proGateKey("finish_floor_set", a["cover"] as string);
        const res = ws.apply("finish_floor_set", (m) => setFloorFinish(m, a["room_id"] as string, a["cover"] as never, {
          angleDeg: a["angle_deg"] as number | undefined,
          plankLengthMm: a["plank_length_mm"] as number | undefined,
          plankWidthMm: a["plank_width_mm"] as number | undefined,
          stitchWidthMm: a["stitch_width_mm"] as number | undefined,
          typeLaying: a["type_laying"] as "1/2" | "1/3" | "tile" | "line" | undefined,
        }));
        return ok({ room_id: a["room_id"], cover: a["cover"], floor_id: res.id, hint: SCENARIO_HINT });
      },
    ),

    finish_floor_remove: tool(
      "Снять покрытие пола комнаты (инструмент remove_flooring).",
      { room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты") },
      async (a) => {
        const ws = wsOf();
        ws.apply("finish_floor_remove", (m) => { removeFloorFinish(m, a["room_id"] as string); return true; });
        return ok({ room_id: a["room_id"], removed: "floor", hint: SCENARIO_HINT });
      },
    ),

    finish_floor_offset_set: tool(
      "Задать подъём пола комнаты (пол-подиум; контекстное меню покрытия пола, поле " +
        "«Подъём пола»): offset_mm от 0 до 1000 (редактор: 0..100 см), 0 — сброс. " +
        "Подъём задаётся на существующее покрытие пола (сначала finish_floor_set). " +
        "apply_to_all_zero=true повторяет кнопку «Применить ко всем» редактора: значение " +
        "ставится всем полам всех комнат с нулевым подъёмом, включая записи без покрытия " +
        "(у Floor умолчание 0; по умолчанию — только эта комната, как отмена диалога редактора). " +
        "После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        offset_mm: mmInt.describe("подъём пола, мм (0..1000; 0 — сброс)"),
        apply_to_all_zero: z.boolean().optional().describe("применить ко всем полам с нулевым подъёмом (кнопка «Применить ко всем» редактора)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("finish_floor_offset_set", (m) => setFloorOffset(m, a["room_id"] as string, a["offset_mm"] as number, a["apply_to_all_zero"] === true));
        return ok({ room_id: a["room_id"], offset_mm: a["offset_mm"], updated_floors: res.updated, hint: SCENARIO_HINT });
      },
    ),

    finish_floor_anchor_set: tool(
      "Задать точку начала укладки покрытия пола (инструмент anchor_floor листа «Напольные " +
        "покрытия», PRO) — from_mm/at_mm: точка внутри полигона пола (мм, из model_get), " +
        "раскладка ляжет от неё. Без angle_deg угол раскладки сбрасывается в 0 (как клик " +
        "инструментом в редакторе); с angle_deg — угол задаётся вместе с якорем (контекстное " +
        "меню якоря). at_mm=null удаляет якорь (ластик по якорю; PRO-гейта нет — удаление " +
        "в редакторе не закрыто тарифом). Точка ставится только на существующее покрытие " +
        "пола. После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        at_mm: mmPoint.nullable().describe("точка внутри полигона пола в мм (или null — снять якорь)"),
        angle_deg: z.number().finite().optional().describe("угол раскладки с якорем, градусы (0..360 не включительно; по умолчанию 0, как клик инструментом)"),
      },
      async (a) => {
        const ws = wsOf();
        const at = a["at_mm"] as { x: number; y: number } | null;
        if (at !== null) await proGateKey("finish_floor_anchor_set", "anchor_floor");
        const res = ws.apply("finish_floor_anchor_set", (m) => setFloorAnchor(m, a["room_id"] as string, at, a["angle_deg"] as number | undefined));
        return ok({ room_id: a["room_id"], anchor: res.anchor, hint: SCENARIO_HINT });
      },
    ),

    finish_wall_set: tool(
      "Отделить сторону стены, обращённую к комнате (лист «Отделка стен»; каждая сторона хранится " +
        "своей комнатой — у смежных комнат стороны независимы). Покрытия: wallpaper, wallpaper_for_paint, " +
        "paint_wall, walls_whitewash, wall_chalk_paint (PRO), wall_tile, wall_mosaic, wall_clinker (PRO), " +
        "wall_stone (PRO), wall_wooden_panels, plastic_panels, wall_woodbatten (PRO), wall_sheet_panels (PRO), " +
        "wall_tile_panels (PRO), decorative_plaster, venice_plaster. Двухслойные (PRO): painting_tile " +
        "(плитка+краска от 120 см), wallpaper_tiles (плитка+обои от 120 см), wall_apron (фартук: плитка " +
        "92–152 см) — высота фиксирована редактором, height_* не принимаются; слой 1/2 других отделок " +
        "на ребре сохраняется. height_mm=0 — на всю высоту стены. " +
        "После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        wall_id: z.string().min(1).describe("метка W<n> из model_get или id стены"),
        type: z.string().min(1).describe("ключ отделки стены"),
        height_from_floor_mm: mmInt.optional().describe("высота от пола до низа отделки, мм (по умолчанию 0)"),
        height_mm: mmInt.optional().describe("высота отделки, мм (0 — на всю стену, по умолчанию 0)"),
      },
      async (a) => {
        const ws = wsOf();
        // PRO-гейт по отделке (ревью 329 №2): PRO-отделки листа «Отделка стен»
        await proGateKey("finish_wall_set", a["type"] as string);
        const res = ws.apply("finish_wall_set", (m) => setWallFinish(
          m,
          a["room_id"] as string,
          resolveWall(m, a["wall_id"] as string).id,
          a["type"] as never,
          { heightFromFloorMm: a["height_from_floor_mm"] as number | undefined, heightMm: a["height_mm"] as number | undefined },
        ));
        return ok({ room_id: a["room_id"], wall_id: a["wall_id"], type: a["type"], sides: res.parts, hint: SCENARIO_HINT });
      },
    ),

    finish_wall_remove: tool(
      "Снять отделку стены в комнате (инструмент wall_cover_remove). Без wall_id — со всех сторон комнаты.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        wall_id: z.string().min(1).optional().describe("метка W<n> из model_get или id стены"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("finish_wall_remove", (m) => removeWallFinish(
          m,
          a["room_id"] as string,
          a["wall_id"] ? resolveWall(m, a["wall_id"] as string).id : undefined,
        ));
        return ok({ room_id: a["room_id"], wall_id: a["wall_id"] ?? null, sides: res.parts, hint: SCENARIO_HINT });
      },
    ),

    // ---------- Штукатурка и изоляция (листы «Штукатурка»/«Изоляция», этап 450) ----------
    // Ключи apply-инструментов — plannertool_plaster_*/isolation_* (10 ключей,
    // все PRO — отчёт 430 п.1, единый список PRO_EDITOR_KEYS). Формат записей —
    // DecorLiningBase (plasters/isolations по рёбрам комнаты, plasters_ceilings
    // по зонам потолка); эталон живой записи — tests/fixtures/ui-ref-plaster-visual.json.
    // Запись переживает project_save (эксперимент шага 1 этапа 450).
    // Снятие (remove) НЕ гейтится — ластик редактора не помечен is_pro (pro.ts).
    room_plaster_apply: tool(
      "Нанести штукатурку в комнате (лист «Штукатурка»; PRO). kind — ключ инструмента: " +
        "plaster_visual («под правило», стены), plaster_full (стены), plaster_visual_ceiling " +
        "(потолок), plaster_full_ceiling (потолок). scope=room — все рёбра комнаты (стеклянные " +
        "и реечные стены пропускаются, как клик «на всю комнату») или потолок; scope=wall — " +
        "только сторона стены wall_id (для потолочных kind не допускается). layer — слой части " +
        "(по умолчанию 1). Ответ — число созданных частей. После правки вызывайте model_validate " +
        "и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        kind: z.string().min(1).describe(`ключ штукатурки (${PLASTER_KINDS.join(", ")})`),
        scope: z.enum(["room", "wall"]).describe("room — вся комната (или потолок), wall — сторона стены wall_id"),
        wall_id: z.string().min(1).optional().describe("метка W<n> из model_get или id стены (только scope=wall)"),
        layer: z.number().finite().int().min(1).max(2).optional().describe("слой части (по умолчанию 1)"),
      },
      async (a) => {
        const ws = wsOf();
        // PRO-гейт по ключу (единый реестр pro.ts: все apply-ключи листа is_pro)
        await proGateKey("room_plaster_apply", a["kind"] as string);
        const res = ws.apply("room_plaster_apply", (m) => applyPlaster(m, a["room_id"] as string, {
          scope: a["scope"] as "room" | "wall",
          wallId: a["wall_id"] ? resolveWall(m, a["wall_id"] as string).id : undefined,
          kind: a["kind"] as string,
          layer: a["layer"] as number | undefined,
        }));
        return ok({
          room_id: a["room_id"], kind: a["kind"], scope: a["scope"], wall_id: a["wall_id"] ?? null,
          parts: res.parts, hint: SCENARIO_HINT,
        });
      },
    ),

    room_plaster_remove: tool(
      "Снять штукатурку (инструмент remove_plaster — ластик листа «Штукатурка»). scope=room — " +
        "со всех рёбер комнаты И с потолка комнаты ОДНОВРЕМЕННО (настенные и потолочная записи " +
        "снимаются одним вызовом — так работает ластик). scope=wall — только со стороны стены " +
        "wall_id, потолок не трогается. wall_id допустим только при scope=wall (с scope=room — " +
        "отказ). Без layer — полное снятие: все настенные слои и потолочная запись (снять только " +
        "потолок этим инструментом нельзя). С layer — снимается только указанный слой настенных " +
        "частей, потолочная запись не трогается.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        scope: z.enum(["room", "wall"]).default("room").describe("room — вся комната и потолок, wall — сторона стены wall_id"),
        wall_id: z.string().min(1).optional().describe("метка W<n> из model_get или id стены (только scope=wall; при scope=room — отказ)"),
        layer: z.number().finite().int().min(1).max(2).optional().describe("снять только слой (по умолчанию — весь)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("room_plaster_remove", (m) => removePlaster(m, a["room_id"] as string, {
          scope: a["scope"] as "room" | "wall",
          wallId: a["wall_id"] ? resolveWall(m, a["wall_id"] as string).id : undefined,
          layer: a["layer"] as number | undefined,
        }));
        return ok({
          room_id: a["room_id"], scope: a["scope"], wall_id: a["wall_id"] ?? null,
          parts: res.parts, hint: SCENARIO_HINT,
        });
      },
    ),

    room_isolation_apply: tool(
      "Нанести изоляцию стен в комнате (лист «Изоляция»; PRO). kind — ключ инструмента: " +
        "isolation_cotton (минвата), isolation_penoplex (Пеноплэкс), isolation_zips (ZIPS), " +
        "isolation_soundline (ЗвукЛайн), isolation_membrane (мембрана), isolation_roll (рулонная). " +
        "scope=room — все рёбра комнаты (стеклянные и реечные стены пропускаются, как клик «на всю " +
        "комнату»); scope=wall — только рёбра стороны стены wall_id. layer — слой части " +
        "(по умолчанию 1). После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        kind: z.string().min(1).describe(`ключ изоляции (${ISOLATION_KINDS.join(", ")})`),
        scope: z.enum(["room", "wall"]).describe("room — вся комната, wall — сторона стены wall_id"),
        wall_id: z.string().min(1).optional().describe("метка W<n> из model_get или id стены (только scope=wall)"),
        layer: z.number().finite().int().min(1).max(2).optional().describe("слой части (по умолчанию 1)"),
      },
      async (a) => {
        const ws = wsOf();
        await proGateKey("room_isolation_apply", a["kind"] as string);
        const res = ws.apply("room_isolation_apply", (m) => applyIsolation(m, a["room_id"] as string, {
          scope: a["scope"] as "room" | "wall",
          wallId: a["wall_id"] ? resolveWall(m, a["wall_id"] as string).id : undefined,
          kind: a["kind"] as string,
          layer: a["layer"] as number | undefined,
        }));
        return ok({
          room_id: a["room_id"], kind: a["kind"], scope: a["scope"], wall_id: a["wall_id"] ?? null,
          parts: res.parts, hint: SCENARIO_HINT,
        });
      },
    ),

    room_isolation_remove: tool(
      "Снять изоляцию (инструмент remove_isolation — ластик листа «Изоляция»). scope=room — со всех " +
        "рёбер комнаты; scope=wall — только со стороны стены wall_id. wall_id допустим только при " +
        "scope=wall (с scope=room — отказ). Без layer — полное снятие всех настенных слоёв; " +
        "с layer — снимается только указанный слой настенных частей.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        scope: z.enum(["room", "wall"]).default("room").describe("room — вся комната, wall — сторона стены wall_id"),
        wall_id: z.string().min(1).optional().describe("метка W<n> из model_get или id стены (только scope=wall; при scope=room — отказ)"),
        layer: z.number().finite().int().min(1).max(2).optional().describe("снять только слой (по умолчанию — весь)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("room_isolation_remove", (m) => removeIsolation(m, a["room_id"] as string, {
          scope: a["scope"] as "room" | "wall",
          wallId: a["wall_id"] ? resolveWall(m, a["wall_id"] as string).id : undefined,
          layer: a["layer"] as number | undefined,
        }));
        return ok({
          room_id: a["room_id"], scope: a["scope"], wall_id: a["wall_id"] ?? null,
          parts: res.parts, hint: SCENARIO_HINT,
        });
      },
    ),

    // ---------- Стяжка (лист «Стяжка», план floor_cap, этап 495) ----------
    // Ключи apply — cap_wet/cap_halfwet/cap_dry/cap_finish (бандл 429, все is_pro —
    // отчёт 430 п.5); формат записи rooms2[].caps — эталон клика UI этапа 495
    // (отчёт .orca-reports/495-cap.md) + бандл (class Cap, serialize). Зонирование
    // стяжки — zone_floor_cap_add/remove (PRO, есть с этапа 296). Снятие НЕ
    // гейтится — ластик листа не помечен is_pro (pro.ts).
    floor_cap_set: tool(
      "Задать стяжку в комнате или зоне комнаты (лист «Стяжка»; PRO). kind — ключ: cap_wet " +
        "(пескобетонная), cap_halfwet (полусухая), cap_dry (сухая), cap_finish (нивелирующая/финишная). " +
        "thickness_mm — толщина стяжки в мм (умолчание редактора 80 мм; заданная ранее толщина без " +
        "thickness_mm сохраняется); для cap_finish толщина не задаётся. zone — номер зоны стяжки, С 1 " +
        "(номера — как в finish_get/model_get; после зонирования zone_floor_cap; по умолчанию 1 — вся комната). Повторный вызов тем же kind " +
        "без thickness_mm — no-op (already). Толщину стяжки над трубами (СП 29 п. 8.2) инструмент НЕ " +
        "проверяет — после расстановки прогоните audit_layout и скил remont-normy. Записи переживают " +
        "split/merge, как пол/потолок; потеря при перепланировке — проблема сверки отделки при " +
        "сохранении с подсказкой снятия floor_cap_remove до операции. " +
        "После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        kind: z.string().min(1).describe(`вид стяжки (${CAP_KINDS.join(", ")})`),
        thickness_mm: z.number().finite().optional().describe("толщина стяжки, мм (умолчание редактора 80; для cap_finish не задаётся)"),
        zone: z.number().finite().int().min(1).optional().describe("номер зоны стяжки, с 1 (без зонирования 1 — вся комната; после зонирования 1 — ПЕРВАЯ зона, не вся комната; номера — из finish_get/model_get)"),
      },
      async (a) => {
        const ws = wsOf();
        await proGateKey("floor_cap_set", a["kind"] as string);
        const res = ws.apply("floor_cap_set", (m) => setCapFinish(m, a["room_id"] as string, a["kind"] as never, {
          thicknessMm: a["thickness_mm"] as number | undefined,
          zone: a["zone"] as number | undefined,
        }));
        return ok({
          room_id: a["room_id"], kind: a["kind"], cap_id: res.id, zone: res.zone,
          ...(res.already ? { already: true } : {}),
          hint: SCENARIO_HINT,
        });
      },
    ),

    floor_cap_remove: tool(
      "Снять стяжку (ластик листа «Стяжка»). Без zone — со всех зон комнаты; zone — номер зоны " +
        "стяжки из finish_get/model_get caps, С 1. Записи заменяются заглушкой {exist:false} " +
        "(как Cap.delete редактора). После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        zone: z.number().finite().int().min(1).optional().describe("номер зоны стяжки из finish_get/model_get, с 1 (по умолчанию — все зоны комнаты)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("floor_cap_remove", (m) => removeCapFinish(m, a["room_id"] as string, {
          zone: a["zone"] as number | undefined,
        }));
        return ok({
          room_id: a["room_id"], removed: res.removed,
          ...(res.removed === 0 ? { warnings: ["живых записей стяжки в комнате нет — модель не менялась"] } : {}),
          hint: SCENARIO_HINT,
        });
      },
    ),

    finish_ceiling_set: tool(
      "Задать комнате покрытие потолка (лист «Потолки», простые покрытия; многоуровневые потолки " +
        "и короба — инструментами следующих этапов). Покрытия: paint_ceiling, whitewash_ceiling, " +
        "gypsum_ceiling, stretch_ceiling, stretch_ceiling_tissue, rack_ceiling, wooden_ceiling, " +
        "plastic_panels_ceiling, armstrong_ceiling, grillato_ceiling. Закарнизные ниши переживают " +
        "смену покрытия; на paint_ceiling/whitewash_ceiling при существующих нишах — отказ " +
        "(сначала finish_ceiling_niche_remove). Двухуровневый потолок (complex): смена на ДРУГОЙ " +
        "материал его НЕ переживает — снимается с warning complex_removed (как в редакторе); " +
        "смена на тот же материал — no-op; переданные level/profile обновляются на месте, " +
        "двухуровневая отделка сохраняется (как в редакторе); непокрытые зоны зонированного " +
        "потолка покрываются тем же материалом. " +
        "После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        material: z.string().min(1).describe("ключ покрытия потолка"),
        level: z.number().finite().int().optional().describe("уровень потолка (по умолчанию 0)"),
        profile: z.string().min(1).optional().describe("профиль (по умолчанию standard)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("finish_ceiling_set", (m) => setCeilingFinish(m, a["room_id"] as string, a["material"] as never, {
          level: a["level"] as number | undefined,
          profile: a["profile"] as string | undefined,
        }));
        return ok({
          room_id: a["room_id"], material: a["material"], ceiling_id: res.id,
          // ревью 329 №5: снятие двухуровневого потолка не молча
          ...(res.complexRemoved ? { warnings: ["complex_removed: двухуровневый потолок комнаты снят (смена материала его не переживает, как в редакторе)"] } : {}),
          hint: SCENARIO_HINT,
        });
      },
    ),

    finish_ceiling_remove: tool(
      "Снять покрытие потолка комнаты (инструмент ceiling_remove — ластик). При закарнизных нишах — отказ " +
        "(сначала finish_ceiling_niche_remove): ниши не стираются молча. Двухуровневый потолок (complex) — " +
        "отказ: в редакторе ластик complex не снимает (живая проба 328-complex, шаг 3; Ceiling.delete() " +
        "заменяет запись целиком, комплексные поля с exist:false не живут) — снимите сменой материала " +
        "(finish_ceiling_set с другим покрытием снимает комплекс с warning complex_removed, как в редакторе).",
      { room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты") },
      async (a) => {
        const ws = wsOf();
        ws.apply("finish_ceiling_remove", (m) => { removeCeilingFinish(m, a["room_id"] as string); return true; });
        return ok({
          room_id: a["room_id"], removed: "ceiling",
          hint: SCENARIO_HINT,
        });
      },
    ),

    // ---------- Двухуровневый потолок (лист «Потолки», complex_ceiling, этап 328) ----------
    // НЕ PRO (разметка 328-pro-anon.json). Поля записи ceilings: complex, offset 40,
    // radius 10, level 15, level2 7.5, material gypsum_ceiling, material2 stretch_ceiling,
    // type closed (эталон 328-complex-etalon.json); производные polygon2/polygon_new/
    // polygons_layout/edges_new редактор пересчитывает сам. Снятие: в UI ластик
    // двухуровневый потолок не снимает (проба 328-complex, шаг 3) — finish_ceiling_remove
    // при complex тоже отказывает (ревью 331 Н4б); смена материала на ДРУГОЙ снимает
    // комплекс с warning complex_removed, на тот же материал — no-op (ревью 331 Н4а).
    // Текущее состояние — finish_get (complex/level2/material2).
    finish_ceiling_complex_set: tool(
      "Поставить двухуровневый потолок в зоне комнаты (лист «Потолки», инструмент «Двухуровневый " +
        "потолок»): внутренний контур с отступом 400 мм от стен, радиус скругления 100 мм (умолчания " +
        "редактора). Проверки редактора: площадь зоны потолка ≥ 4 м², внутренний контур без " +
        "самопересечений (GEOMETRY_CONFLICT/INVALID_ARGUMENT); в террасе не ставится. at_mm — точка " +
        "внутри зоны потолка (клик в редакторе); обязательна, если зон больше одной; при вложенных " +
        "зонах выбирается зона наименьшей площади (как в редакторе). Повторный вызов по уже " +
        "двухуровневой зоне — нет-op (как в редакторе). Снять: в редакторе ластик complex НЕ снимает " +
        "(живая проба 328-complex, шаг 3) — finish_ceiling_remove при complex тоже отказывает; " +
        "смена материала (finish_ceiling_set с ДРУГИМ покрытием) убирает двухуровневый потолок — " +
        "с warning complex_removed в ответе (как в редакторе). " +
        "После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        at_mm: mmPoint.optional().describe("точка внутри зоны потолка (клик), мм"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("finish_ceiling_complex_set", (m) => setCeilingComplex(m, a["room_id"] as string, a["at_mm"] as MmPoint | undefined));
        return ok({ room_id: a["room_id"], zone_index: res.index, ceiling_id: res.id, already: res.already, hint: SCENARIO_HINT });
      },
    ),

    finish_get: tool(
      "Отделка комнат: покрытие пола (с параметрами раскладки), покрытие потолка (включая " +
        "двухуровневый: complex, level2, material2) и отделка сторон стен " +
        "по комнатам (тип, слой, высота, высота от пола), напольные и потолочный плинтусы, закарнизные ниши. " +
        "wall — метка W<n>; side — сторона стены, обращённая к комнате. Без room_id — по всем комнатам.",
      { room_id: z.string().min(1).optional().describe("метка R<n> из model_get или id комнаты") },
      async (a) => {
        const ws = wsOf();
        return ok(finishList(ws.model, a["room_id"] as string | undefined));
      },
    ),

    // ---------- Отделка ч.2: плинтусы, ниша, двухслойные (этап 245, все PRO) ----------
    finish_floor_molding_set: tool(
      "Поставить напольный плинтус вдоль стороны стены комнаты (лист «Напольные покрытия», группа " +
        "«Плинтусы»; PRO). Виды: floor_molding_plastic, floor_molding_polyurethane, floor_molding_mdf, " +
        "floor_molding_wood, floor_molding_tile, floor_molding_with_light, floor_molding_hidden. " +
        "Плинтус ставится на всю сторону (ребро не короче 25 см); повторный вызов заменяет плинтус " +
        "этой стороны. После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        wall_id: z.string().min(1).describe("метка W<n> из model_get или id стены"),
        type: z.string().min(1).describe("вид плинтуса (floor_molding_*)"),
        from_mm: mmInt.optional().describe("начало отрезка по стороне от её начала, мм (по умолчанию 0)"),
        to_mm: mmInt.optional().describe("конец отрезка по стороне от её начала, мм (по умолчанию вся сторона)"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("finish_floor_molding_set");
        const res = ws.apply("finish_floor_molding_set", (m) => setFloorMolding(
          m,
          a["room_id"] as string,
          resolveWall(m, a["wall_id"] as string).id,
          a["type"] as never,
          { fromMm: a["from_mm"] as number | undefined, toMm: a["to_mm"] as number | undefined },
        ));
        return ok({ room_id: a["room_id"], wall_id: a["wall_id"], type: a["type"], sides: res.parts, hint: SCENARIO_HINT });
      },
    ),

    finish_floor_molding_remove: tool(
      "Снять напольные плинтусы комнаты (инструмент «ластик» на плинтусе). Без wall_id — со всех сторон.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        wall_id: z.string().min(1).optional().describe("метка W<n> из model_get или id стены"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("finish_floor_molding_remove", (m) => removeFloorMolding(
          m,
          a["room_id"] as string,
          a["wall_id"] ? resolveWall(m, a["wall_id"] as string).id : undefined,
        ));
        return ok({ room_id: a["room_id"], wall_id: a["wall_id"] ?? null, sides: res.parts, hint: SCENARIO_HINT });
      },
    ),

    finish_ceiling_molding_set: tool(
      "Поставить потолочный плинтус вдоль стороны стены комнаты (лист «Потолки», инструмент " +
        "«Потолочный плинтус»; PRO). Ставится на всю сторону (ребро не короче 25 см); повторный вызов " +
        "заменяет плинтус этой стороны. После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        wall_id: z.string().min(1).describe("метка W<n> из model_get или id стены"),
        from_mm: mmInt.optional().describe("начало отрезка по стороне от её начала, мм (по умолчанию 0)"),
        to_mm: mmInt.optional().describe("конец отрезка по стороне от её начала, мм (по умолчанию вся сторона)"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("finish_ceiling_molding_set");
        const res = ws.apply("finish_ceiling_molding_set", (m) => setCeilingMolding(
          m,
          a["room_id"] as string,
          resolveWall(m, a["wall_id"] as string).id,
          { fromMm: a["from_mm"] as number | undefined, toMm: a["to_mm"] as number | undefined },
        ));
        return ok({ room_id: a["room_id"], wall_id: a["wall_id"], sides: res.parts, hint: SCENARIO_HINT });
      },
    ),

    finish_ceiling_molding_remove: tool(
      "Снять потолочные плинтусы комнаты. Без wall_id — со всех сторон.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        wall_id: z.string().min(1).optional().describe("метка W<n> из model_get или id стены"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("finish_ceiling_molding_remove", (m) => removeCeilingMolding(
          m,
          a["room_id"] as string,
          a["wall_id"] ? resolveWall(m, a["wall_id"] as string).id : undefined,
        ));
        return ok({ room_id: a["room_id"], wall_id: a["wall_id"] ?? null, sides: res.parts, hint: SCENARIO_HINT });
      },
    ),

    finish_ceiling_niche_add: tool(
      "Добавить закарнизную нишу вдоль стороны стены комнаты (лист «Потолки», инструмент " +
        "«Закарнизная ниша»; PRO). Требует покрытия потолка (finish_ceiling_set) не краской/побелкой " +
        "и ребра не короче 30 см; глубина ниши 200 мм (умолчание редактора). Повторный вызов заменяет " +
        "нишу этой стороны. После правки вызывайте model_validate и project_save.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        wall_id: z.string().min(1).describe("метка W<n> из model_get или id стены"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("finish_ceiling_niche_add");
        const res = ws.apply("finish_ceiling_niche_add", (m) => addCeilingNiche(
          m,
          a["room_id"] as string,
          resolveWall(m, a["wall_id"] as string).id,
        ));
        return ok({ room_id: a["room_id"], wall_id: a["wall_id"], niche_id: res.id, hint: SCENARIO_HINT });
      },
    ),

    finish_ceiling_niche_remove: tool(
      "Убрать закарнизные ниши комнаты. Без wall_id — со всех сторон.",
      {
        room_id: z.string().min(1).describe("метка R<n> из model_get или id комнаты"),
        wall_id: z.string().min(1).optional().describe("метка W<n> из model_get или id стены"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("finish_ceiling_niche_remove", (m) => removeCeilingNiche(
          m,
          a["room_id"] as string,
          a["wall_id"] ? resolveWall(m, a["wall_id"] as string).id : undefined,
        ));
        return ok({ room_id: a["room_id"], wall_id: a["wall_id"] ?? null, sides: res.parts, hint: SCENARIO_HINT });
      },
    ),

    ...zoneTools,

    // ---------- Терраса и участок (пункты меню «Терраса и участок», этап 64) ----------
    terrace_add: tool(
      "Нарисовать террасу (пункт меню «Терраса и участок» → «Нарисовать террасу»): замкнутый контур " +
        "из отрезков-границ, points — вершины (мм, минимум 3). Контур не должен самопересекаться; " +
        "сторона, лежащая на ограждении террасы, отклоняется — проведите там terrace_fence_add " +
        "(редактор удаляет такие границы). Площадь террасы редактор считает сам. " +
        "После добавления вызывайте model_validate и project_save.",
      { points: z.array(mmPoint).min(3).max(MAX_POLYGON_VERTICES).describe("вершины замкнутого контура, мм") },
      async (a) => {
        const ws = wsOf();
        const borders = ws.apply("terrace_add", (m) => addBorderRing(m, "terrace_borders", "терраса", { points: a["points"] as MmPoint[] }));
        return ok({ created: borders.length, borders: borders.map(borderResponse), hint: SCENARIO_HINT });
      },
    ),

    terrace_border_update: tool(
      "Перенести узел/границу террасы: новые концы отрезка (start/end, мм). Общий узел соседних " +
        "границ двигается вместе (как перенос узла в UI). terrace_border_id — метка TB<n> из model_get или id сайта.",
      {
        terrace_border_id: z.string().min(1).describe("метка TB<n> из model_get или id сайта"),
        start: mmPoint.optional().describe("новое начало отрезка, мм"),
        end: mmPoint.optional().describe("новый конец отрезка, мм"),
      },
      async (a) => {
        const ws = wsOf();
        const border = ws.apply("terrace_border_update", (m) => updateBorder(m, "terrace_borders", "терраса", {
          borderId: resolveBorder(m, "terrace_borders", "TB", a["terrace_border_id"] as string).id,
          start: a["start"] as MmPoint | undefined,
          end: a["end"] as MmPoint | undefined,
        }));
        return ok({ border: borderResponse(border), hint: SCENARIO_HINT });
      },
    ),

    terrace_border_delete: tool(
      "Удалить границу террасы (метка TB<n> из model_get). Контур может стать незамкнутым — " +
        "как при удалении границы в UI.",
      { terrace_border_id: z.string().min(1).describe("метка TB<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("terrace_border_delete", (m) => {
          deleteBorder(m, "terrace_borders", resolveBorder(m, "terrace_borders", "TB", a["terrace_border_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["terrace_border_id"], hint: SCENARIO_HINT });
      },
    ),

    terrace_fence_add: tool(
      "Поставить ограждение террасы (пункт меню «Терраса и участок» → «Ограждение террасы»): отрезок " +
        "от start до end (мм). Как в UI, ставится при существующей террасе — сначала terrace_add. " +
        "Толщина по умолчанию 50 мм (defs редактора), лимит 10..1000 мм. Ограждение заменяет границу " +
        "террасы: границу под ограждением редактор убирает сам. Изменение/удаление — wall_update/wall_delete.",
      {
        start: mmPoint.describe("начало ограждения, мм"),
        end: mmPoint.describe("конец ограждения, мм"),
        thickness_mm: mmInt.optional().describe("толщина, мм (по умолчанию 50)"),
      },
      async (a) => {
        const ws = wsOf();
        const fence = ws.apply("terrace_fence_add", (m) => addTerraceFence(m, {
          start: a["start"] as MmPoint,
          end: a["end"] as MmPoint,
          thicknessMm: a["thickness_mm"] as number | undefined,
        }));
        return ok({ id: fence.id, from: [Math.round(fence.p1.x * 10), Math.round(fence.p1.y * 10)], to: [Math.round(fence.p2.x * 10), Math.round(fence.p2.y * 10)], thickness_mm: Math.round(fence.depth * 10), hint: SCENARIO_HINT });
      },
    ),

    // ---------- Балкон (пункт меню «Нарисовать балкон», этап 71) ----------
    balcony_add: tool(
      "Нарисовать балкон (пункт меню «Нарисовать балкон»): ломаная зелёных ограждений — стены role «balcony» " +
        "на исходном плане, points — осевые точки (мм). Концы пристают к наружным стенам (узел или грань); " +
        "контур, замкнутый с наружной стеной, даёт комнату-балкон с площадью (rooms_list). Толщина по умолчанию " +
        "100 мм (defs.wall), высота ограждения 1000 мм, материал a_block — как у инструмента редактора. " +
        "Проёмы на ограждения ставить нельзя (opening_add отклонит с INVALID_ARGUMENT). Контур без самопересечений; " +
        "отказ любого сегмента отменяет весь балкон. После добавления вызывайте model_validate и project_save.",
      {
        points: z.array(mmPoint).min(2).max(MAX_POLYGON_VERTICES).describe("осевые точки ограждения, мм"),
        closed: z.boolean().optional().describe("замкнуть контур (обычно нет — балкон замыкается наружной стеной)"),
        thickness_mm: mmInt.optional().describe("толщина, мм (по умолчанию 100, лимиты 40..1000)"),
        height_mm: mmInt.optional().describe("высота ограждения, мм (по умолчанию 1000)"),
        material: z.string().max(MAX_KEY_CHARS).optional().describe("материал (по умолчанию a_block)"),
      },
      async (a) => {
        const ws = wsOf();
        const { result: walls, warnings } = await ws.applyWalls("balcony_add", (m) => addBalcony(m, {
          points: a["points"] as MmPoint[],
          closed: a["closed"] as boolean | undefined,
          thicknessMm: a["thickness_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          material: a["material"] as string | undefined,
        }));
        return ok({
          created: walls.length,
          walls: walls.map((w) => ({
            id: w.id,
            from: [Math.round(w.p1.x * 10), Math.round(w.p1.y * 10)],
            to: [Math.round(w.p2.x * 10), Math.round(w.p2.y * 10)],
            thickness_mm: Math.round(w.depth * 10),
            height_mm: Math.round(w.height * 10),
          })),
          ...(warnings.length ? { warnings } : {}),
          hint: SCENARIO_HINT,
        });
      },
    ),

    balcony_update: tool(
      "Изменить балконное ограждение: длина (length_mm с anchor start|end), толщина (thickness_mm), перенос конца " +
        "(start/end, мм). Соседние ограждения в общем узле двигаются вместе. balcony_wall_id — id сайта из " +
        "model_get (стены с role «balcony»). Проёмы на ограждении появиться не могут.",
      {
        balcony_wall_id: z.string().min(1).describe("id балконного ограждения из model_get"),
        length_mm: mmInt.optional().describe("новая длина, мм"),
        anchor: z.enum(["start", "end"]).optional().describe("какой конец переносится, другой остаётся на месте (по умолчанию end — начало на месте; семантика wall_update)"),
        thickness_mm: mmInt.optional(),
        start: mmPoint.optional().describe("новое начало оси, мм"),
        end: mmPoint.optional().describe("новый конец оси, мм"),
      },
      async (a) => {
        const ws = wsOf();
        const { result: wall, warnings } = await ws.applyWalls("balcony_update", (m) =>
          updateBalcony(m, {
            wallId: resolveWall(m, a["balcony_wall_id"] as string).id,
            lengthMm: a["length_mm"] as number | undefined,
            anchor: a["anchor"] as "start" | "end" | undefined,
            thicknessMm: a["thickness_mm"] as number | undefined,
            start: a["start"] as MmPoint | undefined,
            end: a["end"] as MmPoint | undefined,
          }));
        return ok({
          id: wall.id,
          from: [Math.round(wall.p1.x * 10), Math.round(wall.p1.y * 10)],
          to: [Math.round(wall.p2.x * 10), Math.round(wall.p2.y * 10)],
          thickness_mm: Math.round(wall.depth * 10),
          ...(warnings.length ? { warnings } : {}),
          hint: SCENARIO_HINT,
        });
      },
    ),

    balcony_delete: tool(
      "Удалить балконное ограждение (id из model_get). Контур может разомкнуться — комната-балкон исчезнет, " +
        "как при удалении стены в UI. Балконная стена не демонтируется (demolish), только удаляется целиком.",
      { balcony_wall_id: z.string().min(1).describe("id балконного ограждения из model_get") },
      async (a) => {
        const ws = wsOf();
        await ws.applyWalls("balcony_delete", (m) => deleteBalcony(m, resolveWall(m, a["balcony_wall_id"] as string).id));
        return ok({ deleted: a["balcony_wall_id"], hint: SCENARIO_HINT });
      },
    ),

    terrace_column_add: tool(
      "Поставить опорный столб террасы (пункт меню «Терраса и участок» → «Опорный столб террасы»): " +
        "квадрат 200×200 мм по центру (мм). Как в UI, ставится на террасе — центр внутри контура " +
        "террасы или на его границе. Габариты 100..20000 × 100..6000 мм (лимиты панели). " +
        "После добавления вызывайте model_validate и project_save.",
      {
        center: mmPoint.describe("центр столба, мм"),
        width_mm: mmInt.optional().describe("габарит по X (по умолчанию 200)"),
        height_mm: mmInt.optional().describe("габарит по Y (по умолчанию 200)"),
      },
      async (a) => {
        const ws = wsOf();
        const column = ws.apply("terrace_column_add", (m) => addTerraceColumn(m, {
          center: a["center"] as MmPoint,
          widthMm: a["width_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
        }));
        return ok(compactEntity(ws.model, (c) => c.pillars.find((p) => p.site_id === column.id) ?? null));
      },
    ),

    terrace_column_update: tool(
      "Изменить столб террасы: перенести (center, мм) или изменить габариты (width_mm/height_mm). " +
        "Столб должен остаться в контуре террасы. terrace_column_id — метка P<n> из model_get или id сайта.",
      {
        terrace_column_id: z.string().min(1).describe("метка P<n> из model_get или id сайта"),
        center: mmPoint.optional().describe("новый центр, мм"),
        width_mm: mmInt.optional(),
        height_mm: mmInt.optional(),
      },
      async (a) => {
        const ws = wsOf();
        const column = ws.apply("terrace_column_update", (m) => updateTerraceColumn(m, resolvePillar(m, a["terrace_column_id"] as string).id, {
          center: a["center"] as MmPoint | undefined,
          widthMm: a["width_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
        }));
        return ok(compactEntity(ws.model, (c) => c.pillars.find((p) => p.site_id === column.id) ?? null));
      },
    ),

    terrace_column_delete: tool(
      "Удалить столб террасы (метка P<n> из model_get).",
      { terrace_column_id: z.string().min(1).describe("метка P<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("terrace_column_delete", (m) => {
          deleteTerraceColumn(m, resolvePillar(m, a["terrace_column_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["terrace_column_id"], hint: SCENARIO_HINT });
      },
    ),

    territory_add: tool(
      "Нарисовать участок (пункт меню «Терраса и участок» → «Нарисовать участок»): замкнутый контур " +
        "из отрезков-границ (мм, минимум 3 вершины) — зона двора вокруг дома. Правила те же, что у " +
        "террасы: без самопересечений. После добавления вызывайте model_validate и project_save.",
      { points: z.array(mmPoint).min(3).max(MAX_POLYGON_VERTICES).describe("вершины замкнутого контура, мм") },
      async (a) => {
        const ws = wsOf();
        const borders = ws.apply("territory_add", (m) => addBorderRing(m, "territory_borders", "участок", { points: a["points"] as MmPoint[] }));
        return ok({ created: borders.map(borderResponse), hint: SCENARIO_HINT });
      },
    ),

    territory_border_update: tool(
      "Перенести узел/границу участка (start/end, мм); общие узлы соседних границ двигаются вместе. " +
        "territory_border_id — метка XB<n> из model_get или id сайта.",
      {
        territory_border_id: z.string().min(1).describe("метка XB<n> из model_get или id сайта"),
        start: mmPoint.optional().describe("новое начало отрезка, мм"),
        end: mmPoint.optional().describe("новый конец отрезка, мм"),
      },
      async (a) => {
        const ws = wsOf();
        const border = ws.apply("territory_border_update", (m) => updateBorder(m, "territory_borders", "участок", {
          borderId: resolveBorder(m, "territory_borders", "XB", a["territory_border_id"] as string).id,
          start: a["start"] as MmPoint | undefined,
          end: a["end"] as MmPoint | undefined,
        }));
        return ok({ border: borderResponse(border), hint: SCENARIO_HINT });
      },
    ),

    territory_border_delete: tool(
      "Удалить границу участка (метка XB<n> из model_get).",
      { territory_border_id: z.string().min(1).describe("метка XB<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("territory_border_delete", (m) => {
          deleteBorder(m, "territory_borders", resolveBorder(m, "territory_borders", "XB", a["territory_border_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["territory_border_id"], hint: SCENARIO_HINT });
      },
    ),

    // ---------- Размеры и комментарии (нижняя панель, этап 113) ----------

    dim_add: tool(
      "Добавить ручной размер (кнопка «Добавить размер» в нижней панели): отрезок p1–p2 (мм) " +
        "с подписью расстояния. Длина 50..50000 мм (лимит меню «Задать длину» редактора). " +
        "attach1/attach2 — привязать конец к предмету (I<n> из model_get): привязанный конец " +
        "следует за предметом при item_update. К стенам и проёмам концы магнитятся в UI только " +
        "координатно — при переносе стены размер остаётся на месте (привязки к стенам в " +
        "редакторе нет). sheet — лист: plan (исходный план, по умолчанию) или furniture (мебель). " +
        "offset_mm/offset_side — отступ размерной линии (side auto|left|right; при отступе больше нуля нужна сторона left|right). Цвет — из палитры UI. " +
        "После добавления вызывайте model_validate и project_save.",
      {
        p1: mmPoint.describe("начало, мм"),
        p2: mmPoint.describe("конец, мм"),
        attach1: z.string().min(1).optional().describe("привязать начало к предмету (метка I<n> из model_get или id сайта)"),
        attach2: z.string().min(1).optional().describe("привязать конец к предмету"),
        offset_mm: mm.optional().describe("отступ размерной линии, мм (по умолчанию 0)"),
        offset_side: dimOffsetSide,
        sheet: dimSheet,
        show_everywhere: z.boolean().optional().describe("показать на всех листах"),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("цвет из палитры UI (по умолчанию #ed143d)"),
      },
      async (a) => {
        const ws = wsOf();
        const ruler = ws.apply("dim_add", (m) => addRuler(m, {
          p1: a["p1"] as MmPoint,
          p2: a["p2"] as MmPoint,
          attach1: a["attach1"] ? resolveItem(m, a["attach1"] as string).id : undefined,
          attach2: a["attach2"] ? resolveItem(m, a["attach2"] as string).id : undefined,
          offsetMm: a["offset_mm"] as number | undefined,
          offsetSide: offsetSideInternal(a["offset_side"] as string | undefined),
          sheet: sheetInternal(a["sheet"] as string | undefined),
          showEverywhere: a["show_everywhere"] as boolean | undefined,
          color: a["color"] as string | undefined,
        }));
        return ok({ id: ruler.id, length_mm: Math.round(Math.hypot(ruler.p2.x - ruler.p1.x, ruler.p2.y - ruler.p1.y) * 10), hint: SCENARIO_HINT });
      },
    ),

    dim_update: tool(
      "Изменить ручной размер: перенос концов (p1/p2, мм), привязки (attach1/attach2: id предмета — " +
        "привязать, null — отвязать), отступ (offset_mm/offset_side), цвет, «показать на всех листах». " +
        "dim_id — id из dims_list. Перенос конца с сохранённой привязкой обновляет смещение привязки; " +
        "концы цепочки («Разделить на участки») пересчитываются следом за изменённым размером.",
      {
        dim_id: z.string().min(1).describe("id размера из dims_list"),
        p1: mmPoint.optional().describe("новое начало, мм"),
        p2: mmPoint.optional().describe("новый конец, мм"),
        attach1: z.union([z.string().min(1), z.null()]).optional().describe("привязка начала: id предмета или null (отвязать)"),
        attach2: z.union([z.string().min(1), z.null()]).optional().describe("привязка конца: id предмета или null (отвязать)"),
        offset_mm: mm.optional().describe("отступ размерной линии, мм"),
        offset_side: dimOffsetSide,
        show_everywhere: z.boolean().optional(),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      },
      async (a) => {
        const ws = wsOf();
        const ruler = ws.apply("dim_update", (m) => updateRuler(m, {
          rulerId: resolveRuler(m, a["dim_id"] as string).id,
          p1: a["p1"] as MmPoint | undefined,
          p2: a["p2"] as MmPoint | undefined,
          attach1: a["attach1"] === undefined ? undefined : a["attach1"] === null ? null : resolveItem(m, a["attach1"] as string).id,
          attach2: a["attach2"] === undefined ? undefined : a["attach2"] === null ? null : resolveItem(m, a["attach2"] as string).id,
          offsetMm: a["offset_mm"] as number | undefined,
          offsetSide: offsetSideInternal(a["offset_side"] as string | undefined),
          showEverywhere: a["show_everywhere"] as boolean | undefined,
          color: a["color"] as string | undefined,
        }));
        return ok({ id: ruler.id, length_mm: Math.round(Math.hypot(ruler.p2.x - ruler.p1.x, ruler.p2.y - ruler.p1.y) * 10), hint: SCENARIO_HINT });
      },
    ),

    dim_delete: tool(
      "Удалить ручной размер (id из dims_list). Привязки других размеров, прицепленных к нему " +
        "цепочкой («Разделить на участки»), снимаются автоматически.",
      { dim_id: z.string().min(1).describe("id размера из dims_list") },
      async (a) => {
        const ws = wsOf();
        ws.apply("dim_delete", (m) => {
          deleteRuler(m, resolveRuler(m, a["dim_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["dim_id"], hint: SCENARIO_HINT });
      },
    ),

    dims_list: tool(
      "Ручные размеры плана: концы (мм), длина, отступ, лист, цвет, привязки к предметам " +
        "(attach1/attach2) и «показать на всех листах».",
      {},
      async () => {
        const ws = wsOf();
        return ok(dimsList(ws.model).map((r) => ({
          id: r.id,
          p1_mm: [cmToMm(r.p1.x), cmToMm(r.p1.y)],
          p2_mm: [cmToMm(r.p2.x), cmToMm(r.p2.y)],
          length_mm: r.length_mm,
          offset_mm: Math.round((r.offset?.val ?? 0) * 10),
          offset_side: offsetSidePublic(r.offset?.side),
          sheet: sheetPublic(r.plan),
          color: r.color,
          show_everywhere: !!r.show_everywhere,
          attach1: r.p1_target && r.p1_target.target_name !== "ruler" ? r.p1_target.target_id : null,
          attach2: r.p2_target && r.p2_target.target_name !== "ruler" ? r.p2_target.target_id : null,
        })));
      },
    ),


    // ---------- нижняя панель и листы (этап 375) ----------

    sheet_add: tool(
      "Добавить пользовательский лист (нижняя панель → «Добавить лист», CustomPlan): " +
        "name — имя (1..60 символов), after_plan — после какого встроенного листа стоит вкладка " +
        "(«first» — в начало; умолчание редактора create_walls), content — что видно на листе " +
        "(plan — стены/комнаты, furniture_santeh — мебель и сантехника, light — освещение, " +
        "electro_points — электроточки; умолчание [plan]). Лист адресуется в plan других " +
        "инструментов как custom_<id> (ответ) или по имени. После добавления вызывайте " +
        "model_validate и project_save.",
      {
        name: z.string().min(1).max(60).describe("имя листа, 1..60 символов"),
        after_plan: z.string().max(30).optional()
          .describe(`после какого встроенного листа: first или ${SHEET_AFTER_PLANS.join(", ")} (по умолчанию ${SHEET_DEFAULT_AFTER_PLAN})`),
        content: z.array(z.string().max(30)).max(4).optional()
          .describe(`что видно на листе: ${SHEET_CONTENT_KEYS.join(", ")} (по умолчанию ["plan"])`),
      },
      async (a) => {
        const ws = wsOf();
        const sheet = ws.apply("sheet_add", (m) => addSheet(m, {
          name: a["name"] as string,
          afterPlan: a["after_plan"] as string | undefined,
          content: a["content"] as string[] | undefined,
        }));
        return ok({
          id: sheet.id,
          plan: sheetPlanKey(sheet.id),
          name: sheet.name,
          after_plan: sheet.after_plan,
          content: sheet.content,
          hint: SCENARIO_HINT,
        });
      },
    ),

    sheet_update: tool(
      "Изменить пользовательский лист (sheet_id из sheet_add/model_get): имя, after_plan " +
        "(позицию вкладки) и content (что видно).",
      {
        sheet_id: z.string().min(1).describe("id листа (site_id из model_get custom_plans) или метка S<n>"),
        name: z.string().min(1).max(60).optional(),
        after_plan: z.string().max(30).optional(),
        content: z.array(z.string().max(30)).max(4).optional(),
      },
      async (a) => {
        const ws = wsOf();
        const sheet = ws.apply("sheet_update", (m) => {
          const id = resolveSheetRef(m, a["sheet_id"] as string);
          return updateSheet(m, id, {
            name: a["name"] as string | undefined,
            afterPlan: a["after_plan"] as string | undefined,
            content: a["content"] as string[] | undefined,
          });
        });
        return ok({
          id: sheet.id,
          plan: sheetPlanKey(sheet.id),
          name: sheet.name,
          after_plan: sheet.after_plan,
          content: sheet.content,
          hint: SCENARIO_HINT,
        });
      },
    ),

    sheet_delete: tool(
      "Удалить пользовательский лист вместе с его объектами — как CustomPlan.delete редактора: " +
        "комментарии, фигуры, изображения, свободные/толстые линии и размеры листа удаляются " +
        "каскадно (deleted — счётчики по коллекциям).",
      {
        sheet_id: z.string().min(1).describe("id листа (site_id из model_get custom_plans) или метка S<n>"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("sheet_delete", (m) => deleteSheet(m, resolveSheetRef(m, a["sheet_id"] as string)));
        return ok({ ...res, hint: SCENARIO_HINT });
      },
    ),

    freeline_add: tool(
      "Нарисовать свободную линию («Нарисовать элемент» нижней панели — **PRO в UI**): ломаная " +
        "из 2..200 точек (мм), план (plan — исходный, furniture или custom_<id> пользовательского " +
        "листа), цвет (палитра UI), стиль контура (solid/dash/dot), толщина контура 0.5..10, " +
        "заливка. Свободная геометрия: привязок к стенам нет, стены и проёмы её не трогают. " +
        "После добавления вызывайте model_validate и project_save.",
      {
        points: z.array(mmPoint).min(2).max(200).describe("вершины ломаной в мм, 2..200 точек по порядку"),
        plan: z.string().max(70).optional().describe("лист: plan (по умолчанию), furniture или custom_<id> пользовательского листа"),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("цвет (палитра UI, по умолчанию зелёный #148515)"),
        width_stroke: z.number().finite().min(0.5).max(10).optional().describe("толщина контура 0.5..10 (по умолчанию 1)"),
        type_stroke: z.enum(["solid", "dash", "dot"]).optional().describe("стиль контура (по умолчанию solid)"),
        fill: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("заливка (палитра UI)"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("freeline_add");
        const rec = ws.apply("freeline_add", (m) => addFreeline(m, {
          points: (a["points"] as MmPoint[]).map((p) => ({ x: mmToCm(p.x), y: mmToCm(p.y) })),
          plan: drawPlanInternal(validateDrawPlan(m, (a["plan"] as string | undefined) ?? "plan")),
          color: a["color"] as string | undefined,
          widthStroke: a["width_stroke"] as number | undefined,
          typeStroke: a["type_stroke"] as string | undefined,
          fill: a["fill"] as string | undefined,
        }));
        return ok({ id: rec.id, plan: drawPlanPublic(rec.plan), points_mm: (a["points"] as MmPoint[]), length_mm: Math.round((rec.length ?? 0) * 1000), hint: SCENARIO_HINT });
      },
    ),

    freeline_update: tool(
      "Изменить свободную линию (line_id из model_get freelines): цвет (null — убрать " +
        "персональный), стиль и толщину контура, заливку, лист.",
      {
        line_id: z.string().min(1).describe("метка FL<n> из model_get или id сайта"),
        plan: z.string().max(70).optional(),
        color: z.union([z.string().regex(/^#[0-9a-fA-F]{6}$/), z.null()]).optional(),
        width_stroke: z.number().finite().min(0.5).max(10).optional(),
        type_stroke: z.enum(["solid", "dash", "dot"]).optional(),
        fill: z.union([z.string().regex(/^#[0-9a-fA-F]{6}$/), z.null()]).optional(),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("freeline_update");
        const rec = ws.apply("freeline_update", (m) => updateLine(m, "freelines", a["line_id"] as string, {
          plan: a["plan"] !== undefined ? drawPlanInternal(validateDrawPlan(m, a["plan"] as string)) : undefined,
          color: a["color"] as string | null | undefined,
          widthStroke: a["width_stroke"] as number | undefined,
          typeStroke: a["type_stroke"] as string | undefined,
          fill: a["fill"] as string | null | undefined,
        }));
        return ok({ id: rec.id, plan: drawPlanPublic(rec.plan), hint: SCENARIO_HINT });
      },
    ),

    freeline_delete: tool(
      "Удалить свободную линию (line_id из model_get freelines).",
      { line_id: z.string().min(1).describe("метка FL<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("freeline_delete", (m) => (deleteLine(m, "freelines", a["line_id"] as string), true));
        return ok({ deleted: a["line_id"], hint: SCENARIO_HINT });
      },
    ),

    thick_line_add: tool(
      "Нарисовать толстую линию («Нарисовать элемент» — **PRO в UI**): ломаная из 2..200 точек (мм) " +
        "с толщиной width_mm (по умолчанию редактора 200 мм), лист, цвет, стиль контура.",
      {
        points: z.array(mmPoint).min(2).max(200).describe("вершины ломаной в мм, 2..200 точек по порядку"),
        width_mm: z.number().finite().int().min(THICK_LINE_WIDTH_MM_MIN).max(THICK_LINE_WIDTH_MM_MAX).optional()
          .describe(`толщина линии, мм (${THICK_LINE_WIDTH_MM_MIN}..${THICK_LINE_WIDTH_MM_MAX}; по умолчанию 200 — defs.thick_line.width)`),
        plan: z.string().max(70).optional().describe("лист: plan (по умолчанию), furniture или custom_<id>"),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        width_stroke: z.number().finite().min(0.5).max(10).optional().describe("толщина контура 0.5..10 (по умолчанию 1)"),
        type_stroke: z.enum(["solid", "dash", "dot"]).optional(),
        fill: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("thick_line_add");
        const rec = ws.apply("thick_line_add", (m) => addThickLine(m, {
          points: (a["points"] as MmPoint[]).map((p) => ({ x: mmToCm(p.x), y: mmToCm(p.y) })),
          plan: drawPlanInternal(validateDrawPlan(m, (a["plan"] as string | undefined) ?? "plan")),
          color: a["color"] as string | undefined,
          widthStroke: a["width_stroke"] as number | undefined,
          typeStroke: a["type_stroke"] as string | undefined,
          widthMm: a["width_mm"] as number | undefined,
          fill: a["fill"] as string | undefined,
        }));
        return ok({ id: rec.id, plan: drawPlanPublic(rec.plan), points_mm: (a["points"] as MmPoint[]), length_mm: Math.round((rec.length ?? 0) * 1000), hint: SCENARIO_HINT });
      },
    ),

    thick_line_update: tool(
      "Изменить толстую линию (line_id из model_get thick_lines): толщину (width_mm), цвет " +
        "(null — убрать персональный), стиль контура, заливку, лист.",
      {
        line_id: z.string().min(1).describe("метка TL<n> из model_get или id сайта"),
        width_mm: z.number().finite().int().min(THICK_LINE_WIDTH_MM_MIN).max(THICK_LINE_WIDTH_MM_MAX).optional()
          .describe(`толщина линии, мм (${THICK_LINE_WIDTH_MM_MIN}..${THICK_LINE_WIDTH_MM_MAX})`),
        plan: z.string().max(70).optional(),
        color: z.union([z.string().regex(/^#[0-9a-fA-F]{6}$/), z.null()]).optional(),
        width_stroke: z.number().finite().min(0.5).max(10).optional(),
        type_stroke: z.enum(["solid", "dash", "dot"]).optional(),
        fill: z.union([z.string().regex(/^#[0-9a-fA-F]{6}$/), z.null()]).optional(),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("thick_line_update");
        const rec = ws.apply("thick_line_update", (m) => updateLine(m, "thick_lines", a["line_id"] as string, {
          plan: a["plan"] !== undefined ? drawPlanInternal(validateDrawPlan(m, a["plan"] as string)) : undefined,
          color: a["color"] as string | null | undefined,
          widthStroke: a["width_stroke"] as number | undefined,
          typeStroke: a["type_stroke"] as string | undefined,
          fill: a["fill"] as string | null | undefined,
          widthMm: a["width_mm"] as number | undefined,
        }));
        return ok({ id: rec.id, plan: drawPlanPublic(rec.plan), hint: SCENARIO_HINT });
      },
    ),

    thick_line_delete: tool(
      "Удалить толстую линию (line_id из model_get thick_lines).",
      { line_id: z.string().min(1).describe("метка TL<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("thick_line_delete", (m) => (deleteLine(m, "thick_lines", a["line_id"] as string), true));
        return ok({ deleted: a["line_id"], hint: SCENARIO_HINT });
      },
    ),

    figure_add: tool(
      "Нарисовать фигуру («Нарисовать элемент» → фигуры — **PRO в UI**): тип (rect, rect_2, " +
        "rect_round, rect_round_2, round, round_2, hexagon, octagon, triangle, triangle_2, " +
        "semicircle, anticircle, quartercircle, roof), центр, размеры (по умолчанию 500×500 мм), " +
        "угол, цвет, заливка, лист.",
      {
        type: z.string().min(1).max(30).describe(`тип фигуры: ${FREE_FIGURE_TYPES.join(", ")}`),
        center: mmPoint.describe("центр фигуры, мм"),
        width_mm: mmInt.optional().describe("ширина, мм (по умолчанию 500)"),
        height_mm: mmInt.optional().describe("высота, мм (по умолчанию 500)"),
        angle_deg: z.number().finite().min(-360).max(360).optional().describe("угол в градусах (по умолчанию 0)"),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        fill: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("заливка (палитра UI)"),
        plan: z.string().max(70).optional().describe("лист: plan (по умолчанию), furniture или custom_<id>"),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("figure_add");
        const rec = ws.apply("figure_add", (m) => addFigure(m, {
          type: a["type"] as string,
          center: { x: mmToCm((a["center"] as MmPoint).x), y: mmToCm((a["center"] as MmPoint).y) },
          widthMm: a["width_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          angleDeg: a["angle_deg"] as number | undefined,
          color: a["color"] as string | undefined,
          fill: a["fill"] as string | undefined,
          plan: drawPlanInternal(validateDrawPlan(m, (a["plan"] as string | undefined) ?? "plan")),
        }));
        return ok({
          id: rec.id,
          type: rec.type,
          plan: drawPlanPublic(String(rec.plan)),
          center_mm: a["center"],
          width_mm: Math.round((Number(rec.width) * 10) * 100) / 100,
          height_mm: Math.round((Number(rec.height) * 10) * 100) / 100,
          angle_deg: rec.angle ?? 0,
          hint: SCENARIO_HINT,
        });
      },
    ),

    figure_update: tool(
      "Изменить фигуру (figure_id из model_get free_figures): центр, размеры, угол, цвет, " +
        "заливку (null — снять), лист.",
      {
        figure_id: z.string().min(1).describe("метка DE<n> из model_get или id сайта"),
        center: mmPoint.optional(),
        width_mm: mmInt.optional(),
        height_mm: mmInt.optional(),
        angle_deg: z.number().finite().min(-360).max(360).optional(),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        fill: z.union([z.string().regex(/^#[0-9a-fA-F]{6}$/), z.null()]).optional(),
        plan: z.string().max(70).optional(),
      },
      async (a) => {
        const ws = wsOf();
        await proGate("figure_update");
        const rec = ws.apply("figure_update", (m) => updateFigure(m, a["figure_id"] as string, {
          center: a["center"] !== undefined ? { x: mmToCm((a["center"] as MmPoint).x), y: mmToCm((a["center"] as MmPoint).y) } : undefined,
          widthMm: a["width_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          angleDeg: a["angle_deg"] as number | undefined,
          color: a["color"] as string | undefined,
          fill: a["fill"] as string | null | undefined,
          plan: a["plan"] !== undefined ? drawPlanInternal(validateDrawPlan(m, a["plan"] as string)) : undefined,
        }));
        return ok({ id: rec.id, hint: SCENARIO_HINT });
      },
    ),

    figure_delete: tool(
      "Удалить фигуру (figure_id из model_get free_figures).",
      { figure_id: z.string().min(1).describe("метка DE<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        ws.apply("figure_delete", (m) => (deleteFigure(m, a["figure_id"] as string), true));
        return ok({ deleted: a["figure_id"], hint: SCENARIO_HINT });
      },
    ),

    image_upload: tool(
      "Загрузить изображение на хранилище сайта (тот же POST /setup/api/load_picture/, что у " +
        "кнопки «Изображение»). data_base64 — содержимое файла в base64 (MCP не читает локальные " +
        "файлы по пути); принимаются только растровые jpeg/png — MIME определяется по сигнатуре " +
        "файла, лимит 5 242 880 байт (как в редакторе). Возвращает url для image_add и размеры " +
        "исходника в пикселях.",
      {
        data_base64: z.string().min(8).max(Math.ceil(PICTURE_MAX_BYTES / 3) * 4)
          .describe("содержимое изображения (jpeg/png) в base64"),
      },
      async (a) => {
        const ws = wsOf();
        // офлайн-гейт в точке входа в сеть (не только session/редактор): загрузка
        // файла — сетевой путь, в офлайне запрещён так же, как loadModel
        if (ws.offline) {
          throw new McpError("AUTH_REQUIRED", "офлайн-режим: сетевые операции недоступны", { hint: "уберите REMPLANNER_OFFLINE_FIXTURE для работы с сайтом" });
        }
        const raw = Buffer.from(a["data_base64"] as string, "base64");
        if (raw.length === 0) throw new McpError("INVALID_ARGUMENT", "data_base64 — непустой base64 файла");
        if (raw.length > PICTURE_MAX_BYTES) {
          throw new McpError("INVALID_ARGUMENT", `изображение больше лимита редактора (${raw.length} > ${PICTURE_MAX_BYTES} байт)`, {
            details: { kind: "picture_too_large", bytes: raw.length, limit: PICTURE_MAX_BYTES },
          });
        }
        const size = parseImageSize(new Uint8Array(raw));
        if (!size) {
          throw new McpError("INVALID_ARGUMENT", "не распознан растровый формат jpeg/png (MIME по сигнатуре файла; svg и прочие форматы не принимаются)");
        }
        const type = size.mime === "image/png" ? "png" : "jpeg";
        const form = new FormData();
        form.append("file", new Blob([new Uint8Array(raw)], { type: size.mime }), `image.${type}`);
        form.append("type", type);
        const up = await uploadPicture(ws.deps.session, form);
        return ok({
          url: up.url,
          mime: size.mime,
          width_original_px: size.width,
          height_original_px: size.height,
          bytes: raw.length,
          hint: SCENARIO_HINT,
        });
      },
    ),

    image_add: tool(
      "Поставить изображение на план (кнопка «Изображение» нижней панели): url — от image_upload " +
        "(или имя файла с хранилища сайта), center — центр, размеры: width_mm/height_mm явно или " +
        "автоматически из размеров исходника (редактор вписывает в 200×200 см с сохранением " +
        "пропорций). text — подпись под изображением.",
      {
        url: z.string().min(1).max(200).describe("url из image_upload или имя файла с хранилища сайта"),
        center: mmPoint.describe("центр изображения, мм"),
        width_mm: mmInt.optional().describe("ширина на плане, мм (иначе — из размеров исходника)"),
        height_mm: mmInt.optional().describe("высота на плане, мм (иначе — из размеров исходника)"),
        width_original_px: z.number().finite().int().min(1).max(100000).optional().describe("ширина исходника в пикселях (если не заданы width_mm/height_mm)"),
        height_original_px: z.number().finite().int().min(1).max(100000).optional().describe("высота исходника в пикселях"),
        text: z.string().max(200).optional().describe("подпись под изображением"),
        plan: z.string().max(70).optional().describe("лист: plan (по умолчанию), furniture или custom_<id>"),
      },
      async (a) => {
        const ws = wsOf();
        const pic = ws.apply("image_add", (m) => addPicture(m, {
          url: a["url"] as string,
          center: { x: mmToCm((a["center"] as MmPoint).x), y: mmToCm((a["center"] as MmPoint).y) },
          widthMm: a["width_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          widthOriginalPx: a["width_original_px"] as number | undefined,
          heightOriginalPx: a["height_original_px"] as number | undefined,
          text: a["text"] as string | undefined,
          plan: drawPlanInternal(validateDrawPlan(m, (a["plan"] as string | undefined) ?? "plan")),
        }));
        // major 376 №2: warning канонизации подписи (как у комментариев)
        const warnings = pictureTextWarnings(a["text"] as string | undefined, pic.text ?? "");
        return ok({ ...pictureView(pic, drawPlanPublic), ...(warnings.length > 0 ? { warnings } : {}) });
      },
    ),

    image_update: tool(
      "Изменить изображение (image_id из model_get pictures): центр, размеры, подпись " +
        "(null — снять), лист.",
      {
        image_id: z.string().min(1).describe("метка PIC<n> из model_get или id сайта"),
        center: mmPoint.optional(),
        width_mm: mmInt.optional(),
        height_mm: mmInt.optional(),
        text: z.union([z.string().max(200), z.null()]).optional(),
        plan: z.string().max(70).optional(),
      },
      async (a) => {
        const ws = wsOf();
        const pic = ws.apply("image_update", (m) => {
          const id = resolvePicture(m, a["image_id"] as string).id;
          return updatePicture(m, id, {
            center: a["center"] !== undefined ? { x: mmToCm((a["center"] as MmPoint).x), y: mmToCm((a["center"] as MmPoint).y) } : undefined,
            widthMm: a["width_mm"] as number | undefined,
            heightMm: a["height_mm"] as number | undefined,
            text: a["text"] as string | null | undefined,
            plan: a["plan"] !== undefined ? drawPlanInternal(validateDrawPlan(m, a["plan"] as string)) : undefined,
          });
        });
        const warnings = pictureTextWarnings(
          a["text"] === undefined ? undefined : a["text"] === null ? "" : (a["text"] as string),
          pic.text ?? "",
        );
        return ok({ ...pictureView(pic, drawPlanPublic), ...(warnings.length > 0 ? { warnings } : {}) });
      },
    ),

    image_delete: tool(
      "Удалить изображение с плана (image_id из model_get pictures). Файл на хранилище сайта " +
        "не удаляется (редактор его тоже не удаляет). deleted — id удалённого изображения.",
      { image_id: z.string().min(1).describe("метка PIC<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        // minor 376 №5: id удаляемого резолвится ДО удаления — после удаления
        // метка PIC<n> указывает на следующее изображение
        const id = ws.apply("image_delete", (m) => deletePicture(m, a["image_id"] as string));
        return ok({ deleted: id, hint: SCENARIO_HINT });
      },
    ),

    // ===== Развёртки (лист «Развёртки», режим «Стены», этап 389) =====
    // Молдинги/ниши/настройки prs_* НЕ помечены is_pro в разметке анонимного
    // проекта (эталон 328-pro-anon.json: wall_molding/wall_niche/wall_profile/
    // anchor_decor отсутствуют в PRO_EDITOR_KEYS) — тарифного гейта нет.

    room_prs_layout: tool(
      "Создать раскладку развёрток комнаты (лист «Развёртки», режим «Стены») — то, что редактор " +
        "делает при первом открытии развёрток комнаты: линии развёрток по рёбрам комнаты получают " +
        "постоянные идентификаторы (их назначает сам редактор, MCP вызывает его код). Нужна перед " +
        "prs_set со скрытием/«первой». Если раскладка уже есть — ничего не меняет (created:false). " +
        "Ответ: lines — развёртки комнаты (edge_index, стена W<n>, сторона, длина_мм). Террасы и " +
        "комнаты, ещё не перестроенные редактором, — INVALID_ARGUMENT. Не PRO. Изменение рабочей " +
        "копии: на сайт — project_save.",
      {
        room: z.string().min(1).max(MAX_KEY_CHARS).describe("комната (метка R<n> из model_get или id сайта)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = await ws.prsLayout(a["room"] as string);
        return ok({ ...res, hint: SCENARIO_HINT });
      },
    ),

    prs_set: tool(
      "Настройки развёрток комнаты (лист «Развёртки», режим «Стены»): нумерация («Назначить " +
        "первой») и скрытие. hidden — скрыть все развёртки комнаты / показать; first_wall — " +
        "«назначить первой» развёртку ребра стены (null — авто, как в редакторе); hide_walls/ " +
        "show_walls — скрыть/показать развёртку ребра стены. Для записей, которым нужны oid " +
        "развёрток (hidden:true, first_wall со стеной, hide_walls), требуется раскладка развёрток " +
        "комнаты (edges_prs): если её нет (комната ещё не открывалась на листе «Развёртки»), " +
        "инструмент откажет — сначала вызовите room_prs_layout для комнаты. Очистка настроек (hidden:false, show_walls, " +
        "first_wall:null) работает и без раскладки: show_walls на комнате без раскладки снимает и " +
        "унаследованные синтетические ключи derived_* (всю их группу — сопоставить их стенам по другой " +
        "нумерации рёбер однозначно нельзя). " +
        "Состояние — model_get rooms[].prs. После изменения вызывайте model_validate и project_save.",
      {
        room: z.string().min(1).describe("комната (метка R<n> из model_get или id сайта)"),
        hidden: z.boolean().optional().describe("скрыть все развёртки комнаты (true) / показать (false)"),
        first_wall: z.union([z.string().min(1), z.null()]).optional().describe("стена ребра «первой» развёртки (метка W<n> или id сайта из model_get); null — авто"),
        hide_walls: z.array(z.string().min(1)).max(50).optional().describe("стены рёбер, чьи развёртки скрыть (метка W<n> или id сайта)"),
        show_walls: z.array(z.string().min(1)).max(50).optional().describe("стены рёбер, чьи развёртки показать (метка W<n> или id сайта)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("prs_set", (m) => setPrsSettings(m, a["room"] as string, {
          hidden: a["hidden"] as boolean | undefined,
          firstWall: (a["first_wall"] ?? undefined) as string | null | undefined,
          hideWalls: a["hide_walls"] as string[] | undefined,
          showWalls: a["show_walls"] as string[] | undefined,
        }));
        return ok({ ...res, hint: SCENARIO_HINT });
      },
    ),

    wall_molding_add: tool(
      "Добавить настенный молдинг на развёртку (лист «Развёртки»): стена ребра развёртки, " +
        "позиция центра от начала развёртки (along_mm) и от низа (bottom_mm), размеры. При " +
        "высоте ≤ 100 мм редактор делает тонкий горизонтальный молдинг (wall_molding_slim, " +
        "полоса во всю ширину толщиной width_line_mm — именно width_line задаёт высоту), " +
        "при ширине ≤ 100 мм — вертикальный (wall_molding_slim_h, полоса во всю высоту " +
        "толщиной width_line). Не PRO (разметка бесплатного тарифа). После добавления " +
        "вызывайте model_validate и project_save.",
      {
        room: z.string().min(1).describe("комната (метка R<n> или id сайта)"),
        wall: z.string().min(1).describe("стена ребра развёртки (метка W<n> или id сайта из model_get)"),
        along_mm: mmInt.describe("центр молдинга от начала развёртки (от начала линии ребра), мм"),
        bottom_mm: mmInt.describe("центр молдинга от низа развёртки (от пола), мм"),
        width_mm: mmInt.describe("ширина молдинга, мм"),
        height_mm: mmInt.describe("высота молдинга, мм"),
        width_line_mm: mmInt.optional().describe("толщина линии тонкого молдинга, мм (по умолчанию 40)"),
      },
      async (a) => {
        const ws = wsOf();
        const rec = ws.apply("wall_molding_add", (m) => addPrsFigure(m, "wall_molding", {
          room: a["room"] as string,
          wall: a["wall"] as string,
          alongMm: a["along_mm"] as number,
          bottomMm: a["bottom_mm"] as number,
          widthMm: a["width_mm"] as number,
          heightMm: a["height_mm"] as number,
          widthLineMm: a["width_line_mm"] as number | undefined,
        }));
        // major 5 ревью 390: ответ — в мм и формате model_get, формат редактора не протекает
        return ok({ ...prsFigurePublic(ws.model, "wall_molding", rec, prsFigureLabel(ws.model, "wall_molding", rec.id)), hint: SCENARIO_HINT });
      },
    ),

    wall_molding_update: tool(
      "Изменить молдинг развёртки (molding_id из model_get wall_moldings): позиция и размеры " +
        "пересчитываются как новая постановка (валидация — как у wall_molding_add).",
      {
        molding_id: z.string().min(1).describe("метка WM<n> из model_get или id сайта"),
        along_mm: mmInt.optional(),
        bottom_mm: mmInt.optional(),
        width_mm: mmInt.optional(),
        height_mm: mmInt.optional(),
        width_line_mm: mmInt.optional(),
      },
      async (a) => {
        const ws = wsOf();
        const rec = ws.apply("wall_molding_update", (m) => updatePrsFigure(m, "wall_molding", a["molding_id"] as string, {
          alongMm: a["along_mm"] as number | undefined,
          bottomMm: a["bottom_mm"] as number | undefined,
          widthMm: a["width_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          widthLineMm: a["width_line_mm"] as number | undefined,
        }));
        return ok({ ...prsFigurePublic(ws.model, "wall_molding", rec, prsFigureLabel(ws.model, "wall_molding", rec.id)), hint: SCENARIO_HINT });
      },
    ),

    wall_molding_delete: tool(
      "Удалить молдинг развёртки (molding_id из model_get wall_moldings).",
      { molding_id: z.string().min(1).describe("метка WM<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        const id = ws.apply("wall_molding_delete", (m) => deletePrsFigure(m, "wall_molding", a["molding_id"] as string));
        return ok({ deleted: id, hint: SCENARIO_HINT });
      },
    ),

    wall_niche_add: tool(
      "Добавить нишу на развёртку (лист «Развёртки»): стена ребра развёртки, позиция и размеры. " +
        "Ниша не может пересекать другую нишу той же развёртки и не ставится на стеклянные/реечные " +
        "стены и балконы (как в редакторе). depth_mm — от 50 до min(800, толщина стены) мм " +
        "(по умолчанию min(200, толщина стены)), как в редакторе (correctValue(t,5,min(80," +
        "getWallDepth())) с предупреждением wall_depth_niche). Не PRO (разметка бесплатного тарифа). " +
        "После добавления вызывайте model_validate и project_save.",
      {
        room: z.string().min(1).describe("комната (метка R<n> или id сайта)"),
        wall: z.string().min(1).describe("стена ребра развёртки (метка W<n> или id сайта из model_get)"),
        along_mm: mmInt.describe("центр ниши от начала развёртки, мм"),
        bottom_mm: mmInt.describe("центр ниши от низа развёртки (от пола), мм"),
        width_mm: mmInt.describe("ширина ниши, мм (минимум 100)"),
        height_mm: mmInt.describe("высота ниши, мм (минимум 100)"),
        depth_mm: mmInt.optional().describe("глубина ниши, мм: от 50 до min(800, толщина стены); по умолчанию min(200, толщина стены)"),
      },
      async (a) => {
        const ws = wsOf();
        const rec = ws.apply("wall_niche_add", (m) => addPrsFigure(m, "wall_niche", {
          room: a["room"] as string,
          wall: a["wall"] as string,
          alongMm: a["along_mm"] as number,
          bottomMm: a["bottom_mm"] as number,
          widthMm: a["width_mm"] as number,
          heightMm: a["height_mm"] as number,
          depthMm: a["depth_mm"] as number | undefined,
        }));
        return ok({ ...prsFigurePublic(ws.model, "wall_niche", rec, prsFigureLabel(ws.model, "wall_niche", rec.id)), hint: SCENARIO_HINT });
      },
    ),

    wall_niche_update: tool(
      "Изменить нишу развёртки (niche_id из model_get wall_niches): позиция, размеры, глубина.",
      {
        niche_id: z.string().min(1).describe("метка WN<n> из model_get или id сайта"),
        along_mm: mmInt.optional(),
        bottom_mm: mmInt.optional(),
        width_mm: mmInt.optional(),
        height_mm: mmInt.optional(),
        depth_mm: mmInt.optional().describe("глубина ниши, мм: от 50 до min(800, толщина стены)"),
      },
      async (a) => {
        const ws = wsOf();
        const rec = ws.apply("wall_niche_update", (m) => updatePrsFigure(m, "wall_niche", a["niche_id"] as string, {
          alongMm: a["along_mm"] as number | undefined,
          bottomMm: a["bottom_mm"] as number | undefined,
          widthMm: a["width_mm"] as number | undefined,
          heightMm: a["height_mm"] as number | undefined,
          depthMm: a["depth_mm"] as number | undefined,
        }));
        return ok({ ...prsFigurePublic(ws.model, "wall_niche", rec, prsFigureLabel(ws.model, "wall_niche", rec.id)), hint: SCENARIO_HINT });
      },
    ),

    wall_niche_delete: tool(
      "Удалить нишу развёртки (niche_id из model_get wall_niches).",
      { niche_id: z.string().min(1).describe("метка WN<n> из model_get или id сайта") },
      async (a) => {
        const ws = wsOf();
        const id = ws.apply("wall_niche_delete", (m) => deletePrsFigure(m, "wall_niche", a["niche_id"] as string));
        return ok({ deleted: id, hint: SCENARIO_HINT });
      },
    ),

    finish_wall_anchor_set: tool(
      "Точка начала укладки отделки стены (лист «Развёртки», режим 2, инструмент " +
        "«Точка начала укладки»): ребро стены с отделкой (finish_wall_set), позиция точки — " +
        "along_mm от начала развёртки ребра и height_mm от пола. Точка ставится в ОДНУ часть " +
        "стороны: по умолчанию часть, содержащую точку (height_from_floor..+height из " +
        "finish_get); при неоднозначности укажите layer. Угол раскладки сбрасывается в 0 " +
        "(у реек wall_woodbatten — 90), custom_angle стирается — только у этой части, как в " +
        "редакторе (anchor_decor). НЕ PRO (в отличие от точки укладки пола anchor_floor). " +
        "После изменения вызывайте model_validate и project_save.",
      {
        room: z.string().min(1).describe("комната (метка R<n> или id сайта)"),
        wall: z.string().min(1).describe("стена ребра с отделкой (метка W<n> или id сайта из model_get)"),
        along_mm: mmInt.describe("точка от начала развёртки ребра, мм"),
        height_mm: mmInt.describe("точка от низа развёртки (от пола), мм"),
        layer: z.number().finite().int().min(1).optional().describe("слой части отделки (layer из finish_get); по умолчанию — часть, содержащая точку"),
      },
      async (a) => {
        const ws = wsOf();
        const res = ws.apply("finish_wall_anchor_set", (m) => setWallDecorAnchor(m, {
          room: a["room"] as string,
          wall: a["wall"] as string,
          alongMm: a["along_mm"] as number,
          heightMm: a["height_mm"] as number,
          layer: a["layer"] as number | undefined,
        }));
        // major 5 ревью 390: ответ — в мм (формат редактора: см, p/pc-структуры — не протекает)
        return ok({
          edge: res.edge,
          along_mm: a["along_mm"],
          height_mm: a["height_mm"],
          part: res.part ?? null,
          layer: res.layer,
          angle: res.angle,
          hint: SCENARIO_HINT,
        });
      },
    ),

    comment_add: tool(
      "Добавить текстовый комментарий с указателем на план (кнопка «Текстовый комментарий» в " +
        "нижней панели — **PRO в UI**: на бесплатном тарифе поведение не проверено). Текст 1..600 " +
        "символов (символы «\"» и «\`» канонизируются под формат редактора: \" → '', \` → ', " +
        "в ответе — итоговый текст и warning), шрифт 8..30 (по умолчанию 10), рамка и указатель — " +
        "по умолчанию включены, " +
        "цвет из палитры UI (по умолчанию #000000), url — ссылка http(s)://. attach_item — привязать " +
        "к предмету (label item, следует за ним; у предмета один такой комментарий). point — точка-указатель, " +
        "pc — центр пузыря (по умолчанию в точке указателя). После добавления вызывайте " +
        "model_validate и project_save.",
      {
        point: mmPoint.describe("точка-указатель, мм"),
        text: z.string().min(1).max(600).describe("текст комментария, до 600 символов"),
        pc: mmPoint.optional().describe("центр пузыря, мм (по умолчанию — точка указателя)"),
        attach_item: z.string().min(1).optional().describe("привязать к предмету (метка I<n> из model_get или id сайта)"),
        font_size: z.number().finite().int().min(8).max(30).optional().describe("размер шрифта 8..30 (по умолчанию 10)"),
        framed: z.boolean().optional().describe("рамка и указатель (по умолчанию true)"),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("цвет (палитра UI, по умолчанию #000000)"),
        url: z.string().max(2000).optional().describe("прикреплённая ссылка http(s)://"),
        show_everywhere: z.boolean().optional().describe("показать на всех листах"),
        sheet: dimSheet,
      },
      async (a) => {
        const ws = wsOf();
        // PRO-гейт (ревью 329 №2, реестр pro.ts): комментарии закрыты за PRO в UI
        await proGate("comment_add");
        const comment = ws.apply("comment_add", (m) => addComment(m, {
          point: a["point"] as MmPoint,
          text: a["text"] as string,
          pc: a["pc"] as MmPoint | undefined,
          attachItem: a["attach_item"] ? resolveItem(m, a["attach_item"] as string).id : undefined,
          fontSize: a["font_size"] as number | undefined,
          framed: a["framed"] as boolean | undefined,
          color: a["color"] as string | undefined,
          url: a["url"] as string | undefined,
          showEverywhere: a["show_everywhere"] as boolean | undefined,
          sheet: sheetInternal(a["sheet"] as string | undefined),
        }));
        const warnings = commentTextWarnings(a["text"] as string, comment.text);
        return ok({
          id: comment.id,
          text: unescapeCommentText(comment.text),
          label: comment.label,
          ...(warnings.length ? { warnings } : {}),
          hint: SCENARIO_HINT,
        });
      },
    ),

    comment_update: tool(
      "Изменить комментарий (id из comments_list): текст (символы «\"» и «\`» канонизируются под " +
        "формат редактора, в ответе — итоговый текст и warning), точку-указатель (point), пузырь (pc), " +
        "шрифт, рамку, цвет, ссылку (url или null — снять), «показать на всех листах».",
      {
        comment_id: z.string().min(1).describe("id комментария из comments_list"),
        text: z.string().min(1).max(600).optional(),
        point: mmPoint.optional().describe("новая точка-указатель, мм"),
        pc: mmPoint.optional().describe("новый центр пузыря, мм"),
        font_size: z.number().finite().int().min(8).max(30).optional(),
        framed: z.boolean().optional(),
        color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
        url: z.union([z.string().max(2000), z.null()]).optional().describe("ссылка http(s):// или null (снять)"),
        show_everywhere: z.boolean().optional(),
      },
      async (a) => {
        const ws = wsOf();
        // PRO-гейт (ревью 329 №2, реестр pro.ts): комментарии закрыты за PRO в UI
        await proGate("comment_update");
        const comment = ws.apply("comment_update", (m) => updateComment(m, {
          commentId: resolveComment(m, a["comment_id"] as string).id,
          text: a["text"] as string | undefined,
          point: a["point"] as MmPoint | undefined,
          pc: a["pc"] as MmPoint | undefined,
          fontSize: a["font_size"] as number | undefined,
          framed: a["framed"] as boolean | undefined,
          color: a["color"] as string | undefined,
          url: a["url"] as string | null | undefined,
          showEverywhere: a["show_everywhere"] as boolean | undefined,
        }));
        const warnings = commentTextWarnings(a["text"] as string | undefined, comment.text);
        return ok({
          id: comment.id,
          ...(a["text"] !== undefined ? { text: unescapeCommentText(comment.text) } : {}),
          ...(warnings.length ? { warnings } : {}),
          hint: SCENARIO_HINT,
        });
      },
    ),

    comment_delete: tool(
      "Удалить комментарий (id из comments_list). Комментарий предмета (label item) снимает " +
        "обратную ссылку предмета автоматически.",
      { comment_id: z.string().min(1).describe("id комментария из comments_list") },
      async (a) => {
        const ws = wsOf();
        ws.apply("comment_delete", (m) => {
          deleteComment(m, resolveComment(m, a["comment_id"] as string).id);
          return true;
        });
        return ok({ deleted: a["comment_id"], hint: SCENARIO_HINT });
      },
    ),

    comments_list: tool(
      "Текстовые комментарии плана: текст, точка-указатель (points_mm), пузырь (pc_mm), шрифт, " +
        "рамка, цвет, ссылка, привязка к предмету (attach_item), лист.",
      {},
      async () => {
        const ws = wsOf();
        return ok(commentsList(ws.model).map((c) => ({
          id: c.id,
          text: c.text,
          points_mm: (c.points ?? []).map((p) => [cmToMm(p.x), cmToMm(p.y)]),
          pc_mm: c.pc ? [cmToMm(c.pc.x), cmToMm(c.pc.y)] : null,
          font_size: c.font_size,
          framed: !!c.framed,
          color: c.color ?? "#000000",
          url: c.url ?? null,
          attach_item: c.id_item ?? null,
          label: c.label,
          sheet: sheetPublic(c.plan),
          show_everywhere: !!c.show_everywhere,
        })));
      },
    ),

    // ---------- Чтение и проверка (§7.6) ----------
    model_get: tool(
      "Текущая модель плана в компактном виде: стены W1… (осевые концы, длины по осям и внутренним граням, толщины, проёмы с отступами), " +
        "комнаты R1… (площади м², периметры), предметы I1…, колонны P1… (пункт меню «Несущая колонна»), ригели B1… (пункт меню «Потолочный ригель»), " +
        "газовые линии G1… (пункт меню «Коммуникации» → «Газовый трубопровод»), трубы TP1… (лист «Водоснабжение»), " +
        "границы террас TB1… и участка XB1… (пункт меню «Терраса и участок»), проёмы в полу FH1… (пункт меню «Проем в полу»), " +
        "световые линии LS1… (светодиодные ленты), SL1… (трековые шины), LL1… (линейное освещение — лист «Освещение»). " +
        "Обычно < 5 КБ. id сайта — в поле site_id; метки W/R/I/P/B/G/TP/TB/XB/FH/LS/SL/LL можно использовать в других инструментах.",
      { detail: z.enum(["compact", "full"]).optional() },
      async (a) => {
        const ws = wsOf();
        if ((a["detail"] as string | undefined) === "full") {
          // RAW EDITOR PAYLOAD (src/dto/model-payload.ts): сырая модель сайта в см,
          // формат принадлежит сайту — escape hatch, не публичный компактный контракт
          return ok(rawEditorPayload(ws.model));
        }
        return ok(compactModel(ws.model, ws.rooms()));
      },
    ),

    model_validate: tool(
      "Проверить инварианты модели: короткие стены, стены поверх стен, незамкнутые контуры, проёмы вне стены/на краю/с пересечением, " +
        "предметы: выход прямоугольника (с учётом поворота) за внутренние грани комнат (ITEM_OUTSIDE_ROOM с вылетом в мм) " +
        "и пересечение со стеной (ITEM_INTERSECTS_WALL). Пустой список = всё хорошо. Вызывайте перед project_save и render_plan.",
      {},
      async () => {
        const ws = wsOf();
        const problems = validateModel(ws.model, ws.rooms());
        return ok({ ok: problems.length === 0, problems });
      },
    ),

    render_plan: tool(
      "Отрендерить план в PNG (скриншот листа редактора с размерами, если dimensions не выключен). " +
        "Перед скриншотом в редактор синхронизируется вся каноническая модель (стены, проёмы, предметы); " +
        "если редактор показывает не текущую модель — ошибка RENDER_OUT_OF_SYNC без картинки. " +
        "Мебель отрисовывается на листе furniture (на листе init её слой выключен самим сайтом). " +
        "Ответ содержит КАРТИНКУ (image content), путь к файлу в ~/.remplanner-mcp/renders/ и ревизию " +
        "(model_hash, счётчики стен/проёмов/предметов в модели и у редактора). " +
        "Листы: init (по умолчанию — общий чертёж), rooms, furniture, santeh. Используйте после правок для визуальной проверки.",
      {
        // B6 (аудит 65): имя листа — узкий паттерн (буквы/цифры/_/-): значение
        // с запятой/пробелом/#/]/кавычкой отсекается схемой и не доходит до
        // CSS-селектора адаптера.
        sheet: z.string().regex(SHEET_NAME_PATTERN).optional().describe("лист плана (по умолчанию init)"),
        width_px: z.number().finite().int().min(1).max(MAX_RENDER_WIDTH_PX).optional().describe("ширина PNG (по умолчанию 1600)"),
        dimensions: z.boolean().optional().describe("размеры на плане (по умолчанию true)"),
      },
      async (a) => {
        const ws = wsOf();
        const res = await ws.renderPlan({
          sheet: (a["sheet"] as string | undefined) ?? "init",
          widthPx: (a["width_px"] as number | undefined) ?? 1600,
          dimensions: a["dimensions"] as boolean | undefined,
        });
        return ok({ path: res.path, width_px: res.widthPx, sheet: res.sheet, bytes: res.bytes, revision: res.revision },
          [{ type: "image", data: res.base64, mimeType: "image/png" }]);
      },
    ),

    render_3d: tool(
      "Снять 3D-вид открытого проекта (PRO). Возвращает PNG блоком image, путь в ~/.remplanner-mcp/renders/, " +
        "ракурс, комнату, размеры, число байтов и уникальных цветов. В кадре только сохранённая на сервере версия. " +
        "При dirty=true есть несохранённые правки. Инструмент не сохраняет проект. " +
        "Пустой холст или таймаут WebGL дают RENDER_3D_EMPTY.",
      {
        preset: z.enum(["iso", "top", "room"]).optional().describe("iso — изометрия по умолчанию, top — сверху, room — из комнаты"),
        room: z.string().trim().min(1).max(MAX_NAME_CHARS).optional().describe("для preset=room — метка R<n> сохранённого плана или id сайта. По умолчанию самая большая комната"),
        width_px: z.number().int().min(320).max(MAX_RENDER_WIDTH_PX).optional().describe("ширина PNG в пикселях, по умолчанию 1600"),
      },
      async (a) => ctx.withOpenLock(async () => {
        const ws = wsOf();
        const preset = ((a["preset"] as string | undefined) ?? "iso") as Render3dPreset;
        const roomRef = a["room"] as string | undefined;
        if (roomRef !== undefined && preset !== "room") {
          throw new McpError("INVALID_ARGUMENT", "room задаётся только для preset=room");
        }
        // тарифный гейт ДО браузера: 3D — PRO-страница сайта
        await proGate("render_3d");
        if (ctx.mode === "offline") {
          throw new McpError("AUTH_REQUIRED", "3D-визуализация требует сайта и браузера — офлайн-режим её не поддерживает", {
            hint: "уберите REMPLANNER_OFFLINE_FIXTURE и откройте проект PRO-аккаунта",
          });
        }
        const project = ws.project;
        if (!project) throw new McpError("INVALID_ARGUMENT", "проект не открыт — сначала project_open");
        const hashBefore = modelHash(ws.model);
        const { objectId, planId, saveId, dirty } = project;
        const session = ctx.session();
        const res = await render3d(session, {
          saveId,
          objectId,
          planId,
          preset,
          roomRef,
          widthPx: (a["width_px"] as number | undefined) ?? 1600,
          rooms: ws.savedRooms(),
        });
        // visual мог загрузить прежнюю ревизию до параллельной записи на сервер.
        const fresh = await ctx.loadPlanModel(session, objectId, planId).catch((e: unknown) => {
          // После HTTP 200 таймаут чтения тела приходит напрямую из Response.text().
          if (e instanceof Error && e.name === "TimeoutError") {
            throw new McpError("TIMEOUT", "таймаут проверки ревизии снимка 3D");
          }
          throw e;
        });
        if (project !== ws.project || project.objectId !== objectId || project.planId !== planId || modelHash(ws.model) !== hashBefore) {
          throw new McpError("WORKSPACE_GENERATION_CHANGED", "рабочая модель изменилась во время снимка 3D — повторите", {
            details: { check: "model_hash", before: hashBefore, after: modelHash(ws.model) },
          });
        }
        if (project.saveId !== saveId || project.dirty !== dirty) {
          throw new McpError("WORKSPACE_GENERATION_CHANGED", "состояние сохранения изменилось во время снимка 3D — повторите");
        }
        const wrongId = (id: unknown, expected: string) => !!id && String(id) !== "0" && String(id) !== expected;
        if (!saveId || fresh.save_id !== saveId || fresh.object_id !== objectId || fresh.plan_id !== planId ||
          wrongId(fresh.model.id, objectId) || wrongId(fresh.model.plan_id, planId)) {
          throw new McpError("RENDER_OUT_OF_SYNC", "сервер не подтвердил план и ревизию снимка 3D", {
            hint: "проверьте несохранённые правки перед повторным project_open",
          });
        }
        const digest = createHash("sha256").update(res.png).digest("hex");
        const frame = JSON.stringify([project.objectId, project.planId, saveId, digest]);
        const view = JSON.stringify([preset, res.room]);
        if (frameViews.has(frame) && frameViews.get(frame) !== view) {
          throw new McpError("EDITOR_INCOMPATIBLE", "3D-страница вернула одинаковый PNG для разных ракурсов");
        }
        const path = publish3d(project.objectId, res);
        frameViews.set(frame, view);
        return ok({
          path,
          width_px: res.widthPx,
          height_px: res.heightPx,
          preset: res.preset,
          room: res.room,
          bytes: res.png.length,
          unique_colors: res.uniqueColors,
          dirty,
          ...(dirty
            ? { note: "В кадре только сохранённая версия. Несохранённые правки можно проверить через render_plan." }
            : {}),
        }, [{ type: "image", data: res.png.toString("base64"), mimeType: "image/png" }]);
      }).catch((e: unknown) => {
        if (e instanceof McpError && e.code !== "INTERNAL" && e.code !== "SITE_ERROR") {
          if (e.hint) throw e;
          throw new McpError(e.code, e.message, {
            hint: "проверьте параметры снимка и сохранённый план, затем повторите",
            details: e.details,
          });
        }
        throw new McpError(e instanceof McpError ? e.code : "INTERNAL", "не удалось получить снимок 3D", {
          hint: "проверьте доступность сайта, Chrome с WebGL2 и права на каталог renders",
        });
      }),
      { readOnlyHint: true, openWorldHint: true },
    ),
  };
}

