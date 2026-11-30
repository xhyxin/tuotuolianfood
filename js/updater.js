/* 「检查更新」按钮逻辑：
 *  1. exe/apk 客户端：由壳注入 window.NativeBridge.checkUpdate()，直接调用；
 *  2. 本地服务版（打开查询器.bat 启动）：fetch 同源 /api/update，
 *     服务端负责 测网络 -> 访问更新源比对 -> 下载改名合并 -> 返回结果；
 *  3. 直接双击 index.html（file://）：浏览器不允许跨域和写文件，
 *     提示改用「打开查询器.bat」打开（文案走 i18n，见 js/i18n.js）。
 *  更新成功后有新角色时自动刷新页面加载新数据。
 *
 *  ── 2026-11-29 第十二轮：APK 端更新逻辑搬到网页层（旧壳热更提速）──
 *  2026-11-15 的「增量更新」只写在壳注入的 apk_bridge.js 里，而壳文件永远不会被
 *  热更新覆盖 → 2.99 及更早的旧壳拿不到增量逻辑，仍走 19MB 整包（gh-proxy 已死、
 *  codeload 直连极慢），表现为「一直检查中 / 很慢，多试几次才成功」。
 *  本文件属于网页本体、可随热更新送达：在所有壳里它都在 apk_bridge.js 之后执行，
 *  会用下面的完整实现接管 window.NativeBridge.checkUpdate()（旧桥逻辑随之作废）：
 *    ① 版本号比对：raw?t → api contents?t（GitHub 官方优先）→ jsdelivr 兜底，
 *       三路并行、官方结果优先，官方都失败才用镜像（杜绝镜像旧值抢先误判）；
 *    ② 增量优先：取 update-manifest.json（含 version / base / files 变化集 +
 *       全量 tree 指纹表）——
 *       · base == 本地版本 → 只下载清单 files 里的变化文件（秒级）；
 *       · 更旧的版本 → 本地逐文件算 git blob 指纹与 tree 表比对，只下差异
 *         （与 exe 端「按资源热更」同款机制，任意旧版本都能一步到位）；
 *       · 每个文件下载后校验 blob 指纹 + 字节数，jsdelivr CDN 旧缓存等任何
 *         错误内容都会被拒掉换下一源，绝不会写坏数据；
 *       · 写入用壳自带的 saveFile（override 优先加载），js/data.js 最后写，
 *         失败的文件跳过且版本号不动，下次检查自动续传；
 *       · 上游删除的文件无法用 saveFile 送达，但旧文件不再被新页面引用、
 *         留在 override 里无害，直接忽略（不为此回退整包）。
 *    ③ 增量链路整体失败才回退 19MB 整包（GitHub 官方三端点，同 3.00）。
 *  依赖壳注入的 window.NativeBridgeRaw（proxy/saveFile/applyUpdateFromUrls，
 *  2026-09-13 起所有壳都有，无需改 Java）。exe / 网页 / file:// 环境行为不变。
 */
