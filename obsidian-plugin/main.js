// English100 Inbox: reads the study page's synced record (secret GitHub Gist) and creates the queued notes.
// Rules: "create" never touches an existing note; "overwrite" only when the page asked (뜻 넣기);
// "append" adds a journal entry once (skips if that exact text is already there).
const { Plugin, PluginSettingTab, Setting, Notice, requestUrl, normalizePath, TFile } = require("obsidian");
const REC = "english100-record.json", STAT = "english100-obsidian.json", VER = "1.2.2";
// Graph: hide hub folders (every sentence links to its source note, which buries everything else)
// and color chunks (03 표현) apart from sentences (02 문장).
const SENT = "02 문장", CHUNK = "03 표현";
const GRAPH_FILTER = '-path:"00 홈" -path:"01 출처" -path:"04 일지" -path:"99 템플릿"';
const GRAPH_COLORS = [
  { query: 'path:"' + CHUNK + '"', color: { a: 1, rgb: 0xF5A623 } },
  { query: 'path:"' + SENT + '"', color: { a: 1, rgb: 0x5B8DEF } }
];
// Each Day's key pattern (Day 1 "I'm at ~" -> be at ...) in base form. Only these chunk circles get bigger.
// A chunk note tagged 핵심 also counts.
const KEY_CHUNKS = new Set(["be at", "be in", "be interested in", "be good at", "be into", "be afraid of", "be tired of", "be okay with", "be happy with", "be busy with", "be done with", "be worried about", "be excited to", "be here to", "be about to", "be ready to", "be free to", "be sorry to", "be looking for", "be waiting for", "be preparing for", "be working on", "be thinking about", "be dealing with", "be looking forward to", "be trying to", "be getting", "be going to", "don't think", "won't be", "will be", "be planning to", "want to", "like your", "like to", "have time to", "have trouble", "make me", "make sure to", "will get", "get to", "let's", "let me", "feel like", "don't feel like", "feel free to", "take you to", "would like", "would like to", "that would be", "mind if i", "can you", "can i get", "would you like to", "should i", "may i", "what are you going to", "what should i", "what makes you", "what about", "what kind of", "who is your", "who wants to", "when do you", "when did you", "where is", "where do you", "where should i", "why don't you", "why do you", "why should i", "how about", "how was", "how often do you", "it takes", "take time", "look for", "wait for", "prepare for", "work on", "think about", "deal with", "look forward to", "try to", "plan to", "have trouble with", "interested in", "good at", "afraid of", "tired of", "okay with", "happy with", "busy with", "done with", "worried about", "excited to", "ready to", "about to", "free to", "sorry to", "into", "looking forward to"]);
const CHUNK_MD = "---\ntags:\n  - 표현\n---\n\n## 내가 새로 만든 문장\n- \n";

