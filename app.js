/* ============================================================
 * 拾句 · 应用逻辑（v1：标签 + 关键词加权检索）
 * ============================================================
 * 架构说明（面试可讲的部分）：
 *  - 数据层：localStorage 持久化，首次访问用 SAMPLE_NOTES 播种；
 *    访客点开即有真实内容，不会出现空数据。
 *  - 检索层：情绪标签匹配 ×3 + 载体场景匹配 ×2 + 查询词关键词
 *    覆盖 ×2 的加权打分，取 Top 5。随机模式为对照基线。
 *  - 改写层：本演示版回放开发期由 LLM 真实生成的文案（诚实标注）；
 *    完整版接 LLM 实时改写；v2 计划用 transformers.js 在浏览器
 *    本地跑向量模型，把"语义检索"做真。
 *  - 反馈闭环：记录"用了哪条"，为后续召回优化攒数据。
 * ============================================================ */

const STORAGE_KEY = "shiju_notes_v9"; // 数据集变更时递增版本号，避免旧种子缓存

/* ---------- 数据存取 ---------- */

function loadNotes() {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw) {
    try { return JSON.parse(raw); } catch (e) { /* 损坏则重新播种 */ }
  }
  // 播种时优先使用数据文件里人工确认过的标签；没有标签的才走规则打标器
  const seeded = SAMPLE_NOTES.map(n => ({
    ...n,
    tags: (n.tags && n.tags.length) ? n.tags : autoTag(n.text),
    usedCount: 0,
  }));
  saveNotes(seeded);
  return seeded;
}

function saveNotes(notes) {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(notes));
}

/* ---------- 规则打标器（演示版；完整版由 LLM 推断 + 用户确认） ----------
 * 依据：关键词命中映射到情绪标签。
 * 这是刻意保留的"基线"——v2 用向量模型后可对比两者差距，本身就是实验素材。
 */
const TAG_RULES = [
  { tag: "独处",   words: ["夜", "孤独", "一个人", "安静", "月亮", "雨"] },
  { tag: "通透",   words: ["看开", "释然", "放下", "坦然", "无常", "行"] },
  { tag: "温柔",   words: ["爱", "暖", "抱", "花", "孩子", "母亲", "家"] },
  { tag: "自省",   words: ["错", "悔", "愧", "反省", "过", "慢"] },
  { tag: "庆祝",   words: ["喜", "贺", "圆", "春", "光", "成"] },
];

function autoTag(text) {
  const tags = [];
  for (const rule of TAG_RULES) {
    if (rule.words.some(w => text.includes(w))) tags.push(rule.tag);
  }
  return tags.length ? tags : ["通透"]; // 兜底标签，避免笔记永远打不上标
}

/* ---------- 检索层 ---------- */

/* 取笔记在某载体下的改写：「发出去」(social) 合并了朋友圈/小红书两种口径，
 * 优先短而有画面的 moments 版，其次有观点的 rednote 版。 */
function getRewrite(note, carrierId) {
  if (!note.rewrites) return null;
  if (carrierId === "social") return note.rewrites.moments || note.rewrites.rednote || null;
  return note.rewrites[carrierId] || null;
}

function scoreNote(note, emotion, carrierId, query) {
  let score = 0;
  const reasons = [];

  // 1) 情绪标签匹配（权重 3）
  if (emotion && note.tags.includes(emotion)) {
    score += 3; reasons.push("情绪匹配");
  }
  // 2) 载体适配：该笔记有此载体的改写结果，说明 AI 判定过它适配此场景（权重 2）
  if (carrierId && getRewrite(note, carrierId)) {
    score += 2; reasons.push("适配当前场景");
  }
  // 3) 查询词关键词覆盖（权重 2）
  if (query) {
    let hits = 0;
    for (const ch of query) {
      if (ch.trim() && note.text.includes(ch.trim())) hits++;
    }
    // 简化为词级匹配：按 2 字滑窗覆盖
    let biHits = 0;
    for (let i = 0; i < query.length - 1; i++) {
      if (note.text.includes(query.slice(i, i + 2))) biHits++;
    }
    const cov = (biHits / Math.max(1, query.length - 1)) * 2;
    score += cov; reasons.push(`查询相关 ${(cov).toFixed(1)}/2`);
  }
  // 4) 已被用过轻微加权（历史偏好信号，模拟反馈闭环的作用）
  score += Math.min(1, (note.usedCount || 0) * 0.25);

  return { score, reasons };
}

