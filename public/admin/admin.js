/* 云便签 · 管理后台前端（零依赖，原生 JS） */
(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var STORE_KEY = "cn-admin-key";
  var NAME_RE = /^[A-Za-z0-9_\u4e00-\u9fa5-]{1,64}$/;
  var DAY = 86400000;

  var S = {
    key: "",
    tab: "overview",
    notes: [],
    stats: {},
    config: { banned: "", permanent: [], permanentCustomized: false, defaultPermanent: [] },
    permDraft: [],
    bannedDirty: false,
    permDirty: false,
    filter: "all",
    query: "",
    detailName: null,
    pmName: null,
    busy: false,
    toastTimer: null,
  };

  /* ---------- 基础工具 ---------- */
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    attrs = attrs || {};
    for (var k in attrs) {
      var v = attrs[k];
      if (v === null || v === undefined) continue;
      if (k === "class") node.className = v;
      else if (k === "text") node.textContent = v;
      else if (k.slice(0, 2) === "on" && typeof v === "function") node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }

  function pad2(n) { return (n < 10 ? "0" : "") + n; }
  function fmtNum(n) { return (Number(n) || 0).toLocaleString("zh-CN"); }
  function fmtTime(ts) {
    if (!ts) return "-";
    var d = new Date(ts);
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function toast(msg) {
    var t = $("admToast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(function () { t.hidden = true; }, 2400);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast("✓ 已复制"); }, function () { toast("复制失败，请手动复制"); });
    } else {
      toast("当前浏览器不支持自动复制");
    }
  }

  function sha256Hex(text) {
    if (!(window.crypto && window.crypto.subtle)) {
      return Promise.reject(new Error("当前环境不支持 WebCrypto，请通过 https 访问"));
    }
    return window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)).then(function (buf) {
      var bytes = new Uint8Array(buf), out = "";
      for (var i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
      return out;
    });
  }

  function api(path, opts) {
    opts = opts || {};
    var headers = {};
    if (S.key) headers["x-admin-pw"] = S.key;
    if (opts.body !== undefined) headers["content-type"] = "application/json";
    var init = { method: opts.method || "GET", headers: headers };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
    return fetch(path, init).then(function (res) {
      return res.text().then(function (txt) {
        var data = {};
        try { data = txt ? JSON.parse(txt) : {}; } catch (e) { data = {}; }
        if (!res.ok) {
          var err = new Error(data.error || ("请求失败（HTTP " + res.status + "）"));
          err.status = res.status;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  }

  function handleErr(e) {
    if (e && e.status === 401) { forceLogout(e.message || "登录已失效，请重新输入管理员密码"); return; }
    toast("✗ " + (e && e.message ? e.message : "操作失败"));
  }

  /* ---------- 登录 / 退出 ---------- */
  function showLogin(initialized, msg) {
    $("adminView").hidden = true;
    $("noteModal").hidden = true;
    $("pwModal").hidden = true;
    S.detailName = null;
    S.pmName = null;
    $("loginView").hidden = false;
    $("initHint").hidden = !!initialized;
    $("loginErr").textContent = msg || "";
    $("loginPw").value = "";
    document.title = "登录 · 云便签管理后台";
    try { $("loginPw").focus(); } catch (e) {}
  }

  function forceLogout(msg) {
    S.key = "";
    try { sessionStorage.removeItem(STORE_KEY); } catch (e) {}
    showLogin(true, msg || "");
  }

  function logout() {
    S.key = "";
    try { sessionStorage.removeItem(STORE_KEY); } catch (e) {}
    showLogin(true, "");
  }

  function doLogin() {
    var pw = $("loginPw").value;
    if (!pw) { $("loginErr").textContent = "请输入管理员密码"; return; }
    $("loginErr").textContent = "";
    $("loginGo").disabled = true;
    sha256Hex(pw).then(function (key) {
      S.key = key;
      return api("/api/admin/auth");
    }).then(function (r) {
      $("loginGo").disabled = false;
      if (!r.initialized) { S.key = ""; showLogin(false); return; }
      if (!r.ok) { S.key = ""; $("loginErr").textContent = "管理员密码错误"; return; }
      try { sessionStorage.setItem(STORE_KEY, S.key); } catch (e) {}
      enterAdmin();
    }).catch(function (e) {
      $("loginGo").disabled = false;
      S.key = "";
      $("loginErr").textContent = (e && e.message) || "登录失败";
    });
  }

  function enterAdmin() {
    $("loginView").hidden = true;
    $("adminView").hidden = false;
    document.title = "管理后台 · 云便签";
    S.bannedDirty = false;
    S.permDirty = false;
    setTab(S.tab || "overview");
    loadData();
  }

  /* ---------- 数据加载 ---------- */
  function loadData() {
    return Promise.all([api("/api/admin/notes"), api("/api/admin/config")]).then(function (arr) {
      var notesRes = arr[0], cfgRes = arr[1];
      S.notes = notesRes.notes || [];
      S.stats = notesRes.stats || {};
      S.config = {
        banned: cfgRes.banned || "",
        permanent: Array.isArray(cfgRes.permanent) ? cfgRes.permanent : [],
        permanentCustomized: !!cfgRes.permanentCustomized,
        defaultPermanent: Array.isArray(cfgRes.defaultPermanent) ? cfgRes.defaultPermanent : [],
      };
      if (!S.bannedDirty) $("bannedText").value = S.config.banned;
      updateBannedCount();
      if (!S.permDirty) S.permDraft = S.config.permanent.slice();
      renderStats();
      renderRecent();
      renderNotes();
      renderPermChips();
      $("permDefault").textContent = S.config.defaultPermanent.join("、") || "（无）";
    }).catch(handleErr);
  }

  function renderStats() {
    var s = S.stats || {};
    $("stNotebooks").textContent = fmtNum(s.notebooks);
    $("stPages").textContent = fmtNum(s.pages);
    $("stChars").textContent = fmtNum(s.chars);
    $("stReads").textContent = fmtNum(s.reads);
    $("stImages").textContent = fmtNum(s.images);
    $("stPerm").textContent = fmtNum(s.permanent);
    $("stTrash").textContent = fmtNum(s.trash);
    $("stBanned").textContent = fmtNum(s.banned);
  }

  function renderRecent() {
    var ul = $("recentList");
    ul.innerHTML = "";
    var top = S.notes.slice(0, 8);
    $("recentEmpty").hidden = !!top.length;
    top.forEach(function (n) {
      ul.appendChild(el("li", null, [
        el("button", { class: "adm-recent-item", type: "button", onclick: function () { openNote(n.name); } }, [
          el("span", { class: "adm-recent-name", text: n.name }),
          el("span", { class: "adm-recent-title", text: n.title }),
          el("span", { class: "adm-recent-time", text: fmtTime(n.updatedAt) }),
        ]),
      ]));
    });
  }

  /* ---------- 笔记本列表 ---------- */
  function matchNote(n) {
    if (S.filter === "permanent" && !n.permanent) return false;
    if (S.filter === "normal" && n.permanent) return false;
    if (S.filter === "password" && !n.hasPassword) return false;
    if (S.filter === "readonly" && !n.readOnly) return false;
    if (S.query) {
      var q = S.query.toLowerCase();
      if (n.name.toLowerCase().indexOf(q) < 0 && (n.title || "").toLowerCase().indexOf(q) < 0) return false;
    }
    return true;
  }

  function expCell(n) {
    if (n.permanent) return el("span", { class: "badge ok", text: "永久" });
    var left = Math.ceil((n.expiresAt - Date.now()) / DAY);
    if (!n.expiresAt || left <= 0) return el("span", { class: "badge danger", text: "已过期", title: fmtTime(n.expiresAt) });
    if (left <= 3) return el("span", { class: "badge warn", text: "剩 " + left + " 天", title: fmtTime(n.expiresAt) });
    return el("span", { class: "adm-exp", text: "剩 " + left + " 天", title: "预计过期：" + fmtTime(n.expiresAt) });
  }

  function flagsCell(n) {
    var wrap = el("div", { class: "adm-flags" });
    if (n.hasPassword) wrap.appendChild(el("span", { class: "badge warn", text: "🔒 密码" }));
    if (n.readOnly) wrap.appendChild(el("span", { class: "badge", text: "👁 只读" }));
    if (!n.hasPassword && !n.readOnly) wrap.appendChild(el("span", { class: "badge muted", text: "公开" }));
    if (n.pinned) wrap.appendChild(el("span", { class: "badge muted", text: "📌 " + n.pinned }));
    if (n.trash) wrap.appendChild(el("span", { class: "badge muted", text: "🗑 " + n.trash }));
    return wrap;
  }

  function renderNotes() {
    var tbody = $("notesBody");
    tbody.innerHTML = "";
    var list = S.notes.filter(matchNote);
    $("notesEmpty").hidden = !!list.length;
    list.forEach(function (n) {
      tbody.appendChild(el("tr", null, [
        el("td", null, [
          el("span", { class: "adm-name", text: n.name }),
          el("span", { class: "adm-note-title", text: n.title, title: n.title }),
        ]),
        el("td", null, [
          el("span", { class: "adm-sub", text: n.pages + " 页 · " + fmtNum(n.chars) + " 字" }),
        ]),
        el("td", { class: "num", text: fmtNum(n.reads) }),
        el("td", { class: "adm-sub", text: fmtTime(n.updatedAt) }),
        el("td", null, [expCell(n)]),
        el("td", null, [flagsCell(n)]),
        el("td", null, [
          el("div", { class: "adm-acts" }, [
            el("button", { class: "btn", type: "button", text: "查看", onclick: function () { openNote(n.name); } }),
            el("button", { class: "btn", type: "button", text: n.hasPassword ? "重置密码" : "设密码", onclick: function () { openPwReset(n.name, n.hasPassword); } }),
            el("button", { class: "btn", type: "button", text: n.permanent ? "取消永久" : "设为永久", onclick: function () { quickTogglePermanent(n.name); } }),
            el("button", { class: "btn btn-quiet", type: "button", text: "删除", onclick: function () { deleteNoteFlow(n.name, n); } }),
          ]),
        ]),
      ]));
    });
  }

  function quickTogglePermanent(name) {
    if (S.busy) return;
    var cur = S.config.permanent.slice();
    var idx = cur.indexOf(name);
    var willPermanent = idx < 0;
    if (willPermanent) cur.push(name); else cur.splice(idx, 1);
    S.busy = true;
    api("/api/admin/permanent", { method: "POST", body: { names: cur } }).then(function (r) {
      S.busy = false;
      S.config.permanent = (r.names || cur).slice();
      if (!S.permDirty) S.permDraft = S.config.permanent.slice();
      toast(willPermanent ? "✓ 已设为永久：" + name : "已取消永久：" + name);
      return loadData();
    }).catch(function (e) { S.busy = false; handleErr(e); });
  }

  function deleteNoteFlow(name, summary) {
    if (S.busy) return Promise.resolve(false);
    if (!summary) {
      summary = S.notes.filter(function (x) { return x.name === name; })[0] || null;
    }
    var detail = summary
      ? ("将删除 " + summary.pages + " 个页面、" + summary.images + " 张图片和阅读记录")
      : "将同时删除其全部页面、图片和阅读记录";
    if (!window.confirm("确定彻底删除笔记本「" + name + "」？\n\n" + detail + "，删除后不可恢复。")) return Promise.resolve(false);
    S.busy = true;
    return api("/api/admin/note/" + encodeURIComponent(name), { method: "DELETE" }).then(function () {
      S.busy = false;
      toast("✓ 已彻底删除：「" + name + "」");
      if (S.detailName === name) closeNote();
      return loadData().then(function () { return true; });
    }).catch(function (e) { S.busy = false; handleErr(e); return false; });
  }

  /* ---------- 笔记本详情弹窗 ---------- */
  function openNote(name) {
    api("/api/admin/note/" + encodeURIComponent(name)).then(function (d) {
      S.detailName = name;
      $("nmTitle").textContent = "笔记本：" + d.name;

      var meta = $("nmMeta");
      meta.innerHTML = "";
      function m(k, v) {
        meta.appendChild(el("div", null, [
          el("span", { class: "k", text: k }),
          el("span", { class: "v", text: v }),
        ]));
      }
      var chars = 0;
      (d.pages || []).forEach(function (p) { chars += (p.title || "").length + (p.content || "").length; });
      m("标题", d.title || "-");
      m("页数", d.pages.length + " 页");
      m("字数", fmtNum(chars));
      m("阅读", fmtNum(d.reads));
      m("状态", (d.permanent ? "永久" : "普通") + " · " + (d.hasPassword ? "有访问密码" : "无密码") + (d.readOnly ? " · 只读" : ""));
      m("图片", (d.images || []).length + " 张");
      m("创建时间", fmtTime(d.createdAt));
      m("更新时间", fmtTime(d.updatedAt));
      m("过期时间", d.permanent ? "永久有效" : fmtTime(d.expiresAt));

      var box = $("nmPages");
      box.innerHTML = "";
      if (!d.pages.length) box.appendChild(el("p", { class: "nb-empty", text: "这个笔记本没有页面" }));
      d.pages.forEach(function (p, i) {
        var head = el("div", { class: "adm-nm-page-head" }, [
          el("span", { class: "adm-nm-idx", text: "#" + (i + 1) }),
          el("span", { class: "adm-nm-page-title", text: p.title || "（无标题）" }),
          el("span", { class: "adm-sub", text: (p.content || "").length + " 字" }),
        ]);
        if (p.pinned) head.appendChild(el("span", { class: "badge", text: "置顶" }));
        head.appendChild(el("span", { class: "adm-nm-arrow", text: "▸", "aria-hidden": "true" }));
        var det = el("details", { class: "adm-nm-page" }, [
          el("summary", { class: "adm-nm-summary" }, [head]),
          el("pre", { class: "adm-nm-pre", text: p.content || "（空白页面）" }),
        ]);
        if (i === 0) det.setAttribute("open", "");
        box.appendChild(det);
      });

      var trash = d.trash || [];
      $("nmTrash").hidden = !trash.length;
      $("nmTrash").textContent = trash.length ? ("回收站中有 " + trash.length + " 个已删除页面（30 天内自动清除）") : "";

      $("noteModal").hidden = false;
    }).catch(function (e) { handleErr(e); });
  }

  function closeNote() {
    $("noteModal").hidden = true;
    S.detailName = null;
  }

  /* ---------- 重置 / 清除访问密码 ---------- */
  function openPwReset(name, hasPassword) {
    S.pmName = name;
    $("pmTitle").textContent = (hasPassword ? "重置访问密码：" : "设置访问密码：") + name;
    $("pmDesc").textContent = hasPassword
      ? "该笔记本当前设置了访问密码。可以为它设置一个新密码，或清除密码。"
      : "该笔记本当前没有访问密码。可以在这里为它设置访问密码。";
    $("pmInput").value = "";
    $("pmErr").textContent = "";
    $("pwModal").hidden = false;
    try { $("pmInput").focus(); } catch (e) {}
  }
  function closePwReset() {
    $("pwModal").hidden = true;
    S.pmName = null;
    $("pmInput").value = "";
    $("pmErr").textContent = "";
  }
  function savePwReset() {
    if (!S.pmName || S.busy) return;
    var pw = $("pmInput").value;
    if (pw.length > 128) { $("pmErr").textContent = "访问密码最长 128 位"; return; }
    var name = S.pmName;
    S.busy = true;
    $("pmSave").disabled = true;
    api("/api/admin/note/" + encodeURIComponent(name) + "/password", {
      method: "POST",
      body: { password: pw === "" ? null : pw },
    }).then(function (r) {
      S.busy = false;
      $("pmSave").disabled = false;
      closePwReset();
      toast(r.hasPassword ? "✓ 已重置「" + name + "」的访问密码" : "✓ 已清除「" + name + "」的访问密码");
      return loadData();
    }).catch(function (e) {
      S.busy = false;
      $("pmSave").disabled = false;
      if (e && e.status === 401) { handleErr(e); return; }
      $("pmErr").textContent = (e && e.message) || "保存失败";
    });
  }

  /* ---------- 违禁词 ---------- */
  function countBanned(text) {
    return text ? text.split(/[\n,，、]+/).map(function (w) { return w.trim(); }).filter(Boolean).length : 0;
  }
  function updateBannedCount() {
    $("bannedCount").textContent = countBanned($("bannedText").value) + " 个词";
  }
  function saveBanned() {
    if (S.busy) return;
    var text = $("bannedText").value;
    S.busy = true;
    $("bannedSave").disabled = true;
    api("/api/admin/banned", { method: "POST", body: { text: text } }).then(function (r) {
      S.busy = false;
      $("bannedSave").disabled = false;
      S.bannedDirty = false;
      S.config.banned = text;
      S.stats.banned = r.count;
      $("bannedSaved").textContent = "✓ 已保存（" + r.count + " 个词）";
      renderStats();
      toast("✓ 违禁词库已保存，最多 60 秒全站生效");
    }).catch(function (e) {
      S.busy = false;
      $("bannedSave").disabled = false;
      handleErr(e);
    });
  }

  /* ---------- 永久名单 ---------- */
  function renderPermChips() {
    var box = $("permList");
    box.innerHTML = "";
    $("permEmpty").hidden = !!S.permDraft.length;
    S.permDraft.forEach(function (name) {
      box.appendChild(el("span", { class: "adm-perm-chip" }, [
        document.createTextNode(name),
        el("button", {
          type: "button", title: "移除 " + name, text: "✕",
          onclick: function () {
            S.permDraft = S.permDraft.filter(function (x) { return x !== name; });
            S.permDirty = true;
            $("permSaved").textContent = "";
            renderPermChips();
          },
        }),
      ]));
    });
  }
  function addPerm() {
    var input = $("permInput");
    var name = input.value.trim();
    if (!name) return;
    if (!NAME_RE.test(name)) { toast("名称只能包含字母、数字、下划线、中文或连字符（1-64 位）"); return; }
    if (S.permDraft.indexOf(name) >= 0) { toast("「" + name + "」已在名单中"); input.value = ""; return; }
    S.permDraft.push(name);
    S.permDirty = true;
    $("permSaved").textContent = "";
    input.value = "";
    renderPermChips();
    input.focus();
  }
  function savePermanent() {
    if (S.busy) return;
    S.busy = true;
    $("permSave").disabled = true;
    api("/api/admin/permanent", { method: "POST", body: { names: S.permDraft } }).then(function (r) {
      S.busy = false;
      $("permSave").disabled = false;
      S.permDirty = false;
      S.config.permanent = (r.names || S.permDraft).slice();
      S.permDraft = S.config.permanent.slice();
      $("permSaved").textContent = "✓ 已保存，TTL 已同步";
      renderPermChips();
      toast("✓ 永久名单已保存并立即生效");
      return loadData();
    }).catch(function (e) {
      S.busy = false;
      $("permSave").disabled = false;
      handleErr(e);
    });
  }

  /* ---------- 修改密码 ---------- */
  function savePassword() {
    var a = $("newPw").value, b = $("newPw2").value;
    $("pwErr").textContent = "";
    $("pwSaved").textContent = "";
    if (a.length < 8) { $("pwErr").textContent = "新密码至少 8 位"; return; }
    if (a !== b) { $("pwErr").textContent = "两次输入的新密码不一致"; return; }
    if (S.busy) return;
    S.busy = true;
    $("pwSave").disabled = true;
    sha256Hex(a).then(function (newKey) {
      return api("/api/admin/password", { method: "POST", body: { newKey: newKey } }).then(function () { return newKey; });
    }).then(function (newKey) {
      S.key = newKey;
      try { sessionStorage.setItem(STORE_KEY, newKey); } catch (e) {}
      $("newPw").value = "";
      $("newPw2").value = "";
      $("pwSaved").textContent = "✓ 密码已更新";
      S.busy = false;
      $("pwSave").disabled = false;
      toast("✓ 管理员密码已更新（其他已登录设备需重新登录）");
    }).catch(function (e) {
      S.busy = false;
      $("pwSave").disabled = false;
      if (e && e.status === 401) { handleErr(e); return; }
      $("pwErr").textContent = (e && e.message) || "更新失败";
    });
  }

  /* ---------- 标签页 ---------- */
  var TABS = ["overview", "notes", "banned", "permanent", "settings"];
  function setTab(name) {
    if (TABS.indexOf(name) < 0) name = "overview";
    S.tab = name;
    var tabs = document.querySelectorAll(".adm-tab");
    for (var i = 0; i < tabs.length; i++) {
      tabs[i].classList.toggle("is-on", tabs[i].getAttribute("data-tab") === name);
    }
    TABS.forEach(function (t) { $("tab-" + t).hidden = t !== name; });
  }

  /* ---------- 事件绑定 ---------- */
  function wire() {
    $("loginGo").addEventListener("click", doLogin);
    $("loginPw").addEventListener("keydown", function (e) { if (e.key === "Enter") doLogin(); });
    $("logoutBtn").addEventListener("click", logout);

    var tabs = document.querySelectorAll(".adm-tab");
    for (var i = 0; i < tabs.length; i++) {
      (function (btn) {
        btn.addEventListener("click", function () { setTab(btn.getAttribute("data-tab")); });
      })(tabs[i]);
    }

    $("refreshBtn").addEventListener("click", function () { loadData().then(function () { toast("✓ 数据已刷新"); }); });
    $("notesRefresh").addEventListener("click", function () { loadData().then(function () { toast("✓ 数据已刷新"); }); });
    $("noteSearch").addEventListener("input", function () { S.query = this.value.trim(); renderNotes(); });

    var chips = $("noteFilters").querySelectorAll(".adm-chip");
    for (var j = 0; j < chips.length; j++) {
      (function (chip) {
        chip.addEventListener("click", function () {
          S.filter = chip.getAttribute("data-filter");
          var all = $("noteFilters").querySelectorAll(".adm-chip");
          for (var k = 0; k < all.length; k++) all[k].classList.toggle("is-on", all[k] === chip);
          renderNotes();
        });
      })(chips[j]);
    }

    $("bannedText").addEventListener("input", function () {
      S.bannedDirty = true;
      $("bannedSaved").textContent = "";
      updateBannedCount();
    });
    $("bannedSave").addEventListener("click", saveBanned);

    $("permAdd").addEventListener("click", addPerm);
    $("permInput").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); addPerm(); } });
    $("permReset").addEventListener("click", function () {
      S.permDraft = S.config.defaultPermanent.slice();
      S.permDirty = true;
      $("permSaved").textContent = "";
      renderPermChips();
      toast("已恢复默认名单草稿，点击「保存名单」生效");
    });
    $("permSave").addEventListener("click", savePermanent);

    $("pwSave").addEventListener("click", savePassword);
    $("newPw2").addEventListener("keydown", function (e) { if (e.key === "Enter") savePassword(); });

    $("nmClose").addEventListener("click", closeNote);
    $("nmDone").addEventListener("click", closeNote);
    $("noteModal").addEventListener("click", function (e) { if (e.target === this) closeNote(); });
    $("nmOpen").addEventListener("click", function () { if (S.detailName) window.open("/" + encodeURIComponent(S.detailName), "_blank"); });
    $("nmCopy").addEventListener("click", function () { if (S.detailName) copyText(location.origin + "/" + encodeURIComponent(S.detailName)); });
    $("nmDelete").addEventListener("click", function () { if (S.detailName) deleteNoteFlow(S.detailName, null); });

    $("pmClose").addEventListener("click", closePwReset);
    $("pmCancel").addEventListener("click", closePwReset);
    $("pmSave").addEventListener("click", savePwReset);
    $("pmInput").addEventListener("keydown", function (e) { if (e.key === "Enter") { e.preventDefault(); savePwReset(); } });
    $("pwModal").addEventListener("click", function (e) { if (e.target === this) closePwReset(); });

    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      if (!$("pwModal").hidden) { closePwReset(); return; }
      if (!$("noteModal").hidden) closeNote();
    });
  }

  function boot() {
    wire();
    var saved = "";
    try { saved = sessionStorage.getItem(STORE_KEY) || ""; } catch (e) {}
    S.key = saved;
    api("/api/admin/auth").then(function (r) {
      if (!r.initialized) { showLogin(false); return; }
      if (r.ok) { enterAdmin(); return; }
      S.key = "";
      showLogin(true);
    }).catch(function (e) {
      showLogin(true, "连接服务失败：" + ((e && e.message) || "请稍后重试"));
    });
  }

  boot();
})();