module.exports = class English100Inbox extends Plugin {
  async onload() {
    this.settings = Object.assign({ token: "", gistId: "", chunkScale: 1.5 }, await this.loadData());
    // 1.2.2: reset earlier defaults (2x / 2.5x looked too big) to 1.5x once
    if (this.settings.scaleV !== 2) { this.settings.chunkScale = 1.5; this.settings.scaleV = 2; await this.saveData(this.settings); }
    this.addSettingTab(new Tab(this.app, this));
    this.addCommand({ id: "import-now", name: "학습장 문장 지금 가져오기", callback: () => this.run(true) });
    this.addRibbonIcon("download", "학습장 문장 가져오기", () => this.run(true));
    this.addCommand({ id: "local-graph", name: "표현 연결 보기 (로컬 그래프)", callback: () => this.openLocal() });
    this.addRibbonIcon("git-fork", "표현 연결 보기", () => this.openLocal());
    this.addCommand({ id: "tidy-graph", name: "그래프 정리 (출처 숨기기 · 색 나누기 · 표현 노트 만들기)", callback: () => this.tidyGraph(true) });
    // Bigger circles for each Day's key pattern chunk in the global and local graph
    this.registerEvent(this.app.workspace.on("layout-change", () => this.patchGraphsSoon()));
    this.registerEvent(this.app.workspace.on("active-leaf-change", () => this.patchGraphsSoon()));
    this.app.workspace.onLayoutReady(() => { this.burst(); if (!this.settings.graphDone) this.tidyGraph(false); });
    this.registerDomEvent(document, "visibilitychange", () => { if (!document.hidden) this.burst(); });
    this.registerInterval(window.setInterval(() => this.run(false), 120000));
  }
  // Right after opening: check now and every 5 s for 40 s (the page may still be uploading)
  burst() {
    if (this.burstTimer) window.clearInterval(this.burstTimer);
    let n = 0; this.run(false);
    this.burstTimer = window.setInterval(() => { if (++n > 8) { window.clearInterval(this.burstTimer); this.burstTimer = null; return; } this.run(false); }, 5000);
    this.registerInterval(this.burstTimer);
  }
  tok() { return String(this.settings.token || "").replace(/[^\x21-\x7e]/g, ""); }
  async gh(path, method, body) {
    const r = await requestUrl({ url: "https://api.github.com" + path, method: method || "GET", throw: false,
      headers: { Authorization: "Bearer " + this.tok(), Accept: "application/vnd.github+json", "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined });
    if (r.status === 401) throw new Error("GitHub 토큰이 맞지 않아요 (설정에서 다시 넣어 주세요)");
    if (r.status >= 400) throw new Error("GitHub 오류 " + r.status);
    return r.json;
  }
  async findGist() {
    if (this.settings.gistId) return this.settings.gistId;
    for (let pg = 1; pg <= 5; pg++) {
      const l = await this.gh("/gists?per_page=100&page=" + pg);
      if (!Array.isArray(l) || !l.length) break;
      const g = l.find(x => x.files && x.files[REC]);
      if (g) { this.settings.gistId = g.id; await this.saveData(this.settings); return g.id; }
      if (l.length < 100) break;
    }
    return "";
  }
  async fileText(f) {
    if (!f) return null;
    if (f.truncated) { const r = await requestUrl({ url: f.raw_url, throw: false }); return r.text; }
    return f.content;
  }
  async run(manual) {
    if (this.busy) return;
    if (!this.tok()) { if (manual) new Notice("English100: 설정에서 GitHub 토큰을 넣어 주세요"); return; }
    this.busy = true;
    try {
      const id = await this.findGist();
      if (!id) { if (manual) new Notice("English100: 학습장 동기화 기록을 찾지 못했어요. 학습장에서 동기화를 먼저 연결해 주세요"); return; }
      const g = await this.gh("/gists/" + id);
      let rec = {}, stat = {};
      try { rec = JSON.parse(await this.fileText(g.files[REC])) || {}; } catch (e) {}
      try { stat = JSON.parse(await this.fileText(g.files[STAT])) || {}; } catch (e) {}
      stat.done = stat.done || {}; stat.err = stat.err || {};
      const out = rec.outbox || {};
      let changed = false, made = 0, bad = 0;
      for (const qid of Object.keys(out)) {
        if (stat.done[qid]) continue;
        try { const res = await this.apply(out[qid]); stat.done[qid] = { at: Date.now(), r: res }; delete stat.err[qid]; if (res !== "exists") made++; }
        catch (e) { stat.err[qid] = { at: Date.now(), msg: String((e && e.message) || e).slice(0, 200) }; bad++; }
        changed = true;
      }
      // forget old receipts the page no longer asks about
      const old = Date.now() - 30 * 864e5;
      for (const k of Object.keys(stat.done)) if (!out[k] && stat.done[k].at < old) { delete stat.done[k]; changed = true; }
      for (const k of Object.keys(stat.err)) if (!out[k]) { delete stat.err[k]; changed = true; }
      if (changed || manual || !stat.seen || Date.now() - stat.seen > 10 * 60000) {
        stat.seen = Date.now(); stat.ver = VER;
        await this.gh("/gists/" + id, "PATCH", { files: { [STAT]: { content: JSON.stringify(stat) } } });
      }
      if (made) { new Notice("English100: 학습장 문장 " + made + "개를 넣었어요"); await this.makeChunkNotes(); }
      if (bad) new Notice("English100: " + bad + "개를 넣지 못했어요. 학습장에서 이유를 확인하세요");
      if (manual && !made && !bad) new Notice("English100: 새로 보낸 문장이 없어요");
    } catch (e) {
      if (manual) new Notice("English100: " + ((e && e.message) || e));
    } finally { this.busy = false; }
  }
  patchGraphsSoon() { [100, 600, 1500, 3000].forEach(ms => window.setTimeout(() => this.patchGraphs(), ms)); }
  patchGraphs() {
    try {
      for (const type of ["graph", "localgraph"]) for (const leaf of this.app.workspace.getLeavesOfType(type)) {
        const r = leaf.view && leaf.view.renderer; if (!r) continue;
        if (!r.__e100 && typeof r.setData === "function") { const orig = r.setData, plugin = this; r.__e100 = true;
          r.setData = function () { const out = orig.apply(this, arguments); try { plugin.sizeNodes(this); } catch (e) {} return out; }; }
        this.sizeNodes(r);
      }
    } catch (e) {}
  }
  isKey(id) {
    const path = String(id || ""); if (!path.startsWith(CHUNK + "/")) return false;
    const name = path.slice(CHUNK.length + 1).replace(/\.md$/i, "").toLowerCase().replace(/[’]/g, "'").replace(/[~?]/g, "").replace(/\s+/g, " ").trim();
    if (KEY_CHUNKS.has(name) || KEY_CHUNKS.has(name.replace(/ (sth|something|someone)$/, ""))) return true;
    const f = this.app.vault.getAbstractFileByPath(path), c = f && this.app.metadataCache.getFileCache(f);
    const tags = [].concat((c && c.frontmatter && c.frontmatter.tags) || [], ((c && c.tags) || []).map(t => t.tag));
    return tags.some(t => String(t).replace(/^#/, "") === "핵심");
  }
  sizeNodes(r) {
    const plugin = this; let hit = false;
    for (const n of (r.nodes || [])) {
      if (n.__e100 || typeof n.getSize !== "function" || !this.isKey(n.id)) continue;
      const g = n.getSize; n.__e100 = true; hit = true;
      n.getSize = function () { return g.call(this) * (Number(plugin.settings.chunkScale) || 1); };
    }
    if (hit && typeof r.changed === "function") r.changed();
  }
  // Chunk links like [[be okay with]] become real notes in 03 표현 (never overwrites), so they can be colored and opened
  async makeChunkNotes() {
    const un = this.app.metadataCache.unresolvedLinks || {}; let n = 0;
    for (const src of Object.keys(un)) {
      if (!src.startsWith(SENT + "/")) continue;
      for (const name of Object.keys(un[src])) {
        const clean = name.split("#")[0].split("|")[0].replace(/[*"\\/<>:|?#^\[\]]/g, "").trim();
        if (!clean || this.app.metadataCache.getFirstLinkpathDest(clean, src)) continue;
        const path = normalizePath(CHUNK + "/" + clean + ".md");
        if (this.app.vault.getAbstractFileByPath(path)) continue;
        await this.ensureFolder(path); await this.app.vault.create(path, CHUNK_MD).catch(() => {}); n++;
      }
    }
    return n;
  }
  graphOpts(extra) { return Object.assign({ search: GRAPH_FILTER, colorGroups: GRAPH_COLORS, showTags: false, showAttachments: false, showArrow: false }, extra || {}); }
  async tidyGraph(manual) {
    try {
      const made = await this.makeChunkNotes();
      const opts = this.graphOpts({ hideUnresolved: true });
      const gp = this.app.internalPlugins && this.app.internalPlugins.getPluginById && this.app.internalPlugins.getPluginById("graph");
      const inst = gp && gp.instance;
      if (inst && inst.options) { Object.assign(inst.options, opts); if (inst.saveOptions) await inst.saveOptions(); }
      const file = normalizePath(this.app.vault.configDir + "/graph.json"); let cur = {};
      try { cur = JSON.parse(await this.app.vault.adapter.read(file)); } catch (e) {}
      await this.app.vault.adapter.write(file, JSON.stringify(Object.assign(cur, opts), null, 2));
      this.settings.graphDone = true; await this.saveData(this.settings);
      new Notice("English100: 그래프를 정리했어요" + (made ? " (표현 노트 " + made + "개 만듦)" : "") + ". 그래프를 다시 열면 보여요");
    } catch (e) { if (manual) new Notice("English100: 그래프 정리 실패 - " + ((e && e.message) || e)); }
  }
  // Local graph of the open note: from a chunk note 1 step (all sentences with it), from a sentence 2 steps
  async openLocal() {
    const f = this.app.workspace.getActiveFile();
    if (!f) { new Notice("English100: 먼저 표현 노트나 문장 노트를 열어 주세요"); return; }
    const jumps = f.path.startsWith(CHUNK + "/") ? 1 : 2;
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({ type: "localgraph", active: true, state: { file: f.path, options: this.graphOpts({
      localJumps: jumps, localBacklinks: true, localForelinks: true, localInterlinks: false, hideUnresolved: false, showOrphans: true,
      textFadeMultiplier: -1, nodeSizeMultiplier: 1.3, lineSizeMultiplier: 1.2 }) } });
    this.app.workspace.revealLeaf(leaf);
  }
  async ensureFolder(path) {
    const parts = path.split("/").slice(0, -1); let cur = "";
    for (const p of parts) { cur = cur ? cur + "/" + p : p; if (!this.app.vault.getAbstractFileByPath(cur)) await this.app.vault.createFolder(cur).catch(() => {}); }
  }
  async apply(it) {
    if (!it || !it.path) throw new Error("내용이 비어 있어요");
    const path = normalizePath(it.path), md = String(it.md || "");
    const f = this.app.vault.getAbstractFileByPath(path);
    if (f && !(f instanceof TFile)) throw new Error("같은 이름의 폴더가 있어요");
    if (it.mode === "overwrite") { if (f) { await this.app.vault.modify(f, md); return "overwritten"; } await this.ensureFolder(path); await this.app.vault.create(path, md); return "created"; }
    if (it.mode === "append") {
      if (f) { const cur = await this.app.vault.read(f); if (cur.includes(md.trim())) return "exists"; await this.app.vault.append(f, (cur.endsWith("\n") ? "" : "\n") + md); return "appended"; }
      await this.ensureFolder(path); await this.app.vault.create(path, String(it.first || md)); return "created";
    }
    if (f) return "exists";            // create: never overwrite (keeps Spaced Repetition data)
    await this.ensureFolder(path); await this.app.vault.create(path, md); return "created";
  }
};

class Tab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const el = this.containerEl; el.empty();
    el.createEl("p", { text: "학습장(웹)과 같은 GitHub 토큰(ghp_…)을 넣으면, 학습장에서 보낸 문장이 옵시디언을 열 때 자동으로 들어와요." });
    new Setting(el).setName("GitHub 토큰").setDesc("학습장 키 설정에 넣은 것과 같은 토큰")
      .addText(t => t.setPlaceholder("ghp_...").setValue(this.plugin.settings.token).onChange(async v => {
        this.plugin.settings.token = v.replace(/[^\x21-\x7e]/g, ""); this.plugin.settings.gistId = ""; await this.plugin.saveData(this.plugin.settings); }));
    new Setting(el).setName("핵심 표현 원 크기").setDesc("각 Day의 핵심 패턴 표현(예: be into, be afraid of) 원만 몇 배 크게 보일지. 다른 표현 노트에 태그 핵심을 붙이면 그것도 커져요")
      .addDropdown(d => { [["1", "그대로"], ["1.5", "1.5배"], ["2", "2배"], ["2.5", "2.5배"], ["3", "3배"]].forEach(([v, t]) => d.addOption(v, t));
        d.setValue(String(this.plugin.settings.chunkScale || 1.5)).onChange(async v => { this.plugin.settings.chunkScale = Number(v); await this.plugin.saveData(this.plugin.settings);
          new Notice("English100: 그래프를 닫았다가 다시 열면 바뀐 크기가 보여요"); }); });
    new Setting(el).setName("지금 가져오기").setDesc("연결을 확인하고 기다리는 문장을 바로 넣어요")
      .addButton(b => b.setButtonText("가져오기").setCta().onClick(() => this.plugin.run(true)));
  }
}