(function () {
  "use strict";
  var fileHint = "当前是直接双击打开的网页，浏览器不允许联网更新。" +
    "请关闭后使用文件夹里的「打开查询器.bat」打开，即可在线检查更新。";

  /* ==================== APK 端：自足式增量更新（网页层实现） ==================== */
  var RAW = window.NativeBridgeRaw;
  if (RAW && typeof RAW.proxy === "function" && typeof RAW.saveFile === "function") {
    initApkUpdater(RAW);
  }

  function initApkUpdater(RAW) {
    // ---------- 常量 ----------
    var REPO = "xhyxin/tuotuolianfood";
    var BRANCH = "main";
    var ENC_TXT = encodeURIComponent("版本号校对.txt");
    var GH_API = "https://api.github.com/repos/" + REPO + "/contents/";
    var GH_BLOB = "https://api.github.com/repos/" + REPO + "/git/blobs/";
    var RAW_BASE = "https://raw.githubusercontent.com/" + REPO + "/" + BRANCH + "/";
    var JSDELIVR = "https://cdn.jsdelivr.net/gh/" + REPO + "@" + BRANCH + "/";
    var INJECT_TAG = '<script src="/apk_bridge.js"></script>';
    var SHA_CACHE_KEY = "tuotuoShaCache";
    var POOL_COMPARE = 6, POOL_DOWNLOAD = 4;

    // ---------- 字节 / 文本 ----------
    function b64ToBytes(b64) {
      var bin = atob(b64), out = new Uint8Array(bin.length);
      for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    function bytesToText(u8) {
      try { return new TextDecoder("utf-8").decode(u8); }
      catch (e) {
        var s = "", CH = 0x8000;
        for (var i = 0; i < u8.length; i += CH)
          s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
        return decodeURIComponent(escape(s));
      }
    }
    function textToBytes(s) {
      try { return new TextEncoder().encode(s); }
      catch (e) { return null; }  // 老设备没有 TextEncoder：调用方跳过加解密类操作
    }
    /** 字节 → latin1 字符串（可 btoa 回写，多字节内容原样保留）。 */
    function bytesToLatin1(u8) {
      var s = "", CH = 0x8000;
      for (var i = 0; i < u8.length; i += CH)
        s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
      return s;
    }

    // ---------- HTTP：Java 代理 ----------
    var proxyId = 0;
    var pending = {};

    window.__proxyDone = function (id, status, headersJson, b64) {
      var p = pending[id];
      if (!p) return;
      delete pending[id];
      if (status === -1) {
        var msg = "网络错误";
        try { msg = bytesToText(b64ToBytes(b64)) || msg; } catch (e) {}
        p.reject(new Error(msg));
        return;
      }
      p.resolve({ status: status, bytes: b64ToBytes(b64 || "") });
    };

    function httpGet(url) {
      return new Promise(function (resolve, reject) {
        var id = ++proxyId;
        pending[id] = { resolve: resolve, reject: reject };
        var r;
        try {
          r = RAW.proxy(id, JSON.stringify({
            url: url, method: "GET", headers: {}, body: ""
          }));
        } catch (e) { delete pending[id]; reject(e); return; }
        if (r !== "ok") { delete pending[id]; reject(new Error(String(r))); }
      });
    }

    /** api.github.com 返回 JSON（内容在 content 字段 base64），其余源直接是文件内容。 */
    function contentBytes(resp, url) {
      if (resp.status !== 200) return null;
      if (url.indexOf("api.github.com") >= 0) {
        try {
          var o = JSON.parse(bytesToText(resp.bytes));
          if (o && typeof o.content === "string") return b64ToBytes(o.content.replace(/\s/g, ""));
        } catch (e) {}
        return null;
      }
      return resp.bytes;
    }

    // ---------- git blob 指纹（sha1("blob <len>\0" + 内容)） ----------
    function asciiBytes(s) {
      var out = new Uint8Array(s.length);
      for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
      return out;
    }
    function blobShaHex(u8) {
      // 前缀是纯 ASCII，手工拼字节即可，两条路径（subtle / 纯 JS）哈希同一份缓冲
      var head = asciiBytes("blob " + u8.length + "\0");
      var all = new Uint8Array(head.length + u8.length);
      all.set(head, 0); all.set(u8, head.length);
      if (window.crypto && window.crypto.subtle && window.crypto.subtle.digest) {
        return window.crypto.subtle.digest("SHA-1", all).then(function (buf) {
          return bytesToHex(new Uint8Array(buf));
        })["catch"](function () { return jsSha1Hex(all); });
      }
      return Promise.resolve(jsSha1Hex(all));
    }
    function bytesToHex(u8) {
      var HEX = "0123456789abcdef", s = "";
      for (var i = 0; i < u8.length; i++) {
        s += HEX[u8[i] >> 4] + HEX[u8[i] & 15];
      }
      return s;
    }
    /** 纯 JS SHA-1 兜底（老 WebView 没有 crypto.subtle 时用；与 subtle 结果一致）。 */
    function jsSha1Hex(u8) {
      function rl(n, c) { return ((n << c) | (n >>> (32 - c))) | 0; }
      function add(x, y) { return ((x + y) | 0); }
      var ml = u8.length;
      var total = (((ml + 8) >> 6) + 1) << 6;
      var msg = new Uint8Array(total);
      msg.set(u8); msg[ml] = 0x80;
      var bits = ml * 8;
      // ★JS 移位次数会 mod 32（x>>>32 等于 x>>>0），不能写成 8 次循环，
      //  否则 0x18 会同时落在 msg[total-5] 上（实测踩过）。文件远小于 4GB，
      //  直接写低 4 字节（大端），高 4 字节保持 0。
      msg[total - 4] = (bits >>> 24) & 0xff;
      msg[total - 3] = (bits >>> 16) & 0xff;
      msg[total - 2] = (bits >>> 8) & 0xff;
      msg[total - 1] = bits & 0xff;
      var H = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0];
      var w = new Array(80);
      for (var b = 0; b < total; b += 64) {
        for (var j = 0; j < 16; j++) {
          w[j] = (msg[b + 4 * j] << 24) | (msg[b + 4 * j + 1] << 16) |
                 (msg[b + 4 * j + 2] << 8) | msg[b + 4 * j + 3];
        }
        for (var j2 = 16; j2 < 80; j2++) {
          w[j2] = rl(w[j2 - 3] ^ w[j2 - 8] ^ w[j2 - 14] ^ w[j2 - 16], 1);
        }
        var a = H[0], bb = H[1], c = H[2], d = H[3], e = H[4];
        for (var j3 = 0; j3 < 80; j3++) {
          var f, k;
          if (j3 < 20) { f = (bb & c) | (~bb & d); k = 0x5a827999; }
          else if (j3 < 40) { f = bb ^ c ^ d; k = 0x6ed9eba1; }
          else if (j3 < 60) { f = (bb & c) | (bb & d) | (c & d); k = 0x8f1bbcdc; }
          else { f = bb ^ c ^ d; k = 0xca62c1d6; }
          var t = add(add(add(rl(a, 5), f), add(e, k)), w[j3]);
          e = d; d = c; c = rl(bb, 30); bb = a; a = t;
        }
        H[0] = add(H[0], a); H[1] = add(H[1], bb); H[2] = add(H[2], c);
        H[3] = add(H[3], d); H[4] = add(H[4], e);
      }
      return bytesToHex(new Uint8Array([
        (H[0] >>> 24) & 255, (H[0] >>> 16) & 255, (H[0] >>> 8) & 255, H[0] & 255,
        (H[1] >>> 24) & 255, (H[1] >>> 16) & 255, (H[1] >>> 8) & 255, H[1] & 255,
        (H[2] >>> 24) & 255, (H[2] >>> 16) & 255, (H[2] >>> 8) & 255, H[2] & 255,
        (H[3] >>> 24) & 255, (H[3] >>> 16) & 255, (H[3] >>> 8) & 255, H[3] & 255,
        (H[4] >>> 24) & 255, (H[4] >>> 16) & 255, (H[4] >>> 8) & 255, H[4] & 255]));
    }

    // ---------- 本地指纹缓存（同一版本内本地文件不会变，只在本版内复用） ----------
    var shaCache = (function () {
      try { return JSON.parse(localStorage.getItem(SHA_CACHE_KEY) || "null"); }
      catch (e) { return null; }
    })();
    function cacheValid() {
      var v = (window.APP_DATA && window.APP_DATA.version) || "";
      return shaCache && shaCache.v === v && shaCache.m;
    }
    function cacheGet(rel, size) {
      if (!cacheValid()) return null;
      var e = shaCache.m[rel];
      return e && e[0] === size ? e[1] : null;
    }
    function cachePut(rel, size, sha) {
      try {
        if (!cacheValid()) shaCache = { v: (window.APP_DATA && window.APP_DATA.version) || "", m: {} };
        shaCache.m[rel] = [size, sha];
        localStorage.setItem(SHA_CACHE_KEY, JSON.stringify(shaCache));
      } catch (e) {}
    }
    function cacheDrop(rel) {
      try {
        if (cacheValid()) { delete shaCache.m[rel];
          localStorage.setItem(SHA_CACHE_KEY, JSON.stringify(shaCache)); }
      } catch (e) {}
    }

    // ---------- 版本比对 ----------
    function normVer(s) {
      s = String(s || "").trim().replace(/^[vV]/, "").trim();
      return /^\d+(\.\d+){0,3}$/.test(s) ? s : null;
    }
    function sameVer(a, b) {
      var ka = String(a).split("."), kb = String(b).split(".");
      for (var i = 0; i < Math.max(ka.length, kb.length); i++) {
        if ((parseInt(ka[i], 10) || 0) !== (parseInt(kb[i], 10) || 0)) return false;
      }
      return true;
    }
    function cacheBuster() { return "t=" + (new Date()).getTime() + String(Math.random()).slice(2, 6); }

    function txtUrls() {
      return [
        { url: RAW_BASE + ENC_TXT + "?" + cacheBuster(), official: true },
        { url: GH_API + ENC_TXT + "?ref=" + BRANCH + "&" + cacheBuster(), official: true },
        { url: JSDELIVR + ENC_TXT, official: false }
      ];
    }

    /** 版本号：官方两路 + 镜像一路并行；官方任一成功即用官方（杜绝镜像旧值抢先），
     *  官方全失败才用镜像。 */
    function fetchVersionText() {
      return racePreferOfficial(txtUrls(), function (bytes, url) {
        return normVer(bytesToText(bytes));
      });
    }
    function racePreferOfficial(attempts, parse) {
      return new Promise(function (resolve) {
        var left = attempts.length, official = null, mirror = null, over = false;
        function finish(v) { if (!over) { over = true; resolve(v); } }
        function settle() { if (--left === 0) finish(official || mirror); }
        attempts.forEach(function (a) {
          httpGet(a.url).then(function (resp) {
            var bytes = contentBytes(resp, a.url);
            var v = bytes ? parse(bytes, a.url) : null;
            if (a.official) { if (v) { official = official || v; finish(official); } }
            else if (v && !mirror) mirror = v;
            settle();
          }, function () { settle(); });
        });
      });
    }

    // ---------- 增量清单 ----------
    function manifestUrls() {
      var enc = encodeURIComponent("update-manifest.json");
      return [
        { url: RAW_BASE + enc + "?" + cacheBuster(), official: true },
        { url: GH_API + enc + "?ref=" + BRANCH + "&" + cacheBuster(), official: true },
        { url: JSDELIVR + enc, official: false }
      ];
    }
    /** 清单必须和远端版本号一致（CDN 缓存的旧清单在这里被拒掉）。 */
    function fetchManifest(remote) {
      return racePreferOfficial(manifestUrls(), function (bytes, url) {
        try {
          var m = JSON.parse(bytesToText(bytes));
          if (!m || !sameVer(m.version, remote)) return null;
          var hasDiff = m.files && m.files.length > 0 && m.shas;
          var hasTree = m.tree && m.tree.length > 0;
          return (hasDiff || hasTree) ? m : null;
        } catch (e) { return null; }
      });
    }

    // ---------- 本地文件 ----------
    function fetchLocal(rel) {
      return fetch(rel + "?" + cacheBuster()).then(function (resp) {
        if (!resp.ok) return null;
        return resp.arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
      }, function () { return null; });
    }
    /** 壳会给 index.html 注入 apk_bridge 标签，比对指纹前先剥掉。 */
    function normalizeLocal(rel, u8) {
      if (rel !== "index.html" || !u8) return u8;
      var s = bytesToText(u8);
      if (s.indexOf(INJECT_TAG) < 0) return u8;
      var out = textToBytes(s.split(INJECT_TAG).join(""));
      return out || u8;
    }

    /** 单个文件的本地 blob 指纹（带缓存；本地缺文件返回 null）。 */
    function localSha(rel, expectSize) {
      return fetchLocal(rel).then(function (u8) {
        if (!u8) return null;
        u8 = normalizeLocal(rel, u8);
        if (expectSize && u8.length !== expectSize) return "size-mismatch";
        var hit = cacheGet(rel, u8.length);
        if (hit) return hit;
        return blobShaHex(u8).then(function (sha) {
          cachePut(rel, u8.length, sha);
          return sha;
        });
      });
    }

    // ---------- 进度提示 ----------
    function progress(msg) {
      try {
        var b = document.getElementById("btnUpdate");
        if (b) b.textContent = msg;
      } catch (e) {}
    }
    var slowTimer = null;
    function startSlowHint() {
      stopSlowHint();
      var n = 0;
      slowTimer = setInterval(function () {
        n++;
        progress(n === 1 ? "网络较慢，仍在尝试，请稍候…"
                         : "仍在尝试…（GitHub 直连较慢，请耐心等待）");
      }, 20000);
    }
    function stopSlowHint() { if (slowTimer) { clearInterval(slowTimer); slowTimer = null; } }

    // ---------- 单文件下载（多源 + 指纹校验） ----------
    var bestFileSource = 0;   // 记住本会话里成功的源，后续文件优先用它
    function fileSourceUrls(rel, sha) {
      var enc = encodeURI(rel).replace(/#/g, "%23");
      var urls = [
        JSDELIVR + enc,
        RAW_BASE + enc + "?" + cacheBuster(),
        sha ? GH_BLOB + sha : null,
        sha ? (GH_API + enc + "?ref=" + BRANCH + "&" + cacheBuster()) : null
      ].filter(Boolean);
      if (bestFileSource > 0 && bestFileSource < urls.length) {
        var best = urls.splice(bestFileSource, 1)[0];
        urls.unshift(best);
      }
      return urls;
    }
    function downloadOne(rel, expectSha, expectSize, idx, total) {
      progress("正在更新 " + idx + "/" + total + "：" + rel);
      var urls = fileSourceUrls(rel, expectSha);
      return urls.reduce(function (acc, url) {
        return acc.then(function (got) {
          if (got) return got;
          return httpGet(url).then(function (resp) {
            var bytes = contentBytes(resp, url);
            if (!bytes || !bytes.length) return null;
            if (expectSize && bytes.length !== expectSize) return null;  // CDN 旧内容
            return blobShaHex(bytes).then(function (sha) {
              if (expectSha && sha !== expectSha) return null;           // 指纹不符 → 换源
              bestFileSource = urls.indexOf(url);
              return { bytes: bytes, text: bytesToText(bytes) };
            });
          }, function () { return null; })["catch"](function () { return null; });
        });
      }, Promise.resolve(null)).then(function (got) {
        if (!got) throw new Error("下载失败：" + rel);
        var r = RAW.saveFile(rel, btoa(bytesToLatin1(got.bytes)));
        if (r !== "ok") throw new Error("写入失败：" + rel + " " + r);
        cacheDrop(rel);
      });
    }

    // ---------- 增量更新主流程 ----------
    /** files: [{p, s, h}]。js/data.js 必须等其他文件全部成功后才写：
     *  否则版本号先变、缺的文件下次会误判「已是最新」而永远补不上。 */
    function applyFiles(files, remote) {
      var others = files.filter(function (f) { return f.p !== "js/data.js"; });
      var dataFile = files.filter(function (f) { return f.p === "js/data.js"; })[0] || null;
      var failed = [], ok = 0, idx = 0, total = files.length;
      function resumeMsg() {
        return { updated: [], message: "更新不完整：成功 " + (ok - failed.length) +
          " 个、失败 " + failed.length + " 个，请稍后再点一次「检查更新」自动续传。" };
      }
      function successMsg() {
        // 版本变了，指纹缓存整体作废
        try { localStorage.removeItem(SHA_CACHE_KEY); } catch (e) {}
        return { updated: [remote], message: "已更新到 v" + remote +
          "（增量 " + total + " 个文件），页面正在刷新加载新数据…" };
      }
      return pool(others, POOL_DOWNLOAD, function (f) {
        idx++;
        return downloadOne(f.p, f.h, f.s, idx, total)["catch"](function (e) {
          failed.push(f.p + "（" + ((e && e.message) || e) + "）");
        }).then(function () { ok++; });
      }).then(function () {
        if (failed.length) return resumeMsg();
        if (!dataFile) {
          // 变化集里没有 data.js（仓库 data.js 与本地一致）：只对齐版本号
          return ensureDataVersion(remote).then(successMsg, resumeMsg);
        }
        idx++;
        return downloadOne(dataFile.p, dataFile.h, dataFile.s, idx, total)
          .then(function () { ok++; }, function (e) {
            failed.push(dataFile.p + "（" + ((e && e.message) || e) + "）");
          })
          .then(function () {
            if (failed.length) return resumeMsg();
            return ensureDataVersion(remote).then(successMsg, resumeMsg);
          });
      });
    }

    /** 保证 override/js/data.js 的 version == remote（仓库 data.js 没跟上 txt 时兜底）。 */
    function ensureDataVersion(remote) {
      return fetchLocal("js/data.js").then(function (u8) {
        if (!u8) return null;
        var s = bytesToText(u8);
        if (s.indexOf('"version": "' + remote + '"') >= 0) return null;
        var s2 = s.replace(/"version"\s*:\s*"[^"]*"/, '"version": "' + remote + '"');
        if (s2 === s) return null;
        var fixed = textToBytes(s2);
        if (!fixed) return null;
        var r = RAW.saveFile("js/data.js", btoa(bytesToLatin1(fixed)));
        if (r !== "ok") throw new Error("写入失败：js/data.js " + r);
        cacheDrop("js/data.js");
        return null;
      });
    }

    /** 快速通道：base == 本地版本 → 清单 files 就是相对本版的变化集，免全量比对。
     *  逐文件先看本地指纹（上次中断的续传可以直接跳过已完成的）。 */
    function applyManifestDiff(m, remote) {
      var files = m.files.map(function (rel) {
        return { p: rel, s: (m.sizes || {})[rel] || 0, h: (m.shas || {})[rel] || "" };
      });
      var checked = [];
      return pool(files, POOL_COMPARE, function (f) {
        if (!f.h) { checked.push(f); return null; }
        return localSha(f.p, f.s).then(function (sha) {
          if (sha !== f.h) checked.push(f);   // 本地缺文件 / 内容不符 / 上次没下完
        });
      }).then(function () {
        if (!checked.length) {
          return ensureDataVersion(remote).then(function () {
            return { updated: [remote], message: "已更新到 v" + remote +
              "，页面正在刷新加载新数据…" };
          });
        }
        return applyFiles(checked, remote);
      });
    }

    /** 通用通道：任意旧版本 → 本地逐文件算指纹与清单全量 tree 比对（exe 同款）。 */
    function applyManifestTree(m, remote) {
      var tree = m.tree;
      progress("正在比对资源差异…");
      var changed = [];
      return pool(tree, POOL_COMPARE, function (e) {
        var rel = e.p || e.path;
        var size = e.s || e.size || 0;
        var sha = e.h || e.sha || "";
        if (!rel || !sha) return null;
        return localSha(rel, size).then(function (local) {
          if (local !== sha) changed.push({ p: rel, s: size, h: sha });
        });
      }).then(function () {
        if (!changed.length) {
          // 版本号不同但文件全部一致：只把版本号对齐，避免每次都重下
          return ensureDataVersion(remote).then(function () {
            return { updated: [remote], message: "已更新到 v" + remote +
              "（内容已一致，仅对齐版本号），页面正在刷新…" };
          });
        }
        return applyFiles(changed, remote);
      });
    }

    /** 19MB 整包兜底（增量链路整体失败才用）：只用 GitHub 官方三端点。 */
    function fullUpdate(remote) {
      progress("正在下载完整包…（网络较慢，请耐心等待）");
      var gh = "https://github.com/" + REPO + "/archive/refs/heads/";
      var urls = [
        "https://codeload.github.com/" + REPO + "/zip/refs/heads/" + BRANCH,
        "https://api.github.com/repos/" + REPO + "/zipball/" + BRANCH,
        gh + BRANCH + ".zip"
      ];
      var res;
      try {
        res = JSON.parse(RAW.applyUpdateFromUrls(JSON.stringify(urls), remote));
      } catch (e) {
        res = { ok: false, error: (e && e.message) || String(e) };
      }
      if (!res || !res.ok) {
        return { supported: true, updated: [],
                 message: "更新失败：" + ((res && res.error) || "未知错误") + "，请稍后再试。" };
      }
      try { localStorage.removeItem(SHA_CACHE_KEY); } catch (e) {}
      return { supported: true, updated: [remote],
               message: "已更新到 v" + remote + "（完整包 " + res.count +
                        " 个文件），页面正在刷新加载新数据…" };
    }

    function checkUpdateFlow() {
      startSlowHint();
      var local = (window.APP_DATA && window.APP_DATA.version) || "";
      var flow = fetchVersionText().then(function (remote) {
        if (!remote) {
          return { supported: true, updated: [],
                   message: "检查更新失败：暂时连不上版本服务器，请检查网络后重试。" };
        }
        if (sameVer(local, remote)) {
          return { supported: true, updated: [], message: "已是最新版本（v" + local + "）" };
        }
        progress("发现 v" + remote + "，正在获取增量清单…");
        return fetchManifest(remote).then(function (m) {
          if (m && m.files && m.files.length && sameVer(m.base, local)) {
            return applyManifestDiff(m, remote);            // 快速通道（免全量比对）
          }
          if (m && m.tree && m.tree.length) {
            return applyManifestTree(m, remote);            // 通用通道（任意旧版本）
          }
          return fullUpdate(remote);                        // 清单取不到 → 整包兜底
        }, function () {
          return fullUpdate(remote);
        });
      });
      // 旧 WebView 没有 Promise.prototype.finally，用 then(x, x) 收尾
      return flow.then(function (r) {
        stopSlowHint();
        return r;
      }, function (e) {
        stopSlowHint();
        throw e;
      });
    }

    // ---------- 接管「检查更新」 ----------
    window.NativeBridge = {
      checkUpdate: function () {
        return new Promise(function (resolve) {
          checkUpdateFlow().then(resolve, function (e) {
            stopSlowHint();
            resolve({ supported: false, message: (e && e.message) || String(e) });
          });
        });
      }
    };
  }

  // ---------- 简易并发池（保持结果顺序，limit 个并行） ----------
  function pool(items, limit, worker) {
    return new Promise(function (resolve) {
      var results = new Array(items.length);
      var idx = 0, done = 0, n = items.length;
      if (!n) { resolve(results); return; }
      function run() {
        if (idx >= n) return;
        var cur = idx++;
        Promise.resolve().then(function () { return worker(items[cur], cur); })
          .then(function (r) { results[cur] = r; }, function () { results[cur] = null; })
          .then(function () {
            done++;
            if (done >= n) resolve(results);
            else run();
          });
      }
      for (var k = 0; k < Math.min(limit, n); k++) run();
    });
  }

  window.Updater = {
    checkUpdate: function () {
      if (window.NativeBridge && typeof window.NativeBridge.checkUpdate === "function") {
        try {
          return Promise.resolve(window.NativeBridge.checkUpdate());
        } catch (e) {
          return Promise.reject(e);
        }
      }
      if (location.protocol === "file:") {
        if (window.I18N) fileHint = window.I18N.t("toast.update.filehint");
        return Promise.resolve({
          supported: false,
          message: fileHint
        });
      }
      return fetch("/api/update", { method: "POST" })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          return { supported: true, updated: j.updated || [], message: j.message || j.error || "" };
        });
    }
  };
})();