function retrieve(notes, emotion, carrierId, query, mode) {
  if (mode === "random") {
    // 对照基线：完全随机抽取（用于证明检索的价值）
    return [...notes].sort(() => Math.random() - 0.5)
      .map(n => ({ note: n, score: null, reasons: ["随机抽取（对照基线）"] }));
  }
  return notes
    .map(n => ({ note: n, ...scoreNote(n, emotion, carrierId, query) }))
    .sort((a, b) => b.score - a.score)
    .filter(r => r.score > 0.9); // 过滤完全不沾边的
}

/* ---------- 界面渲染 ---------- */

let state = {
  emotion: null,
  carrier: null,
  mode: "retrieve",
  notes: [],
};

/* ---------- 融合文案的使用计数（反馈闭环覆盖融合结果） ----------
 * 融合文案是"情绪×载体"组合对应的句子，不隶属单条笔记，
 * 因此按组合键独立记录使用次数，与笔记的 usedCount 并行。
 */
const FUSION_KEY = "shiju_fusion_used_v1";
let FUSION_USED = (() => {
  try { return JSON.parse(localStorage.getItem(FUSION_KEY)) || {}; } catch (e) { return {}; }
})();

function fusionKey() {
  return `${state.emotion || ""}|${state.carrier || ""}`;
}

function markFusionUsed() {
  const k = fusionKey();
  FUSION_USED[k] = (FUSION_USED[k] || 0) + 1;
  localStorage.setItem(FUSION_KEY, JSON.stringify(FUSION_USED));
  renderResults();
}

function renderChips() {
  const eRow = document.getElementById("emotion-chips");
  eRow.innerHTML = "";
  EMOTION_TAGS.forEach(t => {
    const b = document.createElement("button");
    b.className = "chip" + (state.emotion === t ? " on" : "");
    b.textContent = t;
    b.onclick = () => { state.emotion = state.emotion === t ? null : t; renderChips(); };
    eRow.appendChild(b);
  });

  const cRow = document.getElementById("carrier-chips");
  cRow.innerHTML = "";
  CARRIERS.forEach(c => {
    const b = document.createElement("button");
    b.className = "chip" + (state.carrier === c.id ? " on" : "");
    b.textContent = c.label;
    b.title = c.hint;
    b.onclick = () => { state.carrier = state.carrier === c.id ? null : c.id; renderChips(); };
    cRow.appendChild(b);
  });
}

