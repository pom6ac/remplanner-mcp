// Аудит планировки только для чтения (этап 451, P0). Входы и выходы.
//
// Модуль ничего не пишет: ни на сайт, ни в модель, ни в рабочую копию MCP.
// Он сопоставляет три независимых источника:
//   1) модель планировки (сырой .plan / объект модели редактора, единицы — СМ);
//   2) запись подтверждённых обмеров и ограничений (единицы — ММ, у каждой
//      записи есть источник, дата, элемент и состояние черновой/чистовой);
//   3) профиль сценария — явные пороги проверок (ММ). Порогов «по умолчанию»
//      нет: не задан порог → результат «unknown».
// Нормы здесь не дублируются: пороги берёт пользователь/агент из скила
// skills/remont-normy (references/kitchen.md, plumbing.md) и записывает
// в профиль явно, с указанием источника.

/** Результат проверки. Соответствие статусам скила remont-normy — SKILL_STATUS. */
export type AuditStatus = "pass" | "conflict" | "unknown" | "not_applicable";

/**
 * Соответствие статусам модели проверки скила remont-normy (SKILL.md, «Модель
 * статусов проверки»). «Отклонено пользователем» аудит не выставляет: это
 * решение пользователя, записываемое в журнал отдельно.
 */
export const SKILL_STATUS: Record<AuditStatus, string> = {
  pass: "прошло",
  conflict: "нарушение",
  unknown: "нет данных",
  not_applicable: "не применимо",
};

/**
 * Раздел отчёта:
 * - geometry — вычисление по геометрии модели (и подтверждённым записям);
 * - manual   — кандидаты на ручную сверку обмером / документом;
 * - engineer — пункты для инженера (агент решения не выносит).
 */
export type AuditSection = "geometry" | "manual" | "engineer";

/** Сторона предмета в его локальной системе: x — вдоль width, y — вдоль depth. */
export type Side = "x+" | "x-" | "y+" | "y-";

/** Состояние размера: черновой (по черновой отделке) или чистовой. */
export type MeasureState = "rough" | "finish";

/** Общие поля любой записи обмера/ограничения. */
export type SurveyBase = {
  /** Идентификатор записи (на него ссылаются результаты). */
  id: string;
  /** Источник: «обмер рулеткой», «паспорт изделия», «письмо инженера ВК» и т. п. */
  source: string;
  /** Дата получения, ISO (YYYY-MM-DD). */
  date: string;
  /** Элемент: site_id предмета/стены/трубы модели или id комнаты rooms2. */
  element: string;
  /** Точки измерения, мм (координаты плана, X вправо, Y вниз) — для протокола. */
  points?: Array<[number, number]>;
  /** Примечание. */
  note?: string;
};

/** Размер элемента по обмеру. */
export type SurveyDimension = SurveyBase & {
  kind: "dimension";
  quantity: "width" | "depth" | "height";
  value_mm: number;
  state: MeasureState;
};

/**
 * Створка техники (холодильник, ПММ, духовка): габарит из паспорта или замера.
 * hinged — распашная: полотно leaf_mm поворачивается на open_angle_deg вокруг
 * петли на конце лицевой грани (hinge: "min"/"max" — конец с меньшей/большей
 * локальной координатой вдоль грани; не задан — проверяются оба варианта).
 * drop — откидная вниз (ПММ, духовка): проекция открытой двери на план —
 * полоса шириной лицевой грани и глубиной leaf_mm.
 */
export type SurveyDoorSwing = SurveyBase & {
  kind: "door_swing";
  /** Лицевая грань предмета (где дверь). */
  front: Side;
  swing: "hinged" | "drop";
  leaf_mm: number;
  open_angle_deg?: number;
  hinge?: "min" | "max";
};

/** Отметка точки канализации: выпуск прибора (outlet) или врезка в стояк (inlet). */
export type SurveyElevation = SurveyBase & {
  kind: "elevation";
  role: "outlet" | "inlet";
  value_mm: number;
  /** Отсчёт отметки («плита перекрытия», «ЧП»): у выпуска и врезки должен совпадать. */
  datum: string;
  state: MeasureState;
};

/** Длина трассы самотёка от прибора (element) до врезки — по трассе, не по прямой. */
export type SurveyRouteLength = SurveyBase & {
  kind: "route_length";
  value_mm: number;
  state: MeasureState;
  /**
   * Явная связь трассы с конечной врезкой (этап 458, ревью №4): site_id стояка,
   * в который врезается отвод. Не задан — врезка берётся по однозначной связи
   * на плане (труба прибора → стояк); кандидатов несколько → «unknown»,
   * порядок записей обмера вывод не определяет.
   */
  riser?: string;
};

/** Параметры, выбранные инженером для отвода прибора (element). */
export type SurveyEngineerParam = SurveyBase & {
  kind: "engineer_param";
  /** Уклон, доля (0,02 = 2 %). Задаёт только инженер; аудит уклон не назначает. */
  slope: number;
  /** Реквизиты документа инженера. */
  document: string;
};

/** Отметка чистового пола помещения (element — id комнаты). */
export type SurveyFinishFloor = SurveyBase & {
  kind: "finish_floor_level";
  value_mm: number;
  datum: string;
  state: MeasureState;
};

/**
 * Доступ к ревизии/отсечкам стояка (element — site_id стояка) или
 * подтверждение, что стояков в помещении нет (element — id комнаты, access "none_present").
 */
export type SurveyRevisionAccess = SurveyBase & {
  kind: "revision_access";
  access: "open" | "hatch" | "closed" | "none_present";
};

