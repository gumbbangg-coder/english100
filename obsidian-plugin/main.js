// English100 Inbox: reads the study page's synced record (secret GitHub Gist) and creates the queued notes.
// Rules: "create" never touches an existing note; "overwrite" only when the page asked (뜻 넣기);
// "append" adds a journal entry once (skips if that exact text is already there).
const { Plugin, PluginSettingTab, Setting, Notice, requestUrl, normalizePath, TFile } = require("obsidian");
const REC = "english100-record.json", STAT = "english100-obsidian.json", VER = "1.0.0";

module.exports = class English100Inbox extends Plugin {
  async onload() {
    this.settings = Object.assign({ token: "", gistId: "" }, await this.loadData());
    this.addSettingTab(new Tab(this.app, this));
    this.addCommand({ id: "import-now", name: "학습장 문장 지금 가져오기", callback: () => this.run(true) });
    this.addRibbonIcon("download", "학습장 문장 가져오기", () => this.run(true));
    this.app.workspace.onLayoutReady(() => this.burst());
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
      if (made) new Notice("English100: 학습장 문장 " + made + "개를 넣었어요");
      if (bad) new Notice("English100: " + bad + "개를 넣지 못했어요. 학습장에서 이유를 확인하세요");
      if (manual && !made && !bad) new Notice("English100: 새로 보낸 문장이 없어요");
    } catch (e) {
      if (manual) new Notice("English100: " + ((e && e.message) || e));
    } finally { this.busy = false; }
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
    new Setting(el).setName("지금 가져오기").setDesc("연결을 확인하고 기다리는 문장을 바로 넣어요")
      .addButton(b => b.setButtonText("가져오기").setCta().onClick(() => this.plugin.run(true)));
  }
}
