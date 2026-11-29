// Функции, исполняемые ВНУТРИ страницы редактора (page.evaluate). Только строки.
// Контракт с редактором — 6 точек входа (design §3):
// window.WALLS, window.ROOMS2, window.$Project.restore, window.$Project.draw,
// window.project.copy, window.project.save + элемент холста #canvas_v2_wrapper.

export const PAGE = {
  /** Снять пустой startup-фог и обучающие попапы (глотают клики, 02-feasibility). */
  clearFog: `(() => {
    const f = document.querySelector('#planner_ui_message_fog');
    if (f && f.classList.contains('active') && !f.innerHTML.trim()) f.classList.remove('active');
    document.querySelectorAll('.planner_ui_message.active').forEach((e) => e.classList.remove('active'));
    return true;
  })()`,

  /** Готовность редактора и наличие всех точек входа контракта. */
  readyCheck: `(() => {
    const w = window;
    return Boolean(
      w.WALLS && w.ROOMS2 !== undefined && w.$Project &&
      typeof w.$Project.restore === 'function' &&
      typeof w.$Project.draw === 'function' &&
      w.project && typeof w.project.copy === 'function' && typeof w.project.save === 'function' &&
      document.querySelector('#canvas_v2_wrapper')
    );
  })()`,

  /** Информация о версии: global_version, бандлы со страницы, id проекта из body. */
  compatInfo: `(() => {
    const w = window;
    const bundles = [...document.querySelectorAll('script[src]')]
      .map((s) => s.getAttribute('src'))
      .filter((s) => s && s.includes('/files/js/'));
    // класс Wall — глобальная лексическая привязка бандла, на window его нет:
    // проверяем оба пути (T25: draw строит связи через Wall.prototype.link1/link2/calc)
    let wallProto = null;
    try {
      const C = (typeof Wall === 'function') ? Wall : (typeof w.Wall === 'function' ? w.Wall : null);
      wallProto = C ? C.prototype : null;
    } catch (e) { wallProto = null; }
    return {
      global_version: w.global_version !== undefined ? String(w.global_version) : null,
      planner_version: w.planner_version !== undefined ? String(w.planner_version) : null,
      bundles,
      object_id: document.body ? (document.body.dataset.objectId || null) : null,
      plan_id: document.body ? (document.body.dataset.plan_id || null) : null,
      present: {
        WALLS: Boolean(w.WALLS),
        ROOMS2: w.ROOMS2 !== undefined,
        restore: Boolean(w.$Project && typeof w.$Project.restore === 'function'),
        draw: Boolean(w.$Project && typeof w.$Project.draw === 'function'),
        copy: Boolean(w.project && typeof w.project.copy === 'function'),
        save: Boolean(w.project && typeof w.project.save === 'function'),
        canvas: Boolean(document.querySelector('#canvas_v2_wrapper')),
        wall_link1: Boolean(wallProto && typeof wallProto.link1 === 'function'),
        wall_link2: Boolean(wallProto && typeof wallProto.link2 === 'function'),
        wall_calc: Boolean(wallProto && typeof wallProto.calc === 'function'),
      },
    };
  })()`,

  /**
   * Нормализация: $Project.restore(model) → $Project.draw({rooms:1}) → project.copy('server').
   * Возвращает копию, комнаты из ROOMS2 и счётчики «до/после» для детекта удалений.
   */
  // Аргумент передаётся через window.__remplanner_arg = {model, waitMs} (Playwright не вызывает
  // строковые функции с аргументами).
  restoreDrawCopy: `(() => new Promise((resolve) => {
    const w = window;
    const arg = w.__remplanner_arg || {};
    const model = arg.model;
    const waitMs = arg.waitMs || 1200;
    // M1 (448): подавить автоматический переход на лист из cookie. По бандлу 429
    // $Project.restore при do_change_plan !== false читает cookie active_plan_name
    // и через 100 мс зовёт change_group (гард plan_change + смена плана) — этот
    // отложенный переход занимает редактор перед штатным кликом PNG или возвращает
    // прежний лист после клика (потерянный клик, ревью 447 M1). Флаг ставит ТОЛЬКО
    // подготовка PNG с заданным листом (адаптер — normalize c suppressCookiePlan);
    // остальные потребители normalize идут без флага — семантика прежняя
    // (второй аргумент restore без do_change_plan: поведение бандла по умолчанию).
    const restoreOpts = arg.noChangePlan === true ? { reset: 1, do_change_plan: false } : { reset: 1 };
    const countHoles = (walls) => Object.values(walls || {}).reduce((n, x) => n + Object.keys((x && x.holes) || {}).length, 0);
    const before = {
      walls: Object.keys(w.WALLS || {}).length,
      holes: countHoles(w.WALLS),
      items: Object.keys(w.ITEMS || {}).length,
      pillars: Object.keys(w.PILLARS || {}).length,
      rigels: Object.keys(w.RIGELS || {}).length,
    };
    let restoreError = null;
    try {
      // reset:1 — переинициализация данных плана: без неё повторный restore на той же
      // странице не попадает в save-пайплайн редактора (план "a" остаётся со старыми данными)
      // M1 (448): restoreOpts — см. комментарий выше (do_change_plan:false только для PNG с листом)
      w.$Project.restore(model, restoreOpts);
    } catch (e) {
      restoreError = String(e && e.message ? e.message : e);
    }
    if (restoreError) { resolve({ restoreError }); return; }
    w.$Project.draw({ rooms: 1 });
    setTimeout(() => {
      const wallsNow = w.WALLS || {};
      const copyOf = () => {
        try { return JSON.parse(JSON.stringify(w.project.copy('server'))); } catch (e) { return null; }
      };
      const collect = (copy, rebuildError) => {
        // комнаты списка: из итоговой копии (перестроенные rooms2), при пустой —
        // живые ROOMS2 (зоны с именами), при пустых — ROOMS1 (points без area)
        const copyRooms = (copy || {}).rooms2 && Object.keys(copy.rooms2).length > 0 ? copy.rooms2 : null;
        const roomSource = copyRooms || (w.ROOMS2 && Object.keys(w.ROOMS2).length > 0 ? w.ROOMS2 : w.ROOMS1);
        const rooms = Object.entries(roomSource || {}).map(([id, r]) => {
          const poly = r && Array.isArray(r.polygon) ? r.polygon : (r && Array.isArray(r.points) ? r.points : []);
          let areaCm2 = null;
          if (poly.length >= 3) {
            let s = 0;
            for (let i = 0; i < poly.length; i++) {
              const a = poly[i], b = poly[(i + 1) % poly.length];
              s += a.x * b.y - b.x * a.y;
            }
            areaCm2 = Math.abs(s) / 2;
          }
          return {
            id,
            name: r && r.zones && r.zones[0] && r.zones[0].name !== undefined ? r.zones[0].name : null,
            area: r && typeof r.area === 'number' ? r.area : null,
            area_m2: areaCm2 !== null ? Math.round(areaCm2) / 10000 : null,
            height: r && typeof r.height === 'number' ? r.height : null,
            polygon: poly,
          };
        });
        const after = {
          walls: Object.keys(wallsNow).length,
          holes: countHoles(wallsNow),
          items: Object.keys(w.ITEMS || {}).length,
          pillars: Object.keys(w.PILLARS || {}).length,
          rigels: Object.keys(w.RIGELS || {}).length,
        };
        // связи концов и наложение каждой стены (design §12.4): проверка результата draw
        const linkOf = (l) => (l ? { ct: l.ct, id: l.id, z0: l.z0, z1: l.z1, pos: l.pos } : null);
        const wallsOut = Object.values(wallsNow).map((x) => ({
          id: x.id,
          p1: { x: x.p1.x, y: x.p1.y },
          p2: { x: x.p2.x, y: x.p2.y },
          depth: x.depth,
          link1: linkOf(x.p1.link),
          link2: linkOf(x.p2.link),
          overWall: typeof x.isOverWall === 'function' ? (() => { try { return Boolean(x.isOverWall()); } catch (e) { return null; } })() : null,
        }));
        resolve({ copy: copy || {}, rooms, before, after, walls: wallsOut, errors: (copy || {}).errors || null, roomsRebuild: rebuildError || "ok" });
      };
      // Сразу после draw copy('server') может отставать от живых WALLS (редактор
      // достраивает стены/комнаты асинхронно) — опрашиваем до совпадения (≤ 8 с).
      let tries = 0;
      const poll = () => {
        tries++;
        try { w.project.localSave(); } catch (e) { /* не критично */ }
        const copy = copyOf();
        const want = Object.keys(wallsNow).length;
        const got = copy ? Object.keys(copy.walls || {}).length : -1;
        if (want === 0 || (got === want && got >= 0) || tries >= 20) {
          // Пересчёт комнат, который делает штатное сохранение: редактор перестраивает rooms2
          // только внутри save-пайплайна (план "a" → copyRooms1 → план "c" → draw),
          // поэтому copy('server') после простого draw несёт СТАРЫЕ комнаты (проба 137:
          // split/merge/перенос стены — сервер после save имел другие комнаты, копия — старые,
          // строгая сверка после save давала ложный SITE_ERROR). Повторяем ТУ ЖЕ
          // последовательность ТЕХ ЖЕ функций редактора, что в начале штатного сохранения
          // (probe 137 p137-page4: копия получает перестроенные комнаты, идущие на сервер).
          let finalCopy = copy || {};
          let rebuildError = null;
          let backedUp = false;
          try {
            w.$Project.backupPlan();
            backedUp = true;
            w.$Project.setPlanName('a'); w.plan_ = 0; w.$Project.draw({ for3d: 1, rooms: 1 });
            w.$Project.copyRooms1();
            w.$Project.setPlanName('c'); w.plan_ = 0; w.$Project.draw({ for3d: 1, rooms: 1 });
            const rebuilt = copyOf();
            // страница возвращается в то же состояние, что до пересчёта: та же модель,
            // тот же restore, который и так делает следующий круг normalize.
            // Замечание: подготовка плана "c" может резать стены по проёмам
            // (split_by_holes) — число стен копии может отличаться от живых WALLS,
            // это ровно то, что редактор отправляет на save (проверки потерь —
            // в адаптере normalize: эквивалентность осей, счётчики, ошибки).
            if (rebuilt && rebuilt.walls && Object.keys(rebuilt.walls).length > 0) {
              finalCopy = rebuilt;
            }
          } catch (e) {
            // ревью 139 m2: сбой пересчёта не откатывается молча — краткий код
            // ошибки (без пользовательских данных) идёт в результат normalize.
            // ревью 147 №4: только имя исключения/код, текст исключения наружу не идёт
            const label = e && (e.name || e.code) ? String(e.name || "error") : "";
            rebuildError = label
              ? (e && e.code !== undefined ? label + " (" + String(e.code) + ")" : label).slice(0, 200)
              : String(e).slice(0, 200);
          } finally {
            // ревью 139 m1: при любом исключении лист редактора возвращается
            // в исходный (restorePlan), модель — в состояние до пересчёта
            if (backedUp) {
              try { w.$Project.restorePlan(); } catch (e) { /* лист уже исходный */ }
            }
            try {
              // M1 (448): тот же restoreOpts — оба restore подготовительного цикла
              // подавляют автопереход из cookie (ревью 447 M1: restore в finally
              // тоже планирует change_group по cookie)
              w.$Project.restore(model, restoreOpts);
              w.$Project.draw({ rooms: 1 });
            } catch (e) { /* восстановление не должно маскировать причину сбоя */ }
          }
          collect(finalCopy, rebuildError);
          return;
        }
        setTimeout(poll, 400);
      };
      poll();
    }, waitMs);
  }))()`,

  /**
   * Раскладка развёрток комнаты (этап 406): $Project.restore(model) → draw({rooms:1})
   * → ROOMS2[roomId].createEdgesPrs() → id_of_edges[e]=edges_prs[e].oid — тот же
   * код редактора, что при открытии листа «Развёртки» (Projections.get:
   * createEdgesPrs(getLines()) и id_of_edges[e]=lines[e].oid) и в serialize_room.
   * Аргумент — window.__remplanner_arg = {model, roomId}: roomId — ключ rooms2
   * модели, проверенный на стороне Node (данные, не код). Возвращает только
   * edges_prs/id_of_edges комнаты; страница после вызова восстанавливается тем
   * же restore (следующий normalize всё равно делает restore с reset).
   *
   * Ревью 407 №2 — почему без ожидания (в отличие от restoreDrawCopy), по бандлу
   * 268-app.js: $Project.restore синхронно делает WALLS.restore, PILLARS.restore,
   * ROOMS2.restore(e.rooms2) (конструктор Room2: this.edges=e.edges||[],
   * PRS=new Projections(this)); асинхронны в нём только setTimeout(change_group,100)
   * (переключение активного листа) и ветка isAdmin&&!isProd — на rooms2/edges не
   * влияют. createEdgesPrs → getEdgesPrs → PRS.getLines(): читает только
   * this.room.edges и id_of_edges (WALLS — в mapWallObjects, здесь не вызывается),
   * PRS.mapPillars — PILLARS и room.polygon; всё синхронно. Ожидание restoreDrawCopy
   * нужно для copy('server') после draw (save-пайплайн), а не для ROOMS2. Синхронен
   * и вызываемый следом $Project.draw({rooms:1}) (ревью 409 F1): перестройка комнат
   * кодом редактора без асинхронных шагов, поэтому отказ на комнате с новым id
   * безопасен и без ожидания — `missing` → ошибка, модель не меняется. Живая
   * проверка — лог «407-№2» пробы 406.
   */
  prsLayout: `(() => {
    const w = window;
    const arg = w.__remplanner_arg || {};
    const model = arg.model;
    const roomId = arg.roomId;
    try {
      w.$Project.restore(model, { reset: 1 });
      w.$Project.draw({ rooms: 1 });
    } catch (e) {
      return { layoutError: "restore", name: String((e && e.name) || "error").slice(0, 100) };
    }
    const rooms = w.ROOMS2 || {};
    if (typeof roomId !== "string" || !Object.prototype.hasOwnProperty.call(rooms, roomId)) {
      return { missing: true };
    }
    const room = rooms[roomId];
    let out;
    try {
      room.createEdgesPrs();
      room.id_of_edges = [];
      for (let e = 0; e < room.edges_prs.length; e++) room.id_of_edges[e] = room.edges_prs[e].oid;
      out = JSON.parse(JSON.stringify({ edges_prs: room.edges_prs, id_of_edges: room.id_of_edges }));
    } catch (e) {
      return { layoutError: "createEdgesPrs", name: String((e && e.name) || "error").slice(0, 100) };
    }
    try {
      w.$Project.restore(model, { reset: 1 });
      w.$Project.draw({ rooms: 1 });
    } catch (e) { /* страница всё равно перезагрузит модель в следующем normalize */ }
    return out;
  })()`,

  /** Сохранение штатным project.save(false, true); ответ ловит адаптер по network. */
  savePlan: `(() => {
    const w = window;
    try {
      // синхронизировать состояние редактора перед сохранением
      try { w.project.localSave(); } catch (e) { /* не критично */ }
      w.project.save(false, true);
      return { started: true };
    } catch (e) {
      return { started: false, error: String(e && e.message ? e.message : e) };
    }
  })()`,

  /**
   * Мастер «Построить узлы/трубы водоснабжения» (этап 486): те же глобальные
   * функции редактора, что у кнопок #build_node_santeh_button / #build_pipe_santeh_button
   * (бандл 769: window.no_local_save=true, для труб — window.do_build_santeh_pipes=true,
   * после построения — project.localSave()). Вызывается ПОСЛЕ подготовки редактора
   * (prepareEditor: restore+draw рабочей модели MCP), поэтому свой restore не делает.
   * Аргумент — window.__remplanner_arg = {nodes, pipes} (умолчание — оба true,
   * как чекбоксы диалога «узлы и трубы»). Перехват warning.show: вместо текстов
   * сайта в ответ идут КЛЮЧИ l10n (обратный поиск по объекту l10n) — сырой текст
   * предупреждений и исключений сайта наружу не идёт. Возврат: created_items /
   * removed_items / created_pipes — массивы id (детали берёт хост из копии модели),
   * warnings — ключи l10n, error — имя/код исключения (без текста).
   */
  waterAutoBuild: `(() => new Promise((resolve) => {
    const w = window;
    const arg = w.__remplanner_arg || {};
    const res = { built: false, error: null, warnings: [], created_items: [], removed_items: [], created_pipes: [] };
    const keysOf = (o) => { const out = []; for (const k in (o || {})) out.push(k); return out; };
    const itemsBefore = new Set(keysOf(w.ITEMS));
    const pipesBefore = new Set(keysOf(w.PIPES));
    const warnings = [];
    const nativeWarning = w.warning;
    let nativeShow = null;
    if (nativeWarning && typeof nativeWarning.show === 'function') {
      nativeShow = nativeWarning.show;
      nativeWarning.show = function () {
        try {
          const text = arguments[1];
          let key = null;
          if (typeof text === 'string' && w.l10n) { for (const k in w.l10n) { if (w.l10n[k] === text) { key = k; break; } } }
          warnings.push(key ? String(key) : 'auto_build_warning');
        } catch (e) { /* журнал предупреждений не критичен */ }
        try { return nativeShow.apply(nativeWarning, arguments); } catch (e) { return undefined; }
      };
    }
    const nodes = arg.nodes !== false;
    const pipes = arg.pipes !== false;
    try {
      w.no_local_save = true;
      if (pipes) w.do_build_santeh_pipes = true;
      if (nodes && typeof w.build_santeh_nodes === 'function') w.build_santeh_nodes();
      if (pipes && typeof w.build_santeh_pipes === 'function') w.build_santeh_pipes();
      res.built = true;
    } catch (e) {
      res.error = String((e && (e.name || e.code)) || 'error').slice(0, 200);
    } finally {
      w.no_local_save = false;
      w.do_build_santeh_pipes = false;
      if (nativeShow) { try { nativeWarning.show = nativeShow; } catch (e) { /* не критично */ } }
      try { w.project.localSave(); } catch (e) { /* не критично */ }
    }
    res.warnings = warnings;
    for (const k of keysOf(w.ITEMS)) if (!itemsBefore.has(k)) res.created_items.push(k);
    for (const k of itemsBefore) if (!w.ITEMS || !w.ITEMS[k]) res.removed_items.push(k);
    for (const k of keysOf(w.PIPES)) if (!pipesBefore.has(k)) res.created_pipes.push(k);
    // copy('server') после localSave может отставать от живых словарей — опрос
    // до совпадения счётчиков (как в restoreDrawCopy, ≤ 8 с)
    let tries = 0;
    const poll = () => {
      tries++;
      let copy = null;
      try { copy = JSON.parse(JSON.stringify(w.project.copy('server'))); } catch (e) { copy = null; }
      const liveItems = keysOf(w.ITEMS).length;
      const livePipes = keysOf(w.PIPES).length;
      const copyItems = copy ? keysOf(copy.items).length : -1;
      const copyPipes = copy ? keysOf(copy.pipes).length : -1;
      if ((copyItems === liveItems && copyPipes === livePipes) || tries >= 20) {
        res.copy = copy || {};
        resolve(res);
        return;
      }
      setTimeout(poll, 400);
    };
    poll();
  }))()`,

  /**
   * Мастер «Построить автоматически» электрощитка (этап 486): $ShieldBuilder.build()
   * (кнопка #build_electric_shield_button, бандл 769) — ДЕСТРУКТИВЕН: SHIELDS[id.shield].clear()
   * стирает рейки/модули/ввод/провода текущего щитка. Гард will_delete — на стороне хоста
   * (по рабочей модели, до вызова страницы). DOM-настройки диалога (checkboxes
   * shield_module_voltage/socket/counter, селекты #electric_shield_phase/#electric_shield_type_build),
   * которые init_settings() читает jQuery-селекторами, задаются ЯВНЫМИ параметрами:
   * существующие элементы диалога обновляются, при отсутствии (модал не открыт) —
   * создаются скрытыми с запрошенным значением. Аргумент — window.__remplanner_arg =
   * {shield_item_id, voltage, socket, counter, phase, type_build}; щиток ищется по
   * shield_id предмета (как isElectricShield) или по id записи. Возврат — copy('server')
   * после построения (опрос до стабильности, ≤ 5 попыток); error — имя/код исключения.
   */
  shieldAutoBuild: `(() => new Promise((resolve) => {
    const w = window;
    const arg = w.__remplanner_arg || {};
    const res = { found: false, built: false, error: null, shield_key: null };
    if (!w.SHIELDS || !w.$ShieldBuilder || typeof w.$ShieldBuilder.build !== 'function') {
      res.error = 'no_shield_builder';
      resolve(res);
      return;
    }
    const itemId = arg.shield_item_id;
    let key = null;
    for (const k in w.SHIELDS) {
      const s = w.SHIELDS[k];
      if (s && (s.shield_id === itemId || s.id === itemId)) { key = k; break; }
    }
    if (key === null) { res.error = 'shield_not_found'; resolve(res); return; }
    res.found = true;
    res.shield_key = String(key);
    const ensureCheckbox = (val, checked) => {
      let el = document.querySelector('input[value="' + val + '"]');
      if (!el) {
        el = document.createElement('input');
        el.type = 'checkbox';
        el.setAttribute('value', val);
        el.style.display = 'none';
        document.body.appendChild(el);
      }
      el.checked = checked === true;
    };
    ensureCheckbox('shield_module_voltage', arg.voltage === true);
    ensureCheckbox('shield_module_socket', arg.socket === true);
    ensureCheckbox('shield_module_counter', arg.counter === true);
    const ensureSelect = (id, val) => {
      let el = document.getElementById(id);
      if (!el) {
        el = document.createElement('select');
        el.id = id;
        el.style.display = 'none';
        document.body.appendChild(el);
      }
      if (typeof val === 'string') { try { el.value = val; } catch (e) { /* значение вне опций — умолчание редактора */ } }
    };
    ensureSelect('electric_shield_phase', typeof arg.phase === 'string' ? arg.phase : '1');
    ensureSelect('electric_shield_type_build', typeof arg.type_build === 'string' ? arg.type_build : 'uzo');
    const prevShield = w.id && typeof w.id === 'object' ? w.id.shield : undefined;
    try {
      if (w.id && typeof w.id === 'object') w.id.shield = key;
      w.$ShieldBuilder.build();
      res.built = true;
    } catch (e) {
      res.error = String((e && (e.name || e.code)) || 'error').slice(0, 200);
    } finally {
      if (w.id && typeof w.id === 'object') w.id.shield = prevShield;
      try { w.project.localSave(); } catch (e) { /* не критично */ }
    }
    let tries = 0;
    let prev = null;
    const poll = () => {
      tries++;
      let copy = null;
      try { copy = JSON.parse(JSON.stringify(w.project.copy('server'))); } catch (e) { copy = null; }
      const json = JSON.stringify(copy && copy.shields ? copy.shields : null);
      if ((prev !== null && json === prev) || tries >= 5) {
        res.copy = copy || {};
        resolve(res);
        return;
      }
      prev = json;
      setTimeout(poll, 300);
    };
    poll();
  }))()`,

  /** Текущие id проекта на странице (data-атрибуты body) — сверка перед save. */
  currentIds: `(() => {
    const b = document.body;
    return {
      object_id: b && b.dataset.objectId ? String(b.dataset.objectId) : null,
      plan_id: b && b.dataset.plan_id ? String(b.dataset.plan_id) : null,
    };
  })()`,

  /** Хеши бандлов (содержимое уже скачано адаптером; здесь — только список). */
  bundleNames: `(() => [...document.querySelectorAll('script[src]')]
    .map((s) => s.getAttribute('src'))
    .filter((s) => s && s.includes('/files/js/')))()`,
};
