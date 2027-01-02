/* ==========================================================================
   Prism News · 机构资讯跟踪平台  渲染层
   --------------------------------------------------------------------------
   数据来源：data/index.json（期次索引）+ data/reports/<年>/<期号>.json（单期正文）
   路由：#/            总览（晨报列表 + 板块筛选 + 关键词检索）
         #/r/<id>     详情（单期晨报全文 + 本文板块目录）
   加载策略：首屏只拉索引与最近 INITIAL_LIMIT 期，更早的按期追加，正文按 id 缓存。
   几何全部对齐 Ardot 设计稿（fileId 741198460561273）：
     版心 1120、左右留白 160；总览 报告列 820 + 间隙 20 + 侧栏 280
     详情 正文列 800 + 间隙 60 + 目录列 240，右侧留白 180
   ========================================================================== */
(function () {
  'use strict';

  var DATA_ROOT = window.__DATA_ROOT__ || 'data/';
  var INITIAL_LIMIT = 10;        // 首屏条数（晨报与文章混排），也是每次「加载更多」追加的条数

  var INDEX = null;              // 索引：期次元数据 + 板块定义
  var REPORTS = [];              // 已载入正文的期，按日期倒序
  var CACHE = {};                // id -> 单期对象
  var INFLIGHT = {};             // id -> Promise，避免同一期重复请求
  var PREVIEW = ['headline', 'macro', 'stock', 'data'];
  var SOURCES = [];
  /* 资讯来源按主体分五类（2027-01-02 用户定，方案 A）：选择框按这里的顺序纵向展示；
     未登记的新来源自动落到「其他来源」，不会从选择框里消失。 */
  var SOURCE_GROUPS = [
    { name: '官方与主流媒体', items: ['求是', '群众杂志', '山西日报', '新京报', '南方周末', '新黄河'] },
    { name: '市场化媒体', items: ['财新周刊', '财经杂志', '时代财经', '晚点LatePost', '城市进化论',
                                  'IT之家', '网易数读', '答案如下', '正面连接'] },
    { name: '境外媒体', items: ['联合早报', 'BBC News', '德国之声'] },
    { name: '专业机构', items: ['慧博投研资讯', '中国金融四十人论坛', '汉坤律师事务所'] },
    { name: '自媒体与个人', items: ['三折人生', '硅谷宇宙', '木禾黑猫', '晕眩 Schwindel', '财鲸局',
                                    '美国史教学与研究', '费里尼码字了', '黑噪音', '好大的奕', '阜成门六号院'] }
  ];
  /* 顶部栏的独立筛选键（不是板块）：只筛晨报期次，不筛导入的新闻文章。
     板块键全部来自数据层的 boards，这里只额外管理这一个 —— 它必须排在「全部」之后、
     板块之前，所以 CHIPS 的拼装顺序写成 all → reports → boards。 */
  var REPORT_CHIP = 'reports';
  var CHIPS = [{ key: 'all', name: '全部' }, { key: REPORT_CHIP, name: '晨报' }];
  /* 行业板块的二级类（两字），由索引的 industrySubs 覆盖；这里的初值只是兜底，
     顺序与 tools/industry_taxonomy.SUBS 一致（粗到细，不按频次） */
  var SUB_ORDER = ['电子', '汽车', '石化', '电力', '算力', '材料', '消费',
                   '医药', '传媒', '制造', '物流', '农业', '地产', '综合'];
  /* 菜单实际展示的二级类：由索引的 industrySubs 覆盖（构建时从数据里统计出来的），
     拿不到索引时才退回 SUB_ORDER。菜单要稳定，不随「当前这期有没有该类」抖动。 */
  var INDUSTRY_SUBS = [];
  var LIGHT = {};                // id -> 内联的轻量卡（首屏直接渲染用）
  var ARTICLES = {};             // id -> 外部导入的单篇文章
  var ARTMETA = [];              // 文章的元数据（板块、摘要、原文链接）
  var METAS = [];                // 晨报与文章混排后的列表，按日期倒序
  var REPORT_METAS = [];         // 其中属于晨报的部分，可从索引补全
  var REPORT_TOTAL = 0;          // 晨报总期数（含未内联的）
  var TOTAL = 0;                 // 晨报加文章的条数合计

  var app = document.getElementById('app');
  var chipsBox = document.getElementById('chips');
  var searchBox = document.getElementById('search');
  var searchWrap = document.getElementById('searchBox');
  var searchBtn = document.getElementById('searchBtn');
  var subnavEl = document.querySelector('.subnav');

  var state = {
    section: 'all',
    sub: '',               // 行业二级类；空 = 不分（只在 section==='industry' 时有意义）
    submenu: false,        // 「行业」二级菜单是否展开（纯 UI 态，不参与筛选）
    source: 'all',         // 机构来源筛选：'all' | 机构名
    sourcePicker: false,   // 资讯来源选择框是否展开（纯 UI 态，不参与筛选）
    q: '',
    expanded: {},          // '<reportId>:<sectionKey>' -> true
    limit: INITIAL_LIMIT   // 总览展示的期数
  };

  /* ---------------- 数据层 ---------------- */
  function fetchJSON(url) {
    return fetch(url, { cache: 'no-cache' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }

  function reportUrl(id) {
    var m = /^hibor-(\d{4})-/.exec(id);
    var year = m ? m[1] : String(new Date().getFullYear());
    return DATA_ROOT + 'reports/' + year + '/' + encodeURIComponent(id) + '.json';
  }

  function insertReport(r) {
    for (var i = 0; i < REPORTS.length; i++) {
      if (REPORTS[i].id === r.id) return;
      if (REPORTS[i].date < r.date) { REPORTS.splice(i, 0, r); return; }
    }
    REPORTS.push(r);
  }

  function loadReport(id) {
    if (CACHE[id]) return Promise.resolve(CACHE[id]);
    if (INFLIGHT[id]) return INFLIGHT[id];
    INFLIGHT[id] = fetchJSON(reportUrl(id)).then(function (r) {
      CACHE[id] = r;
      delete INFLIGHT[id];
      insertReport(r);
      return r;
    }, function (err) {
      delete INFLIGHT[id];
      throw err;
    });
    return INFLIGHT[id];
  }

  /* 晨报与文章合成一条按日期倒序的列表 */
  function rebuildMetas() {
    var list = REPORT_METAS.concat(ARTMETA.map(function (a) {
      return { id: a.id, kind: 'a', date: a.date, ts: a.ts || a.date, weekday: '',
               title: a.title, source: a.source, section: a.section,
               /* 行业文章的二级类由 tools/article_lib.py 在建索引时算好 */
               sub: a.sub || '' };
    }));
    /* 按时间倒序：越早的新闻越靠下。
       晨报是当天最早的一条，而原文只有日期没有具体时刻（sendtime 里就是「2026-11-03」），
       所以按当天 00:00 计 —— 同一天里它自然落在最底部，不再强行置顶。
       （2026-11-03 用户要求：原来「同日晨报在前」的写法把最早的排到了最上，与实际时序相反。） */
    list.sort(function (x, y) {
      var tx = x.ts || (((x.date || '').slice(0, 10)) + ' 00:00:00');
      var ty = y.ts || (((y.date || '').slice(0, 10)) + ' 00:00:00');
      if (tx === ty) return 0;
      return tx < ty ? 1 : -1;
    });
    METAS = list;
    TOTAL = Math.max(REPORT_TOTAL, REPORT_METAS.length) + ARTMETA.length;
  }

  /* 首屏只内联最近几期，需要更早的期时再取索引补全元数据 */
  function ensureMetas() {
    if (REPORT_METAS.length >= REPORT_TOTAL || INDEX) return Promise.resolve();
    return fetchJSON(DATA_ROOT + 'index.json').then(function (idx) {
      INDEX = idx;
      REPORT_TOTAL = idx.reports.length;
      REPORT_METAS = idx.reports.map(function (m) {
        return { id: m.id, kind: 'r', date: m.date, weekday: m.weekday, title: m.title,
                 source: m.source, sourceUrl: m.sourceUrl,
                 boardKeys: m.boardKeys || [],
                 subs: m.industrySubs || [] };
      });
      rebuildMetas();
    });
  }

  /* 搜索、板块筛选、加载更多都要读正文：把窗口内的期补成全文 */
  function ensureFull(limit) {
    return ensureMetas().then(function () {
      var n = limit || state.limit;
      var ids = METAS.slice(0, n)
                     .filter(function (m) { return m.kind !== 'a'; })
                     .map(function (m) { return m.id; })
                     .filter(function (id) { return !CACHE[id]; });
      return loadMany(ids);
    });
  }

  /* 检索要能命中全部内容：把没载入的晨报与文章全部补齐 */
  function ensureAll() {
    return ensureMetas().then(function () {
      var repoIds = REPORT_METAS.map(function (m) { return m.id; })
                                .filter(function (id) { return !CACHE[id]; });
      var artIds = ARTMETA.map(function (m) { return m.id; })
                          .filter(function (id) { return !ARTICLES[id]; });
      return Promise.all([
        loadMany(repoIds),
        Promise.all(artIds.map(function (id) {
          return loadArticle(id).catch(function () { return null; });
        }))
      ]);
    });
  }

  /* 检索数据源（2026-12-04）：优先用 tools/build_search.py 合成的 data/search.json，
     一次请求拿到全部可检索文本。原先要把 38 期 + 96 篇共 134 个 JSON 全拉下来，
     线上实测 15 秒还没出结果，用户以为搜索坏了。
     没有这个文件（旧部署）时回落 ensureAll()，行为与以前一致。 */
  var SEARCH_DB = null, SEARCH_PENDING = null;

  function ensureSearch() {
    if (SEARCH_DB) return Promise.resolve();
    if (SEARCH_PENDING) return SEARCH_PENDING;
    SEARCH_PENDING = fetchJSON(DATA_ROOT + 'search.json').then(function (d) {
      SEARCH_DB = d;
      SEARCH_PENDING = null;
    }).catch(function () {
      SEARCH_PENDING = null;
      return ensureAll();
    });
    return SEARCH_PENDING;
  }

  /* 检索中给一个即时反馈：不然输入后页面停在旧列表，看起来像没反应 */
  function showSearching(q) {
    app.innerHTML = '<div class="main main--single"><div class="feed" id="feed">' +
      '<div class="empty">正在检索<div class="empty__hint">「' + esc(q) + '」命中正在筛选，稍候…</div></div>' +
      '</div></div>';
  }

  /* 批量加载：单期失败不能拖垮整屏，失败项返回 null 由调用方兜底 */
  function loadMany(ids) {
    return Promise.all(ids.map(function (id) {
      return loadReport(id).catch(function () { return null; });
    }));
  }

  /* #/r/<id> 晨报， #/a/<id> 单篇文章 */
  function parseHash() {
    var hash = location.hash.replace(/^#/, '');
    var m = hash.match(/^\/(r|a)\/(.+)$/);
    if (!m) return null;
    /* 手输/外链的 hash 可能是畸形百分号编码，decodeURIComponent 会抛 URIError */
    try { return { kind: m[1], id: decodeURIComponent(m[2]) }; }
    catch (e) { return { kind: m[1], id: m[2] }; }
  }

  function parseHashId() {
    var h = parseHash();
    return h && h.kind === 'r' ? h.id : null;
  }

  /* 测试/调试钩子：注入一期伪数据，验证期数窗口与「加载更多」 */
  window.DATA = {
    reports: REPORTS,
    load: loadReport,
    index: function () { return INDEX; },
    add: function (r) { CACHE[r.id] = r; insertReport(r); return r; }
  };


  /* ---------------- 工具 ---------------- */
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtPct(pct, dir) {
    if (!pct) return '';
    if (dir === 'up') return '+' + pct;
    if (dir === 'down') return '-' + pct;
    return '±' + pct;
  }

  /* 文章的日期只有年月日，星期在这里算，和晨报的口径一致 */
  var WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];

  function weekdayName(day) {
    if (!day) return '';
    var d = new Date(String(day).slice(0, 10) + 'T00:00:00');
    if (isNaN(d.getTime())) return '';
    return WEEKDAYS[d.getDay()];
  }

  /* 文章详情页标签组（2026-12-18 用户定）：只在文章详情页展示；
     一级分类标签（蓝底 `.tag`）在前，二级标签（浅灰底 `.meta-tag`）在后。
     非行业文章二级标签取人工 `tags`（每篇 1 个），行业文章直接把 `sub` 当二级标签。 */
  function displayTags(a) {
    if (!a) return [];
    if (a.tags && a.tags.length) return a.tags;
    return a.sub ? [a.sub] : [];
  }

  function articleTagsHtml(a) {
    var html = '';
    if (a && a.sectionName) {
      html += '<span class="tag">' + esc(a.sectionName) + '</span>';
    }
    displayTags(a).forEach(function (t) {
      html += '<span class="meta-tag">' + esc(t) + '</span>';
    });
    return html ? '<span class="meta-tags">' + html + '</span>' : '';
  }

  function findByKey(r, key) {
    for (var i = 0; i < r.sections.length; i++) {
      if (r.sections[i].key === key) return r.sections[i];
    }
    return null;
  }

  /* 条目有两种形态：普通板块是字符串，行业板块是 {t: 正文, s: 二级类}。
     取值一律走 itemText()，别在别处直接当字符串用（2026-11-15 加二级分类时立的规矩）。 */
  function itemText(it) {
    return (it && it.t != null) ? it.t : (it == null ? '' : String(it));
  }

  function itemSub(it) {
    return (it && it.s) ? it.s : '';
  }

  /* 当前生效的行业二级类：只有「行业」板块带二级筛选，别的板块一律返回空 */
  function activeSub(sectionKey) {
    return (sectionKey === 'industry') ? (state.sub || '') : '';
  }

  /* 取板块里该显示的条目：行业板块按二级类过滤，其它板块原样返回 */
  function sectionItems(s, sub) {
    var items = s.items || [];
    if (!sub || s.key !== 'industry') return items;
    return items.filter(function (it) { return itemSub(it) === sub; });
  }

  /* 某个二级类在给定板块里有没有内容（要连 groups 一起看，金融板块的条目在分组里） */
  function sectionHasSub(s, sub) {
    if (!sub) return true;
    if (s.key !== 'industry') return false;
    var hit = (s.items || []).some(function (it) { return itemSub(it) === sub; });
    if (hit) return true;
    return (s.groups || []).some(function (g) {
      return (g.items || []).some(function (it) { return itemSub(it) === sub; });
    });
  }

  /* 菜单要列的二级类 */
  function industrySubs() {
    return (INDUSTRY_SUBS && INDUSTRY_SUBS.length) ? INDUSTRY_SUBS : SUB_ORDER;
  }

  /* 某期/某篇文章是否落在当前二级类下。
     晨报走索引里的 industrySubs（构建时统计好的），不为判断「这期有没有电子」
     去把 26 期正文全载下来；老索引没这个字段时退回读全文。 */
  function metaHasSub(m, sub) {
    if (!sub) return true;
    if (m.kind === 'a') return (m.sub || '') === sub;
    if (m.subs && m.subs.length) return m.subs.indexOf(sub) >= 0;
    var r = CACHE[m.id] || LIGHT[m.id];
    var s = r ? findByKey(r, 'industry') : null;
    return s ? sectionHasSub(s, sub) : false;
  }


  /* 关键词命中：返回该期需要保留的板块（保结构，过滤条目） */
  function filterReport(r, q) {
    if (!q) return null;
    var out = [];
    (r.sections || []).forEach(function (s) {
      var hit = function (t) { return itemText(t).toLowerCase().indexOf(q) >= 0; };
      if (s.groups) {
        var gs = s.groups.map(function (g) {
          return { name: g.name, items: (g.items || []).filter(hit) };
        }).filter(function (g) { return g.items.length; });
        if (gs.length) {
          out.push({ key: s.key, name: s.name, kind: s.kind, cards: s.cards || [],
                     quoteNote: s.quoteNote, groups: gs });
        }
      } else {
        var items = (s.items || []).filter(hit);
        if (items.length) {
          out.push({ key: s.key, name: s.name, kind: s.kind, items: items });
        }
      }
    });
    return out.length ? out : null;
  }

  /* 高亮命中词：先转义再包裹，避免 XSS */
  function mark(text, q) {
    var safe = esc(text);
    if (!q) return safe;
    var qs = esc(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return safe.replace(new RegExp('(' + qs + ')', 'gi'), '<mark>$1</mark>');
  }

  /* ---------------- 小组件 ---------------- */
  /* 分组标题：只留板块名，不再挂「N 条」计数 */
  function groupHead(name) {
    return '<div class="group__head">' +
             '<div class="group__title">' + esc(name) + '</div>' +
           '</div>';
  }

  /* 所有板块统一「序号 + 正文」；头条不再用蓝色竖线。
     行业二级筛选下类名只写在分组标题上（「行业 · 电子」），条目内部不再逐条标注 ——
     整个分组本来就是同一类，每条都标一遍是纯噪声（2026-11-15 看实拍后删掉）。 */
  function itemList(items) {
    var html = '<div class="group__list">';
    items.forEach(function (it, i) {
      html += '<div class="item">' +
                '<div class="item__num">' + (i + 1) + '</div>' +
                '<div class="item__text">' + mark(itemText(it), state.q) + '</div>' +
              '</div>';
    });
    return html + '</div>';
  }

  /* 当前是否处于「板块」筛选。晨报是页面级筛选而不是板块，不能混进板块语义：
     板块筛选要展开该板块全部条目，晨报筛选应当保持正常的卡片预览。 */
  function isBoardFilter() {
    return state.section !== 'all' && state.section !== REPORT_CHIP;
  }

  /* ---------------- 总览页 ---------------- */
  function overviewBody(s, r) {
    var html = '';
    var kind = s.kind === 'lead' ? 'lead' : (s.kind === 'quotes' ? 'quotes' : 'list');
    /* 行业二级筛选：只有点了「行业」下的某个二级类才生效 */
    var sub = activeSub(s.key);

    if (kind === 'quotes') {
      /* 2026-11-22 两处改动：
         ① 行情卡不再出现在这里 —— 行情改由「数据」栏目用折线图承载，卡片作为「数据块」移除；
         ② 必须把国内/国外分组渲染出来。此前只渲染 cards、groups 被静默丢弃，
            导致顶部点「金融」时只能看到 6 个数据块，国内/国外的文字条目全看不到
            （详情页却有，因为 detailSection 一直单独处理了 groups）。 */
      var out = '';
      if (s.groups && s.groups.length) {
        s.groups.forEach(function (g) {
          out += '<div class="group">' + groupHead(s.name + ' · ' + g.name) +
                 itemList(g.items || []) + '</div>';
        });
      }
      /* 没有分组时，板块级 items 必须直接列出（2026-10-25 曾整块空白） */
      if (s.items && s.items.length) {
        out += '<div class="group">' + groupHead(s.name) + itemList(s.items) + '</div>';
      }
      if (!out) out = '<div class="group">' + groupHead(s.name) + '</div>';
      return out;
    }

    var items = sectionItems(s, sub);
    if (!items.length) return '';
    /* 设计稿：头条全出，其余板块预览 2 条，金融只出看板 */
    /* 搜索命中时全部展开，让用户直接看到命中条目 */
    var searching = !!state.q;
    var previewN = (kind === 'lead' || searching) ? items.length : 2;
    var key = r.id + ':' + s.key;
    /* 二级筛选时条目已被筛过一遍，必须全展开 —— 再截前 2 条等于把筛选结果藏起来 */
    var expanded = !!state.expanded[key] || isBoardFilter() || searching || !!sub;
    /* 用户点了某个二级类，就把类名写进分组标题，否则卡片上看不出筛的是哪一类 */
    var head = groupHead(sub ? (s.name + ' · ' + sub) : s.name);
    html += '<div class="group">' + head;
    html += itemList(expanded ? items : items.slice(0, previewN));
    if (!expanded && items.length > previewN) {
      html += '<button class="group__expand" data-expand="' + esc(key) + '" type="button">展开全部</button>';
    } else if (expanded && (state.section === 'all' || state.section === REPORT_CHIP) &&
               !searching && items.length > previewN) {
      html += '<button class="group__expand" data-expand="' + esc(key) + '" type="button">收起</button>';
    }
    return html + '</div>';
  }

  function reportCard(r, sections, mode) {
    var secs = sections || r.sections;
    var html = '<section class="card">';

    html += '<div class="card__head">' +
              '<div class="card__head-left">' +
                '<h2 class="card__title"><a href="' + esc(r.href || ('#/r/' + r.id)) + '">' + esc(r.title) + '</a></h2>' +
                '<div class="card__meta">' +
                  '<span>' + esc(r.source) + '</span>' +
                  (r.date ? '<span class="dot"></span><span>' + esc(r.date) +
                            (r.weekday ? ' ' + esc(r.weekday) : '') + '</span>' : '') +
                '</div>' +
              '</div>' +
              '<div class="card__head-right">' +
                (r.sourceUrl ? '<a class="card__url" href="' + esc(r.sourceUrl) + '" target="_blank" rel="noopener">原文链接</a>'
                             : '<span class="card__url">原文链接</span>') +
              '</div>' +
            '</div>';

    if (mode === 'compact') {
      var rows = [];
      secs.forEach(function (s) {
        if (rows.length >= 3) return;
        var sub = activeSub(s.key);
        var first = s.groups && s.groups.length ? (s.groups[0].items || [])[0]
                                                : (sectionItems(s, sub) || [])[0];
        if (!s.groups && s.cards && s.cards.length) {
          var c = s.cards[0];
          first = c.label + ' ' + c.value + ' ' + fmtPct(c.pct, c.dir);
        }
        if (first) rows.push({ name: sub ? (s.name + ' · ' + sub) : s.name,
                               text: itemText(first) });
      });
      html += '<div class="card__body card__body--compact">';
      rows.forEach(function (row) {
        html += '<div class="row">' +
                  '<span class="tag">' + esc(row.name) + '</span>' +
                  '<span class="row__text">' + esc(row.text) + '</span>' +
                '</div>';
      });
      html += '</div>';
      html += '<div class="card__foot card__foot--end">' +
                '<a class="card__more" href="' + esc(r.href || ('#/r/' + r.id)) + '">查看全部</a>' +
              '</div>';
      return html + '</section>';
    }

    html += '<div class="card__body">';
    secs.forEach(function (s) { html += overviewBody(s, r); });
    html += '</div>';

    html += '<div class="card__foot">' +
              '<div class="foot-tags">' +
                secs.map(function (s) {
                  var sub = activeSub(s.key);
                  return '<span class="pill">' +
                           esc(sub ? (s.name + ' · ' + sub) : s.name) +
                         '</span>';
                }).join('') +
              '</div>' +
              '<a class="card__more" href="' + esc(r.href || ('#/r/' + r.id)) + '">' +
                (state.q ? '查看全文' : '查看全部') +
              '</a>' +
            '</div>';
    return html + '</section>';
  }

  /* 来源是否精确匹配：以前用 indexOf 子串匹配，来源名互为前缀时会串台 */
  function sourceMatches(r, name) {
    return (r.source || '') === name;
  }

  /* 侧栏只保留两项（2027-01-02 用户定）：全部来源 + 选择（打开分类选择框）。
     选了具体来源时，第二行右侧显示当前来源名，行本身切成选中态。 */
  function sourceCard() {
    var cur = state.source === 'all' ? '' : state.source;
    var chev = '<svg class="source-row__chev" viewBox="0 0 14 14" fill="none" aria-hidden="true">' +
                 '<path d="M5.2 3.2 9 7l-3.8 3.8" stroke="currentColor" stroke-width="1.3" ' +
                       'stroke-linecap="round" stroke-linejoin="round"></path>' +
               '</svg>';
    return '<div class="source-card">' +
             '<div class="source-card__title">资讯来源</div>' +
             '<button class="source-row' + (state.source === 'all' ? ' is-active' : '') + '" type="button" ' +
               'data-source="all" aria-pressed="' + (state.source === 'all') + '">' +
               '<span class="source-row__name">全部来源</span>' +
             '</button>' +
             '<button class="source-row source-row--pick' + (cur ? ' is-active' : '') + '" type="button" ' +
               'data-source-open="1" aria-haspopup="dialog" aria-expanded="' + !!state.sourcePicker + '" ' +
               'aria-controls="sourceModal">' +
               '<span class="source-row__name">选择</span>' +
               (cur ? '<span class="source-row__value">' + esc(cur) + '</span>' : '') +
               chev +
             '</button>' +
           '</div>';
  }

  /* 把当前来源清单按 SOURCE_GROUPS 归组；未登记的新来源并入「其他来源」。 */
  function groupedSources() {
    var byName = {};
    SOURCES.forEach(function (s) { if (!s.all) byName[s.name] = s; });
    var used = {};
    var out = [];
    SOURCE_GROUPS.forEach(function (g) {
      var items = [];
      g.items.forEach(function (name) {
        if (byName[name]) { items.push(byName[name]); used[name] = true; }
      });
      if (items.length) out.push({ name: g.name, items: items });
    });
    var rest = SOURCES.filter(function (s) { return !s.all && !used[s.name]; });
    if (rest.length) out.push({ name: '其他来源', items: rest });
    return out;
  }

  /* 来源选择框：单列纵向列表，每个分类一张圆角卡片（2027-01-02 用户定方案 A）。
     DOM 随总览页一次渲染好、默认隐藏；点「选择」只切 is-open，不重建整页列表。 */
  function sourceModal() {
    var body = '';
    groupedSources().forEach(function (g) {
      body += '<section class="source-group">' +
                '<div class="source-group__name">' + esc(g.name) + '</div>' +
                '<div class="source-group__list">';
      g.items.forEach(function (s) {
        var on = state.source === s.name;
        body += '<button class="source-opt' + (on ? ' is-active' : '') + '" type="button" ' +
                  'data-source="' + esc(s.name) + '" aria-pressed="' + on + '"' +
                  (s.external ? ' disabled aria-disabled="true"' : '') + '>' +
                  esc(s.name) +
                '</button>';
      });
      body += '</div></section>';
    });
    return '<div class="source-modal" id="sourceModal" data-source-backdrop="1" aria-hidden="true">' +
             '<div class="source-modal__card" role="dialog" aria-modal="true" ' +
               'aria-labelledby="sourceModalTitle">' +
               '<div class="source-modal__head">' +
                 '<div class="source-modal__title" id="sourceModalTitle">选择资讯来源</div>' +
                 '<button class="source-modal__close" type="button" data-source-close="1" ' +
                   'aria-label="关闭来源选择">&times;</button>' +
               '</div>' +
               '<div class="source-modal__body">' + body + '</div>' +
               '<div class="source-modal__fade" aria-hidden="true"></div>' +
             '</div>' +
           '</div>';
  }

  function setSourcePicker(open) {
    var on = !!open;
    state.sourcePicker = on;
    var modal = document.getElementById('sourceModal');
    var trigger = app.querySelector('[data-source-open]');
    if (modal) {
      modal.classList.toggle('is-open', on);
      modal.setAttribute('aria-hidden', String(!on));
    }
    if (trigger) trigger.setAttribute('aria-expanded', String(on));
    document.body.classList.toggle('source-picker-open', on);
    if (on) {
      var target = modal && (modal.querySelector('.source-opt.is-active') ||
                             modal.querySelector('.source-modal__close'));
      if (target) target.focus({ preventScroll: true });
    } else if (trigger) {
      trigger.focus({ preventScroll: true });
    }
  }

  /* ---------------- 板块摘要（2026-12-09） ----------------
     板块页（宏观/股市/…）列表顶部的一段总述，概括该板块内所有文章的现状、事实与趋势。
     数据在 data/board_abstracts.json：boards[板块key]、subs[板块key|二级类]。
     晨报（reports）与「全部」不显示；检索态不显示（用户在看具体命中，不是板块全貌）。 */
  var BOARD_ABS = null;
  var BOARD_ABS_LOADING = false;

  function loadBoardAbstracts() {
    if (BOARD_ABS || BOARD_ABS_LOADING) return;
    BOARD_ABS_LOADING = true;
    fetchJSON(DATA_ROOT + 'board_abstracts.json').then(function (d) {
      BOARD_ABS = d; BOARD_ABS_LOADING = false;
      if (isBoardFilter() && !state.q) renderOverview();
    }).catch(function () {
      BOARD_ABS_LOADING = false; BOARD_ABS = { boards: {}, subs: {} };
    });
  }

  function boardAbstractHtml() {
    if (!isBoardFilter()) return '';
    var text = '';
    if (BOARD_ABS) {
      var sub = state.sub || '';
      text = (sub && BOARD_ABS.subs && BOARD_ABS.subs[state.section + '|' + sub]) ||
             (BOARD_ABS.boards && BOARD_ABS.boards[state.section]) || '';
    }
    if (!text) return '';
    return '<div class="board-abstract">' + esc(text) + '</div>';
  }

  /* ---------------- 数据栏目（折线图，2026-11-22 新增） ----------------
     行情卡从「金融」板块撤掉后，改由这里用折线看趋势。指标量纲差异极大
     （指数三千多点 / 人民币 6.7），所以一指标一图，不做同轴多线。
     数据来自构建脚本 tools/build_charts.py 聚合的 data/charts.json。 */
  var CHARTS = null;
  var CHARTS_LOADING = false;

  function loadCharts() {
    if (CHARTS || CHARTS_LOADING) return;
    CHARTS_LOADING = true;
    fetchJSON(DATA_ROOT + 'charts.json').then(function (d) {
      CHARTS = d;
      CHARTS_LOADING = false;
      if (state.section === 'charts') renderChartView();
    }).catch(function () {
      CHARTS_LOADING = false;
      CHARTS = { groups: [], macro: [] };
      if (state.section === 'charts') renderChartView();
    });
  }

  /* 整齐刻度：把数据范围扩到「好看」的整数边界，纵轴刻度才稳定可读。
     步长档位 1/2/2.5/5/10，多于一档就升档，保证刻度不超过 4 条（三列窄卡放不下更多）。 */
  function niceRange(min, max, maxTicks) {
    if (!(max > min)) { max = min + Math.abs(min || 1) * 0.01; }
    var span = max - min;
    /* 三列窄卡放不下超过 4 条刻度；整幅宏观卡可以到 6 条，所以做成参数 */
    var cap = maxTicks || 4;
    var raw = span / (cap - 1);
    var mag = Math.pow(10, Math.floor(Math.log(raw) / Math.LN10));
    var norm = raw / mag;
    var mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
    var step = mult * mag;
    var lo, hi, ticks, guard = 0;
    do {
      lo = Math.floor(min / step) * step;
      hi = Math.ceil(max / step) * step;
      var cnt = Math.round((hi - lo) / step);
      ticks = [];
      for (var i = 0; i <= cnt; i++) {
        /* 用整数索引反乘，避免浮点累加漂移 */
        ticks.push(Math.round((lo + i * step) / step) * step);
      }
      if (ticks.length <= cap || guard++ > 4) break;
      step = step * 2;
    } while (true);
    return { lo: lo, hi: hi, step: step, ticks: ticks };
  }

  /* 刻度值的小数位由步长决定：step=100→0 位，0.02→2 位 */
  function fmtAxis(v, step) {
    var dec = step >= 1 ? 0 : Math.min(4, Math.max(0, Math.ceil(-Math.log(step) / Math.LN10)));
    return v.toFixed(dec);
  }

  /* 涨跌色从 CSS 变量取，避免在 JS 里再抄一份色值 */
  var CHART_PALETTE = null;
  function chartColor(dir) {
    if (!CHART_PALETTE) {
      var cs = getComputedStyle(document.documentElement);
      CHART_PALETTE = {
        up: cs.getPropertyValue('--c-up').trim() || '#d0342c',
        down: cs.getPropertyValue('--c-down').trim() || '#178045',
        flat: cs.getPropertyValue('--c-ink-2').trim() || '#6e6e6e'
      };
    }
    return CHART_PALETTE[dir] || CHART_PALETTE.flat;
  }

  function fmtVal(v) {
    if (v >= 100) return v.toFixed(2);
    return v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  }

  /* 百分比文本：固定两位小数，正数带 +、负数用 U+2212（与提示框一致） */
  function pctText(chg) {
    return (chg > 0 ? '+' : (chg < 0 ? '\u2212' : '')) + Math.abs(chg).toFixed(2) + '%';
  }

  /* ---------------- 行情卡：可缩放 + 可拖动的滑动窗口（2026-12-02 改） ----------------
     每张卡维护 {start, span}：span = 窗口覆盖的点数（含两端），start = 窗口左端下标。
     默认 span = 最近 12 个月；拖动平移 start，滚轮缩放 span（以鼠标横向位置为锚点）。
     缩放边界：最少 MIN_SPAN 个点（最近 5 个交易日）、最多 pts.length（全部数据，约一年）。
     缩放或拖动后 y 轴按窗口内极值重算；横轴粒度随 span 变化：日（MM-DD）→ 半月 → 月（N月）。 */
  var SERIES = {};                 // key -> {s, pts, start, span}
  var CARD_W = 300, CARD_H = 104, PADL = 3, PADR = 3, PADT = 8, PADB = 10;
  var MIN_SPAN = 5;                // 最近 5 个交易日，不能再放大
  var DEFAULT_MONTHS = 12;         // 默认展示最近 12 个月（数据不足 12 个月时=全部）
  var ZOOM_IN = 0.85, ZOOM_OUT = 1.18;

  function mmdd(d) { return d.slice(5); }

  /* 找出 >= 指定日期的第一个下标 */
  function indexFrom(pts, from) {
    for (var i = 0; i < pts.length; i++) if (pts[i].d >= from) return i;
    return 0;
  }

  /* 往前推 n 个日历月，月末自动收敛（5-31 往前 3 月 → 2-28/29） */
  function shiftMonths(iso, months) {
    var y = parseInt(iso.slice(0, 4), 10),
        m = parseInt(iso.slice(5, 7), 10) - 1,
        day = parseInt(iso.slice(8, 10), 10);
    var base = new Date(Date.UTC(y, m - months, 1));
    var ty = base.getUTCFullYear(), tm = base.getUTCMonth();
    var dim = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
    var td = Math.min(day, dim);
    return ty + '-' + (tm < 9 ? '0' : '') + (tm + 1) + '-' + (td < 10 ? '0' : '') + td;
  }

  /* 默认窗口：最近 N 个月，右端贴最新一点 */
  function defaultWindow(pts) {
    var n = pts.length;
    if (n <= MIN_SPAN) return { start: 0, span: n };
    var from = shiftMonths(pts[n - 1].d, DEFAULT_MONTHS);
    var span = Math.max(MIN_SPAN, n - indexFrom(pts, from));
    return { start: n - span, span: span };
  }

  /* 以 anchorFrac（0..1，鼠标在画布上的横向位置）为锚点缩放；返回是否真的变了 */
  function zoomSeries(key, factor, anchorFrac) {
    var st = SERIES[key];
    if (!st) return false;
    var n = st.pts.length;
    var span = Math.round(st.span * factor);
    span = Math.max(Math.min(MIN_SPAN, n), Math.min(n, span));
    if (span === st.span) return false;
    var anchorIdx = st.start + (st.span - 1) * anchorFrac;
    var start = Math.round(anchorIdx - (span - 1) * anchorFrac);
    st.start = Math.max(0, Math.min(n - span, start));
    st.span = span;
    return true;
  }

  /* 把当前窗口画进卡片：SVG（线 + 面积 + 网格）、左右刻度、月份标签、端点、卡头数值 */
  function paintSeries(key) {
    var st = SERIES[key];
    if (!st) return;
    var card = document.querySelector('.chart-card[data-series="' + key + '"]');
    if (!card) return;
    var pts = st.pts;
    var n = pts.length;
    st.span = Math.max(Math.min(MIN_SPAN, n), Math.min(n, st.span));
    st.start = Math.max(0, Math.min(st.start, Math.max(0, n - st.span)));
    var view = pts.slice(st.start, st.start + st.span);
    if (!view.length) return;

    var vs = view.map(function (p) { return p.v; });
    var rng = niceRange(Math.min.apply(null, vs), Math.max.apply(null, vs));
    var cnt = view.length;
    var stepX = cnt > 1 ? (CARD_W - PADL - PADR) / (cnt - 1) : 0;
    var innerH = CARD_H - PADT - PADB;
    function xOf(i) { return PADL + stepX * i; }
    function yOf(v) { return PADT + innerH * (1 - (v - rng.lo) / (rng.hi - rng.lo)); }

    /* 卡头不随窗口变：大数字 = 最新收盘；
       大数字右侧 = 当日涨跌幅（最新收盘 vs 全序列前一个交易日，左侧带涨跌实心三角）；
       右上 = 年初至今（基准是 CSV 首行，上一年的最后一个交易日） */
    var first = view[0].v, last = view[cnt - 1].v;
    var ytdBase = pts[0].v, latest = pts[pts.length - 1].v;
    var chg = ytdBase ? (latest - ytdBase) / ytdBase * 100 : 0;
    var dir = chg > 0.0001 ? 'up' : (chg < -0.0001 ? 'down' : 'flat');
    var prevClose = n > 1 ? pts[n - 2].v : null;
    var dayChg = prevClose ? (latest - prevClose) / prevClose * 100 : null;
    var dayDir = dayChg == null ? 'flat' : (dayChg > 0.0001 ? 'up' : (dayChg < -0.0001 ? 'down' : 'flat'));
    var color = chartColor(dir);
    var gid = 'cg-' + key + '-' + st.start;

    var grid = '', ticks = '';
    rng.ticks.forEach(function (t, i) {
      var y = yOf(t);
      grid += '<line class="' + (i === 0 ? 'chart-base' : 'chart-grid') +
              '" x1="0" y1="' + y.toFixed(1) + '" x2="' + CARD_W + '" y2="' + y.toFixed(1) + '"></line>';
      ticks += '<span class="chart-tick" style="top:' + (y / CARD_H * 100).toFixed(2) + '%">' +
               esc(fmtAxis(t, rng.step)) + '</span>';
    });

    var d = '', areaEnd = 0;
    view.forEach(function (p, i) {
      d += (i ? ' L' : 'M') + xOf(i).toFixed(1) + ' ' + yOf(p.v).toFixed(1);
      areaEnd = i;
    });
    var area = d + ' L' + xOf(areaEnd).toFixed(1) + ' ' + (CARD_H - PADB) +
               ' L' + xOf(0).toFixed(1) + ' ' + (CARD_H - PADB) + ' Z';

    var canvas = card.querySelector('.chart-card__canvas');
    canvas.innerHTML =
      '<svg viewBox="0 0 ' + CARD_W + ' ' + CARD_H + '" preserveAspectRatio="none" role="img" ' +
        'aria-label="' + esc(st.s.label) + '走势">' +
        '<defs><linearGradient id="' + gid + '" x1="0" y1="0" x2="0" y2="1">' +
          '<stop offset="0" stop-color="' + color + '" stop-opacity="0.15"></stop>' +
          '<stop offset="1" stop-color="' + color + '" stop-opacity="0"></stop>' +
        '</linearGradient></defs>' +
        grid +
        '<path class="chart-area" d="' + area + '" fill="url(#' + gid + ')"></path>' +
        '<path class="chart-line is-' + dir + '" d="' + d + '"></path>' +
      '</svg>' +
      '<span class="chart-dot is-' + dir + '" style="left:' +
        (xOf(cnt - 1) / CARD_W * 100).toFixed(2) + '%;top:' +
        (yOf(last) / CARD_H * 100).toFixed(2) + '%"></span>' +
      '<span class="chart-card__guide"></span>' +
      '<span class="chart-card__hd is-' + dir + '"></span>' +
      '<div class="chart-card__tip"></div>';

    /* 悬停要用同一套几何，存起来；元素引用也存，避免每次 mousemove 重新查询 */
    st.geo = { stepX: stepX, cnt: cnt, rng: rng, innerH: innerH };
    st.els = {
      tip: card.querySelector('.chart-card__tip'),
      guide: card.querySelector('.chart-card__guide'),
      hd: card.querySelector('.chart-card__hd')
    };

    card.querySelector('.chart-card__ticks').innerHTML = ticks;

    /* 横轴：粒度跟着窗口宽度走 —— 窄窗标交易日（MM-DD）、中等标半月、宽窗标月份；
       从右往左排布，右端恒标最新日期，标签之间至少留 46px 以免叠字。 */
    var labels = '';
    var wdays = view.length;
    var rightX = xOf(cnt - 1);
    /* 右端日期是右对齐的，它的中心在 rightX-16.5；按「标签中心距 >= 50px」判重叠即可 */
    var lastX = rightX - 17;
    /* 月份标签（「N月」约 22px）比日期标签（「MM-DD」约 33px）窄，全年视图可以排得更密 */
    var minGap = wdays > 100 ? 30 : 50;
    var marks = [];
    for (var mi = cnt - 2; mi >= 0; mi--) {
      var mp = view[mi];
      var mday = parseInt(mp.d.slice(8, 10), 10);
      var keep;
      if (wdays <= 26) keep = true;
      else if (wdays <= 100) keep = (mday <= 3 || (mday >= 14 && mday <= 17) ||
                                     mi === 0 || view[mi - 1].d.slice(0, 7) !== mp.d.slice(0, 7));
      else keep = (mi === 0 || view[mi - 1].d.slice(0, 7) !== mp.d.slice(0, 7));
      if (!keep) continue;
      var mx = xOf(mi);
      if (lastX - mx < minGap) continue;
      marks.unshift({ x: mx, text: wdays > 100 ? parseInt(mp.d.slice(5, 7), 10) + '月' : mmdd(mp.d) });
      lastX = mx;
    }
    marks.forEach(function (mk, mj) {
      var cls = 'chart-xlab', lx = mk.x;
      if (mj === 0 && mk.x < 18) { cls += ' is-start'; lx = 0; }
      labels += '<span class="' + cls + '" style="left:' + (lx / CARD_W * 100).toFixed(2) + '%">' +
                esc(mk.text) + '</span>';
    });
    /* 右端日期：贴着最右点右对齐，避免顶出卡片 */
    labels += '<span class="chart-xlab is-end" style="left:' +
              (rightX / CARD_W * 100).toFixed(2) + '%">' + esc(mmdd(view[cnt - 1].d)) + '</span>';
    card.querySelector('.chart-card__axis').innerHTML = labels;

    card.querySelector('.chart-card__value').textContent = fmtVal(latest);
    var dayEl = card.querySelector('.chart-card__stat--day b');
    var dayTri = card.querySelector('.chart-card__tri');
    dayEl.className = 'is-' + dayDir;
    dayEl.textContent = dayChg == null ? '\u2014' : pctText(dayChg);
    dayTri.className = 'chart-card__tri is-' + dayDir;
    var ytdEl = card.querySelector('.chart-card__stat--ytd b');
    ytdEl.className = 'is-' + dir;
    ytdEl.textContent = pctText(chg);
  }

  /* 拖动平移窗口起点；滚轮以鼠标位置为锚点缩放窗口宽度。
     缩放到上限/下限后不再拦截滚轮，让页面能继续正常滚动。 */
  function bindSeriesDrag(key) {
    var card = document.querySelector('.chart-card[data-series="' + key + '"]');
    if (!card) return;
    var canvas = card.querySelector('.chart-card__canvas');
    if (!canvas) return;
    var drag = null;

    function onMove(e) {
      if (!drag) return;
      var st = SERIES[key];
      var rect = canvas.getBoundingClientRect();
      var stepX = rect.width / (st.span - 1 || 1);
      var shift = Math.round((e.clientX - drag.x) / (stepX || 1));
      var next = Math.max(0, Math.min(st.pts.length - st.span, drag.start - shift));
      if (next !== st.start) { st.start = next; paintSeries(key); }
    }
    function onUp() {
      if (!drag) return;
      drag = null;
      canvas.classList.remove('is-dragging');
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    }
    /* 悬停：吸附到最近的交易日，显示「日期 + 点位」，视觉沿用宏观卡的参考线 + 提示框 */
    function hideHover() {
      var st = SERIES[key];
      if (!st || !st.els) return;
      st.els.tip.style.opacity = '0';
      st.els.guide.style.opacity = '0';
      st.els.hd.style.opacity = '0';
    }
    function onHover(e) {
      if (drag) return;
      var st = SERIES[key];
      if (!st || !st.geo || !st.els) return;
      var r = canvas.getBoundingClientRect();
      var frac = (e.clientX - r.left) / (r.width || 1);
      frac = Math.max(0, Math.min(1, frac));
      var idx = Math.round(frac * (st.geo.cnt - 1));
      var p = st.pts[st.start + idx];
      if (!p) return;
      var gx = PADL + st.geo.stepX * idx;
      var gy = PADT + st.geo.innerH * (1 - (p.v - st.geo.rng.lo) / (st.geo.rng.hi - st.geo.rng.lo));
      var pctX = (gx / CARD_W * 100).toFixed(2) + '%';
      st.els.guide.style.left = pctX;
      st.els.guide.style.opacity = '0.9';
      st.els.hd.style.left = pctX;
      st.els.hd.style.top = (gy / CARD_H * 100).toFixed(2) + '%';
      st.els.hd.style.opacity = '1';
      var tip = st.els.tip;
      /* 当日涨跌幅：取全序列里该点的前一个交易日（即使它已滑出窗口） */
      var gi = st.start + idx;
      var prevV = gi > 0 ? st.pts[gi - 1].v : null;
      var chg = prevV ? (p.v - prevV) / prevV * 100 : null;
      var chgDir = chg == null ? 'flat' : (chg > 0.0001 ? 'up' : (chg < -0.0001 ? 'down' : 'flat'));
      var chgTxt = chg == null ? '' : ' <span style="color:' + chartColor(chgDir) + '">' +
                   pctText(chg) + '</span>';
      tip.innerHTML = '<b>' + esc(p.d.slice(5)) + '</b><br>' + esc(fmtVal(p.v)) + chgTxt;
      tip.style.opacity = '1';
      var px = gx / CARD_W * r.width, py = gy / CARD_H * r.height;
      var tw = tip.offsetWidth, th = tip.offsetHeight;
      var tx = px + 10, ty = py - th - 8;
      if (tx + tw > r.width - 2) tx = px - tw - 10;
      if (ty < 0) ty = Math.min(py + 12, Math.max(0, r.height - th - 2));
      tip.style.left = Math.max(0, Math.min(tx, Math.max(0, r.width - tw - 2))) + 'px';
      tip.style.top = ty + 'px';
    }
    canvas.addEventListener('mousemove', onHover);
    canvas.addEventListener('mouseleave', hideHover);

    canvas.addEventListener('pointerdown', function (e) {
      var st = SERIES[key];
      if (!st || st.pts.length <= st.span) return;
      drag = { x: e.clientX, start: st.start };
      hideHover();
      canvas.classList.add('is-dragging');
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      e.preventDefault();
    });
    canvas.addEventListener('wheel', function (e) {
      var st = SERIES[key];
      if (!st || st.pts.length <= MIN_SPAN) return;
      var rect = canvas.getBoundingClientRect();
      var frac = rect.width ? (e.clientX - rect.left) / rect.width : 0.5;
      frac = Math.max(0, Math.min(1, frac));
      var factor = e.deltaY < 0 ? ZOOM_IN : ZOOM_OUT;
      if (!zoomSeries(key, factor, frac)) return;
      e.preventDefault();
      paintSeries(key);
    }, { passive: false });
  }

  /* 一张行情卡：只在建卡时输出骨架，具体曲线由 paintSeries 画 */
  function chartCard(s) {
    var pts = s.points || [];
    if (!pts.length) {
      return '<div class="chart-card chart-card--empty">' +
               '<div class="chart-card__label">' + esc(s.label) + '</div>' +
               '<div class="chart-card__hint">暂无数据</div>' +
             '</div>';
    }
    var win = defaultWindow(pts);
    SERIES[s.key] = { s: s, pts: pts, start: win.start, span: win.span };
    return '<div class="chart-card" data-series="' + esc(s.key) + '">' +
             '<div class="chart-card__head">' +
               '<div class="chart-card__main">' +
                 '<div class="chart-card__label">' + esc(s.label) + '</div>' +
                 '<div class="chart-card__valrow">' +
                   '<span class="chart-card__value"></span>' +
                   '<span class="chart-card__stat chart-card__stat--day">' +
                     '<i class="chart-card__tri is-flat" aria-hidden="true"></i>' +
                     '<b class="is-flat"></b>' +
                   '</span>' +
                 '</div>' +
               '</div>' +
               '<div class="chart-card__stat chart-card__stat--ytd">年初至今<b class="is-flat"></b></div>' +
             '</div>' +
             '<div class="chart-card__plot">' +
               '<div class="chart-card__ticks"></div>' +
               '<div class="chart-card__canvas"></div>' +
             '</div>' +
             '<div class="chart-card__axis"></div>' +
           '</div>';
  }

  function paintAllSeries() {
    Object.keys(SERIES).forEach(function (k) {
      paintSeries(k);
      bindSeriesDrag(k);
    });
  }

  /* ---------------- 宏观：年度卡（2026-11-24 新增） ----------------
     与行情卡不是一类数据：年度序列、11 个点、单位万亿元，单独用宏观卡渲染，
     排在本页第一节「宏观经济」。
     链路：data/series/fai.csv → tools/build_charts.py → charts.json 的 macro 数组。
     points[].partial=true 表示「年内累计」（2026 为 1—10 月），与全年值不可直接比，
     用虚线段 + 空心端点区分；yoy 为统计局公布的同比（可比口径）。 */
  var MACRO_W = 900, MACRO_H = 232, MACRO_PADT = 26, MACRO_PADB = 10, MACRO_PADR = 26;

  /* SVG 呈现属性里写 var(--x) 兼容性不稳（旧内核当非法值丢掉），
     与 chartColor 同样的做法：从 :root 取一次 hex，注入到属性上 */
  var MACRO_TOKENS = null;
  function macroTokens() {
    if (!MACRO_TOKENS) {
      var cs = getComputedStyle(document.documentElement);
      MACRO_TOKENS = {
        line: cs.getPropertyValue('--c-line').trim() || '#e0e0e0',
        accent: cs.getPropertyValue('--c-accent').trim() || '#0066cc'
      };
    }
    return MACRO_TOKENS;
  }

  /* 把序列换算成绘图坐标：返回比例尺与取值范围，渲染与笔触共用一套几何 */
  function macroGeom(s) {
    var pts = s.points || [];
    var div = s.divisor || 1;
    var vs = pts.map(function (p) { return p.v / div; });
    var rng = niceRange(Math.min.apply(null, vs), Math.max.apply(null, vs), 6);
    var stepX = (MACRO_W - MACRO_PADR) / (pts.length > 1 ? pts.length - 1 : 1);
    var innerH = MACRO_H - MACRO_PADT - MACRO_PADB;
    return {
      pts: pts, div: div, rng: rng, stepX: stepX,
      xOf: function (i) { return stepX * i; },
      yOf: function (v) { return MACRO_PADT + innerH * (1 - (v - rng.lo) / (rng.hi - rng.lo)); }
    };
  }

  /* 2026/10 → 「2026 年 1—10 月累计」；纯年份返回空串 */
  function macroTag(d) {
    var m = /^(\d{4})\/(\d{1,2})$/.exec(d || '');
    return m ? (m[1] + ' 年 1—' + parseInt(m[2], 10) + ' 月累计') : '';
  }

  function macroCard(s) {
    var tk = macroTokens();
    var g = macroGeom(s);
    var pts = g.pts;
    if (!pts.length) return '';
    var last = pts[pts.length - 1];
    var lastV = last.v / g.div;
    var yoy = last.yoy;
    var dir = yoy > 0.0001 ? 'up' : (yoy < -0.0001 ? 'down' : 'flat');
    var yoyTxt = yoy == null ? '' : (yoy > 0 ? '+' : (yoy < 0 ? '\u2212' : '')) +
                 Math.abs(yoy).toFixed(1) + '%';

    var grid = '', tickHtml = '';
    g.rng.ticks.forEach(function (t, i) {
      var y = g.yOf(t);
      grid += '<line class="macro-card__grid" x1="0" y1="' + y.toFixed(1) +
              '" x2="' + MACRO_W + '" y2="' + y.toFixed(1) +
              '" stroke="' + tk.line + '" stroke-width="0.5" stroke-opacity="' +
              (i === 0 ? '0.9' : '0.7') + '" vector-effect="non-scaling-stroke"></line>';
      tickHtml += '<span class="macro-card__tick" style="top:' +
                  (y / MACRO_H * 100).toFixed(2) + '%">' + Math.round(t) + '</span>';
    });

    /* 折线：全年段实线，年内累计段虚线（不与全年值连成一条实线） */
    var solid = '', dash = '', lastSolid = 0;
    pts.forEach(function (p, i) {
      var cmd = (i ? ' L' : 'M') + g.xOf(i).toFixed(1) + ' ' + g.yOf(p.v / g.div).toFixed(1);
      if (i === 0) { solid = cmd; return; }
      if (p.partial) {
        dash = 'M' + g.xOf(i - 1).toFixed(1) + ' ' + g.yOf(pts[i - 1].v / g.div).toFixed(1) +
               cmd;
      } else {
        solid += cmd;
        lastSolid = i;
      }
    });
    var area = solid + ' L' + g.xOf(lastSolid).toFixed(1) + ' ' + (MACRO_H - MACRO_PADB) +
               ' L0 ' + (MACRO_H - MACRO_PADB) + ' Z';

    var dots = '';
    pts.forEach(function (p, i) {
      dots += '<span class="macro-card__dot' + (p.partial ? ' macro-card__dot--open' : '') +
              '" style="left:' + (g.xOf(i) / MACRO_W * 100).toFixed(3) + '%;top:' +
              (g.yOf(p.v / g.div) / MACRO_H * 100).toFixed(3) + '%"></span>';
    });

    var xHtml = '';
    pts.forEach(function (p, i) {
      xHtml += '<span class="macro-card__xt' + (p.partial ? ' is-last' : '') +
               '" style="left:' + (g.xOf(i) / MACRO_W * 100).toFixed(3) + '%">' +
               esc(p.d) + '</span>';
    });

    return '<div class="macro-card">' +
             '<div class="macro-card__head">' +
               '<div>' +
                 '<div class="macro-card__label">' + esc(s.label) + '</div>' +
                 '<div class="macro-card__value">' + lastV.toFixed(2) +
                   '<span class="u">' + esc(s.displayUnit || '') + '</span>' +
                 '</div>' +
               '</div>' +
               (yoyTxt ? '<div class="macro-card__stat">同比<b class="is-' + dir + '">' +
                         esc(yoyTxt) + '</b></div>' : '') +
             '</div>' +
             '<div class="macro-card__plot">' +
               '<div class="macro-card__y">' + tickHtml + '</div>' +
               '<div class="macro-card__canvas" data-macro="' + esc(s.key) + '">' +
                 '<svg viewBox="0 0 ' + MACRO_W + ' ' + MACRO_H + '" preserveAspectRatio="none" ' +
                   'role="img" aria-label="' + esc(s.label) + ' 走势，最新' +
                   esc(lastV.toFixed(2) + (s.displayUnit || '')) + '">' +
                   '<defs><linearGradient id="mg-' + esc(s.key) + '" x1="0" y1="0" x2="0" y2="1">' +
                     '<stop offset="0" stop-color="' + tk.accent + '" stop-opacity="0.10"></stop>' +
                     '<stop offset="1" stop-color="' + tk.accent + '" stop-opacity="0"></stop>' +
                   '</linearGradient></defs>' +
                   grid +
                   '<path d="' + area + '" fill="url(#mg-' + esc(s.key) + ')"></path>' +
                   '<path d="' + solid + '" fill="none" stroke="' + tk.accent + '" stroke-width="1.5" ' +
                     'stroke-linejoin="round" stroke-linecap="round" ' +
                     'vector-effect="non-scaling-stroke"></path>' +
                   (dash ? '<path d="' + dash + '" fill="none" stroke="' + tk.accent + '" ' +
                     'stroke-width="1.5" stroke-dasharray="3 3" stroke-linecap="round" ' +
                     'vector-effect="non-scaling-stroke"></path>' : '') +
                   '<line class="macro-card__guide" x1="0" y1="0" x2="0" y2="0" ' +
                     'stroke="' + tk.line + '" stroke-width="0.5" stroke-opacity="0" ' +
                     'vector-effect="non-scaling-stroke"></line>' +
                 '</svg>' +
                 dots +
                 '<div class="macro-card__tip"></div>' +
               '</div>' +
             '</div>' +
             '<div class="macro-card__x">' + xHtml + '</div>' +
             '<p class="macro-card__src">' +
               '<span>数据来源：' + esc(s.source || '国家统计局') + '</span>' +
               '<span class="macro-card__unit">单位：' + esc(s.displayUnit || '') + '</span>' +
             '</p>' +
           '</div>';
  }

  /* 悬停：按画笔区内的相对位置吸附到最近的年份点，弹出亿元原值与同比。
     几何在 viewBox 坐标里算，落位换算成像素（宽度随版心变化，不能用固定 px）。 */
  var MACRO_SERIES = {};
  function bindMacro() {
    Array.prototype.forEach.call(document.querySelectorAll('.macro-card__canvas'),
      function (host) {
        var s = MACRO_SERIES[host.getAttribute('data-macro')];
        if (!s) return;
        var g = macroGeom(s);
        var tip = host.querySelector('.macro-card__tip');
        var guide = host.querySelector('.macro-card__guide');
        var dots = host.querySelectorAll('.macro-card__dot');
        host.addEventListener('mousemove', function (e) {
          var r = host.getBoundingClientRect();
          var xv = (e.clientX - r.left) / (r.width || 1) * MACRO_W;
          var i = Math.max(0, Math.min(g.pts.length - 1, Math.round(xv / g.stepX)));
          var p = g.pts[i];
          var v = p.v / g.div;
          var x = g.xOf(i), y = g.yOf(v);
          guide.setAttribute('x1', x); guide.setAttribute('x2', x);
          guide.setAttribute('y1', MACRO_PADT - 10);
          guide.setAttribute('y2', MACRO_H - MACRO_PADB);
          guide.setAttribute('stroke-opacity', '0.8');
          Array.prototype.forEach.call(dots, function (d, k) {
            d.style.opacity = k === i ? '1' : '0.4';
          });
          var yoy = p.yoy;
          tip.innerHTML = '<b>' + esc(p.partial ? macroTag(p.d) : p.d + ' 年') + '</b><br>' +
                          Number(p.v).toLocaleString('en-US') + ' 亿元' +
                          (yoy == null ? '' : '<br><i>同比 ' +
                            (yoy > 0 ? '+' : (yoy < 0 ? '\u2212' : '')) +
                            Math.abs(yoy).toFixed(1) + '%</i>');
          tip.style.opacity = '1';
          var px = x / MACRO_W * r.width, py = y / MACRO_H * r.height;
          var tx = px + 12, ty = Math.max(0, py - 60);
          if (tx + tip.offsetWidth > r.width - 2) tx = px - tip.offsetWidth - 12;
          tip.style.left = Math.max(0, tx) + 'px';
          tip.style.top = ty + 'px';
        });
        host.addEventListener('mouseleave', function () {
          tip.style.opacity = '0';
          guide.setAttribute('stroke-opacity', '0');
          Array.prototype.forEach.call(dots, function (d) { d.style.opacity = '1'; });
        });
      });
  }

  function renderChartView() {
    if (!CHARTS) loadCharts();
    var body;
    if (!CHARTS) {
      body = '<div class="chart-empty">正在载入数据…</div>';
    } else if (!CHARTS.groups || !CHARTS.groups.length) {
      body = '<div class="chart-empty">暂时没有可用的行情数据。</div>';
    } else {
      /* 两节（2026-11-24 用户定，11-26 加二级分组）：
         宏观经济 = 宏观卡（两列网格里占一列）；金融数据 = 四个三列分组。
         两节之间由 .chart-head--sec 的上边距留出一段空白。 */
      var macroHtml = '';
      if (CHARTS.macro && CHARTS.macro.length) {
        CHARTS.macro.forEach(function (m) { MACRO_SERIES[m.key] = m; });
        macroHtml = '<div class="chart-head">' +
                      '<h2 class="chart-head__title">宏观经济</h2>' +
                    '</div>' +
                    '<div class="charts">' + CHARTS.macro.map(macroCard).join('') + '</div>';
      }
      var groupsHtml = '';
      (CHARTS.groups || []).forEach(function (g) {
        groupsHtml += '<h3 class="chart-group__title">' + esc(g.name) + '</h3>' +
                      '<div class="charts charts--3">' +
                        g.series.map(chartCard).join('') +
                      '</div>';
      });
      body = macroHtml +
             '<div class="chart-head chart-head--sec">' +
               '<h2 class="chart-head__title">金融数据</h2>' +
             '</div>' + groupsHtml;
    }
    app.innerHTML = '<div class="main main--single">' +
                      '<div class="feed" id="feed">' + body + '</div>' +
                    '</div>';
    paintAllSeries();
    bindMacro();
  }

  /* ---------------- 总览页 ---------------- */
  function renderOverview() {
    /* 「数据」是图表页，不参与晨报/文章混排（2026-11-22 新增） */
    if (state.section === 'charts') {
      state.sourcePicker = false;
      document.body.classList.remove('source-picker-open');
      renderChartView();
      return;
    }
    var q = state.q;
    var srcName = state.source === 'all' ? null : state.source;
    var rows = [];
    /* 晨报是页面级筛选，只留晨报期次；导入的新闻文章不进这个池子。 */
    var reportsOnly = state.section === REPORT_CHIP;
    /* 只有停在「行业」上时二级类才生效，别的板块一律当作未筛 */
    var subFilter = state.section === 'industry' ? (state.sub || '') : '';
    /* 2026-12-06 用户定：晨报只待在「晨报」标签里。
       板块标签（宏观/股市/…）只出该板块的文章；晨报是整期内容，按板块拆散到各标签里，
       既让同一条资讯在多个位置重复，也让板块页混着两种卡片、读起来是两套东西。 */
    var metas = METAS.filter(function (m) {
      if (reportsOnly && m.kind === 'a') return false;
      if (isBoardFilter()) {
        if (m.kind !== 'a') return false;
        if (m.section !== state.section) return false;
        if (subFilter && (m.sub || '') !== subFilter) return false;
      }
      return !srcName || m.source === srcName;
    });

    if (q) {
      /* 检索态：晨报与文章一起匹配，命中结果按日期倒序混排 */
      var found = [];
      var db = SEARCH_DB;
      var repPool = db ? db.reports : REPORTS;
      /* 板块标签下只检索文章：列表里既然不再出现晨报，命中结果也不该冒晨报期卡。 */
      if (!isBoardFilter()) {
        repPool.forEach(function (r) {
          if (srcName && !sourceMatches(r, srcName)) return;
          var secs = filterReport(r, q);
          if (!secs) return;
          found.push({ date: r.date, html: reportCard(r, secs, 'full') });
        });
      }
      if (!reportsOnly) {
        /* 合并索引里的文章：只存正文块文本，够检索与出卡，不含图片/加粗等渲染细节 */
        var artPool = db ? db.articles : null;
        if (artPool) {
          artPool.forEach(function (m) {
            if (srcName && m.source !== srcName) return;
            if (isBoardFilter() && m.section !== state.section) return;
            if (subFilter && (m.sub || '') !== subFilter) return;
            var hit = [];
            (m.texts || []).forEach(function (t) {
              if (t && t.toLowerCase().indexOf(q) >= 0) hit.push(t);
            });
            /* 标题与摘要也参与匹配（2026-12-04）：只搜正文时，「标题里有、正文换了措辞」
               的文章会搜不到，看起来像检索失灵。正文无命中但标题/摘要命中时，
               用摘要当命中行，卡片才不至于空着。 */
            if (!hit.length) {
              var tHit = (m.title || '').toLowerCase().indexOf(q) >= 0;
              var eHit = (m.excerpt || '').toLowerCase().indexOf(q) >= 0;
              if (!tHit && !eHit) return;
              hit.push(m.excerpt || m.title || '');
            }
            var card = {
              id: m.id,
              href: '#/a/' + m.id,
              title: m.title,
              source: m.source,
              date: (m.publishedAt || '').slice(0, 10),
              weekday: weekdayName(m.publishedAt),
              sourceUrl: m.url,
              tags: displayTags(m),
              sections: [{ key: m.section || 'body',
                           name: m.sectionName || '正文',
                           kind: 'list',
                           items: hit.slice(0, 8) }]
            };
            found.push({ date: card.date, html: reportCard(card, card.sections, 'full') });
          });
        } else {
          ARTMETA.forEach(function (m) {
            if (srcName && m.source !== srcName) return;
            if (isBoardFilter() && m.section !== state.section) return;
            if (subFilter && (m.sub || '') !== subFilter) return;
            var a = ARTICLES[m.id];
            if (!a) return;
            var hit2 = [];
            a.blocks.forEach(function (b) {
              if (b.type === 'img') return;
              var tx = b.text || '';
              if (!tx) return;
              if (tx.toLowerCase().indexOf(q) >= 0) hit2.push(tx);
            });
            if (!hit2.length) {
              var tHit2 = (a.title || '').toLowerCase().indexOf(q) >= 0;
              var eHit2 = (a.excerpt || '').toLowerCase().indexOf(q) >= 0;
              if (!tHit2 && !eHit2) return;
              hit2.push(a.excerpt || a.title || '');
            }
            var card2 = {
              id: a.id,
              href: '#/a/' + a.id,
              title: a.title,
              source: a.source,
              date: (a.publishedAt || '').slice(0, 10),
              weekday: weekdayName(a.publishedAt),
              sourceUrl: a.url,
              tags: displayTags(a),
              sections: [{ key: m.section || 'body',
                           name: m.sectionName || '正文',
                           kind: 'list',
                           items: hit2.slice(0, 8) }]
            };
            found.push({ date: card2.date, html: reportCard(card2, card2.sections, 'full') });
          });
        }
      }
      found.sort(function (x, y) {
        if (x.date === y.date) return 0;
        return x.date < y.date ? 1 : -1;
      });
      found.forEach(function (x) { rows.push(x.html); });
    } else {
      /* 「全部」是晨报与文章按日期混排，「晨报」只过期卡；板块标签里只有文章。
         二级筛选与板块筛选都把窗口放到全量：原先只在前 10 条里找，命中少、日期又早
         的板块会被整体截掉 —— 2026-11-22 实测「投资」只有 1 篇（排第 34 位），
         点进去一片空白，看起来像板块没内容，其实是没被取到窗口里。 */
      var pool = (subFilter || isBoardFilter()) ? metas : metas.slice(0, state.limit);
      pool.forEach(function (m) {
        if (m.kind === 'a') {
          if (isBoardFilter() && m.section !== state.section) return;
          if (subFilter && (m.sub || '') !== subFilter) return;
          var art = LIGHT[m.id];
          if (!art) return;
          rows.push(reportCard(art, art.sections, 'compact'));
          return;
        }
        /* 点过详情的期已缓存全文，优先用全文；首屏用内联的轻量卡 */
        var r = CACHE[m.id] || LIGHT[m.id];
        if (!r) return;
        /* 板块标签里走不到这里（metas 已只留文章）；晨报期卡只在「全部 / 晨报」出现，
           卡内仍按板块分行带标签（PREVIEW 那几块各出一条）。 */
        var preview = PREVIEW.map(function (k) { return findByKey(r, k); })
                            .filter(Boolean);
        rows.push(reportCard(r, preview, 'compact'));
      });

    }

    var hitInfo = '';
    /* 板块摘要：只在板块页、非检索态出现，排在新闻列表最上面。
       首次进入时数据未到（boardAbstractHtml 返回空），这里先发起加载，
       加载完成后会重渲染一次。 */
    if (isBoardFilter() && !q) loadBoardAbstracts();
    var boardAbs = q ? '' : boardAbstractHtml();
    if (q && rows.length) {
      hitInfo = '<div class="hitbar">「' + esc(q) + '」的检索结果</div>';
    }

    /* 总数决定「加载更多」还剩多少：板块筛选的池子已经是「该板块文章」，直接取池子长度；
       晨报筛选要看全量期数，混排态才是晨报加文章的合计；按来源筛选以该来源条数为准。 */
    var total = (srcName || isBoardFilter()) ? metas.length
                : (reportsOnly ? Math.max(metas.length, REPORT_TOTAL)
                               : Math.max(metas.length, TOTAL));
    /* 二级筛选与板块筛选都已把窗口放全，没有「还有更多」可点 */
    var fullWindow = !!subFilter || isBoardFilter();
    var shownN = fullWindow ? total : Math.min(state.limit, total);
    var hasMore = fullWindow ? false : (shownN < total);
    /* 「已显示至」要指向真正出现在屏幕上的最后一条：按板块/来源筛选时，
       窗口位置上那一期可能整期都被过滤掉，直接取 metas 下标会显示一个
       根本没渲染的日期。晨报看 boardKeys，文章看 section。 */
    var lastDate = '';
    if (isBoardFilter() || srcName) {
      for (var li = metas.length - 1; li >= 0; li--) {
        var lm = metas[li];
        if (srcName && lm.source !== srcName) continue;
        if (isBoardFilter()) {
          var hitSec = lm.kind === 'a'
            ? lm.section === state.section
            : (lm.boardKeys || []).indexOf(state.section) >= 0;
          if (!hitSec) continue;
          /* 期里有行业板块不等于有这一类，否则「已显示至」会报一个屏幕上没有的日期 */
          if (!metaHasSub(lm, subFilter)) continue;
        }
        lastDate = lm.date;
        break;
      }
    } else {
      lastDate = (metas[Math.min(shownN, metas.length) - 1] || {}).date || '';
    }

    /* 搜索只覆盖已载入的期：还有期没载入时给一个显式入口 */
    /* 合并检索索引已含全部期次，此时不存在「未载入」，旧提示不再出现 */
    var unloaded = SEARCH_DB ? 0 : Math.max(0, total - REPORTS.length);

    /* 板块筛选/二级筛选本来就是全量窗口，底部不该再挂一个禁用的「加载更多」——
       文案与旁边的「已全部加载」自相矛盾（2026-11-22 一并收拾）。 */
    var moreBlock = q ? '' :
      (fullWindow
        ? '<div class="load-more-wrap"><div class="load-more__hint">已全部加载</div></div>'
        : '<div class="load-more-wrap">' +
            (hasMore
              ? '<button class="load-more" type="button">加载更多</button>'
              : (state.limit > INITIAL_LIMIT
                  ? '<button class="load-more load-more--collapse" type="button">收起</button>'
                  : '<button class="load-more" type="button" disabled aria-disabled="true">' +
                    '加载更多</button>')) +
            '<div class="load-more__hint">' +
              (hasMore ? '已显示至 ' + lastDate : '已全部加载') +
            '</div>' +
          '</div>');

    var feed;
    if (rows.length) {
      var searchMore = (q && unloaded > 0)
        ? '<div class="hitbar">更早期次还未载入' +
          '<button class="load-more" type="button" data-loadall="1">载入后重新检索</button></div>'
        : '';
      feed = boardAbs + hitInfo + searchMore + rows.join('<div class="card-divider"></div>') + moreBlock;
    } else {
      var emptyHint = q
        ? '「' + esc(q) + '」未命中任何条目，换个关键词试试'
        : (subFilter
            ? '「行业 · ' + esc(subFilter) + '」暂无资讯，换个分类看看'
            : (srcName ? '「' + esc(srcName) + '」暂无更多资讯'
                       : (isBoardFilter() ? '该板块暂无文章，换个板块看看' : '切换上方板块试试')));
      feed = boardAbs + '<div class="empty">没有匹配的资讯' +
        '<div class="empty__hint">' + emptyHint + '</div>' +
        ((q && unloaded > 0)
          ? '<div class="empty__hint">' +
            '<button class="load-more" type="button" data-loadall="1">载入更早期次后重新检索</button>' +
            '</div>'
          : '') +
        '</div>';
    }

    app.innerHTML =
      '<div class="main">' +
        '<div class="feed" id="feed">' + feed + '</div>' +
        '<aside class="aside">' + sourceCard() + '</aside>' +
      '</div>' + sourceModal();
    document.body.classList.toggle('source-picker-open', !!state.sourcePicker);
    if (state.sourcePicker) {
      var sm = document.getElementById('sourceModal');
      if (sm) {
        sm.classList.add('is-open');
        sm.setAttribute('aria-hidden', 'false');
      }
    }
  }


  /* ---------------- 详情页 ---------------- */
  function detailSection(s, idx) {
    var html = '<section class="section" id="sec-' + esc(s.key) + '" data-sec="' + esc(s.key) + '">' +
                 '<h2 class="section__tag">' + esc(s.name) + '</h2>';

    if (s.kind === 'quotes') {
      /* 行情卡已移到「数据」栏目（2026-11-22），详情页只列国内/国外明细 */
      if (s.groups) {
        s.groups.forEach(function (g) {
          html += '<div class="subgroup"><div class="subgroup__name">' + esc(g.name) + '</div>' +
                  itemList(g.items) + '</div>';
        });
      }
      /* 没有分组时，板块级 items 必须直接列出（2026-10-25 曾整块空白） */
      if (s.items && s.items.length) {
        html += itemList(s.items);
      }
    } else if (s.key === 'industry') {
      /* 行业板块在详情页按二级类分小标题罗列：一期可能跨 4-5 类，
         平铺一长串序号看不出结构。顺序跟随 SUBS（粗到细），不按出现顺序。 */
      html += industryGroups(s);
    } else {
      html += itemList(s.items || []);
    }
    return html + '</section>';
  }

  /* 详情页的行业板块：按二级类分组，空类不出 */
  function industryGroups(s) {
    var items = s.items || [];
    if (!items.length) return '';
    var order = SUB_ORDER.slice();
    items.forEach(function (it) {
      var sub = itemSub(it);
      if (sub && order.indexOf(sub) < 0) order.push(sub);
    });
    var html = '';
    order.forEach(function (sub) {
      var list = items.filter(function (it) { return itemSub(it) === sub; });
      if (!list.length) return;
      html += '<div class="subgroup">' +
                '<div class="subgroup__name">' + esc(sub) + '</div>' +
                itemList(list) +
              '</div>';
    });
    return html;
  }

  function renderDetail(r) {
    var head = '<div class="article__head">' +
                 '<h1 class="article__title">' + esc(r.title) + '</h1>' +
                 '<div class="article__meta">' +
                   '<span class="article__source">' + esc(r.source) +
                     (r.date ? ' · ' + esc(r.date) + (r.weekday ? ' ' + esc(r.weekday) : '') : '') +
                   '</span>' +
                   (r.sourceUrl
                     ? '<a class="card__url" href="' + esc(r.sourceUrl) + '" target="_blank" rel="noopener">查看原文</a>'
                     : '<span class="card__url">查看原文</span>') +
                 '</div>' +
               '</div>';

    var toc = '<div class="toc__card">' +
                '<div class="toc__title">本文板块</div>' +
                r.sections.map(function (s) {
                  return '<button class="toc__row" type="button" data-toc="' + esc(s.key) + '">' +
                           '<span>' + esc(s.name) + '</span>' +
                         '</button>';
                }).join('') +
              '</div>';

    app.innerHTML =
      '<div class="article">' +
        '<div class="article__col">' + head +
          r.sections.map(detailSection).join('') +
        '</div>' +
        '<div class="toc">' + toc + '</div>' +
      '</div>';
  }

  /* ---------------- 单篇文章 ---------------- */
  function loadArticle(id) {
    if (ARTICLES[id]) return Promise.resolve(ARTICLES[id]);
    return fetchJSON(DATA_ROOT + 'articles/' + encodeURIComponent(id) + '.json')
      .then(function (a) { ARTICLES[id] = a; return a; });
  }

  /* 导入媒体并进来源列表：晨报来源在前，外部媒体随后，「其他晨报源」始终压尾 */
  function mergeSources(names) {
    var all = null;
    var list = [];
    var tail = [];
    SOURCES.forEach(function (x) {
      if (x.all) all = x;
      else if (x.external) tail.push(x);
      else list.push(x);
    });
    names.forEach(function (name) {
      if (!name) return;
      var exists = list.some(function (x) { return x.name === name; });
      if (!exists) list.push({ name: name });
    });
    /* 机构按拼音首字母排，「全部来源」固定在顶部 */
    var coll = new Intl.Collator('zh-CN');
    list.sort(function (a, b) { return coll.compare(a.name, b.name); });
    SOURCES = (all ? [all] : []).concat(list, tail);
  }

  /* 延伸阅读的判定，两级（2026-11-23 用户定）：
     ① 文章 JSON 带 related（人工语义匹配，按内容相近排序，不依赖关键词）——直接按
        列表顺序展示，最多 5 条；这是每次导入后必做的分析。
     ② 没人工标的文章回落到旧启发式：板块一致 + 主体实体有交集，交集多者在前。
        只按「最近」罗列会把无关报道排在一起，所以不按时间。 */
  function relatedHtml(cur) {
    var pool = [];
    var hand = cur.related || [];
    for (var h = 0; h < hand.length && pool.length < 5; h++) {
      if (hand[h] === cur.id) continue;
      for (var k = 0; k < ARTMETA.length; k++) {
        if (ARTMETA[k].id === hand[h]) { pool.push({ m: ARTMETA[k] }); break; }
      }
    }
    if (!pool.length) {
      var mine = cur.entities || [];
      if (mine.length) {
        ARTMETA.forEach(function (x) {
          if (x.id === cur.id) return;
          if (x.section !== cur.section) return;
          var theirs = x.entities || [];
          var hit = 0;
          for (var k2 = 0; k2 < theirs.length; k2++) {
            if (mine.indexOf(theirs[k2]) >= 0) hit++;
          }
          if (hit) pool.push({ m: x, hit: hit });
        });
      }
      pool.sort(function (a, b) {
        if (a.hit !== b.hit) return b.hit - a.hit;
        return a.m.date < b.m.date ? 1 : -1;
      });
      pool = pool.slice(0, 5);
    }
    var rows = pool.length
      ? pool.map(function (x, i) {
          /* 序号单独成 span：用 Inter 等宽数字，跟标题的衬线字拉开层次。
             不能被 .toc__row--news span 的 2 行截断规则套住，见 style.css 里
             .toc__row--news > .toc__idx 的说明。 */
          return '<a class="toc__row toc__row--news" href="#/a/' + esc(x.m.id) + '">' +
                 '<span class="toc__idx">' + (i + 1) + '</span>' +
                 '<span>' + esc(x.m.title) + '</span></a>';
        }).join('')
      : '<div class="toc__row toc__row--empty"><span>暂无延伸阅读</span></div>';
    return '<div class="toc"><div class="toc__card">' +
             '<div class="toc__title">延伸阅读</div>' + rows +
           '</div></div>';
  }

  /* 段内强调：块带 runs 时按片段渲染，老文章没有 runs 就走纯文本。
     公众号的加粗是 inline style 而不是 <strong>，解析时已抽成 runs
     （见 tools/import_article.py 的 runs_from_html），这里只负责还原。 */
  function inlineHtml(b) {
    /* 参考文献块可带 href：转载文（中国数字时代收录的、已被下架的原稿）的
       「原载于哪家、原文在哪」必须给出可点的入口，否则读者无从核对
       （2026-12-05 用户给出《猪无所依》原文链接后定）。
       视觉与图注链接同档：下划线示意可点，不另起色。 */
    if (b.type === 'ref' && b.href) {
      return '<a class="art-ref-link" href="' + esc(b.href) +
             '" target="_blank" rel="noopener noreferrer">' + esc(b.text) + '</a>';
    }
    if (!b.runs || !b.runs.length) return esc(b.text);
    return b.runs.map(function (r) {
      return r.b ? '<strong>' + esc(r.t) + '</strong>' : esc(r.t);
    }).join('');
  }

  /* 图集切到第 i 张：改 data-i + 位移轨道 + 换图注 + 更新计数与按钮态。
     slide 宽由 CSS 100% 决定，用 translateX(-i*100%) 整体平移。 */
  function galleryGo(gal, i) {
    var cnt = parseInt(gal.getAttribute('data-count'), 10) || 0;
    if (!cnt) return;
    i = Math.max(0, Math.min(cnt - 1, i));
    gal.setAttribute('data-i', i);
    var track = gal.querySelector('.gallery__track');
    if (track) track.style.transform = 'translateX(' + (-i * 100) + '%)';
    var caps = gal.querySelectorAll('.gallery__cap');
    for (var k = 0; k < caps.length; k++) {
      caps[k].classList.toggle('is-on', parseInt(caps[k].getAttribute('data-i'), 10) === i);
    }
    var cur = gal.querySelector('.gallery__cur');
    if (cur) cur.textContent = i + 1;
    var prev = gal.querySelector('.gallery__nav--prev');
    var next = gal.querySelector('.gallery__nav--next');
    if (prev) prev.disabled = (i === 0);
    if (next) next.disabled = (i === cnt - 1);

    /* 横向轨道里只有「当前那张」在视口内，浏览器对落在轨道外的 slide 不触发
       懒加载 —— 切过去瞬间才开始下载，会白闪一下。这里把当前张及前后各一张
       的加载提前到切张时做（eager），已加载过的不重复设。 */
    var slides = gal.querySelectorAll('.gallery__slide');
    for (var s = 0; s < slides.length; s++) {
      if (Math.abs(s - i) > 1) continue;
      var im = slides[s].querySelector('img');
      if (im && im.getAttribute('loading') === 'lazy') im.setAttribute('loading', 'eager');
    }
  }

  /* 图注只显示当前那张，直接切会让「图注区高度」跟着字多字少变，
     下面的正文就上下跳。这里把所有图注临时摊开量一遍，取最高那条钉成
     min-height，之后无论切到哪张都不动。窗口宽度变了行数会变，resize 再量。 */
  function galleryFit(gal) {
    var box = gal.querySelector('.gallery__caps');
    if (!box) return;
    var caps = box.querySelectorAll('.gallery__cap');
    if (!caps.length) return;
    var saved = [];
    for (var k = 0; k < caps.length; k++) {
      saved.push(caps[k].style.display);
      caps[k].style.display = 'block';
    }
    var max = 0;
    for (var j = 0; j < caps.length; j++) {
      if (caps[j].offsetHeight > max) max = caps[j].offsetHeight;
    }
    for (var m = 0; m < caps.length; m++) caps[m].style.display = saved[m];
    box.style.minHeight = max ? max + 'px' : '';
  }

  /* 图集临近视口时，把剩下的图一次性提权为 eager。
     轨道里图片横向排在视口外，浏览器的懒加载只会挑「可见」的下载；用户连点
     下一张时，后一张往往还没开始下载，就会看到白底。提前整体拉一遍最省心：
     相册图都在 100KB 量级，10 张一次也只在真正要看的文章里发生。 */
  function watchGallery(gal) {
    var fire = function () {
      var imgs = gal.querySelectorAll('.gallery__slide img');
      for (var i = 0; i < imgs.length; i++) {
        if (imgs[i].getAttribute('loading') === 'lazy') imgs[i].setAttribute('loading', 'eager');
      }
    };
    if (!('IntersectionObserver' in window)) { fire(); return; }
    var io = new IntersectionObserver(function (ents) {
      for (var i = 0; i < ents.length; i++) {
        if (ents[i].isIntersecting) { fire(); io.disconnect(); return; }
      }
    }, { rootMargin: '400px 0px' });
    io.observe(gal);
  }

  function renderArticle(a) {
    var meta = [];
    /* 来源只标机构（2026-11-19 用户定）：有机构就不显示作者，作者仅作机构缺失时的兜底 */
    if (a.source) meta.push(a.source);
    else if (a.author) meta.push(a.author);
    if (a.publishedAt) meta.push(a.publishedAt + ' ' + weekdayName(a.publishedAt));

    var body = a.blocks.map(function (b, bi) {
      /* 序号型小标题（2026-12-15 用户要求）：原文「01 / 增长极」是两个相邻 h2，
         分两行渲染层级感差且序号独占一行很空。纯序号 h2 且下一块也是 h2 时，
         把序号变成下一块标题的行内前缀，两者同行展示。 */
      if (b.type === 'h2' && /^\d{1,2}$/.test(b.text.trim()) &&
          a.blocks[bi + 1] && a.blocks[bi + 1].type === 'h2') {
        return '';  /* 序号由下一块的 h2 分支吸收 */
      }
      if (b.type === 'h2') {
        var num = '';
        var prev = a.blocks[bi - 1];
        if (prev && prev.type === 'h2' && /^\d{1,2}$/.test(prev.text.trim())) {
          num = '<span class="art-h2__num">' + esc(prev.text.trim()) + '</span>';
        }
        return '<h2 class="art-h2' + (num ? ' art-h2--numbered' : '') + '"' +
          (b.color ? ' style="color:' + esc(b.color) + '"' : '') + '>' +
          num + esc(b.text) + '</h2>';
      }
      if (b.type === 'img') {
        /* b.href：图注本身是某个外部页面的入口（DW 视频块 —— 站内只有封面图，
           图注文字挂视频页链接）。只包图注文字、不包图片，避免点图跳走；
           target=_blank + rel=noopener 因为这是站外地址。 */
        var capHtml = '';
        if (b.caption) {
          capHtml = b.href
            ? '<a class="art-cap-link" href="' + esc(b.href) + '" target="_blank" rel="noopener noreferrer">' +
                esc(b.caption) + '</a>'
            : esc(b.caption);
          capHtml = '<figcaption>' + capHtml + '</figcaption>';
        }
        /* imgAlign:'left' —— 仅三折人生（2026-11-19 用户定）：其余文章配图保持居中。
           靠左时 figure 的 margin-left 归零、右侧留白，宽度 max-width（如 70%）不变。
           b.align:'left' —— 单张图靠左（2026-12-12 用户定，用于章节序号图），
           与整篇级别的 imgAlign 互不影响。 */
        var figCls = 'art-figure' +
          ((a.imgAlign === 'left' || b.align === 'left') ? ' art-figure--left' : '');
        return '<figure class="' + figCls + '"' +
          (b.width ? ' style="max-width:' + esc(b.width) + '"' : '') + '>' +
          '<img src="' + esc((window.__IMG_BASE__ || '') + b.src) + '" alt="' + esc(b.caption || '') + '" loading="lazy">' +
          capHtml +
          '</figure>';
      }
      /* 图集：按 DW 原文的相册形态做左右切换（2026-11-12 用户要求）。
         一次性渲染全部 slide、用 CSS 位移切换，比每次改 src 更稳：
         来回切换不会闪白，预加载也更自然。计数器「n / N」与左右按钮常驻，
         只有 1 张时不显示按钮（避免退化图片还挂着无效控件）。

         文字按原文的 slide 结构：每张图各带「短标题 + 长图注 + 图像来源」三段，
         没有整个图集共享的抬头（2026-11-13 用户指出——原文第 1 张的「双十一购物节：
         中国消费者不再狂欢 + 从光棍节到剁手节…」就是这张图自己的标题与图注，
         不是相册标题）。 */
      if (b.type === 'gallery') {
        var gs = b.images || [];
        if (!gs.length) return '';
        var many = gs.length > 1;
        var slides = gs.map(function (im, gi) {
          /* 首两张不要 lazy：第一张是落地就看的，第二张是「下一张」的高频目标，
             提前下好，切过去才不会白闪。其余交给 galleryGo 在临近时提权。 */
          return '<div class="gallery__slide" data-i="' + gi + '">' +
                   '<img src="' + esc((window.__IMG_BASE__ || '') + im.src) + '" alt="' +
                     esc(im.title || im.caption || '') + '"' + (gi > 1 ? ' loading="lazy"' : '') + '>' +
                 '</div>';
        }).join('');
        var caps = gs.map(function (im, gi) {
          var credit = im.credit
            ? '<span class="gallery__credit">图像来源: ' + esc(im.credit) + '</span>'
            : '';
          return '<div class="gallery__cap' + (gi ? '' : ' is-on') + '" data-i="' + gi + '">' +
                   (im.title ? '<span class="gallery__cap-title">' + esc(im.title) + '</span>' : '') +
                   (im.caption ? '<span class="gallery__cap-text">' + esc(im.caption) + '</span>' : '') +
                   credit +
                 '</div>';
        }).join('');
        return '<section class="gallery" data-count="' + gs.length + '" data-i="0"' +
                 (b.name ? ' aria-label="图集：' + esc(b.name) + '"' : '') + '>' +
                 '<div class="gallery__stage">' +
                   '<div class="gallery__track">' + slides + '</div>' +
                   (many
                     ? '<button class="gallery__nav gallery__nav--prev" type="button" aria-label="上一张">‹</button>' +
                       '<button class="gallery__nav gallery__nav--next" type="button" aria-label="下一张">›</button>' +
                       '<div class="gallery__count"><span class="gallery__cur">1</span> / ' + gs.length + '</div>'
                     : '') +
                 '</div>' +
                 '<div class="gallery__caps">' + caps + '</div>' +
               '</section>';
      }
      /* 二级小标题（2026-12-06）：原文有「章 → 节」两级标题时，节落 h3，
         样式见 style.css 的 .art-h3（比 .art-h2 小一档）。 */
      if (b.type === 'h3') return '<h3 class="art-h3">' + esc(b.text) + '</h3>';
      if (b.type === 'quote') return '<blockquote class="art-quote">' + esc(b.text) + '</blockquote>';
      /* 署名行（文｜作者）：原文是灰色小字，站内按辅助文字这一档渲染（2026-12-03 用户指出）。
         不并进 ref —— ref 是参考文献/免责声明的紧凑行距，署名夹在导语与正文之间需要正常段距。 */
      if (b.type === 'byline') return '<p class="art-byline">' + inlineHtml(b) + '</p>';
      /* 参考文献：灰色小字，与图注同一档（2026-11-02 用户要求）。
         公众号的「市场有风险，投资需谨慎！」也走这一档，让正文收尾有界线。 */
      if (b.type === 'ref') return '<p class="art-ref">' + inlineHtml(b) + '</p>';
      /* 原始列表项（晚点等来源的 <ul><li>）：仍是 p 块，只加圆点与悬挂缩进。 */
      if (b.type === 'p' && b.bullet) return '<p class="art-p art-li">' + inlineHtml(b) + '</p>';
      return '<p class="art-p">' + inlineHtml(b) + '</p>';
    }).join('');

    app.innerHTML =
      '<div class="article">' +
        '<div class="article__col">' +
          '<div class="article__head">' +
            '<h1 class="article__title">' + esc(a.title) + '</h1>' +
            '<div class="article__meta">' +
              '<span class="article__source">' + esc(meta.join(' · ')) + '</span>' +
              articleTagsHtml(a) +
              (a.url ? '<a class="card__url" href="' + esc(a.url) +
                       '" target="_blank" rel="noopener">原文链接</a>' : '') +
            '</div>' +
          '</div>' +
          /* 摘要框（2026-12-05 用户定）：夹在「来源 · 日期」与正文之间，
             圆角方框、宽度随正文列，只有存在 excerpt 的文章才渲染。 */
          (a.excerpt
            ? '<div class="article__abstract">' + esc(a.excerpt) + '</div>'
            : '') +
          /* 三折人生（2026-11-23 用户定）：正文文字与配图整体居中 —— 按来源加修饰类，
             CSS 里 .article__body--center 收拢 .art-p/.art-h2/.art-ref 的 text-align。 */
          '<div class="article__body' + (a.source === '三折人生' ? ' article__body--center' : '') + '">' + body + '</div>' +
        '</div>' +
        relatedHtml(a) +
      '</div>';

    /* 图集初始态：渲染时已写 data-i="0"，但上一张按钮的 disabled 由 JS 管，
       所以渲染完统一跑一次 galleryGo(…, 0)，避免第一张时按钮看着可点却夹在边界。 */
    var gals = app.querySelectorAll('.gallery');
    for (var gi0 = 0; gi0 < gals.length; gi0++) {
      galleryGo(gals[gi0], 0);
      galleryFit(gals[gi0]);
      watchGallery(gals[gi0]);
    }

    document.body.setAttribute('data-view', 'detail');
    document.title = 'Prism News';
  }

  /* ---------------- 路由 ---------------- */
  function render() {
    var h = parseHash();

    /* 换页或回退时先收起来源选择框，避免遮罩和 body 锁滚带到下一屏 */
    state.sourcePicker = false;
    document.body.classList.remove('source-picker-open');

    /* 外部链接导入的单篇，正文按需取 */
    if (h && h.kind === 'a') {
      var cached = ARTICLES[h.id];
      if (cached) {
        renderArticle(cached);
        syncChips();
        window.scrollTo(0, 0);
        return;
      }
      document.body.setAttribute('data-view', 'detail');
      document.title = 'Prism News';
      app.innerHTML = '<div class="empty">正在载入' +
        '<div class="empty__hint">稍等片刻</div></div>';
      syncChips();
      window.scrollTo(0, 0);
      loadArticle(h.id).then(function () {
        var cur = parseHash();
        if (cur && cur.kind === 'a' && cur.id === h.id) render();
      }).catch(function () {
        var cur = parseHash();
        if (!(cur && cur.kind === 'a' && cur.id === h.id)) return;
        app.innerHTML = '<div class="empty">这篇没能载入' +
          '<div class="empty__hint">可能已下线或链接有误，<a href="#/">返回总览</a></div></div>';
        syncChips();
      });
      return;
    }

    var id = h ? h.id : null;

    if (id) {
      var r = CACHE[id];
      if (!r) {
        /* 深链直达：正文还没到，先占位再补渲染，避免白屏 */
        document.body.setAttribute('data-view', 'detail');
        document.title = 'Prism News';
        app.innerHTML = '<div class="empty">正在载入' +
          '<div class="empty__hint">稍等片刻</div></div>';
        syncChips();
        window.scrollTo(0, 0);
        loadReport(id).then(function () {
          if (parseHashId() === id) render();
        }).catch(function () {
          if (parseHashId() !== id) return;
          app.innerHTML = '<div class="empty">这一期没能载入' +
            '<div class="empty__hint">可能已下线或链接有误，<a href="#/">返回总览</a></div></div>';
          syncChips();
        });
        return;
      }
      document.body.setAttribute('data-view', 'detail');
      /* 标签页标题只留字标：用户 2026-10-29 明确要求「标签页标题中只保留 Prism News」 */
      document.title = 'Prism News';
      renderDetail(r);
      /* 首次渲染后立刻定高亮（否则首屏无任何 is-active） */
      var first = r.sections && r.sections[0];
      if (first) setActiveToc(first.key);
    } else {
      document.body.setAttribute('data-view', 'overview');
      document.title = 'Prism News';
      renderOverview();
    }
    syncChips();
    window.scrollTo(0, 0);
  }


  /* ---------------- 导航 ---------------- */
  function renderChips() {
    chipsBox.innerHTML = CHIPS.map(function (c) {
      var on = state.section === c.key;
      if (c.key !== 'industry') {
        return '<button class="chip" type="button" data-chip="' + esc(c.key) + '" ' +
               'aria-pressed="' + on + '">' + esc(c.name) + '</button>';
      }
      /* 「行业」兼做二级菜单的开关：chip 本体仍是筛选按钮，右侧小箭头表示可展开。
         菜单 DOM 跟 chip 一起重建，开合状态落在 class 上，重建也不丢。 */
      return '<div class="chip-wrap' + (state.submenu ? ' is-open' : '') + '">' +
               '<button class="chip chip--sub" type="button" data-chip="' + esc(c.key) + '" ' +
                 'aria-pressed="' + on + '" aria-haspopup="true" ' +
                 'aria-expanded="' + !!state.submenu + '" aria-controls="submenu-industry">' +
                 esc(c.name) +
                 '<svg class="chip__caret" viewBox="0 0 8 5" aria-hidden="true">' +
                   '<path d="M0.6 0.8 4 4.2 7.4 0.8" fill="none" stroke="currentColor" ' +
                         'stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"></path>' +
                 '</svg>' +
               '</button>' +
               '<div class="submenu" id="submenu-industry" role="group" aria-label="行业二级分类">' +
                 submenuHtml() +
               '</div>' +
             '</div>';
    }).join('');
    if (state.submenu) positionSubmenu();
  }

  /* 菜单内容：「全部」单独占一行（它不是一个二级类，混进 4 列网格里
     12 个类会被挤成 4+4+4+1，「综合」孤零零挂在末行）；下面 12 个两字类正好 4×3 */
  function submenuHtml() {
    var html = '<button class="submenu__all' + (!state.sub ? ' is-active' : '') + '" type="button" ' +
                 'data-sub="" aria-pressed="' + !state.sub + '">全部行业</button>' +
               '<div class="submenu__grid">';
    industrySubs().forEach(function (sub) {
      var on = state.sub === sub;
      html += '<button class="submenu__item' + (on ? ' is-active' : '') + '" type="button" ' +
                'data-sub="' + esc(sub) + '" aria-pressed="' + on + '">' + esc(sub) + '</button>';
    });
    return html + '</div>';
  }

  /* 菜单定位：fixed + 现算坐标。
     窄屏 .subnav__chips 是 overflow-x:auto，absolute 的子菜单会被那条滚动容器裁掉；
     fixed 相对视口，不受裁剪影响，代价是坐标得自己算。 */
  function positionSubmenu() {
    var wrap = chipsBox.querySelector('.chip-wrap.is-open');
    if (!wrap) return;
    var menu = wrap.querySelector('.submenu');
    var chip = wrap.querySelector('.chip');
    if (!menu || !chip) return;
    var r = chip.getBoundingClientRect();
    var vw = document.documentElement.clientWidth || window.innerWidth;
    var w = menu.offsetWidth || 0;
    /* 右侧放不下就往回收，始终留 12px 边距 */
    var left = Math.min(Math.round(r.left), vw - w - 12);
    menu.style.left = Math.max(12, left) + 'px';
    menu.style.top = Math.round(r.bottom + 10) + 'px';
  }

  function setSubmenu(open) {
    state.submenu = !!open;
    var wrap = chipsBox.querySelector('.chip-wrap');
    if (!wrap) return;
    wrap.classList.toggle('is-open', state.submenu);
    var chip = wrap.querySelector('.chip');
    if (chip) chip.setAttribute('aria-expanded', String(state.submenu));
    if (state.submenu) positionSubmenu();
  }

  function syncChips() {
    var isDetail = document.body.getAttribute('data-view') === 'detail';
    Array.prototype.forEach.call(chipsBox.querySelectorAll('.chip'), function (b) {
      var on = isDetail ? b.getAttribute('data-chip') === 'all'
                        : b.getAttribute('data-chip') === state.section;
      b.setAttribute('aria-pressed', String(!!on));
    });
    /* 二级菜单的选中项跟 state.sub 对齐（chip 重建/路由切换后都会走到这里） */
    Array.prototype.forEach.call(chipsBox.querySelectorAll('[data-sub]'), function (b) {
      var onSub = (b.getAttribute('data-sub') || '') === (state.sub || '');
      b.classList.toggle('is-active', onSub);
      b.setAttribute('aria-pressed', String(onSub));
    });
    if (searchBox) searchBox.value = state.q;
  }

  /* 切板块：sub 只在行业下有语义，切到别的板块一律清掉，
     免得「点行业 → 只看到电子」这种上次的选择在背后偷偷生效 */
  function applySection(key) {
    state.section = key;
    state.expanded = {};
    if (key !== 'industry') state.sub = '';
    /* 反过来：切到图表页时清空关键词，免得输入框里留着一个永远搜不到的词 */
    if (key === 'charts' && state.q) {
      state.q = '';
      if (searchBox) searchBox.value = '';
    }
    /* 详情页点 chip：带上该板块回到总览，而不是丢失用户意图 */
    if (document.body.getAttribute('data-view') === 'detail') {
      location.hash = '#/';
      render();                 // 同步渲染，不依赖后续 hashchange 时序
      return;
    }
    /* 板块标签只出文章，文章元数据都在首屏快照里，不必再为它补晨报正文；
       只有「全部 / 晨报」需要晨报全文（分页要按期补）。 */
    if (key !== 'all' && key !== REPORT_CHIP) {
      renderOverview();
      syncChips();
      return;
    }
    if (key !== 'all') {
      ensureFull().then(function () { renderOverview(); syncChips(); });
      return;
    }
    renderOverview();
    syncChips();
  }

  chipsBox.addEventListener('click', function (e) {
    /* 菜单项优先判断：它也在 chipsBox 内，别被 [data-chip] 抢走 */
    var item = e.target.closest('[data-sub]');
    if (item) {
      state.sub = item.getAttribute('data-sub') || '';
      setSubmenu(false);
      applySection('industry');
      return;
    }
    var b = e.target.closest('[data-chip]');
    if (!b) return;
    var key = b.getAttribute('data-chip');
    /* 「行业」chip 兼做菜单开关：开着 → 收起；关着 → 展开并进「行业」。
       已经选过某个二级类时，再次展开不清掉它 —— 点一下 chip 就丢掉筛选结果
       太容易误触，要换类直接在菜单里点。 */
    if (key === 'industry') {
      if (state.submenu) {
        setSubmenu(false);
        return;
      }
      setSubmenu(true);
      applySection('industry');
      return;
    }
    setSubmenu(false);
    applySection(key);
  });

  /* 点菜单外收起；Esc 收起并把焦点还给 chip */
  document.addEventListener('click', function (e) {
    if (!state.submenu) return;
    if (e.target.closest && e.target.closest('.chip-wrap')) return;
    setSubmenu(false);
  });

  chipsBox.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !state.submenu) return;
    setSubmenu(false);
    var chip = chipsBox.querySelector('.chip--sub');
    if (chip) chip.focus();
  });

  /* 来源选择框：Esc 收起并把焦点还给侧栏「选择」 */
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !state.sourcePicker) return;
    e.preventDefault();
    setSourcePicker(false);
  });

  /* 菜单是 fixed：页面滚动时跟着 chip 走，chip 滚出视口就收起 */
  window.addEventListener('scroll', function () {
    if (!state.submenu) return;
    var chip = chipsBox.querySelector('.chip-wrap.is-open .chip');
    if (!chip) return;
    var r = chip.getBoundingClientRect();
    if (r.bottom < 0 || r.top > window.innerHeight) { setSubmenu(false); return; }
    positionSubmenu();
  }, { passive: true });

  window.addEventListener('resize', function () {
    if (state.submenu) positionSubmenu();
  });

  var searchTimer = null;

  /* 真正执行检索（独立出来，供防抖与回车/失焦共用） */
  function applySearch(v) {
    v = (v == null ? searchBox.value : v).trim().toLowerCase();
    clearTimeout(searchTimer);
    searchTimer = null;
    if (v === state.q) return;
    state.q = v;
    state.expanded = {};
    if (document.body.getAttribute('data-view') === 'detail') {
      location.hash = '#/';     // 交给 hashchange 统一渲染
      return;
    }
    if (v) {
      /* 检索是全局的：停在「数据」图表页时切回总览。
         图表页不参与检索，renderOverview 对它直接 return，否则输入后页面毫无反应。 */
      if (state.section === 'charts') state.section = 'all';
      showSearching(v);
      ensureSearch().then(function () { renderOverview(); syncChips(); });
      return;
    }
    renderOverview();
    syncChips();
  }

  /* 检索框默认收起，只留一个放大镜按钮：把横向空间让给板块 chip。
     展开/收起只切 class，不重建 DOM，输入内容与焦点都不丢。 */
  function setSearchOpen(open) {
    if (!searchWrap) return;
    searchWrap.classList.toggle('is-open', open);
    /* 展开时（窄窗口）让 chip 独占一行，避免压到输入框上 */
    if (subnavEl) subnavEl.classList.toggle('is-searching', open);
    if (searchBtn) searchBtn.setAttribute('aria-expanded', String(open));
    if (!searchBox) return;
    searchBox.tabIndex = open ? 0 : -1;
    if (open) searchBox.focus();
  }

  if (searchBtn) {
    searchBtn.addEventListener('click', function () {
      var open = searchWrap.classList.contains('is-open');
      /* 已展开且有关键词时，再点只是把焦点放回输入框，不收起（否则过滤态没有可见入口） */
      if (open) {
        if (state.q) { searchBox.focus(); return; }
        setSearchOpen(false);
      } else {
        setSearchOpen(true);
      }
    });
  }

  if (searchBox) {
    searchBox.addEventListener('input', function () {
      clearTimeout(searchTimer);
      var v = searchBox.value;
      searchTimer = setTimeout(function () { applySearch(v); }, 160);
    });
    /* 回车立即检索，不等防抖；Esc 清空并收起 */
    searchBox.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); applySearch(); return; }
      if (e.key === 'Escape') {
        searchBox.value = '';
        applySearch('');
        setSearchOpen(false);
      }
    });

    /* 图集键盘操作：焦点在页面上时，← → 切当前（最近滚动进视口的）图集。
       输入框里打字不能触发，所以先排除输入态。 */
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      var tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target.isContentEditable) return;
      var gals = document.querySelectorAll('.gallery');
      if (!gals.length) return;
      // 取离视口中线最近的那个图集，避免多图集页面按键串台
      var mid = window.innerHeight / 2, best = null, bestD = Infinity;
      for (var gi = 0; gi < gals.length; gi++) {
        var r = gals[gi].getBoundingClientRect();
        if (r.bottom < 0 || r.top > window.innerHeight) continue;
        var d = Math.abs((r.top + r.bottom) / 2 - mid);
        if (d < bestD) { bestD = d; best = gals[gi]; }
      }
      if (!best) return;
      var cur = parseInt(best.getAttribute('data-i'), 10) || 0;
      e.preventDefault();
      galleryGo(best, cur + (e.key === 'ArrowRight' ? 1 : -1));
    });
    /* 失去焦点时把未执行的防抖补上（防止快速切走后结果丢失），
       没有关键词才收起，有关键词时保持展开、让过滤态可见 */
    searchBox.addEventListener('blur', function () {
      if (searchTimer) applySearch();
      setTimeout(function () { if (!state.q) setSearchOpen(false); }, 120);
    });
  }

  app.addEventListener('click', function (e) {
    /* 资讯来源选择框：打开、关闭与点遮罩收起 */
    var sOpen = e.target.closest('[data-source-open]');
    if (sOpen) { setSourcePicker(true); return; }
    if (e.target.getAttribute && e.target.getAttribute('data-source-backdrop') === '1') {
      setSourcePicker(false);
      return;
    }
    var sClose = e.target.closest('[data-source-close]');
    if (sClose) { setSourcePicker(false); return; }

    /* 图集左右切换（2026-11-12）。全部 slide 已渲染好，这里只改 data-i 与位移，
       不动 DOM 结构，来回切不会闪白。到头不循环：首/末张对应按钮置灰。 */
    var gnav = e.target.closest('.gallery__nav');
    if (gnav) {
      var gal = gnav.closest('.gallery');
      if (!gal) return;
      var cnt = parseInt(gal.getAttribute('data-count'), 10) || 0;
      var cur = parseInt(gal.getAttribute('data-i'), 10) || 0;
      cur += gnav.classList.contains('gallery__nav--next') ? 1 : -1;
      cur = Math.max(0, Math.min(cnt - 1, cur));
      galleryGo(gal, cur);
      return;
    }

    var ex = e.target.closest('[data-expand]');
    if (ex) {
      var k = ex.getAttribute('data-expand');
      state.expanded[k] = !state.expanded[k];
      renderOverview();
      return;
    }

    /* 机构来源筛选（侧栏「全部来源」与选择框内的来源行共用） */
    var src = e.target.closest('[data-source]');
    if (src) {
      if (src.disabled || src.getAttribute('aria-disabled') === 'true') return;
      var sk = src.getAttribute('data-source');
      if (sk === state.source) {
        if (state.sourcePicker) setSourcePicker(false);
        return;
      }
      state.source = sk;
      state.sourcePicker = false;
      state.expanded = {};
      renderOverview();
      syncChips();
      return;
    }

    /* 搜索态：把未载入的期补齐后重跑检索 */
    var all = e.target.closest('[data-loadall]');
    if (all) {
      var ids = (INDEX ? INDEX.reports : []).map(function (m) { return m.id; })
                    .filter(function (id) { return !CACHE[id]; });
      all.disabled = true;
      all.textContent = '正在载入…';
      loadMany(ids).then(function () {
        if (INDEX) state.limit = INDEX.reports.length;
        renderOverview();
        syncChips();
      });
      return;
    }

    var more = e.target.closest('.load-more');
    if (more) {
      if (more.classList.contains('load-more--collapse')) {
        state.limit = INITIAL_LIMIT;
        state.expanded = {};
        renderOverview();
        return;
      }
      more.disabled = true;
      more.textContent = '正在载入…';
      ensureFull(state.limit + INITIAL_LIMIT).then(function () {
        state.limit = Math.min(state.limit + INITIAL_LIMIT, Math.max(METAS.length, TOTAL));
        state.expanded = {};
        renderOverview();
        syncChips();
      });
    }

  });

  /* 详情页：目录点击滚动 */
  document.addEventListener('click', function (e) {
    var t = e.target.closest('[data-toc]');
    if (!t) return;
    e.preventDefault();
    var key = t.getAttribute('data-toc');
    var sec = document.getElementById('sec-' + key);
    if (!sec) return;
    var top = sec.getBoundingClientRect().top + window.pageYOffset - 24;
    var reduce = window.matchMedia &&
                 window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    /* 平滑滚动期间锁住滚动高亮，避免动画途中的中间板块抢走高亮 */
    tocLock = Date.now() + (reduce ? 80 : 700);
    if (reduce) {
      window.scrollTo(0, top);
    } else {
      window.scrollTo({ top: top, behavior: 'smooth' });
    }
    setActiveToc(key);
  });

  /* 详情页：滚动高亮（取视口上沿 120px 处所在板块） */
  function setActiveToc(key) {
    Array.prototype.forEach.call(document.querySelectorAll('.toc__row'), function (a) {
      var on = a.getAttribute('data-toc') === key;
      a.classList.toggle('is-active', on);
      if (on) a.setAttribute('aria-current', 'true');
      else a.removeAttribute('aria-current');
    });
  }

  var tocLock = 0;          /* 点击后短暂锁定时长，防止动画期间抖动 */
  var tocTick = false;
  function syncToc() {
    if (document.body.getAttribute('data-view') !== 'detail') return;
    if (Date.now() < tocLock) return;
    var secs = document.querySelectorAll('.section');
    if (!secs.length) return;
    var probeY = 120;
    var current = secs[0];
    for (var i = 0; i < secs.length; i++) {
      if (secs[i].getBoundingClientRect().top <= probeY) current = secs[i];
    }
    var key = current.getAttribute('data-sec');
    if (key) setActiveToc(key);
  }

  window.addEventListener('scroll', function () {
    if (tocTick) return;
    tocTick = true;
    requestAnimationFrame(function () { syncToc(); tocTick = false; });
  }, { passive: true });

  window.addEventListener('hashchange', function () {
    render();
  });

  /* 窗口宽度一变，图注的行数就变，「钉住的高度」也跟着失效。
     这里重算所有图集的图注区高度（resize 频繁，节流到一帧一次）。 */
  var galTick = false;
  window.addEventListener('resize', function () {
    if (galTick) return;
    galTick = true;
    requestAnimationFrame(function () {
      var gals = app.querySelectorAll('.gallery');
      for (var i = 0; i < gals.length; i++) galleryFit(gals[i]);
      galTick = false;
    });
  }, { passive: true });

  /* 重渲染入口：换期或调试注入数据后，外部可调 window.RENDER() 立即重画 */
  window.RENDER = function () {
    renderChips();
    render();
  };
  /* ---------------- 启动 ---------------- */
  /* 文章清单：转成与晨报同构的轻量卡，渲染层不用改分支 */
  function applyArticles(idx) {
    if (!idx || !idx.articles) return;
    ARTMETA = idx.articles.map(function (m) {
      LIGHT[m.id] = {
        id: m.id,
        href: '#/a/' + m.id,
        title: m.title,
        source: m.source,
        date: m.date,
        weekday: weekdayName(m.date),
        sourceUrl: m.url,
        tags: displayTags(m),
        sections: [{ key: m.section, name: m.sectionName || '未归类',
                     kind: 'list', items: [m.excerpt || ''] }]
      };
      return m;
    });
    mergeSources(ARTMETA.map(function (m) { return m.source; }));
    rebuildMetas();
  }

  function applyBootstrap(b) {
    if (b.overviewSections && b.overviewSections.length) PREVIEW = b.overviewSections;
    SOURCES = b.sources || [];
    CHIPS = [{ key: 'all', name: '全部' }, { key: REPORT_CHIP, name: '晨报' }].concat(
      (b.boards || [])
        .filter(function (x) { return x.key !== 'headline'; })
        .map(function (x) { return { key: x.key, name: x.name }; })
    );
    if (b.industrySubs && b.industrySubs.length) INDUSTRY_SUBS = b.industrySubs;
    REPORT_TOTAL = b.total || (b.reports || []).length;
    REPORT_METAS = (b.reports || []).map(function (r) {
      LIGHT[r.id] = r;
      return { id: r.id, kind: 'r', date: r.date, weekday: r.weekday,
               title: r.title, source: r.source, sourceUrl: r.sourceUrl,
               /* 首屏快照只内联 PREVIEW 板块的 sections；判断「这一期有没有
                  该板块」要看全量键，用快照里单独给的 boardKeys */
               boardKeys: r.boardKeys || (r.sections || []).map(function (s) { return s.key; }),
               /* 二级筛选的跨期命中只查索引，不必为「这期有没有电子」把正文都载下来 */
               subs: r.industrySubs || [] };
    });
    rebuildMetas();
  }

  function boot() {
    /* 站点构建时把最近几期内联进 HTML（window.__BOOTSTRAP__），首屏零额外请求；
       本地未内联时退回读 data/latest.json。 */
    var ready = window.__BOOTSTRAP__
      ? Promise.resolve(window.__BOOTSTRAP__)
      : fetchJSON(DATA_ROOT + 'latest.json');
    var arts = fetchJSON(DATA_ROOT + 'articles/index.json')
      .catch(function () { return null; });
    Promise.all([ready, arts]).then(function (res) {
      applyBootstrap(res[0]);
      applyArticles(res[1]);
      /* 深链：正文不在首屏快照里，单独取一次 */
      var deep = parseHashId();
      return deep ? loadReport(deep).catch(function () {}) : null;
    }).then(function () {
      renderChips();
      render();
    }).catch(function (err) {
      app.innerHTML = '<div class="empty">数据没能载入' +
        '<div class="empty__hint">' + esc(err && err.message ? err.message : String(err)) +
        '</div></div>';
    });
  }

  boot();
})();