/**
 * Боковое положение выдвинутого стула у стола (этап 458, ревью №1):
 * element — site_id стола. Полоса прохода за стулом на стороне side —
 * seat_width_mm с центром, смещённым на offset_mm от середины грани
 * вдоль неё. Не задана — полоса берётся по стульям модели у этой стороны;
 * нет и их — вся грань стола (как было до этапа 458).
 * chair (этап 461, ревью №2) — site_id стула модели, к которому относится
 * запись: явная привязка стула к столу, когда по геометрии она неоднозначна.
 */
export type SurveyChairPosition = SurveyBase & {
  kind: "chair_position";
  side: Side;
  offset_mm: number;
  seat_width_mm: number;
  /** Явная привязка к стулу модели (site_id), если запись описывает конкретный стул. */
  chair?: string;
};

export type SurveyEntry =
  | SurveyDimension
  | SurveyDoorSwing
  | SurveyElevation
  | SurveyRouteLength
  | SurveyEngineerParam
  | SurveyFinishFloor
  | SurveyRevisionAccess
  | SurveyChairPosition;

/** Роль предмета в проверках (переопределяет распознавание по имени каталога). */
export type ItemRole =
  | "table" | "chair" | "fridge" | "dishwasher" | "oven"
  | "toilet" | "sink" | "bath" | "shower" | "washer"
  | "riser" | "waterspot" | "ignore";

/** Запись подтверждённых обмеров и ограничений. */
export type SurveyRecord = {
  id: string;
  entries: SurveyEntry[];
  /** Роли предметов по site_id (если имя каталога не распознаётся). */
  roles?: Record<string, ItemRole>;
  /** Комнаты по id rooms2 (если название комнаты не распознаётся). */
  rooms?: { kitchen?: string[]; bathroom?: string[] };
  /** Допуск сверки «модель ↔ обмер», мм. Не задан → сверка размеров «unknown». */
  tolerance_mm?: number;
};

/** Профиль сценария: явные пороги (мм) и состав проверок. */
export type ScenarioProfile = {
  id: string;
  label: string;
  /** Откуда взяты пороги (ссылка на reference скила, решение пользователя). */
  basis?: string;
  kitchen?: {
    /** Требуемая ширина прохода, мм. */
    min_passage_mm?: number;
    /** На сколько стул выдвинут за край стола (сиденье + отодвигание), мм. */
    chair_pullout_mm?: number;
    /** Стороны стола со стульями (локальная система стола). */
    chair_sides?: Side[];
    /** Створки, открытые одновременно со стулом: site_id техники; не задано — каждая техника с дверью. */
    open_doors?: string[];
    /**
     * Сценарный допуск сравнения «модель ↔ чистовой обмер», мм (этап 458,
     * ревью №8): критерий решения вопроса о проходе именно этого сценария,
     * задан в профиле — два профиля могут применить разные допуски к одному
     * замеру. Погрешность самого измерения — survey.tolerance_mm (ручная
     * сверка). Не задан — противоречащий обмер не разрешить → «unknown».
     */
    dimension_tolerance_mm?: number;
  };
};

/** Вход аудита. */
export type AuditInput = {
  /** Сырая модель редактора (см), как в .plan / project_export_plan. */
  model: unknown;
  survey: SurveyRecord;
  scenarios: ScenarioProfile[];
};

/** Величина с единицами. */
export type Quantity = { value: number; unit: "mm" | "mm2" | "deg" | "ratio" };

/** Критерий: сравнение факта с порогом. */
export type Criterion = { op: ">=" | "<=" | "=" | "|Δ|<="; value: number; unit: Quantity["unit"] };

export type AuditResult = {
  /** Стабильный ключ проверки (без сценария): сравнение сценариев по нему. */
  key: string;
  /** Id сценария; null — проверка не зависит от профиля (одинакова для всех). */
  scenario: string | null;
  check: string;
  section: AuditSection;
  status: AuditStatus;
  /** Статус в терминах скила remont-normy. */
  skill_status: string;
  /** id комнаты (rooms2), если определена. */
  room: string | null;
  /** site_id объектов модели, на которых основан результат. */
  objects: string[];
  fact: Quantity | null;
  criterion: Criterion | null;
  /** Источники: «model» (.plan, см→мм), «profile:<id>», «survey:<entry id>». */
  sources: string[];
  explanation: string;
  /** Для unknown (и не только): что именно замерить или подтвердить. */
  needs: string[];
};

export type InventoryEntry = {
  room: string | null;
  role: ItemRole;
  site_id: string;
  name: string;
  /** Размеры из модели, мм (см ×10), — модельные, не обмер. */
  width_mm: number;
  depth_mm: number;
  x_mm: number;
  y_mm: number;
  angle_deg: number;
  /** Точки подключения: трубы, где предмет — вершина. */
  pipes?: Array<{ site_id: string; type: string; length_mm: number }>;
};

export type ComparisonRow = {
  key: string;
  check: string;
  objects: string[];
  statuses: Record<string, AuditStatus>;
  /** Статусы по сценариям различаются. */
  differs: boolean;
};

export type AuditReport = {
  /** Аудит только читает модель: ни записи, ни сохранения. */
  read_only: true;
  units: { model: "cm"; report: "mm" };
  survey: string;
  scenarios: Array<{ id: string; label: string }>;
  rooms: { kitchen: string[]; bathroom: string[] };
  inventory: InventoryEntry[];
  results: AuditResult[];
  comparison: ComparisonRow[];
};