function esc(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderResults() {
  const box = document.getElementById("results");
  // 自由检索框已移除（随手一拾，点选即出句）；保留容错读取以便未来恢复
  const queryEl = document.getElementById("query-input");
  const query = queryEl ? queryEl.value.trim() : "";

  if (!state.emotion && !state.carrier && state.mode === "retrieve") {
    box.innerHTML = `<div class="card muted">先选一个情绪或一个使用场景，我来替你拾一句。</div>`;
    return;
  }

  let results = retrieve(state.notes, state.emotion, state.carrier, query, state.mode);

  // 载体模式下的产品承诺：召回结果必须"可用"——
  // 没有该载体适配文案的笔记整条不出现，且在 Top-N 截断**之前**过滤，
  // 避免不可用的高分笔记挤掉可用的低分笔记。
  // （随机对照基线同样在此可用池中抽取，保证对照公平。）
  if (state.carrier) {
    results = results.filter(r => getRewrite(r.note, state.carrier));
  }
  results = results.slice(0, 5);

  // 融合创作：情绪+载体均选中时给出（多条笔记糅合成一条新文案）
  // 「发出去」(social) 向下兼容朋友圈/小红书两组融合数据
  const fusion = (state.emotion && state.carrier)
    ? FUSION_REWRITES.find(f => f.emotion === state.emotion &&
        (f.carrier === state.carrier ||
         (state.carrier === "social" && (f.carrier === "moments" || f.carrier === "rednote"))))
    : null;

  if (!results.length && !fusion) {
    box.innerHTML = `<div class="card muted">这个组合下暂时没有能直接用的文案——换个情绪或场景试试，或去笔记库补充摘抄。</div>`;
    return;
  }

  let html = "";

  // 结果区一句话导读：明确"哪些是生成的、哪些是原句"（解决新旧信息层级混淆）
  if (state.carrier) {
    html += `<div class="results-hint">以下大字均为可直接使用的文案——点「复制文案」拿走就能发；原句出处收在「灵感原文」里，点开可查。</div>`;
  } else if (state.mode === "random") {
    html += `<div class="results-hint">随缘模式：不看心情、不挑场合，随机翻出几句原句。和「懂你」的结果比一比，就知道替你挑的价值在哪——这是本作品的对照实验。</div>`;
  } else {
    html += `<div class="results-hint">以下是你笔记库中的原句摘抄。选一个"用在哪里"，即可把它们改写成能直接发的文案。</div>`;
  }

  // 融合卡：主打"为你创作的一句"，来源收进折叠（访客关心的是文案本身，
  // 不是"融合了几条"这种实现细节——来源标注保留，是为了引用诚实。）
  if (fusion) {
    const sources = fusion.sourceIds
      .map(id => state.notes.find(x => x.id === id))
      .filter(Boolean)
      .map(n => `《${esc(n.book)}》 ${esc(n.author)}`)
      .join("　·　");
    html += `
    <div class="card fusion-card">
      <div class="fusion-label">✦ 结合你的读书笔记，为你创作</div>
      <div class="copy-main">${esc(fusion.text)}</div>
      <div class="copy-actions">
        <button class="btn" onclick="copyFusion(this)">复制文案</button>
        <span class="used-mark" id="fusion-used">${(FUSION_USED[fusionKey()] || 0) > 0 ? `已用 ${FUSION_USED[fusionKey()]} 次` : ""}</span>
      </div>
      <button class="btn ghost" style="margin-top:8px;" onclick="markFusionUsed()">这条用上了 ✓</button>
      <details class="src-details">
        <summary>灵感来源</summary>
        <div style="margin-top:6px;">${sources}</div>
      </details>
    </div>`;
  }

  html += results.map((r) => {
    const n = r.note;
    const rewrite = state.carrier ? getRewrite(n, state.carrier) : null;
    const reasonLine = state.mode === "retrieve"
      ? `检索依据：${r.reasons.join(" · ")}（得分 ${r.score.toFixed(1)}）`
      : "随机抽取（对照基线）";

    // 载体模式：改写文案是主角，原文出处与检索细节收进折叠
    if (rewrite) {
      return `
      <div class="card">
        <div class="copy-main">${esc(rewrite)}</div>
        <div class="copy-actions">
          <button class="btn" onclick="copyNote('${n.id}', this)">复制文案</button>
          <span class="used-mark" id="used-${n.id}">${(n.usedCount || 0) > 0 ? `已用 ${n.usedCount} 次` : ""}</span>
        </div>
        <details class="src-details">
          <summary>灵感原文 —— 《${esc(n.book)}》 ${esc(n.author)}</summary>
          <div class="quote" style="margin-top:8px;">「${esc(n.text)}」</div>
          <div style="margin-top:6px;">${n.tags.map(t => `<span class="tag">${t}</span>`).join("")}</div>
          <div class="score-note">${reasonLine}</div>
        </details>
        <button class="btn ghost" style="margin-top:8px;" onclick="markUsed('${n.id}')">这句用上了 ✓</button>
      </div>`;
    }

    // 未选载体 / 纯浏览模式：原摘抄为主
    return `
    <div class="card">
      <div class="quote result-quote">「${esc(n.text)}」</div>
      <div class="meta">—— ${esc(n.book)} · ${esc(n.author)}</div>
      <div>${n.tags.map(t => `<span class="tag">${t}</span>`).join("")}</div>
      <div class="score-note">${reasonLine}</div>
      <div class="used-mark" id="used-${n.id}">${(n.usedCount || 0) > 0 ? `已被使用 ${(n.usedCount)} 次` : ""}</div>
      <button class="btn ghost" onclick="markUsed('${n.id}')">这句用上了 ✓</button>
    </div>`;
  }).join("");

  box.innerHTML = html;
}

/* ---------- 复制文案（朋友圈场景的核心动作） ---------- */

function copyNote(id, btn) {
  const n = state.notes.find(x => x.id === id);
  if (!n) return;
  const rewrite = state.carrier ? getRewrite(n, state.carrier) : null;
  // 合规署名：复制内容自动附带出处（著作权法第24条"适当引用"要求指明作者与作品名称）
  copyToClipboard(`${rewrite || n.text}\n\n—— 灵感源自《${n.book}》· ${n.author}`, btn);
}

function copyFusion(btn) {
  const f = FUSION_REWRITES.find(x => x.emotion === state.emotion &&
    (x.carrier === state.carrier ||
     (state.carrier === "social" && (x.carrier === "moments" || x.carrier === "rednote"))));
  if (!f) return;
  // 合规署名：融合文案列出全部灵感来源笔记
  const sources = (f.sourceIds || [])
    .map(id => state.notes.find(x => x.id === id))
    .filter(Boolean)
    .map(n => `《${n.book}》· ${n.author}`)
    .join("、");
  copyToClipboard(`${f.text}\n\n—— 灵感源自 ${sources}`, btn);
}

function copyToClipboard(text, btn) {
  const done = () => {
    const original = btn.textContent;
    btn.textContent = "已复制 ✓";
    setTimeout(() => { btn.textContent = original; }, 1200);
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

function fallbackCopy(text, done) {
  const ta = document.createElement("textarea");
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  document.body.removeChild(ta);
  done();
}

function markUsed(id) {
  const n = state.notes.find(x => x.id === id);
  if (!n) return;
  n.usedCount = (n.usedCount || 0) + 1;
  saveNotes(state.notes);
  renderResults();
}

/* ---------- 笔记库 ---------- */

function renderLibrary() {
  const box = document.getElementById("library");
  document.getElementById("lib-count").textContent = `共 ${state.notes.length} 条`;
  box.innerHTML = state.notes.map(n => `
    <div class="card">
      <div class="quote">「${esc(n.text)}」</div>
      <div class="meta">—— ${esc(n.book)} · ${esc(n.author)} · ${esc(n.source || "")}</div>
      <div>${n.tags.map(t => `<span class="tag">${t}</span>`).join("")}</div>
    </div>
  `).join("");
}

function addNote() {
  const text = document.getElementById("new-text").value.trim();
  const book = document.getElementById("new-book").value.trim() || "未注明";
  const author = document.getElementById("new-author").value.trim() || "未注明";
  if (!text) { alert("先粘贴摘抄原文"); return; }
  state.notes.push({
    id: "n" + Date.now(),
    text, book, author,
    tags: autoTag(text),
    source: "手动录入",
    createdAt: new Date().toISOString().slice(0, 10),
    rewrites: {},
    usedCount: 0,
  });
  saveNotes(state.notes);
  document.getElementById("new-text").value = "";
  renderLibrary();
}

function exportJSON() {
  const blob = new Blob([JSON.stringify(state.notes, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "shiju-notes.json";
  a.click();
}

function importJSON(file) {
  const reader = new FileReader();
  reader.onload = e => {
    try {
      const data = JSON.parse(e.target.result);
      const notes = Array.isArray(data) ? data : data.notes;
      if (!Array.isArray(notes)) throw new Error();
      state.notes = notes.map(n => ({ ...n, tags: n.tags?.length ? n.tags : autoTag(n.text), usedCount: n.usedCount || 0 }));
      saveNotes(state.notes);
      renderLibrary();
    } catch { alert("JSON 格式不对，请检查文件"); }
  };
  reader.readAsText(file);
}

/* ---------- 事件绑定与初始化 ---------- */

document.querySelectorAll("nav button").forEach(btn => {
  btn.onclick = () => {
    document.querySelectorAll("nav button").forEach(b => b.classList.remove("active"));
    document.querySelectorAll(".view").forEach(v => v.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("view-" + btn.dataset.view).classList.add("active");
    if (btn.dataset.view === "library") renderLibrary();
  };
});

document.getElementById("go-btn").onclick = renderResults;
document.getElementById("add-btn").onclick = addNote;
document.getElementById("export-btn").onclick = exportJSON;
document.getElementById("import-btn").onclick = () => document.getElementById("import-file").click();
document.getElementById("import-file").onchange = e => { if (e.target.files[0]) importJSON(e.target.files[0]); };
document.getElementById("reset-btn").onclick = () => {
  if (confirm("确定重置为示例数据？你录入的笔记会被清掉（可先导出）。")) {
    localStorage.removeItem(STORAGE_KEY);
    state.notes = loadNotes();
    renderLibrary();
  }
};
document.getElementById("mode-retrieve").onclick = function () {
  state.mode = "retrieve";
  this.classList.add("on"); document.getElementById("mode-random").classList.remove("on");
};
document.getElementById("mode-random").onclick = function () {
  state.mode = "random";
  this.classList.add("on"); document.getElementById("mode-retrieve").classList.remove("on");
};

state.notes = loadNotes();
renderChips();
renderResults();
