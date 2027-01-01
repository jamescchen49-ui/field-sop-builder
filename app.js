/* ==========================================================================
   現場圖文維修 SOP 打包器 — 核心前端邏輯（100% 本機離線、零外連、零上傳）
   ========================================================================== */
(function (root) {
  'use strict';

  var MAX_PHOTO_DIM = 1200;
  var JPEG_QUALITY = 0.78;
  var DB_NAME = 'field-sop-builder-db';
  var DB_VERSION = 1;
  var STORE_NAME = 'drafts';
  var DRAFT_KEY = 'current';
  var LS_FALLBACK_KEY = 'field-sop-builder-draft-v1';
  var MAX_UNDO = 12;

  /* ========================================================================
     一、純函式工具（支援 Node.js 單元驗證，無任何網路請求）
     ======================================================================== */

  function generateId(prefix) {
    return (prefix || 'id') + '_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
  }

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function sanitizeFilename(name, fallback) {
    var base = String(name || '').trim();
    if (!base) base = String(fallback || '現場維修SOP筆記');
    base = base.replace(/\.html?$/i, '').replace(/\.json$/i, '');
    base = base.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').replace(/\s+/g, ' ').trim();
    if (!base) base = '現場維修SOP筆記';
    return base.slice(0, 80);
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatSecToTimestamp(sec) {
    if (typeof sec !== 'number' || !isFinite(sec) || sec < 0) return '';
    var total = Math.floor(sec);
    var h = Math.floor(total / 3600);
    var m = Math.floor((total % 3600) / 60);
    var s = total % 60;
    if (h > 0) {
      return pad2(h) + ':' + pad2(m) + ':' + pad2(s);
    }
    return pad2(m) + ':' + pad2(s);
  }

  function parseTimestampToSec(str) {
    if (!str) return null;
    var cleaned = String(str).trim().replace(/^[\[【(（]\s*/, '').replace(/\s*[\]】)）]$/, '');
    var m = cleaned.match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:[.,]\d{1,3})?$/);
    if (!m) return null;
    var h = m[1] !== undefined ? parseInt(m[1], 10) : 0;
    var min = parseInt(m[2], 10);
    var s = parseInt(m[3], 10);
    if (s >= 60) return null;
    if (m[1] !== undefined && min >= 60) return null;
    return h * 3600 + min * 60 + s;
  }

  function parseClockTime(str) {
    if (!str) return null;
    var cleaned = String(str).trim().replace(/：/g, ':');
    var m = cleaned.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return null;
    var h = parseInt(m[1], 10);
    var min = parseInt(m[2], 10);
    var s = m[3] !== undefined ? parseInt(m[3], 10) : 0;
    if (h < 0 || h > 23 || min < 0 || min > 59 || s < 0 || s > 59) return null;
    return { h: h, m: min, s: s };
  }

  function formatEpochTime(ms) {
    if (typeof ms !== 'number' || !isFinite(ms)) return '--:--:--';
    var d = new Date(ms);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function formatEpochDateTime(ms) {
    if (typeof ms !== 'number' || !isFinite(ms)) return '';
    var d = new Date(ms);
    return (
      d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
    );
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    if (bytes < 1024 * 1024) {
      return Math.max(1, Math.round(bytes / 1024)) + ' KB';
    }
    return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
  }

  function parseChineseOrArabicNumber(token) {
    if (!token) return null;
    // 全形轉半形數字
    var normalized = String(token).replace(/[０-９]/g, function (ch) {
      return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
    });
    if (/^\d+$/.test(normalized)) {
      var val = parseInt(normalized, 10);
      return val > 0 ? val : null;
    }
    var digitMap = { '零': 0, '〇': 0, '一': 1, '二': 2, '兩': 2, '两': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
    var total = 0;
    var current = 0;
    for (var i = 0; i < normalized.length; i++) {
      var c = normalized.charAt(i);
      if (Object.prototype.hasOwnProperty.call(digitMap, c)) {
        current = digitMap[c];
      } else if (c === '十') {
        total += (current === 0 ? 1 : current) * 10;
        current = 0;
      } else if (c === '百') {
        total += (current === 0 ? 1 : current) * 100;
        current = 0;
      } else {
        return null;
      }
    }
    total += current;
    return total > 0 ? total : null;
  }

  var PURE_PHOTO_MARKER_RE = /^(?:(?:附圖|圖片|照片|相片|圖)\s*[0-9０-９一二兩两三四五六七八九十百]+(?:\s*[-~～至到]\s*[0-9０-９一二兩两三四五六七八九十百]+)?|第\s*[0-9０-９一二兩两三四五六七八九十百]+\s*張)$/;

  function isDefaultStepTitle(title) {
    return /^\s*步驟\s*\d+\s*$/.test(String(title || ''));
  }

  /**
   * 擷取內文開頭的【...】小標題（排除純照片編號標記如【圖1】）
   */
  function extractLeadingBracketTitle(body) {
    var src = String(body || '');
    var m = src.match(/^\s*【([^】\r\n]{1,80})】(?:[ \t]*[:：\-–—]?[ \t]*\r?\n|[ \t]*[:：\-–—][ \t]*|[ \t]*)/);
    if (!m) return null;
    var candidate = m[1].trim();
    if (!candidate || PURE_PHOTO_MARKER_RE.test(candidate)) return null;
    return {
      title: candidate,
      restBody: src.slice(m[0].length).trim()
    };
  }

  /**
   * 清除標題中冗餘的「步驟 N」前綴與重複時間戳，僅保留純段落小標
   */
  function cleanStepSubtitle(rawTitle, timestamp) {
    var t = String(rawTitle || '').trim();
    if (!t || isDefaultStepTitle(t)) return '';

    // 若整段標題被【...】包覆，先解開外層括號
    var wrapped = t.match(/^【([^】\r\n]{1,80})】$/);
    if (wrapped && !PURE_PHOTO_MARKER_RE.test(wrapped[1].trim())) {
      t = wrapped[1].trim();
    }

    // 移除開頭重複的「步驟 N」與分隔符（避免出現 步驟 4 ｜ 步驟 5）
    t = t.replace(/^步驟\s*\d+(?:\s*[:：\-–—｜|·•]\s*|\s+|$)/, '').trim();
    if (!t || isDefaultStepTitle(t)) return '';

    // 若小標開頭又重複包含相同時間戳，一併清除
    var ts = String(timestamp || '').trim();
    if (ts) {
      var escapedTs = ts.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      t = t.replace(new RegExp('^' + escapedTs + '(?:\\s*[:：\\-–—｜|·•]\\s*|\\s+|$)'), '').trim();
    }

    // 再次檢查解開後的括號
    var wrapped2 = t.match(/^【([^】\r\n]{1,80})】$/);
    if (wrapped2 && !PURE_PHOTO_MARKER_RE.test(wrapped2[1].trim())) {
      t = wrapped2[1].trim();
    }
    if (!t || isDefaultStepTitle(t)) return '';
    return t;
  }

  /**
   * 解析單一步驟的統一顯示資訊（編號、時間戳、小標題、內文）
   */
  function resolveStepDisplay(step, stepNumber) {
    var ts = String((step && step.timestamp) || '').trim();
    var body = String((step && step.body) || '');
    var subtitle = cleanStepSubtitle(step && step.title, ts);

    var bracket = extractLeadingBracketTitle(body);
    if (bracket) {
      if (!subtitle) {
        subtitle = cleanStepSubtitle(bracket.title, ts) || bracket.title;
        body = bracket.restBody;
      } else if (subtitle === bracket.title) {
        body = bracket.restBody;
      }
    }

    var parts = ['步驟 ' + stepNumber];
    if (ts) parts.push(ts);
    if (subtitle) parts.push(subtitle);

    return {
      stepNumber: stepNumber,
      timestamp: ts,
      subtitle: subtitle,
      body: body.trim(),
      formattedHeader: parts.join(' ｜ ')
    };
  }

  /**
   * 依目前順序重算連續步驟編號，並自動擷取內文開頭【...】小標
   */
  function renumberSteps(steps) {
    if (!Array.isArray(steps)) return steps;
    steps.forEach(function (step, idx) {
      if (!step) return;
      var num = idx + 1;
      var ts = String(step.timestamp || '').trim();
      var rawTitle = String(step.title || '').trim();
      var cleaned = cleanStepSubtitle(rawTitle, ts);

      if (!cleaned) {
        var bracket = extractLeadingBracketTitle(step.body || '');
        if (bracket) {
          step.title = cleanStepSubtitle(bracket.title, ts) || bracket.title;
          step.body = bracket.restBody;
        } else if (isDefaultStepTitle(rawTitle)) {
          step.title = '步驟 ' + num;
        } else {
          step.title = '';
        }
      } else if (/^步驟\s*\d+/.test(rawTitle)) {
        // 移除過期步驟編號前綴（例：原「步驟 5：拆背板」清為「拆背板」）
        step.title = cleaned;
      }
    });
    return steps;
  }

  // === [SEC-PARSER] ===
  /**
   * 逐字稿切分引擎：
   * 支援時間戳（00:12、[01:25]、(01:25)、【01:25】、00:01:25、SRT 時間軸）或空行切分
   */
  function parseTranscriptToSteps(rawText) {
    var text = String(rawText || '').replace(/\r\n?/g, '\n').trim();
    if (!text) return [];

    // 偵測行首時間戳（可含括號、無空白接續中文、或 SRT 結束時間區間）
    var tsLineRegex = /^\s*(?:[-•*]\s*)?(?:[\[【(（]\s*((?:\d{1,2}:)?\d{1,2}:\d{2})(?:[.,]\d{1,3})?(?:\s*(?:-->|->|[-~～–—])\s*(?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)?\s*[\]】)）]\s*[:：\-–—]?\s*|((?:\d{1,2}:)?\d{1,2}:\d{2})(?:[.,]\d{1,3})?(?:\s*(?:-->|->|[-~～–—])\s*(?:\d{1,2}:)?\d{1,2}:\d{2}(?:[.,]\d{1,3})?)?(?:\s*[:：\-–—]\s*|\s+|$))(.*)$/;

    var lines = text.split('\n');
    var hasAnyTimestamp = false;
    var i;

    for (i = 0; i < lines.length; i++) {
      var testMatch = lines[i].match(tsLineRegex);
      var testTs = testMatch ? (testMatch[1] || testMatch[2]) : null;
      if (testTs && parseTimestampToSec(testTs) !== null) {
        hasAnyTimestamp = true;
        break;
      }
    }

    var blocks = [];

    if (hasAnyTimestamp) {
      var current = null;
      var pendingBlank = false;

      for (i = 0; i < lines.length; i++) {
        var line = lines[i];
        var trimmed = line.trim();

        // 跳過 SRT 字幕純序號行（下一行為時間戳）
        if (/^\d+$/.test(trimmed) && i + 1 < lines.length) {
          var nextMatch = lines[i + 1].match(tsLineRegex);
          var nextTs = nextMatch ? (nextMatch[1] || nextMatch[2]) : null;
          if (nextTs && parseTimestampToSec(nextTs) !== null) {
            continue;
          }
        }

        if (!trimmed) {
          pendingBlank = true;
          continue;
        }

        var m = line.match(tsLineRegex);
        var tsToken = m ? (m[1] || m[2]) : null;
        var sec = tsToken ? parseTimestampToSec(tsToken) : null;
        if (m && sec !== null) {
          if (current && (current.lines.length > 0 || current.timestampSec !== null)) {
            blocks.push(current);
          }
          var rest = (m[3] || '').trim();
          current = {
            timestamp: formatSecToTimestamp(sec),
            timestampSec: sec,
            lines: rest ? [rest] : []
          };
          pendingBlank = false;
        } else {
          if (!current) {
            current = { timestamp: '', timestampSec: null, lines: [trimmed] };
          } else if (pendingBlank && current.timestampSec === null && current.lines.length > 0) {
            // 尚未出現時間戳前的前言區，依空行切段
            blocks.push(current);
            current = { timestamp: '', timestampSec: null, lines: [trimmed] };
          } else {
            current.lines.push(trimmed);
          }
          pendingBlank = false;
        }
      }

      if (current && (current.lines.length > 0 || current.timestampSec !== null)) {
        blocks.push(current);
      }
    } else {
      // 無時間戳：依空行分段
      var rawChunks = text.split(/\n\s*\n+/);
      for (i = 0; i < rawChunks.length; i++) {
        var chunk = rawChunks[i].trim();
        if (chunk) {
          blocks.push({
            timestamp: '',
            timestampSec: null,
            lines: [chunk]
          });
        }
      }
    }

    return blocks.map(function (b, idx) {
      var rawBody = b.lines.join('\n').trim();
      var bracket = extractLeadingBracketTitle(rawBody);
      var stepTitle = bracket ? (cleanStepSubtitle(bracket.title, b.timestamp) || bracket.title) : ('步驟 ' + (idx + 1));
      var stepBody = bracket ? bracket.restBody : rawBody;
      return {
        id: generateId('step'),
        title: stepTitle,
        timestamp: b.timestamp || '',
        timestampSec: typeof b.timestampSec === 'number' ? b.timestampSec : null,
        body: stepBody,
        attachments: []
      };
    });
  }

  /**
   * 規則 2：掃描文字中的照片編號標記
   * 支援：圖1、圖 1、[圖1]、【圖1】、照片2、相片2、圖片2、第3張、圖1-3、圖1~3 等
   */
  function extractPhotoNumbersFromText(text, maxPhotos) {
    if (!text || !maxPhotos || maxPhotos <= 0) return [];
    var src = String(text);
    var found = [];
    var seen = Object.create(null);

    function addRange(startToken, endToken) {
      var a = parseChineseOrArabicNumber(startToken);
      if (!a) return;
      if (endToken) {
        var b = parseChineseOrArabicNumber(endToken);
        if (b && b >= a && b - a <= 50) {
          for (var n = a; n <= b; n++) {
            if (n >= 1 && n <= maxPhotos && !seen[n]) {
              seen[n] = true;
              found.push(n);
            }
          }
          return;
        }
      }
      if (a >= 1 && a <= maxPhotos && !seen[a]) {
        seen[a] = true;
        found.push(a);
      }
    }

    var numPat = '([0-9０-９]+|[一二兩两三四五六七八九十百]+)';
    var rangePat = '(?:\\s*[-~～至到]\\s*' + numPat + ')?';
    // 結合兩種語法，依照在文章出現順序抽取
    var combined = new RegExp(
      '(?:(?:附圖|圖片|照片|相片|圖)\\s*' + numPat + rangePat + ')|(?:第\\s*' + numPat + rangePat + '\\s*張)',
      'g'
    );

    var match;
    while ((match = combined.exec(src)) !== null) {
      if (match[1] !== undefined) {
        addRange(match[1], match[2]);
      } else if (match[3] !== undefined) {
        addRange(match[3], match[4]);
      }
    }
    return found;
  }

  /**
   * 規則 1：時間軸對齊計算
   */
  function computeTimelineMatches(steps, photos, recStartTimeStr) {
    var clock = parseClockTime(recStartTimeStr);
    if (!clock) return { applied: false };

    var tsSteps = [];
    var i;
    for (i = 0; i < steps.length; i++) {
      if (typeof steps[i].timestampSec === 'number' && isFinite(steps[i].timestampSec)) {
        tsSteps.push(steps[i]);
      }
    }
    if (tsSteps.length === 0 || photos.length === 0) {
      return { applied: false };
    }

    // 找出最早照片作為日期基準
    var earliestTakenAt = photos[0].takenAt;
    for (i = 1; i < photos.length; i++) {
      if (photos[i].takenAt < earliestTakenAt) earliestTakenAt = photos[i].takenAt;
    }

    var baseDate = new Date(earliestTakenAt);
    var recStartDate = new Date(
      baseDate.getFullYear(),
      baseDate.getMonth(),
      baseDate.getDate(),
      clock.h,
      clock.m,
      clock.s,
      0
    );

    // 跨午夜處理：若錄音起點在 20:00 後，而最早照片在 04:00 前，將錄音基準日往前推 1 天
    if (clock.h >= 20 && baseDate.getHours() <= 4) {
      recStartDate.setDate(recStartDate.getDate() - 1);
    }

    var recStartMs = recStartDate.getTime();
    var firstStepSec = tsSteps[0].timestampSec;
    var lastStepSec = tsSteps[0].timestampSec;
    for (i = 1; i < tsSteps.length; i++) {
      if (tsSteps[i].timestampSec < firstStepSec) firstStepSec = tsSteps[i].timestampSec;
      if (tsSteps[i].timestampSec > lastStepSec) lastStepSec = tsSteps[i].timestampSec;
    }

    // 合理容許區間：錄音前 3 分鐘 ～ 最後步驟時間戳後 30 分鐘（避免把其他天舊照硬塞）
    var minAllowedSec = Math.min(0, firstStepSec) - 180;
    var maxAllowedSec = lastStepSec + 1800;

    var assignments = Object.create(null);
    var matchedIds = Object.create(null);
    var unmatchedIds = [];

    for (i = 0; i < photos.length; i++) {
      var photo = photos[i];
      if (typeof photo.takenAt !== 'number' || !isFinite(photo.takenAt)) {
        unmatchedIds.push(photo.id);
        continue;
      }
      var offsetSec = (photo.takenAt - recStartMs) / 1000;
      if (offsetSec < minAllowedSec || offsetSec > maxAllowedSec) {
        unmatchedIds.push(photo.id);
        continue;
      }

      var bestStep = tsSteps[0];
      var bestDiff = Math.abs(offsetSec - bestStep.timestampSec);
      for (var j = 1; j < tsSteps.length; j++) {
        var cand = tsSteps[j];
        var diff = Math.abs(offsetSec - cand.timestampSec);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestStep = cand;
        }
      }

      if (!assignments[bestStep.id]) assignments[bestStep.id] = [];
      assignments[bestStep.id].push(photo.id);
      matchedIds[photo.id] = true;
    }

    return {
      applied: true,
      assignments: assignments,
      matchedIds: matchedIds,
      unmatchedIds: unmatchedIds
    };
  }

  /**
   * 三層自動匹配規則引擎（純函式）
   * 規則 1：時間軸對齊 -> 規則 2：編號標記 -> 規則 3：未配對留置照片池
   */
  function runThreeTierAutoMatch(steps, photos, recStartTimeStr, photoNotesCache) {
    var notesCache = photoNotesCache || {};
    var nextSteps = steps.map(function (s) {
      return {
        id: s.id,
        title: s.title,
        timestamp: s.timestamp,
        timestampSec: s.timestampSec,
        body: s.body,
        attachments: []
      };
    });

    if (nextSteps.length === 0 || photos.length === 0) {
      return {
        steps: nextSteps,
        ruleUsed: 3,
        matchedCount: 0,
        unmatchedCount: photos.length,
        message: nextSteps.length === 0 ? '請先建立至少一個步驟卡片。' : '尚未上傳任何照片。'
      };
    }

    // 嘗試規則 1：時間軸對齊
    var timelineResult = computeTimelineMatches(nextSteps, photos, recStartTimeStr);
    if (timelineResult.applied) {
      var matchedCount1 = 0;
      nextSteps.forEach(function (step) {
        var ids = timelineResult.assignments[step.id] || [];
        ids.forEach(function (pid) {
          step.attachments.push({
            photoId: pid,
            note: notesCache[pid] || ''
          });
          matchedCount1++;
        });
      });
      var unmatchedCount1 = timelineResult.unmatchedIds.length;
      return {
        steps: nextSteps,
        ruleUsed: 1,
        matchedCount: matchedCount1,
        unmatchedCount: unmatchedCount1,
        message:
          '⚡ 規則 1（時間軸對齊）完成：成功配對 ' + matchedCount1 + ' 張照片' +
          (unmatchedCount1 > 0
            ? '，另有 ' + unmatchedCount1 + ' 張時間超出範圍已保留於待配對照片池（不硬塞）。'
            : '，所有照片皆已完成對齊！')
      };
    }

    // 嘗試規則 2：編號標記掃描
    var matchedMap2 = Object.create(null);
    nextSteps.forEach(function (step) {
      var nums = extractPhotoNumbersFromText((step.title || '') + '\n' + (step.body || ''), photos.length);
      nums.forEach(function (n) {
        var targetPhoto = photos[n - 1];
        if (!targetPhoto) return;
        step.attachments.push({
          photoId: targetPhoto.id,
          note: notesCache[targetPhoto.id] || ''
        });
        matchedMap2[targetPhoto.id] = true;
      });
    });

    var matchedUniqueCount2 = Object.keys(matchedMap2).length;
    var unmatchedCount2 = photos.length - matchedUniqueCount2;

    if (matchedUniqueCount2 > 0) {
      return {
        steps: nextSteps,
        ruleUsed: 2,
        matchedCount: matchedUniqueCount2,
        unmatchedCount: unmatchedCount2,
        message:
          '⚡ 規則 2（編號標記配對）完成：依文字標記配對 ' + matchedUniqueCount2 + ' 張照片' +
          (unmatchedCount2 > 0
            ? '，另有 ' + unmatchedCount2 + ' 張保留於待配對照片池，請按各段「＋ 插入照片」手動選填。'
            : '，全部照片皆已歸位！')
      };
    }

    // 規則 3：未配對兜底（不硬塞猜測）
    return {
      steps: nextSteps,
      ruleUsed: 3,
      matchedCount: 0,
      unmatchedCount: photos.length,
      message:
        '📌 規則 3（未配對兜底）：未偵測到可對齊的時間軸或「圖1／照片2／第3張」編號標記，全部 ' +
        photos.length + ' 張照片皆安全保留於「待配對照片池」，絕不亂塞。請點各段「＋ 插入照片」自由挑選。'
    };
  }

  function sortPhotosChronologically(photos) {
    return photos.slice().sort(function (a, b) {
      var ta = typeof a.takenAt === 'number' ? a.takenAt : 0;
      var tb = typeof b.takenAt === 'number' ? b.takenAt : 0;
      if (ta !== tb) return ta - tb;
      return String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true });
    });
  }

  // === [SEC-PHOTO-GRID] ===
  /**
   * 依照片張數進行步驟分頁：
   * 0～9 張維持單頁；10 張以上每頁最多 6 張（2×3），拆成同步驟續頁
   */
  function paginateStepAttachments(validAttachments) {
    var list = Array.isArray(validAttachments) ? validAttachments : [];
    if (list.length <= 9) {
      return [list];
    }
    var pages = [];
    for (var i = 0; i < list.length; i += 6) {
      pages.push(list.slice(i, i + 6));
    }
    return pages;
  }

  /**
   * 2 張照片時依寬高比判斷排列：
   * 兩張皆為直向（height > width）使用 2 欄×1 列（cols），否則 1 欄×2 列（rows）
   */
  function determineTwoPhotoLayout(photoA, photoB) {
    var aHasDim = photoA && typeof photoA.width === 'number' && typeof photoA.height === 'number' && photoA.width > 0 && photoA.height > 0;
    var bHasDim = photoB && typeof photoB.width === 'number' && typeof photoB.height === 'number' && photoB.width > 0 && photoB.height > 0;
    if (!aHasDim || !bHasDim) return '';
    return (photoA.height > photoA.width && photoB.height > photoB.width) ? 'cols' : 'rows';
  }

  /**
   * 依該頁步驟內文字數與照片張數，決定列印／另存 PDF 的三段自適應字級：
   * - normal（一般段落）：內文 <= 90 字 且 照片 <= 2 張（內文 26pt、步驟標題 24pt）
   * - medium（中等段落）：內文 91～170 字 或 照片 3～4 張（內文 22pt、步驟標題 22pt）
   * - dense （密集段落）：內文 > 170 字 或 照片 >= 5 張（內文 19pt、步驟標題 20pt）
   */
  function resolvePrintFontTier(bodyText, photoCount) {
    var len = String(bodyText || '').trim().length;
    var count = typeof photoCount === 'number' && photoCount > 0 ? photoCount : 0;
    if (len > 170 || count >= 5) {
      return 'dense';
    }
    if (len > 90 || count >= 3) {
      return 'medium';
    }
    return 'normal';
  }

  // === [SEC-EXPORT-HTML] ===
  /**
   * 建構獨立可離線瀏覽之單一 .html 教學檔
   * 內建：頂部關鍵字搜尋列、點擊圖片放大檢視（Lightbox）、A4 一頁一步驟列印／另存 PDF 引擎
   */
  function buildStandaloneHtml(projectState) {
    var title = (projectState.docTitle || '').trim() || '現場圖文維修 SOP 教學筆記';
    var exportedAt = formatEpochDateTime(Date.now());
    var photoMap = Object.create(null);
    var photoIndexMap = Object.create(null);

    (projectState.photos || []).forEach(function (p, idx) {
      photoMap[p.id] = p;
      photoIndexMap[p.id] = idx + 1;
    });

    var steps = projectState.steps || [];
    var totalPlacedPhotos = 0;
    var lightboxItems = [];
    var pageSpecs = [];

    steps.forEach(function (step, sIdx) {
      var stepNum = sIdx + 1;
      var display = resolveStepDisplay(step, stepNum);
      var validAttachments = (step.attachments || []).filter(function (att) {
        return Boolean(photoMap[att.photoId]);
      });

      var chunks = paginateStepAttachments(validAttachments);
      chunks.forEach(function (chunk, chunkIdx) {
        var isCont = chunkIdx > 0;
        var contSuffix = '';
        if (isCont) {
          contSuffix = chunks.length === 2 ? '（續）' : '（續 ' + (chunkIdx + 1) + '）';
        }
        var lbStepHeader = '步驟 ' + stepNum + contSuffix +
          (display.timestamp ? ' ｜ ' + display.timestamp : '') +
          (display.subtitle ? ' ｜ ' + display.subtitle : '');

        var chunkPhotos = chunk.map(function (att) {
          var p = photoMap[att.photoId];
          var pNum = photoIndexMap[p.id];
          var lbIndex = lightboxItems.length;
          totalPlacedPhotos++;

          var timeStr = formatEpochTime(p.takenAt);
          var noteText = (att.note || '').trim();

          lightboxItems.push({
            src: p.dataUrl,
            label: '圖' + pNum,
            time: timeStr,
            stepTitle: lbStepHeader,
            note: noteText
          });

          return {
            photo: p,
            pNum: pNum,
            lbIndex: lbIndex,
            timeStr: timeStr,
            noteText: noteText
          };
        });

        pageSpecs.push({
          stepNum: stepNum,
          display: display,
          isCont: isCont,
          contSuffix: contSuffix,
          partIndex: chunkIdx + 1,
          totalParts: chunks.length,
          photos: chunkPhotos
        });
      });
    });

    var printDocBannerHtml =
      '<div class="print-doc-banner">' +
        '<div class="print-doc-title">' + escapeHtml(title) + '</div>' +
        '<div class="print-doc-meta">共 ' + steps.length + ' 步驟' +
          (totalPlacedPhotos > 0 ? ' ｜ ' + totalPlacedPhotos + ' 張照片' : '') +
        '</div>' +
      '</div>';

    var stepsHtml = pageSpecs.map(function (spec, pageIdx) {
      var isFirstPage = pageIdx === 0;
      var isLastPage = pageIdx === pageSpecs.length - 1;
      var d = spec.display;

      var headingParts = [
        '<span class="step-badge">步驟 ' + spec.stepNum + escapeHtml(spec.contSuffix) + '</span>'
      ];
      if (d.timestamp) {
        headingParts.push('<span class="step-sep" aria-hidden="true">｜</span>');
        headingParts.push('<span class="step-ts">' + escapeHtml(d.timestamp) + '</span>');
      }
      if (d.subtitle) {
        headingParts.push('<span class="step-sep" aria-hidden="true">｜</span>');
        headingParts.push('<span class="step-title">' + escapeHtml(d.subtitle) + '</span>');
      }

      var pageBodyText = spec.isCont ? '' : (d.body || '');
      var printTier = resolvePrintFontTier(pageBodyText, spec.photos.length);

      var bodyHtml = '';
      if (!spec.isCont) {
        if (d.body) {
          bodyHtml =
            '<div class="step-body" data-searchable="1">' +
              escapeHtml(d.body).replace(/\n/g, '<br>') +
            '</div>';
        } else if (!d.subtitle && spec.photos.length === 0) {
          bodyHtml = '<div class="step-body empty-body">（無文字說明）</div>';
        }
      }

      var photosHtml = '';
      if (spec.photos.length > 0) {
        var figList = spec.photos.map(function (item) {
          var noteHtml = item.noteText
            ? '<div class="warn-callout" data-searchable="1"><span class="warn-icon">⚠️</span><span>' + escapeHtml(item.noteText) + '</span></div>'
            : '';

          return (
            '<figure class="photo-card">' +
              '<div class="photo-head">' +
                '<span class="photo-badge">圖' + item.pNum + '</span>' +
                '<span class="photo-time">' + escapeHtml(item.timeStr) + '</span>' +
                '<span class="photo-zoom-hint">點擊放大</span>' +
              '</div>' +
              '<div class="photo-btn" role="button" tabindex="0" data-lb-idx="' + item.lbIndex + '" aria-label="放大檢視圖' + item.pNum + '">' +
                '<img src="' + escapeHtml(item.photo.dataUrl) + '" alt="圖' + item.pNum + ' ' + escapeHtml(d.subtitle || ('步驟 ' + spec.stepNum)) + '" decoding="async">' +
              '</div>' +
              noteHtml +
            '</figure>'
          );
        }).join('');

        var twoLayoutAttr = '';
        if (spec.photos.length === 2) {
          var twoLayout = determineTwoPhotoLayout(spec.photos[0].photo, spec.photos[1].photo);
          if (twoLayout) {
            twoLayoutAttr = ' data-two-layout="' + twoLayout + '"';
          }
        }

        photosHtml =
          '<div class="photo-grid' + (spec.photos.length === 1 ? ' single' : '') + '" data-photo-count="' + spec.photos.length + '"' + twoLayoutAttr + '>' +
            figList +
          '</div>';
      }

      var cardClasses = 'step-card print-tier-' + printTier +
        (isFirstPage ? ' step-card-first' : '') +
        (spec.isCont ? ' step-card-cont' : '') +
        (isLastPage ? ' is-last-card' : '');

      return (
        '<article class="' + cardClasses + '" data-step-index="' + spec.stepNum + '" data-step-part="' + spec.partIndex + '" data-step-parts="' + spec.totalParts + '" data-print-tier="' + printTier + '">' +
          (isFirstPage ? printDocBannerHtml : '') +
          '<div class="step-text-wrap">' +
            '<header class="step-head">' +
              '<h2 class="step-heading" data-searchable="1">' + headingParts.join('') + '</h2>' +
            '</header>' +
            bodyHtml +
          '</div>' +
          photosHtml +
        '</article>'
      );
    }).join('\n');

    if (!stepsHtml) {
      stepsHtml = '<div class="empty-msg">此份筆記目前沒有步驟內容。</div>';
    }

    // 防止 JSON 內出現 </script> 破壞內嵌腳本
    var safeLightboxJson = JSON.stringify(lightboxItems).replace(/</g, '\\u003c');

    return [
      '<!DOCTYPE html>',
      '<html lang="zh-Hant">',
      '<head>',
      '<meta charset="UTF-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
      '<meta name="color-scheme" content="dark">',
      '<meta name="theme-color" content="#0d1117">',
      '<title>' + escapeHtml(title) + '</title>',
      '<style>',
      ':root{color-scheme:dark;--bg:#0d1117;--card:#161b22;--border:#30363d;--border-muted:#21262d;--elevated:#21262d;--ink:#e6edf3;--ink-sec:#c9d1d9;--muted:#8b949e;--placeholder:#6e7681;--primary:#1f6feb;--primary-hover:#388bfd;--primary-bd:#388bfd66;--focus:#58a6ff;--danger:#ff7b72;--danger-bg:rgba(248,81,73,.12);--danger-bd:#f8514955;}',
      '*{box-sizing:border-box;}',
      'html{color-scheme:dark;background:var(--bg);scrollbar-color:var(--border) var(--bg);scrollbar-width:thin;}',
      'body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"Noto Sans TC","PingFang TC","Microsoft JhengHei",Roboto,sans-serif;background:var(--bg);color:var(--ink);line-height:1.65;font-size:16px;}',
      '::-webkit-scrollbar{width:8px;height:8px;}',
      '::-webkit-scrollbar-track{background:var(--bg);}',
      '::-webkit-scrollbar-thumb{background:var(--border);border-radius:999px;}',
      '.toolbar{position:sticky;top:0;z-index:30;background:#0d1117;color:var(--ink);padding:12px 14px;border-bottom:1px solid var(--border-muted);}',
      '.toolbar-inner{max-width:900px;margin:0 auto;display:flex;flex-direction:column;gap:10px;}',
      '.doc-head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;flex-wrap:wrap;}',
      '.doc-title{margin:0;font-size:20px;font-weight:800;line-height:1.3;color:var(--ink);}',
      '.doc-meta{font-size:12.5px;color:var(--muted);margin-top:3px;}',
      '.print-controls{display:flex;flex-direction:column;align-items:flex-end;gap:4px;}',
      '@media(max-width:560px){.print-controls{align-items:flex-start;}}',
      '.btn-print{background:var(--primary);color:#f0f6fc;border:1px solid var(--primary-bd);border-radius:8px;padding:9px 14px;font-size:14px;font-weight:700;cursor:pointer;white-space:nowrap;min-height:44px;}',
      '.btn-print:hover{background:var(--primary-hover);}',
      '.btn-print:disabled{opacity:.65;cursor:wait;}',
      '.print-tip{font-size:12px;color:#d29922;font-weight:600;line-height:1.3;}',
      '.search-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}',
      '.search-box{flex:1;min-width:200px;display:flex;align-items:center;background:#0d1117;border-radius:8px;padding:0 10px;border:1px solid var(--border);}',
      '.search-box:focus-within{border-color:var(--focus);box-shadow:0 0 0 3px rgba(88,166,255,.18);}',
      '.search-input{flex:1;border:none;outline:none;padding:10px 6px;font-size:15.5px;color:var(--ink);background:transparent;}',
      '.search-input::placeholder{color:var(--placeholder);opacity:1;}',
      '.search-clear{border:1px solid var(--border);background:var(--elevated);color:var(--ink-sec);border-radius:999px;width:28px;height:28px;font-weight:800;cursor:pointer;display:none;}',
      '.search-clear.show{display:inline-flex;align-items:center;justify-content:center;}',
      '.search-count{font-size:13px;font-weight:700;color:var(--muted);white-space:nowrap;}',
      '.main{max-width:900px;margin:0 auto;padding:16px 12px 48px;display:flex;flex-direction:column;gap:16px;}',
      '.print-doc-banner{display:none;}',
      '.step-card{background:var(--card);border:1px solid var(--border);border-radius:14px;padding:16px;}',
      '.step-card.is-hidden{display:none;}',
      '.step-text-wrap{display:flex;flex-direction:column;}',
      '.step-head{margin-bottom:10px;padding-bottom:10px;border-bottom:1px solid var(--border-muted);}',
      '.step-heading{margin:0;display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:18px;font-weight:800;color:var(--ink);line-height:1.35;}',
      '.step-badge{background:var(--elevated);color:var(--ink);border:1px solid var(--border);font-size:13px;font-weight:800;padding:3px 10px;border-radius:999px;}',
      '.step-sep{color:var(--placeholder);font-weight:600;}',
      '.step-ts{background:#0d1117;color:var(--ink-sec);border:1px solid var(--border);font-family:ui-monospace,Consolas,monospace;font-size:12.5px;font-weight:700;padding:3px 8px;border-radius:6px;}',
      '.step-title{font-size:18px;font-weight:800;color:var(--ink);}',
      '.step-body{font-size:16px;color:var(--ink-sec);word-break:break-word;}',
      '.empty-body{color:var(--placeholder);font-style:italic;}',
      '.empty-msg{text-align:center;padding:36px 16px;background:var(--card);border:1px dashed var(--border);border-radius:14px;color:var(--muted);font-weight:700;}',
      '.photo-grid{display:grid;grid-template-columns:1fr;gap:12px;margin-top:14px;}',
      '@media(min-width:640px){.photo-grid{grid-template-columns:repeat(2,minmax(0,1fr));}.photo-grid.single{grid-template-columns:1fr;max-width:640px;}}',
      '.photo-card{margin:0;border:1px solid var(--border);border-radius:12px;overflow:hidden;background:#0d1117;break-inside:avoid;}',
      '.photo-head{display:flex;align-items:center;gap:8px;padding:6px 10px;background:var(--elevated);border-bottom:1px solid var(--border-muted);font-size:12.5px;font-weight:700;color:var(--ink-sec);}',
      '.photo-badge{background:#0d1117;color:var(--ink);border:1px solid var(--border);padding:1px 7px;border-radius:5px;}',
      '.photo-time{font-family:ui-monospace,Consolas,monospace;color:var(--ink-sec);}',
      '.photo-zoom-hint{margin-left:auto;font-size:11.5px;color:var(--focus);}',
      '.photo-btn{display:block;width:100%;padding:0;border:none;background:#0d1117;cursor:zoom-in;}',
      '.photo-btn:focus-visible{outline:2px solid var(--focus);outline-offset:-2px;}',
      '.photo-btn img{display:block;width:100%;height:auto;max-height:460px;object-fit:contain;margin:0 auto;}',
      '.warn-callout{display:flex;align-items:flex-start;gap:6px;padding:10px 12px;background:var(--danger-bg);color:var(--danger);border-top:1px solid var(--danger-bd);font-size:15px;font-weight:800;line-height:1.45;}',
      '.warn-icon{flex-shrink:0;}',
      'mark.hl{background:rgba(210,153,34,.35);color:#f0f6fc;padding:0 2px;border-radius:3px;}',
      '.no-match{display:none;text-align:center;padding:36px 16px;background:var(--card);border:1px dashed var(--border);border-radius:14px;color:var(--muted);font-weight:700;}',
      '.no-match.show{display:block;}',
      '.lb{position:fixed;inset:0;z-index:100;background:rgba(1,4,9,.96);display:none;flex-direction:column;color:var(--ink);}',
      '.lb.open{display:flex;}',
      '.lb-top{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:12px 14px;border-bottom:1px solid var(--border-muted);}',
      '.lb-info{font-size:14px;font-weight:700;}',
      '.lb-close{width:42px;height:42px;border-radius:999px;border:1px solid var(--border);background:var(--elevated);color:var(--ink);font-size:18px;font-weight:800;cursor:pointer;}',
      '.lb-stage{flex:1;position:relative;display:flex;align-items:center;justify-content:center;padding:8px 12px;overflow:auto;}',
      '.lb-stage img{max-width:100%;max-height:100%;object-fit:contain;border-radius:6px;}',
      '.lb-nav{display:flex;justify-content:center;gap:12px;padding:10px 14px 16px;}',
      '.lb-nav button{min-width:110px;min-height:44px;border-radius:10px;border:1px solid var(--border);background:var(--elevated);color:var(--ink);font-size:15px;font-weight:700;cursor:pointer;}',
      '.lb-nav button:disabled{opacity:.35;cursor:not-allowed;}',
      '.lb-warn{margin:0 14px 8px;padding:10px 14px;border-radius:10px;background:#3d1c20;color:#ffdcd7;font-weight:800;text-align:center;border:1px solid var(--danger-bd);}',
      '.footer-note{text-align:center;font-size:12px;color:var(--muted);padding:10px 0 20px;}',
      '@page{size:A4 portrait;margin:6mm;}',
      '@media print{' +
        ':root{color-scheme:light!important;}' +
        'html,body{color-scheme:light!important;margin:0!important;padding:0!important;background:#ffffff!important;color:#111111!important;width:100%;-webkit-print-color-adjust:exact;print-color-adjust:exact;}' +
        '.toolbar,.search-row,.btn-print,.print-controls,.print-tip,.photo-zoom-hint,.lb,.no-match,.footer-note{display:none!important;}' +
        '.main{display:block!important;max-width:none!important;width:100%!important;margin:0!important;padding:0!important;gap:0!important;background:#ffffff!important;}' +
        '.empty-msg{background:#ffffff!important;color:#111111!important;border-color:#cbd5e1!important;}' +
        '.empty-body{color:#475569!important;}' +
        'mark.hl{background:#fde047!important;color:#111111!important;}' +
        '.step-card{height:281mm!important;max-height:281mm!important;width:100%!important;box-sizing:border-box!important;display:flex!important;flex-direction:column!important;overflow:hidden!important;margin:0!important;padding:3.5mm!important;background:#ffffff!important;color:#111111!important;border:0.35mm solid #cbd5e1!important;border-radius:2mm!important;box-shadow:none!important;break-inside:avoid!important;page-break-inside:avoid!important;break-after:page!important;page-break-after:always!important;}' +
        '.step-card.is-hidden{display:none!important;}' +
        '.step-card.is-last-card,.step-card.is-last-print-page,.step-card:last-of-type{break-after:auto!important;page-break-after:auto!important;}' +
        '.print-doc-banner{display:flex!important;flex:0 0 auto!important;align-items:baseline;justify-content:space-between;flex-wrap:wrap;gap:0.8mm 3mm;padding-bottom:1.8mm;margin-bottom:2mm;border-bottom:0.7mm solid #0f172a;}' +
        '.print-doc-title{font-size:26pt!important;font-weight:800!important;line-height:1.18!important;color:#000000!important;margin:0!important;letter-spacing:-0.015em!important;}' +
        '.print-doc-meta{font-size:13pt!important;font-weight:700!important;line-height:1.2!important;color:#334155!important;white-space:nowrap!important;}' +
        '.step-text-wrap{flex:0 0 auto!important;display:flex!important;flex-direction:column!important;}' +
        '.step-head{margin:0 0 1.8mm 0!important;padding:0 0 1.5mm 0!important;border-bottom:0.45mm solid #94a3b8!important;}' +
        '.step-heading{margin:0!important;font-size:24pt!important;font-weight:800!important;line-height:1.2!important;color:#000000!important;gap:0.8mm 1.2mm!important;letter-spacing:-0.02em!important;flex-wrap:wrap!important;align-items:center!important;}' +
        '.step-badge{background:#0f172a!important;color:#ffffff!important;border:none!important;font-size:0.92em!important;font-weight:800!important;padding:0.4mm 2mm!important;border-radius:1.4mm!important;line-height:1.15!important;white-space:nowrap!important;flex-shrink:0!important;}' +
        '.step-sep{color:#64748b!important;font-size:0.85em!important;font-weight:700!important;line-height:1.15!important;flex-shrink:0!important;}' +
        '.step-ts{background:#e2e8f0!important;color:#0f172a!important;border:none!important;font-size:0.86em!important;font-weight:800!important;padding:0.35mm 1.6mm!important;border-radius:1.2mm!important;line-height:1.15!important;white-space:nowrap!important;flex-shrink:0!important;}' +
        '.step-title{font-size:1em!important;font-weight:800!important;color:#000000!important;min-width:0!important;overflow-wrap:anywhere!important;}' +
        '.step-body{font-size:26pt!important;line-height:1.38!important;color:#111111!important;margin:0!important;}' +
        '.step-card.print-tier-medium .step-heading{font-size:22pt!important;}' +
        '.step-card.print-tier-medium .step-body{font-size:22pt!important;line-height:1.36!important;}' +
        '.step-card.print-tier-dense .step-heading{font-size:20pt!important;}' +
        '.step-card.print-tier-dense .step-body{font-size:19pt!important;line-height:1.35!important;}' +
        '.photo-grid{flex:1 1 auto!important;min-height:0!important;display:grid!important;gap:2.5mm!important;margin-top:2.5mm!important;max-width:none!important;}' +
        '.photo-grid[data-photo-count="1"]{grid-template-columns:minmax(0,1fr)!important;grid-template-rows:minmax(0,1fr)!important;}' +
        '.photo-grid[data-photo-count="2"]{grid-template-columns:minmax(0,1fr)!important;grid-template-rows:repeat(2,minmax(0,1fr))!important;}' +
        '.photo-grid[data-photo-count="2"][data-two-layout="cols"]{grid-template-columns:repeat(2,minmax(0,1fr))!important;grid-template-rows:minmax(0,1fr)!important;}' +
        '.photo-grid[data-photo-count="3"],.photo-grid[data-photo-count="4"]{grid-template-columns:repeat(2,minmax(0,1fr))!important;grid-template-rows:repeat(2,minmax(0,1fr))!important;}' +
        '.photo-grid[data-photo-count="5"],.photo-grid[data-photo-count="6"]{grid-template-columns:repeat(2,minmax(0,1fr))!important;grid-template-rows:repeat(3,minmax(0,1fr))!important;}' +
        '.photo-grid[data-photo-count="7"],.photo-grid[data-photo-count="8"],.photo-grid[data-photo-count="9"]{grid-template-columns:repeat(3,minmax(0,1fr))!important;grid-template-rows:repeat(3,minmax(0,1fr))!important;}' +
        '.photo-card{min-height:0!important;min-width:0!important;height:100%!important;display:flex!important;flex-direction:column!important;overflow:hidden!important;margin:0!important;border:0.35mm solid #94a3b8!important;border-radius:1.5mm!important;background:#ffffff!important;break-inside:avoid!important;}' +
        '.photo-head{flex:0 0 auto!important;display:flex!important;align-items:center!important;gap:1.8mm!important;padding:0.7mm 1.8mm!important;background:#f1f5f9!important;border-bottom:0.25mm solid #cbd5e1!important;font-size:12pt!important;font-weight:800!important;line-height:1.15!important;color:#111111!important;white-space:nowrap!important;overflow:hidden!important;}' +
        '.photo-badge{background:#0f172a!important;color:#ffffff!important;border:none!important;font-size:12pt!important;font-weight:800!important;padding:0.2mm 1.8mm!important;border-radius:1mm!important;line-height:1.15!important;flex-shrink:0!important;}' +
        '.photo-time{font-size:11pt!important;font-weight:700!important;color:#334155!important;white-space:nowrap!important;}' +
        '.photo-btn{flex:1 1 0!important;min-height:0!important;min-width:0!important;width:100%!important;display:flex!important;align-items:center!important;justify-content:center!important;background:#ffffff!important;overflow:hidden!important;padding:0.6mm!important;}' +
        '.photo-btn img{flex:1 1 auto!important;min-height:0!important;min-width:0!important;width:100%!important;height:100%!important;max-height:none!important;object-fit:contain!important;display:block!important;}' +
        '.warn-callout{flex:0 0 auto!important;display:flex!important;align-items:flex-start!important;gap:1.4mm!important;padding:1.2mm 2mm!important;background:#fef2f2!important;color:#b91c1c!important;border-top:0.45mm solid #dc2626!important;font-size:16pt!important;font-weight:800!important;line-height:1.25!important;}' +
      '}',
      '</style>',
      '</head>',
      '<body>',
      '<header class="toolbar">',
      '  <div class="toolbar-inner">',
      '    <div class="doc-head">',
      '      <div>',
      '        <h1 class="doc-title">' + escapeHtml(title) + '</h1>',
      '        <div class="doc-meta">共 ' + steps.length + ' 個步驟・' + totalPlacedPhotos + ' 張現場照片・離線打包時間：' + escapeHtml(exportedAt) + '</div>',
      '      </div>',
      '      <div class="print-controls">',
      '        <button type="button" class="btn-print" id="btnPrint">🖨️ 列印 / 另存 PDF</button>',
      '        <div class="print-tip">存 PDF 請選 A4 直向、取消勾選頁首頁尾</div>',
      '      </div>',
      '    </div>',
      '    <div class="search-row">',
      '      <div class="search-box">',
      '        <span aria-hidden="true">🔍</span>',
      '        <input type="search" id="searchInput" class="search-input" placeholder="搜尋步驟關鍵字、零件名稱或防呆提醒...">',
      '        <button type="button" id="searchClear" class="search-clear" aria-label="清除搜尋">✕</button>',
      '      </div>',
      '      <span id="searchCount" class="search-count">全部 ' + steps.length + ' 步驟</span>',
      '    </div>',
      '  </div>',
      '</header>',
      '<main class="main" id="stepsWrap">',
      stepsHtml,
      '  <div id="noMatch" class="no-match">找不到符合關鍵字的步驟，請嘗試其他字詞。</div>',
      '  <div class="footer-note">本離線維修教學檔由「現場圖文維修 SOP 打包器」於本機生成，免連網即可永久檢視。</div>',
      '</main>',
      '<div id="lightbox" class="lb" role="dialog" aria-modal="true" aria-label="圖片放大檢視">',
      '  <div class="lb-top">',
      '    <div id="lbInfo" class="lb-info"></div>',
      '    <button type="button" id="lbClose" class="lb-close" aria-label="關閉">✕</button>',
      '  </div>',
      '  <div class="lb-stage" id="lbStage"><img id="lbImg" src="" alt="放大圖片"></div>',
      '  <div id="lbWarn" class="lb-warn" style="display:none"></div>',
      '  <div class="lb-nav">',
      '    <button type="button" id="lbPrev">‹ 上一張</button>',
      '    <button type="button" id="lbNext">下一張 ›</button>',
      '  </div>',
      '</div>',
      '<script>',
      '(function(){',
      '  var ITEMS = ' + safeLightboxJson + ';',
      '  var cards = Array.prototype.slice.call(document.querySelectorAll(".step-card"));',
      '  var stepGroups = Object.create(null);',
      '  var stepOrder = [];',
      '  var originals = new WeakMap();',
      '  cards.forEach(function(card){',
      '    var key = card.getAttribute("data-step-index") || "";',
      '    if(!stepGroups[key]){ stepGroups[key] = []; stepOrder.push(key); }',
      '    stepGroups[key].push(card);',
      '    card.querySelectorAll("[data-searchable]").forEach(function(el){ originals.set(el, el.innerHTML); });',
      '  });',
      '  var searchInput = document.getElementById("searchInput");',
      '  var searchClear = document.getElementById("searchClear");',
      '  var searchCount = document.getElementById("searchCount");',
      '  var noMatch = document.getElementById("noMatch");',
      '  var btnPrint = document.getElementById("btnPrint");',
      '  function updateLastPrintPageClass(){',
      '    var lastVis = null;',
      '    cards.forEach(function(c){',
      '      c.classList.remove("is-last-print-page");',
      '      if(!c.classList.contains("is-hidden")) lastVis = c;',
      '    });',
      '    if(lastVis) lastVis.classList.add("is-last-print-page");',
      '  }',
      '  function updateTwoPhotoLayouts(){',
      '    document.querySelectorAll(\'.photo-grid[data-photo-count="2"]\').forEach(function(grid){',
      '      var imgs = grid.querySelectorAll("img");',
      '      if(imgs.length !== 2) return;',
      '      var w0 = imgs[0].naturalWidth, h0 = imgs[0].naturalHeight;',
      '      var w1 = imgs[1].naturalWidth, h1 = imgs[1].naturalHeight;',
      '      if(w0 > 0 && h0 > 0 && w1 > 0 && h1 > 0){',
      '        grid.setAttribute("data-two-layout", (h0 > w0 && h1 > w1) ? "cols" : "rows");',
      '      }',
      '    });',
      '  }',
      '  function ensureAllImagesLoaded(){',
      '    var imgs = Array.prototype.slice.call(document.querySelectorAll("#stepsWrap img"));',
      '    var tasks = imgs.map(function(img){',
      '      img.loading = "eager";',
      '      var waitLoad = img.complete ? Promise.resolve() : new Promise(function(resolve){',
      '        img.addEventListener("load", resolve, { once: true });',
      '        img.addEventListener("error", resolve, { once: true });',
      '      });',
      '      return waitLoad.then(function(){',
      '        if(typeof img.decode === "function"){ return img.decode().catch(function(){}); }',
      '      });',
      '    });',
      '    return Promise.all(tasks);',
      '  }',
      '  function escapeRegExp(s){ return s.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&"); }',
      '  function highlightHtml(rawHtml, terms){',
      '    if(!terms.length) return rawHtml;',
      '    var re = new RegExp("(" + terms.map(escapeRegExp).join("|") + ")", "gi");',
      '    return rawHtml.split(/(<[^>]+>)/g).map(function(part){',
      '      if(part.charAt(0) === "<") return part;',
      '      return part.replace(re, "<mark class=\\"hl\\">$1</mark>");',
      '    }).join("");',
      '  }',
      '  function applySearch(){',
      '    var q = (searchInput.value || "").trim();',
      '    searchClear.classList.toggle("show", q.length > 0);',
      '    var terms = q ? q.split(/\\s+/).filter(Boolean) : [];',
      '    var shownSteps = 0;',
      '    stepOrder.forEach(function(key){',
      '      var group = stepGroups[key];',
      '      var combinedText = group.map(function(c){ return c.textContent; }).join(" ").toLowerCase();',
      '      var ok = terms.every(function(t){ return combinedText.indexOf(t.toLowerCase()) !== -1; });',
      '      if(ok) shownSteps++;',
      '      group.forEach(function(card){',
      '        card.classList.toggle("is-hidden", !ok);',
      '        card.querySelectorAll("[data-searchable]").forEach(function(el){',
      '          var orig = originals.get(el);',
      '          if(orig !== undefined) el.innerHTML = ok ? highlightHtml(orig, terms) : orig;',
      '        });',
      '      });',
      '    });',
      '    searchCount.textContent = q ? ("符合 " + shownSteps + " / " + stepOrder.length + " 步驟") : ("全部 " + stepOrder.length + " 步驟");',
      '    noMatch.classList.toggle("show", stepOrder.length > 0 && shownSteps === 0);',
      '    updateLastPrintPageClass();',
      '  }',
      '  searchInput.addEventListener("input", applySearch);',
      '  searchClear.addEventListener("click", function(){ searchInput.value = ""; applySearch(); searchInput.focus(); });',
      '  window.addEventListener("beforeprint", function(){',
      '    document.querySelectorAll("#stepsWrap img").forEach(function(img){ img.loading = "eager"; });',
      '    updateTwoPhotoLayouts();',
      '    updateLastPrintPageClass();',
      '  });',
      '  btnPrint.addEventListener("click", function(){',
      '    if(btnPrint.disabled) return;',
      '    var origText = btnPrint.textContent;',
      '    btnPrint.disabled = true;',
      '    btnPrint.textContent = "⏳ 載入圖片中...";',
      '    ensureAllImagesLoaded().then(function(){',
      '      updateTwoPhotoLayouts();',
      '      updateLastPrintPageClass();',
      '      btnPrint.disabled = false;',
      '      btnPrint.textContent = origText;',
      '      requestAnimationFrame(function(){ requestAnimationFrame(function(){ window.print(); }); });',
      '    });',
      '  });',
      '  ensureAllImagesLoaded().then(updateTwoPhotoLayouts);',
      '  updateLastPrintPageClass();',
      '  var lb = document.getElementById("lightbox");',
      '  var lbImg = document.getElementById("lbImg");',
      '  var lbInfo = document.getElementById("lbInfo");',
      '  var lbWarn = document.getElementById("lbWarn");',
      '  var lbPrev = document.getElementById("lbPrev");',
      '  var lbNext = document.getElementById("lbNext");',
      '  var curIdx = -1;',
      '  function showLb(idx){',
      '    if(!ITEMS.length) return;',
      '    curIdx = Math.max(0, Math.min(ITEMS.length - 1, idx));',
      '    var it = ITEMS[curIdx];',
      '    lbImg.src = it.src;',
      '    lbInfo.textContent = (curIdx + 1) + " / " + ITEMS.length + "・" + it.label + "（" + it.time + "）・" + it.stepTitle;',
      '    if(it.note){ lbWarn.textContent = "⚠️ 防呆提醒：" + it.note; lbWarn.style.display = "block"; }',
      '    else { lbWarn.style.display = "none"; }',
      '    lbPrev.disabled = curIdx <= 0;',
      '    lbNext.disabled = curIdx >= ITEMS.length - 1;',
      '    lb.classList.add("open");',
      '  }',
      '  function closeLb(){ lb.classList.remove("open"); }',
      '  document.getElementById("stepsWrap").addEventListener("click", function(e){',
      '    var btn = e.target.closest("[data-lb-idx]");',
      '    if(btn) showLb(parseInt(btn.getAttribute("data-lb-idx"), 10));',
      '  });',
      '  document.getElementById("stepsWrap").addEventListener("keydown", function(e){',
      '    if(e.key !== "Enter" && e.key !== " ") return;',
      '    var btn = e.target.closest("[data-lb-idx]");',
      '    if(btn){ e.preventDefault(); showLb(parseInt(btn.getAttribute("data-lb-idx"), 10)); }',
      '  });',
      '  document.getElementById("lbClose").addEventListener("click", closeLb);',
      '  document.getElementById("lbStage").addEventListener("click", function(e){ if(e.target === this) closeLb(); });',
      '  lbPrev.addEventListener("click", function(){ if(curIdx > 0) showLb(curIdx - 1); });',
      '  lbNext.addEventListener("click", function(){ if(curIdx < ITEMS.length - 1) showLb(curIdx + 1); });',
      '  document.addEventListener("keydown", function(e){',
      '    if(!lb.classList.contains("open")) return;',
      '    if(e.key === "Escape") closeLb();',
      '    else if(e.key === "ArrowLeft" && curIdx > 0) showLb(curIdx - 1);',
      '    else if(e.key === "ArrowRight" && curIdx < ITEMS.length - 1) showLb(curIdx + 1);',
      '  });',
      '})();',
      '</script>',
      '</body>',
      '</html>'
    ].join('\n');
  }

  /* ========================================================================
     Node.js 測試匯出點（若不在瀏覽器環境則到此結束）
     ======================================================================== */
  var coreApi = {
    escapeHtml: escapeHtml,
    sanitizeFilename: sanitizeFilename,
    parseTimestampToSec: parseTimestampToSec,
    formatSecToTimestamp: formatSecToTimestamp,
    parseClockTime: parseClockTime,
    parseChineseOrArabicNumber: parseChineseOrArabicNumber,
    isDefaultStepTitle: isDefaultStepTitle,
    extractLeadingBracketTitle: extractLeadingBracketTitle,
    cleanStepSubtitle: cleanStepSubtitle,
    resolveStepDisplay: resolveStepDisplay,
    renumberSteps: renumberSteps,
    paginateStepAttachments: paginateStepAttachments,
    determineTwoPhotoLayout: determineTwoPhotoLayout,
    resolvePrintFontTier: resolvePrintFontTier,
    parseTranscriptToSteps: parseTranscriptToSteps,
    extractPhotoNumbersFromText: extractPhotoNumbersFromText,
    computeTimelineMatches: computeTimelineMatches,
    runThreeTierAutoMatch: runThreeTierAutoMatch,
    sortPhotosChronologically: sortPhotosChronologically,
    buildStandaloneHtml: buildStandaloneHtml
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = coreApi;
    if (typeof document === 'undefined') {
      return;
    }
  }

  /* ========================================================================
     二、本機草稿儲存層（IndexedDB 優先，降級 localStorage）
     ======================================================================== */

  var DraftStore = {
    openDb: function () {
      return new Promise(function (resolve, reject) {
        if (typeof indexedDB === 'undefined') {
          reject(new Error('IndexedDB unavailable'));
          return;
        }
        var req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = function (e) {
          var db = e.target.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };
        req.onsuccess = function (e) { resolve(e.target.result); };
        req.onerror = function (e) { reject(e.target.error || new Error('DB open failed')); };
      });
    },
    save: function (data) {
      return DraftStore.openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).put(data, DRAFT_KEY);
          tx.oncomplete = function () { db.close(); resolve('idb'); };
          tx.onerror = function (e) { db.close(); reject(e.target.error || new Error('IDB save failed')); };
        });
      }).catch(function () {
        try {
          localStorage.setItem(LS_FALLBACK_KEY, JSON.stringify(data));
          return 'ls';
        } catch (err) {
          throw err;
        }
      });
    },
    load: function () {
      return DraftStore.openDb().then(function (db) {
        return new Promise(function (resolve, reject) {
          var tx = db.transaction(STORE_NAME, 'readonly');
          var req = tx.objectStore(STORE_NAME).get(DRAFT_KEY);
          req.onsuccess = function () { db.close(); resolve(req.result || null); };
          req.onerror = function (e) { db.close(); reject(e.target.error); };
        });
      }).catch(function () {
        try {
          var raw = localStorage.getItem(LS_FALLBACK_KEY);
          return raw ? JSON.parse(raw) : null;
        } catch (err) {
          return null;
        }
      });
    },
    clear: function () {
      return DraftStore.openDb().then(function (db) {
        return new Promise(function (resolve) {
          var tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).delete(DRAFT_KEY);
          tx.oncomplete = function () { db.close(); resolve(); };
          tx.onerror = function () { db.close(); resolve(); };
        });
      }).catch(function () {
        try { localStorage.removeItem(LS_FALLBACK_KEY); } catch (e) { /* ignore */ }
      });
    }
  };

  /* ========================================================================
     三、本機 Canvas 圖片順序壓縮（長邊上限 1200px，JPEG 品質 0.78）
     ======================================================================== */

  function compressImageFile(file) {
    return new Promise(function (resolve, reject) {
      var objectUrl = URL.createObjectURL(file);
      var img = new Image();

      img.onload = function () {
        var canvas = document.createElement('canvas');
        try {
          var origW = img.naturalWidth || img.width;
          var origH = img.naturalHeight || img.height;
          var scale = Math.min(1, MAX_PHOTO_DIM / Math.max(origW, origH));
          var targetW = Math.max(1, Math.round(origW * scale));
          var targetH = Math.max(1, Math.round(origH * scale));

          canvas.width = targetW;
          canvas.height = targetH;
          var ctx = canvas.getContext('2d');
          // 填白底避免透明 PNG 轉 JPEG 變黑底
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, targetW, targetH);
          ctx.drawImage(img, 0, 0, targetW, targetH);

          var dataUrl = canvas.toDataURL('image/jpeg', JPEG_QUALITY);
          var approxBytes = Math.round((dataUrl.length - 'data:image/jpeg;base64,'.length) * 0.75);

          resolve({
            id: generateId('photo'),
            name: file.name || '未命名照片.jpg',
            takenAt: typeof file.lastModified === 'number' && file.lastModified > 0 ? file.lastModified : Date.now(),
            dataUrl: dataUrl,
            width: targetW,
            height: targetH,
            sizeBytes: Math.max(0, approxBytes)
          });
        } catch (err) {
          reject(err);
        } finally {
          canvas.width = 0;
          canvas.height = 0;
          URL.revokeObjectURL(objectUrl);
        }
      };

      img.onerror = function () {
        URL.revokeObjectURL(objectUrl);
        reject(new Error('無法讀取圖片：' + (file.name || '未知檔案')));
      };

      img.src = objectUrl;
    });
  }

  // === [SEC-UI] ===
  /* ========================================================================
     四、應用程式狀態與 DOM 控制
     ======================================================================== */

  function createEmptyState() {
    return {
      version: 1,
      docTitle: '',
      recStartTime: '',
      exportFilename: '',
      rawTranscript: '',
      photos: [],
      steps: [],
      photoNotesCache: {}
    };
  }

  var state = createEmptyState();
  var undoStack = [];
  var saveTimer = null;
  var cursorMap = Object.create(null); // stepId -> last selectionStart
  var isCompressing = false;
  var inlinePoolFilter = 'all';
  var drawerState = {
    open: false,
    mode: 'browse', // 'browse' | 'insert'
    targetStepId: null,
    filter: 'all',
    selectedIds: Object.create(null)
  };
  var splitTargetStepId = null;

  var els = {};

  function cacheElements() {
    var ids = [
      'saveStatus', 'btnImportJson', 'btnExportJson', 'btnResetAll',
      'jsonImportInput', 'stepPhotoAddInput',
      'inputSection', 'inputSummaryPill', 'btnToggleInput', 'inputSectionBody',
      'docTitle', 'recStartTime', 'btnUseFirstPhotoTime', 'exportFilename',
      'transcriptInput', 'btnParseTranscript', 'btnAppendTranscript',
      'photoInput', 'compressProgress', 'compressProgressText', 'compressProgressPct', 'compressProgressBar',
      'poolSummaryBar', 'poolStatTotal', 'poolStatUsed', 'poolStatUnused',
      'btnToggleInlinePool', 'btnOpenPoolFromInput', 'inlinePoolWrap', 'inlinePoolFilters', 'inlinePoolGrid',
      'matchBanner',
      'stepsCountPill', 'estSizePill', 'btnUndo', 'btnPreviewHtml', 'btnOpenPoolTop', 'poolBadgeUnused',
      'btnAddStepTop', 'emptyStepsState', 'btnAddStepEmpty', 'stepsList', 'stepsBottomAdd', 'btnAddStepBottom',
      'btnAutoMatch', 'btnExportHtml',
      'poolDrawer', 'poolDrawerTitle', 'poolDrawerSubtitle', 'btnClosePoolDrawer',
      'drawerPoolFilters', 'btnDrawerAddPhoto', 'drawerPoolGrid', 'drawerPoolEmpty',
      'drawerPoolFooter', 'btnCancelPoolDrawer', 'btnConfirmPoolInsert',
      'splitModal', 'btnCloseSplitModal', 'splitChunksList', 'btnCancelSplitModal',
      'lightboxModal', 'lightboxMeta', 'btnCloseLightbox', 'lightboxImg', 'lightboxNote',
      'toastContainer'
    ];
    ids.forEach(function (id) {
      els[id] = document.getElementById(id);
    });
  }

  /* ---------- 輔助查詢與統計 ---------- */

  function getPhotoUsageMap() {
    // photoId -> array of 1-based step numbers
    var usage = Object.create(null);
    state.steps.forEach(function (step, idx) {
      (step.attachments || []).forEach(function (att) {
        if (!usage[att.photoId]) usage[att.photoId] = [];
        if (usage[att.photoId].indexOf(idx + 1) === -1) {
          usage[att.photoId].push(idx + 1);
        }
      });
    });
    return usage;
  }

  function getPhotoById(photoId) {
    for (var i = 0; i < state.photos.length; i++) {
      if (state.photos[i].id === photoId) return state.photos[i];
    }
    return null;
  }

  function getPhotoNumber(photoId) {
    for (var i = 0; i < state.photos.length; i++) {
      if (state.photos[i].id === photoId) return i + 1;
    }
    return 0;
  }

  function estimateExportBytes() {
    var usedPhotoIds = Object.create(null);
    var textBytes = 12000; // 內嵌 HTML/CSS/JS 基礎大小
    state.steps.forEach(function (s) {
      textBytes += ((s.title || '').length + (s.body || '').length) * 3;
      (s.attachments || []).forEach(function (att) {
        usedPhotoIds[att.photoId] = true;
        textBytes += (att.note || '').length * 3;
      });
    });
    var imgBytes = 0;
    state.photos.forEach(function (p) {
      if (usedPhotoIds[p.id]) {
        // Base64 在 HTML 中大約是原始 JPEG bytes 的 1.35 倍
        imgBytes += (p.dataUrl ? p.dataUrl.length : 0);
      }
    });
    return textBytes + imgBytes;
  }

  /* ---------- 復原堆疊與自動暫存 ---------- */

  function pushUndo() {
    var snap = {
      photos: state.photos.slice(),
      steps: state.steps.map(function (s) {
        return {
          id: s.id,
          title: s.title,
          timestamp: s.timestamp,
          timestampSec: s.timestampSec,
          body: s.body,
          attachments: (s.attachments || []).map(function (a) {
            return { photoId: a.photoId, note: a.note };
          })
        };
      }),
      photoNotesCache: Object.assign({}, state.photoNotesCache)
    };
    undoStack.push(snap);
    if (undoStack.length > MAX_UNDO) undoStack.shift();
    updateUndoButton();
  }

  function performUndo() {
    if (undoStack.length === 0) return;
    var snap = undoStack.pop();
    state.photos = snap.photos;
    state.steps = snap.steps;
    state.photoNotesCache = snap.photoNotesCache || {};
    updateUndoButton();
    renderAll();
    scheduleDraftSave();
    showToast('↩ 已復原上一步變更');
  }

  function updateUndoButton() {
    if (els.btnUndo) {
      els.btnUndo.disabled = undoStack.length === 0;
    }
  }

  function scheduleDraftSave() {
    if (els.saveStatus) els.saveStatus.textContent = '儲存中...';
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(function () {
      saveTimer = null;
      DraftStore.save(state).then(function () {
        if (els.saveStatus) {
          els.saveStatus.textContent = '已自動暫存 ' + formatEpochTime(Date.now());
        }
      }).catch(function () {
        if (els.saveStatus) {
          els.saveStatus.textContent = '暫存空間不足（請匯出備份）';
        }
      });
    }, 450);
  }

  /* ---------- Toast 提示 ---------- */

  var toastTimer = null;

  function showToast(msg, options) {
    options = options || {};
    if (!els.toastContainer) return;
    els.toastContainer.innerHTML = '';
    var div = document.createElement('div');
    div.className = 'toast';
    var span = document.createElement('span');
    span.textContent = msg;
    div.appendChild(span);

    if (options.showUndo && undoStack.length > 0) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-undo-btn';
      btn.textContent = '復原';
      btn.addEventListener('click', function () {
        els.toastContainer.innerHTML = '';
        performUndo();
      });
      div.appendChild(btn);
    }

    els.toastContainer.appendChild(div);
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      els.toastContainer.innerHTML = '';
    }, options.duration || 3600);
  }

  /* ---------- 畫面更新（局部與完整） ---------- */

  function updateSummaryBadges() {
    var usage = getPhotoUsageMap();
    var totalPhotos = state.photos.length;
    var usedCount = 0;
    state.photos.forEach(function (p) {
      if (usage[p.id] && usage[p.id].length > 0) usedCount++;
    });
    var unusedCount = totalPhotos - usedCount;

    els.inputSummaryPill.textContent = state.steps.length + ' 段・' + totalPhotos + ' 張圖';
    els.stepsCountPill.textContent = state.steps.length + ' 個步驟';
    els.estSizePill.textContent = '預估匯出 ' + formatBytes(estimateExportBytes());

    els.poolSummaryBar.hidden = totalPhotos === 0;
    if (totalPhotos === 0) {
      els.inlinePoolWrap.hidden = true;
    }
    els.poolStatTotal.textContent = '共 ' + totalPhotos + ' 張';
    els.poolStatUsed.textContent = '✓ 已使用 ' + usedCount;
    els.poolStatUnused.textContent = '未使用 ' + unusedCount;

    els.poolBadgeUnused.textContent = String(unusedCount);
    els.poolBadgeUnused.classList.toggle('is-zero', unusedCount === 0);

    els.btnUseFirstPhotoTime.disabled = totalPhotos === 0;
  }

  function renderPoolGrid(containerEl, filterMode, options) {
    options = options || {};
    var usage = getPhotoUsageMap();
    var filtered = state.photos.map(function (p, idx) {
      return { photo: p, num: idx + 1, usedSteps: usage[p.id] || [] };
    }).filter(function (entry) {
      if (filterMode === 'used') return entry.usedSteps.length > 0;
      if (filterMode === 'unused') return entry.usedSteps.length === 0;
      return true;
    });

    containerEl.innerHTML = '';

    if (options.emptyEl) {
      options.emptyEl.hidden = filtered.length > 0;
    }

    if (filtered.length === 0 && !options.emptyEl) {
      var empty = document.createElement('div');
      empty.className = 'pool-empty';
      empty.style.gridColumn = '1 / -1';
      empty.textContent = filterMode === 'unused' ? '🎉 所有照片都已配對使用！' : '目前此分類沒有照片。';
      containerEl.appendChild(empty);
      return;
    }

    filtered.forEach(function (entry) {
      var p = entry.photo;
      var isUsed = entry.usedSteps.length > 0;
      var isSelected = Boolean(options.selectable && options.selectedIds && options.selectedIds[p.id]);

      var tile = document.createElement('div');
      tile.className = 'pool-tile' + (isUsed ? ' is-used' : '') + (isSelected ? ' is-selected' : '');
      tile.setAttribute('data-photo-id', p.id);

      var statusBadge = isUsed
        ? '<span class="pool-status-badge pool-status-used">✓ 已使用</span>'
        : '<span class="pool-status-badge pool-status-unused">未使用</span>';

      var selectCheck = options.selectable
        ? '<span class="pool-select-check" aria-hidden="true">✓</span>'
        : '';

      var usedInfoHtml = isUsed
        ? '<span class="pool-tile-steps">已於步驟 ' + entry.usedSteps.join('、') + '</span>'
        : '<span class="pool-tile-unused-label">待配對</span>';

      var actionsHtml = options.selectable
        ? ''
        : (
          '<div class="pool-tile-actions">' +
            '<button type="button" class="pool-tile-action-btn" data-pool-action="preview" data-photo-id="' + escapeHtml(p.id) + '">放大</button>' +
            '<button type="button" class="pool-tile-action-btn danger" data-pool-action="delete" data-photo-id="' + escapeHtml(p.id) + '">刪除</button>' +
          '</div>'
        );

      tile.innerHTML =
        '<div class="pool-thumb-wrap">' +
          '<img src="' + escapeHtml(p.dataUrl) + '" alt="圖' + entry.num + '" loading="lazy">' +
          '<span class="pool-num-badge">圖' + entry.num + '</span>' +
          statusBadge +
          selectCheck +
        '</div>' +
        '<div class="pool-tile-meta">' +
          '<span class="pool-tile-time">' + escapeHtml(formatEpochTime(p.takenAt)) + '</span>' +
          usedInfoHtml +
        '</div>' +
        actionsHtml;

      if (options.selectable) {
        tile.style.cursor = 'pointer';
        tile.addEventListener('click', function () {
          if (options.onToggleSelect) options.onToggleSelect(p.id);
        });
      }

      containerEl.appendChild(tile);
    });
  }

  function renderInlinePool() {
    if (els.inlinePoolWrap.hidden) return;
    renderPoolGrid(els.inlinePoolGrid, inlinePoolFilter, { selectable: false });
  }

  function renderStepsList() {
    var hasSteps = state.steps.length > 0;
    els.emptyStepsState.hidden = hasSteps;
    els.stepsBottomAdd.hidden = !hasSteps;
    els.stepsList.innerHTML = '';

    if (!hasSteps) return;

    var frag = document.createDocumentFragment();

    state.steps.forEach(function (step, sIdx) {
      var card = document.createElement('article');
      card.className = 'step-card';
      card.setAttribute('data-step-id', step.id);

      var isFirst = sIdx === 0;
      var isLast = sIdx === state.steps.length - 1;

      var photosHtml = (step.attachments || []).map(function (att, aIdx) {
        var photo = getPhotoById(att.photoId);
        if (!photo) return '';
        var pNum = getPhotoNumber(photo.id);
        return (
          '<div class="attached-photo-card" data-att-idx="' + aIdx + '" data-photo-id="' + escapeHtml(photo.id) + '">' +
            '<div class="attached-photo-head">' +
              '<div class="attached-photo-label">' +
                '<span class="photo-tag">圖' + pNum + '</span>' +
                '<span class="photo-time-mono">' + escapeHtml(formatEpochTime(photo.takenAt)) + '</span>' +
                '<span class="photo-filename" title="' + escapeHtml(photo.name) + '">' + escapeHtml(photo.name) + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="attached-photo-img-wrap" data-action="preview-photo" data-step-id="' + escapeHtml(step.id) + '" data-att-idx="' + aIdx + '">' +
              '<img src="' + escapeHtml(photo.dataUrl) + '" alt="圖' + pNum + '" loading="lazy">' +
              '<span class="zoom-chip">🔍 點擊放大</span>' +
            '</div>' +
            '<div class="warning-note-row">' +
              '<span class="warning-icon" aria-hidden="true">⚠️</span>' +
              '<input type="text" class="warning-note-input" data-field="att-note" data-step-id="' + escapeHtml(step.id) + '" data-att-idx="' + aIdx + '" value="' + escapeHtml(att.note || '') + '" placeholder="防呆提醒註記（紅字顯示，例：此螺絲為反牙！）" autocomplete="off">' +
            '</div>' +
            '<div class="attached-photo-actions">' +
              '<button type="button" class="btn btn-outline" data-action="move-photo-up" data-step-id="' + escapeHtml(step.id) + '" data-att-idx="' + aIdx + '"' + (isFirst ? ' disabled' : '') + '>↑ 移到上一段</button>' +
              '<button type="button" class="btn btn-outline" data-action="move-photo-down" data-step-id="' + escapeHtml(step.id) + '" data-att-idx="' + aIdx + '"' + (isLast ? ' disabled' : '') + '>↓ 移到下一段</button>' +
              '<button type="button" class="btn btn-ghost" data-action="detach-photo" data-step-id="' + escapeHtml(step.id) + '" data-att-idx="' + aIdx + '">✕ 退回照片池</button>' +
              '<button type="button" class="btn btn-danger-outline" data-action="purge-photo" data-photo-id="' + escapeHtml(photo.id) + '">🗑️ 徹底刪除</button>' +
            '</div>' +
          '</div>'
        );
      }).join('');

      card.innerHTML =
        '<div class="step-card-header">' +
          '<div class="step-header-left">' +
            '<span class="step-num-pill">步驟 ' + (sIdx + 1) + '</span>' +
            '<label class="step-ts-wrap" title="選填時間戳（例如 01:25）">' +
              '<span aria-hidden="true">⏱</span>' +
              '<input type="text" class="step-ts-input" data-field="step-ts" data-step-id="' + escapeHtml(step.id) + '" value="' + escapeHtml(step.timestamp || '') + '" placeholder="00:00" inputmode="numeric" autocomplete="off">' +
            '</label>' +
          '</div>' +
          '<div class="step-order-btns">' +
            '<button type="button" class="btn btn-outline" data-action="move-step-up" data-step-id="' + escapeHtml(step.id) + '"' + (isFirst ? ' disabled' : '') + '>▲ 上移</button>' +
            '<button type="button" class="btn btn-outline" data-action="move-step-down" data-step-id="' + escapeHtml(step.id) + '"' + (isLast ? ' disabled' : '') + '>▼ 下移</button>' +
          '</div>' +
        '</div>' +
        '<div class="step-card-body">' +
          '<input type="text" class="step-title-input" data-field="step-title" data-step-id="' + escapeHtml(step.id) + '" value="' + escapeHtml(step.title || '') + '" placeholder="步驟標題（例如：關閉電源並拆卸前蓋）" autocomplete="off">' +
          '<textarea class="step-body-textarea" data-field="step-body" data-step-id="' + escapeHtml(step.id) + '" rows="3" placeholder="輸入或修改此步驟的維修操作說明...">' + escapeHtml(step.body || '') + '</textarea>' +
          '<div class="step-toolbar">' +
            '<button type="button" class="btn btn-insert-photo" data-action="open-insert-photo" data-step-id="' + escapeHtml(step.id) + '">＋ 插入照片</button>' +
            '<button type="button" class="btn btn-outline" data-action="split-step" data-step-id="' + escapeHtml(step.id) + '">✂ 拆分段落</button>' +
            '<button type="button" class="btn btn-outline" data-action="merge-prev" data-step-id="' + escapeHtml(step.id) + '"' + (isFirst ? ' disabled' : '') + '>⇡ 與上段合併</button>' +
            '<button type="button" class="btn btn-outline" data-action="add-step-below" data-step-id="' + escapeHtml(step.id) + '">＋ 下方插段</button>' +
            '<button type="button" class="btn btn-danger-outline" data-action="delete-step" data-step-id="' + escapeHtml(step.id) + '">🗑️ 刪除段落</button>' +
          '</div>' +
          (photosHtml ? '<div class="step-photos">' + photosHtml + '</div>' : '') +
        '</div>';

      frag.appendChild(card);
    });

    els.stepsList.appendChild(frag);
    // 自動調整所有 textarea 高度讓閱讀更舒服
    els.stepsList.querySelectorAll('.step-body-textarea').forEach(autoResizeTextarea);
  }

  function autoResizeTextarea(ta) {
    if (!ta) return;
    ta.style.height = 'auto';
    var nextH = Math.max(86, Math.min(360, ta.scrollHeight + 4));
    ta.style.height = nextH + 'px';
  }

  function renderAll() {
    els.docTitle.value = state.docTitle || '';
    els.recStartTime.value = state.recStartTime || '';
    els.exportFilename.value = state.exportFilename || '';
    els.transcriptInput.value = state.rawTranscript || '';
    updateSummaryBadges();
    renderInlinePool();
    renderStepsList();
    if (drawerState.open) {
      renderPoolDrawer();
    }
    updateUndoButton();
  }

  /* ---------- 照片批次壓縮與匯入 ---------- */

  function handlePhotoFilesSelected(fileList, autoInsertStepId) {
    if (!fileList || fileList.length === 0) return;
    if (isCompressing) {
      showToast('正在處理上一批照片，請稍候...');
      return;
    }

    var files = Array.prototype.slice.call(fileList).filter(function (f) {
      return f && (f.type.indexOf('image/') === 0 || /\.(jpe?g|png|webp|heic|bmp|gif)$/i.test(f.name || ''));
    });

    if (files.length === 0) {
      showToast('未選取到支援的圖片檔案');
      return;
    }

    isCompressing = true;
    els.compressProgress.hidden = false;
    var addedPhotos = [];
    var failedCount = 0;

    // 逐張順序處理，避免手機一次解碼數十張高解析照片記憶體爆掉
    var chain = Promise.resolve();
    files.forEach(function (file, idx) {
      chain = chain.then(function () {
        var pct = Math.round(((idx) / files.length) * 100);
        els.compressProgressText.textContent = '正在壓縮第 ' + (idx + 1) + ' / ' + files.length + ' 張：' + file.name;
        els.compressProgressPct.textContent = pct + '%';
        els.compressProgressBar.style.width = pct + '%';
        return compressImageFile(file).then(function (photoObj) {
          addedPhotos.push(photoObj);
        }).catch(function () {
          failedCount++;
        });
      });
    });

    chain.then(function () {
      els.compressProgressPct.textContent = '100%';
      els.compressProgressBar.style.width = '100%';
      setTimeout(function () {
        els.compressProgress.hidden = true;
      }, 450);

      if (addedPhotos.length > 0) {
        pushUndo();
        state.photos = sortPhotosChronologically(state.photos.concat(addedPhotos));

        if (autoInsertStepId) {
          var targetStep = findStepById(autoInsertStepId);
          if (targetStep) {
            // 按拍攝時間順序插入此批新照片至目標步驟
            sortPhotosChronologically(addedPhotos).forEach(function (p) {
              targetStep.attachments.push({ photoId: p.id, note: state.photoNotesCache[p.id] || '' });
            });
          }
          if (drawerState.open) {
            closePoolDrawer();
          }
        }

        renderAll();
        scheduleDraftSave();

        var msg = '📷 已匯入並壓縮 ' + addedPhotos.length + ' 張照片（依拍攝時間排序）';
        if (autoInsertStepId) msg += '，並已直接插入目前步驟';
        if (failedCount > 0) msg += '（' + failedCount + ' 張無法讀取已略過）';
        showToast(msg);
      } else {
        showToast('無法讀取所選圖片，請確認格式為 JPG / PNG / WebP');
      }
    }).finally(function () {
      isCompressing = false;
      els.photoInput.value = '';
      els.stepPhotoAddInput.value = '';
    });
  }

  /* ---------- 步驟卡片操作 ---------- */

  function findStepIndex(stepId) {
    for (var i = 0; i < state.steps.length; i++) {
      if (state.steps[i].id === stepId) return i;
    }
    return -1;
  }

  function findStepById(stepId) {
    var idx = findStepIndex(stepId);
    return idx >= 0 ? state.steps[idx] : null;
  }

  function addBlankStepAt(index) {
    pushUndo();
    var insertAt = typeof index === 'number' ? Math.max(0, Math.min(state.steps.length, index)) : state.steps.length;
    var newStep = {
      id: generateId('step'),
      title: '步驟 ' + (insertAt + 1),
      timestamp: '',
      timestampSec: null,
      body: '',
      attachments: []
    };
    state.steps.splice(insertAt, 0, newStep);
    renumberSteps(state.steps);
    renderStepsList();
    updateSummaryBadges();
    renderInlinePool();
    scheduleDraftSave();

    // 捲動至新步驟並聚焦標題
    var newCard = els.stepsList.querySelector('[data-step-id="' + newStep.id + '"]');
    if (newCard) {
      newCard.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function moveStep(stepId, delta) {
    var idx = findStepIndex(stepId);
    var target = idx + delta;
    if (idx < 0 || target < 0 || target >= state.steps.length) return;
    pushUndo();
    var item = state.steps.splice(idx, 1)[0];
    state.steps.splice(target, 0, item);
    renumberSteps(state.steps);
    renderStepsList();
    renderInlinePool();
    scheduleDraftSave();
  }

  function deleteStep(stepId) {
    var idx = findStepIndex(stepId);
    if (idx < 0) return;
    var step = state.steps[idx];
    var hasContent = Boolean((step.body || '').trim()) || (step.attachments && step.attachments.length > 0);
    if (hasContent) {
      var msg = '確定要刪除「步驟 ' + (idx + 1) + '」嗎？';
      if (step.attachments && step.attachments.length > 0) {
        msg += '\n（此段內的 ' + step.attachments.length + ' 張照片會安全退回「照片池」，不會被刪除）';
      }
      if (!window.confirm(msg)) return;
    }
    pushUndo();
    state.steps.splice(idx, 1);
    renumberSteps(state.steps);
    renderStepsList();
    updateSummaryBadges();
    renderInlinePool();
    scheduleDraftSave();
    showToast('已刪除步驟（段落內照片已退回照片池）', { showUndo: true });
  }

  function mergeWithPrevious(stepId) {
    var idx = findStepIndex(stepId);
    if (idx <= 0) return;
    pushUndo();
    var prev = state.steps[idx - 1];
    var curr = state.steps[idx];

    var prevSubtitle = cleanStepSubtitle(prev.title, prev.timestamp);
    var currSubtitle = cleanStepSubtitle(curr.title, curr.timestamp);
    if (!prevSubtitle && currSubtitle) {
      prev.title = currSubtitle;
    }

    var prevBody = (prev.body || '').trim();
    var currBody = (curr.body || '').trim();
    if (prevBody && currBody) {
      prev.body = prevBody + '\n' + currBody;
    } else {
      prev.body = prevBody || currBody;
    }

    (curr.attachments || []).forEach(function (att) {
      prev.attachments.push(att);
    });

    state.steps.splice(idx, 1);
    renumberSteps(state.steps);
    renderStepsList();
    updateSummaryBadges();
    renderInlinePool();
    scheduleDraftSave();
    showToast('已與上一段合併（文字與照片皆已保留）', { showUndo: true });
  }

  function splitStepAtOffset(stepId, offset) {
    var idx = findStepIndex(stepId);
    if (idx < 0) return;
    var step = state.steps[idx];
    var body = step.body || '';
    if (offset <= 0 || offset >= body.length) return;

    var partA = body.slice(0, offset).trim();
    var partB = body.slice(offset).trim();
    if (!partA || !partB) return;

    pushUndo();
    step.body = partA;
    var bracketB = extractLeadingBracketTitle(partB);
    var newStep = {
      id: generateId('step'),
      title: bracketB ? bracketB.title : ('步驟 ' + (idx + 2)),
      timestamp: '',
      timestampSec: null,
      body: bracketB ? bracketB.restBody : partB,
      attachments: []
    };
    state.steps.splice(idx + 1, 0, newStep);
    renumberSteps(state.steps);
    delete cursorMap[stepId];
    renderStepsList();
    updateSummaryBadges();
    renderInlinePool();
    scheduleDraftSave();
    showToast('✂ 已拆分為兩個段落', { showUndo: true });
  }

  function handleSplitStepClick(stepId) {
    var step = findStepById(stepId);
    if (!step) return;
    var body = step.body || '';
    if (body.trim().length < 2) {
      showToast('此段落文字過短，無法拆分');
      return;
    }

    // 優先使用使用者在文字框內點選的游標位置
    var cursor = cursorMap[stepId];
    if (typeof cursor === 'number' && cursor > 0 && cursor < body.length) {
      if (body.slice(0, cursor).trim() && body.slice(cursor).trim()) {
        splitStepAtOffset(stepId, cursor);
        return;
      }
    }

    // 若手機上未放置游標，彈出 1 鍵點擊拆分清單（依換行或標點切出候選斷點）
    openSplitModal(step);
  }

  function buildSplitBreakpoints(text) {
    var points = [];
    var seen = Object.create(null);
    var i;

    // 優先收集換行斷點
    for (i = 0; i < text.length; i++) {
      if (text.charAt(i) === '\n') {
        var nextPos = i + 1;
        while (nextPos < text.length && /\s/.test(text.charAt(nextPos))) nextPos++;
        if (nextPos > 0 && nextPos < text.length && !seen[nextPos]) {
          seen[nextPos] = true;
          points.push(nextPos);
        }
      }
    }

    // 若無換行，依中文句號／分號／問號／驚嘆號／逗號收集斷點
    if (points.length === 0) {
      var re = /[。！？；.!?;，,]\s*/g;
      var m;
      while ((m = re.exec(text)) !== null) {
        var pos = m.index + m[0].length;
        if (pos > 0 && pos < text.length && !seen[pos]) {
          seen[pos] = true;
          points.push(pos);
        }
      }
    }

    // 最後兜底：從中間位置切開
    if (points.length === 0) {
      var mid = Math.floor(text.length / 2);
      if (mid > 0 && mid < text.length) points.push(mid);
    }

    return points;
  }

  function openSplitModal(step) {
    splitTargetStepId = step.id;
    var text = step.body || '';
    var points = buildSplitBreakpoints(text);
    els.splitChunksList.innerHTML = '';

    points.forEach(function (pos) {
      var previewAfter = text.slice(pos).trim().replace(/\n+/g, ' ');
      var previewBefore = text.slice(0, pos).trim().replace(/\n+/g, ' ');
      if (!previewAfter || !previewBefore) return;

      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'split-chunk-btn';
      btn.innerHTML =
        '<span class="split-chunk-tag">從這裡切開</span>' +
        '<span>' + escapeHtml(previewAfter.slice(0, 68)) + (previewAfter.length > 68 ? '…' : '') + '</span>';
      btn.addEventListener('click', function () {
        var sid = splitTargetStepId;
        closeSplitModal();
        splitStepAtOffset(sid, pos);
      });
      els.splitChunksList.appendChild(btn);
    });

    if (els.splitChunksList.children.length === 0) {
      showToast('請先在段落文字中點選要拆開的游標位置，再按「✂ 拆分段落」');
      return;
    }

    els.splitModal.hidden = false;
  }

  function closeSplitModal() {
    splitTargetStepId = null;
    els.splitModal.hidden = true;
  }

  /* ---------- 段落內照片操作 ---------- */

  function moveAttachedPhoto(stepId, attIdx, delta) {
    var sIdx = findStepIndex(stepId);
    var targetStepIdx = sIdx + delta;
    if (sIdx < 0 || targetStepIdx < 0 || targetStepIdx >= state.steps.length) return;
    var step = state.steps[sIdx];
    if (!step.attachments || !step.attachments[attIdx]) return;

    pushUndo();
    var moved = step.attachments.splice(attIdx, 1)[0];
    if (delta < 0) {
      state.steps[targetStepIdx].attachments.push(moved);
    } else {
      state.steps[targetStepIdx].attachments.unshift(moved);
    }
    renderStepsList();
    updateSummaryBadges();
    renderInlinePool();
    scheduleDraftSave();
    showToast(delta < 0 ? '↑ 已移至上一段' : '↓ 已移至下一段', { showUndo: true });
  }

  function detachPhotoFromStep(stepId, attIdx) {
    var step = findStepById(stepId);
    if (!step || !step.attachments || !step.attachments[attIdx]) return;
    pushUndo();
    step.attachments.splice(attIdx, 1);
    renderStepsList();
    updateSummaryBadges();
    renderInlinePool();
    scheduleDraftSave();
    showToast('✕ 已移除並退回待配對照片池', { showUndo: true });
  }

  function purgePhotoPermanently(photoId) {
    var pNum = getPhotoNumber(photoId);
    var photo = getPhotoById(photoId);
    if (!photo) return;
    if (!window.confirm('確定要「徹底刪除」圖' + pNum + '（' + photo.name + '）嗎？\n此照片將從照片池與所有步驟中完全移除。')) {
      return;
    }
    pushUndo();
    state.photos = state.photos.filter(function (p) { return p.id !== photoId; });
    state.steps.forEach(function (step) {
      step.attachments = (step.attachments || []).filter(function (a) { return a.photoId !== photoId; });
    });
    delete state.photoNotesCache[photoId];
    delete drawerState.selectedIds[photoId];

    renderAll();
    scheduleDraftSave();
    showToast('🗑️ 已徹底刪除照片', { showUndo: true });
  }

  /* ---------- 照片池抽屜（Bottom Sheet） ---------- */

  function openPoolDrawer(mode, targetStepId) {
    drawerState.open = true;
    drawerState.mode = mode || 'browse';
    drawerState.targetStepId = targetStepId || null;
    drawerState.selectedIds = Object.create(null);

    var usage = getPhotoUsageMap();
    var hasUnused = state.photos.some(function (p) { return !(usage[p.id] && usage[p.id].length > 0); });
    drawerState.filter = (mode === 'insert' && hasUnused) ? 'unused' : 'all';

    if (mode === 'insert' && targetStepId) {
      var sIdx = findStepIndex(targetStepId);
      var step = state.steps[sIdx];
      els.poolDrawerTitle.textContent = '＋ 插入照片至「步驟 ' + (sIdx + 1) + '」';
      els.poolDrawerSubtitle.textContent = (step && step.title ? step.title + '・' : '') + '可一次多選照片，或從手機補選新照';
      els.drawerPoolFooter.hidden = false;
    } else {
      els.poolDrawerTitle.textContent = '🖼️ 待配對照片池（共 ' + state.photos.length + ' 張）';
      els.poolDrawerSubtitle.textContent = '綠勾表示已放入步驟；點圖片可放大或刪除不要的照片';
      els.drawerPoolFooter.hidden = true;
    }

    syncFilterPills(els.drawerPoolFilters, drawerState.filter);
    renderPoolDrawer();
    els.poolDrawer.hidden = false;
  }

  function closePoolDrawer() {
    drawerState.open = false;
    drawerState.targetStepId = null;
    drawerState.selectedIds = Object.create(null);
    els.poolDrawer.hidden = true;
  }

  function renderPoolDrawer() {
    var isInsert = drawerState.mode === 'insert';
    renderPoolGrid(els.drawerPoolGrid, drawerState.filter, {
      selectable: isInsert,
      selectedIds: drawerState.selectedIds,
      emptyEl: els.drawerPoolEmpty,
      onToggleSelect: function (photoId) {
        if (drawerState.selectedIds[photoId]) {
          delete drawerState.selectedIds[photoId];
        } else {
          drawerState.selectedIds[photoId] = true;
        }
        renderPoolDrawer();
      }
    });

    if (isInsert) {
      var selCount = Object.keys(drawerState.selectedIds).length;
      els.btnConfirmPoolInsert.disabled = selCount === 0;
      els.btnConfirmPoolInsert.textContent = '✓ 插入已選照片 (' + selCount + ')';
    }
  }

  function confirmInsertSelectedPhotos() {
    if (!drawerState.targetStepId) return;
    var step = findStepById(drawerState.targetStepId);
    if (!step) return;

    // 依照照片池原始時間順序插入
    var toInsert = state.photos.filter(function (p) {
      return Boolean(drawerState.selectedIds[p.id]);
    });
    if (toInsert.length === 0) return;

    pushUndo();
    toInsert.forEach(function (p) {
      step.attachments.push({
        photoId: p.id,
        note: state.photoNotesCache[p.id] || ''
      });
    });

    closePoolDrawer();
    renderStepsList();
    updateSummaryBadges();
    renderInlinePool();
    scheduleDraftSave();
    showToast('✓ 已插入 ' + toInsert.length + ' 張照片', { showUndo: true });
  }

  function syncFilterPills(container, activeFilter) {
    container.querySelectorAll('.filter-pill').forEach(function (btn) {
      btn.classList.toggle('active', btn.getAttribute('data-filter') === activeFilter);
    });
  }

  /* ---------- 編輯器內建 Lightbox ---------- */

  function openLightbox(photoId, noteText) {
    var photo = getPhotoById(photoId);
    if (!photo) return;
    var pNum = getPhotoNumber(photoId);
    els.lightboxImg.src = photo.dataUrl;
    els.lightboxMeta.textContent = '圖' + pNum + '・' + formatEpochTime(photo.takenAt) + '・' + photo.name;
    var trimmed = (noteText || '').trim();
    if (trimmed) {
      els.lightboxNote.textContent = '⚠️ 防呆提醒：' + trimmed;
      els.lightboxNote.hidden = false;
    } else {
      els.lightboxNote.hidden = true;
    }
    els.lightboxModal.hidden = false;
  }

  function closeLightbox() {
    els.lightboxModal.hidden = true;
    els.lightboxImg.src = '';
  }

  /* ---------- 檔案下載工具（100% 本機 Blob） ---------- */

  function downloadBlobFile(content, filename, mimeType) {
    var blob = new Blob([content], { type: mimeType });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 3000);
  }

  /* ---------- 逐字稿解析 / 自動配對 / 匯出匯入 ---------- */

  function handleParseTranscript(appendMode) {
    var raw = (els.transcriptInput.value || '').trim();
    state.rawTranscript = els.transcriptInput.value || '';
    if (!raw) {
      showToast('請先在逐字稿欄位貼上文字');
      els.transcriptInput.focus();
      return;
    }

    var parsed = parseTranscriptToSteps(raw);
    if (parsed.length === 0) {
      showToast('無法解析出有效步驟，請確認文字內容');
      return;
    }

    if (!appendMode && state.steps.length > 0) {
      if (!window.confirm('目前已存在 ' + state.steps.length + ' 張步驟卡片。\n重新解析會覆蓋現有步驟（照片池中的照片皆會保留）。確定要覆蓋嗎？')) {
        return;
      }
    }

    pushUndo();
    if (appendMode) {
      state.steps = state.steps.concat(parsed);
      renumberSteps(state.steps);
    } else {
      state.steps = renumberSteps(parsed);
    }

    renderStepsList();
    updateSummaryBadges();
    renderInlinePool();
    scheduleDraftSave();
    showToast('✂️ 已' + (appendMode ? '附加 ' : '解析建立 ') + parsed.length + ' 張步驟卡片', { showUndo: true });
  }

  function handleAutoMatch() {
    if (state.steps.length === 0) {
      // 若逐字稿框有字但還沒按解析，貼心自動幫他先解析！
      if ((els.transcriptInput.value || '').trim()) {
        state.steps = parseTranscriptToSteps(els.transcriptInput.value);
      } else {
        showToast('請先貼上逐字稿並建立步驟卡片');
        return;
      }
    }
    if (state.photos.length === 0) {
      showToast('請先選取現場照片再執行自動配對');
      return;
    }

    var alreadyHasAttachments = state.steps.some(function (s) {
      return s.attachments && s.attachments.length > 0;
    });
    if (alreadyHasAttachments) {
      if (!window.confirm('目前已有步驟插入照片，重新自動配對會依規則重新分配照片（已填寫的紅字防呆註記與照片池皆會保留）。確定執行？')) {
        return;
      }
    }

    // 先同步目前所有防呆註記到 cache，避免重配對後遺失文字
    state.steps.forEach(function (s) {
      (s.attachments || []).forEach(function (att) {
        if ((att.note || '').trim()) {
          state.photoNotesCache[att.photoId] = att.note;
        }
      });
    });

    pushUndo();
    var result = runThreeTierAutoMatch(state.steps, state.photos, state.recStartTime, state.photoNotesCache);
    state.steps = renumberSteps(result.steps);

    els.matchBanner.textContent = result.message;
    els.matchBanner.classList.toggle('is-warn', result.ruleUsed === 3 || result.unmatchedCount > 0);
    els.matchBanner.hidden = false;

    renderStepsList();
    updateSummaryBadges();
    renderInlinePool();
    scheduleDraftSave();
    els.matchBanner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  function handlePreviewStandaloneHtml() {
    if (state.steps.length === 0) {
      showToast('目前尚無步驟卡片，請先建立內容再預覽');
      return;
    }
    var html = buildStandaloneHtml(state);
    var blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var win = window.open(url, '_blank');
    if (!win) {
      URL.revokeObjectURL(url);
      showToast('瀏覽器阻擋了彈出視窗，請改按下方「匯出離線教學檔」');
      return;
    }
    setTimeout(function () {
      URL.revokeObjectURL(url);
    }, 60000);
  }

  function handleExportStandaloneHtml() {
    if (state.steps.length === 0) {
      showToast('目前尚無步驟卡片，請先建立內容再匯出');
      return;
    }
    var filenameBase = sanitizeFilename(state.exportFilename, state.docTitle || '現場維修SOP教學筆記');
    var html = buildStandaloneHtml(state);
    downloadBlobFile(html, filenameBase + '.html', 'text/html;charset=utf-8');
    showToast('💾 已匯出離線教學檔：' + filenameBase + '.html');
  }

  function handleExportJsonBackup() {
    var filenameBase = sanitizeFilename(state.exportFilename, state.docTitle || '現場維修SOP專案');
    var payload = JSON.stringify(state, null, 2);
    downloadBlobFile(payload, filenameBase + '_專案備份.json', 'application/json;charset=utf-8');
    showToast('📦 已匯出專案備份檔：' + filenameBase + '_專案備份.json');
  }

  function handleImportJsonBackup(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function (e) {
      try {
        var parsed = JSON.parse(String(e.target.result || ''));
        if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.steps) || !Array.isArray(parsed.photos)) {
          throw new Error('格式不符');
        }
        if ((state.steps.length > 0 || state.photos.length > 0) &&
            !window.confirm('匯入專案備份將會取代目前編輯中的草稿，確定要繼續嗎？')) {
          return;
        }
        pushUndo();
        state = {
          version: 1,
          docTitle: String(parsed.docTitle || ''),
          recStartTime: String(parsed.recStartTime || ''),
          exportFilename: String(parsed.exportFilename || ''),
          rawTranscript: String(parsed.rawTranscript || ''),
          photos: sortPhotosChronologically(parsed.photos),
          steps: parsed.steps.map(function (s, idx) {
            var ts = String(s.timestamp || '');
            var tsSec = typeof s.timestampSec === 'number' ? s.timestampSec : parseTimestampToSec(ts);
            return {
              id: s.id || generateId('step'),
              title: String(s.title || ('步驟 ' + (idx + 1))),
              timestamp: ts,
              timestampSec: tsSec,
              body: String(s.body || ''),
              attachments: Array.isArray(s.attachments) ? s.attachments.map(function (a) {
                return { photoId: String(a.photoId || ''), note: String(a.note || '') };
              }) : []
            };
          }),
          photoNotesCache: parsed.photoNotesCache && typeof parsed.photoNotesCache === 'object' ? parsed.photoNotesCache : {}
        };
        renumberSteps(state.steps);
        els.matchBanner.hidden = true;
        renderAll();
        scheduleDraftSave();
        showToast('📂 已成功匯入專案備份（' + state.steps.length + ' 段、' + state.photos.length + ' 張圖）');
      } catch (err) {
        showToast('匯入失敗：請確認選擇的是本工具匯出的 .json 專案檔');
      } finally {
        els.jsonImportInput.value = '';
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  function handleResetAll() {
    if (!window.confirm('確定要清空所有步驟、照片與本機草稿，重新建立新筆記嗎？\n（建議先按右上角「📦 備份」留存專案 JSON）')) {
      return;
    }
    undoStack = [];
    state = createEmptyState();
    els.matchBanner.hidden = true;
    DraftStore.clear().then(function () {
      renderAll();
      els.saveStatus.textContent = '已清空草稿';
      showToast('已清空所有內容，可以開始新筆記');
    });
  }

  /* ---------- 事件綁定 ---------- */

  function bindEvents() {
    // 頂部收合素材區
    els.btnToggleInput.addEventListener('click', function () {
      var collapsed = !els.inputSectionBody.hidden;
      els.inputSectionBody.hidden = collapsed;
      els.btnToggleInput.textContent = collapsed ? '▼ 展開' : '▲ 收合';
      els.btnToggleInput.setAttribute('aria-expanded', String(!collapsed));
    });

    // 基本欄位
    els.docTitle.addEventListener('input', function () {
      state.docTitle = els.docTitle.value;
      scheduleDraftSave();
    });
    els.recStartTime.addEventListener('input', function () {
      state.recStartTime = els.recStartTime.value.trim();
      scheduleDraftSave();
    });
    els.exportFilename.addEventListener('input', function () {
      state.exportFilename = els.exportFilename.value;
      scheduleDraftSave();
    });
    els.btnUseFirstPhotoTime.addEventListener('click', function () {
      if (state.photos.length === 0) return;
      var t = formatEpochTime(state.photos[0].takenAt);
      state.recStartTime = t;
      els.recStartTime.value = t;
      scheduleDraftSave();
      showToast('已帶入圖1拍攝時間：' + t);
    });

    // 逐字稿貼上與解析
    els.transcriptInput.addEventListener('input', function () {
      state.rawTranscript = els.transcriptInput.value;
      scheduleDraftSave();
    });
    els.transcriptInput.addEventListener('paste', function () {
      // 貼上後若目前尚未有任何步驟卡片，自動切分為步驟卡片提升流暢度
      setTimeout(function () {
        state.rawTranscript = els.transcriptInput.value;
        if (state.steps.length === 0 && state.rawTranscript.trim()) {
          handleParseTranscript(false);
        } else {
          scheduleDraftSave();
        }
      }, 40);
    });
    els.btnParseTranscript.addEventListener('click', function () { handleParseTranscript(false); });
    els.btnAppendTranscript.addEventListener('click', function () { handleParseTranscript(true); });

    // 照片上傳
    els.photoInput.addEventListener('change', function (e) {
      handlePhotoFilesSelected(e.target.files, null);
    });
    els.stepPhotoAddInput.addEventListener('change', function (e) {
      var targetId = drawerState.mode === 'insert' ? drawerState.targetStepId : null;
      handlePhotoFilesSelected(e.target.files, targetId);
    });

    // 行內照片池控制
    els.btnToggleInlinePool.addEventListener('click', function () {
      var willShow = els.inlinePoolWrap.hidden;
      els.inlinePoolWrap.hidden = !willShow;
      els.btnToggleInlinePool.textContent = willShow ? '收合照片池 ▲' : '展開照片池 ▼';
      if (willShow) renderInlinePool();
    });
    els.btnOpenPoolFromInput.addEventListener('click', function () { openPoolDrawer('browse', null); });
    els.btnOpenPoolTop.addEventListener('click', function () { openPoolDrawer('browse', null); });

    els.inlinePoolFilters.addEventListener('click', function (e) {
      var pill = e.target.closest('.filter-pill');
      if (!pill) return;
      inlinePoolFilter = pill.getAttribute('data-filter') || 'all';
      syncFilterPills(els.inlinePoolFilters, inlinePoolFilter);
      renderInlinePool();
    });

    els.inlinePoolGrid.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-pool-action]');
      if (!btn) {
        var tile = e.target.closest('.pool-tile');
        if (tile) openLightbox(tile.getAttribute('data-photo-id'), '');
        return;
      }
      var pid = btn.getAttribute('data-photo-id');
      var act = btn.getAttribute('data-pool-action');
      if (act === 'preview') openLightbox(pid, '');
      else if (act === 'delete') purgePhotoPermanently(pid);
    });

    // 步驟列表事件委派（避免鍵盤輸入重建 DOM）
    els.stepsList.addEventListener('input', function (e) {
      var target = e.target;
      var field = target.getAttribute('data-field');
      if (!field) return;
      var stepId = target.getAttribute('data-step-id');
      var step = findStepById(stepId);
      if (!step) return;

      if (field === 'step-title') {
        step.title = target.value;
      } else if (field === 'step-body') {
        step.body = target.value;
        cursorMap[stepId] = target.selectionStart;
        autoResizeTextarea(target);
      } else if (field === 'step-ts') {
        step.timestamp = target.value.trim();
        step.timestampSec = parseTimestampToSec(step.timestamp);
      } else if (field === 'att-note') {
        var attIdx = parseInt(target.getAttribute('data-att-idx'), 10);
        if (step.attachments && step.attachments[attIdx]) {
          step.attachments[attIdx].note = target.value;
          state.photoNotesCache[step.attachments[attIdx].photoId] = target.value;
        }
      }
      scheduleDraftSave();
    });

    // 追蹤手機游標位置供拆分段落使用
    ['keyup', 'mouseup', 'touchend', 'select', 'blur'].forEach(function (evtName) {
      els.stepsList.addEventListener(evtName, function (e) {
        if (e.target && e.target.getAttribute('data-field') === 'step-body') {
          var sid = e.target.getAttribute('data-step-id');
          if (sid && typeof e.target.selectionStart === 'number') {
            cursorMap[sid] = e.target.selectionStart;
          }
        }
      }, true);
    });

    els.stepsList.addEventListener('click', function (e) {
      var el = e.target.closest('[data-action]');
      if (!el) return;
      var action = el.getAttribute('data-action');
      var stepId = el.getAttribute('data-step-id');
      var attIdx = parseInt(el.getAttribute('data-att-idx'), 10);

      if (action === 'move-step-up') moveStep(stepId, -1);
      else if (action === 'move-step-down') moveStep(stepId, 1);
      else if (action === 'open-insert-photo') openPoolDrawer('insert', stepId);
      else if (action === 'split-step') handleSplitStepClick(stepId);
      else if (action === 'merge-prev') mergeWithPrevious(stepId);
      else if (action === 'add-step-below') addBlankStepAt(findStepIndex(stepId) + 1);
      else if (action === 'delete-step') deleteStep(stepId);
      else if (action === 'move-photo-up') moveAttachedPhoto(stepId, attIdx, -1);
      else if (action === 'move-photo-down') moveAttachedPhoto(stepId, attIdx, 1);
      else if (action === 'detach-photo') detachPhotoFromStep(stepId, attIdx);
      else if (action === 'purge-photo') purgePhotoPermanently(el.getAttribute('data-photo-id'));
      else if (action === 'preview-photo') {
        var step = findStepById(stepId);
        var att = step && step.attachments && step.attachments[attIdx];
        if (att) openLightbox(att.photoId, att.note);
      }
    });

    // 新增空白步驟與復原
    els.btnAddStepTop.addEventListener('click', function () { addBlankStepAt(state.steps.length); });
    els.btnAddStepEmpty.addEventListener('click', function () { addBlankStepAt(0); });
    els.btnAddStepBottom.addEventListener('click', function () { addBlankStepAt(state.steps.length); });
    els.btnUndo.addEventListener('click', performUndo);

    // 照片池抽屜事件
    els.btnClosePoolDrawer.addEventListener('click', closePoolDrawer);
    els.btnCancelPoolDrawer.addEventListener('click', closePoolDrawer);
    els.poolDrawer.addEventListener('click', function (e) {
      if (e.target === els.poolDrawer) closePoolDrawer();
    });
    els.drawerPoolFilters.addEventListener('click', function (e) {
      var pill = e.target.closest('.filter-pill');
      if (!pill) return;
      drawerState.filter = pill.getAttribute('data-filter') || 'all';
      syncFilterPills(els.drawerPoolFilters, drawerState.filter);
      renderPoolDrawer();
    });
    els.btnDrawerAddPhoto.addEventListener('click', function () {
      els.stepPhotoAddInput.click();
    });
    els.btnConfirmPoolInsert.addEventListener('click', confirmInsertSelectedPhotos);

    els.drawerPoolGrid.addEventListener('click', function (e) {
      if (drawerState.mode !== 'browse') return;
      var btn = e.target.closest('[data-pool-action]');
      if (!btn) {
        var tile = e.target.closest('.pool-tile');
        if (tile) openLightbox(tile.getAttribute('data-photo-id'), '');
        return;
      }
      var pid = btn.getAttribute('data-photo-id');
      var act = btn.getAttribute('data-pool-action');
      if (act === 'preview') openLightbox(pid, '');
      else if (act === 'delete') purgePhotoPermanently(pid);
    });

    // 拆分視窗
    els.btnCloseSplitModal.addEventListener('click', closeSplitModal);
    els.btnCancelSplitModal.addEventListener('click', closeSplitModal);
    els.splitModal.addEventListener('click', function (e) {
      if (e.target === els.splitModal) closeSplitModal();
    });

    // Lightbox
    els.btnCloseLightbox.addEventListener('click', closeLightbox);
    els.lightboxModal.addEventListener('click', function (e) {
      if (e.target === els.lightboxModal || e.target.classList.contains('lightbox-stage')) {
        closeLightbox();
      }
    });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (!els.lightboxModal.hidden) closeLightbox();
        else if (!els.splitModal.hidden) closeSplitModal();
        else if (!els.poolDrawer.hidden) closePoolDrawer();
      }
    });

    // 主按鈕：自動配對、快速預覽 & 匯出離線 HTML
    els.btnAutoMatch.addEventListener('click', handleAutoMatch);
    if (els.btnPreviewHtml) {
      els.btnPreviewHtml.addEventListener('click', handlePreviewStandaloneHtml);
    }
    els.btnExportHtml.addEventListener('click', handleExportStandaloneHtml);

    // 專案備份 JSON 匯出／匯入 & 清空
    els.btnExportJson.addEventListener('click', handleExportJsonBackup);
    els.btnImportJson.addEventListener('click', function () { els.jsonImportInput.click(); });
    els.jsonImportInput.addEventListener('change', function (e) {
      if (e.target.files && e.target.files[0]) {
        handleImportJsonBackup(e.target.files[0]);
      }
    });
    els.btnResetAll.addEventListener('click', handleResetAll);
  }

  /* ---------- 初始化載入草稿 ---------- */

  function init() {
    cacheElements();
    bindEvents();
    DraftStore.load().then(function (saved) {
      if (saved && typeof saved === 'object' && Array.isArray(saved.steps) && Array.isArray(saved.photos)) {
        state = Object.assign(createEmptyState(), saved);
        state.photos = sortPhotosChronologically(state.photos);
        renumberSteps(state.steps);
        renderAll();
        if (state.steps.length > 0 || state.photos.length > 0 || state.docTitle) {
          els.saveStatus.textContent = '已載入本機草稿';
        }
      } else {
        renderAll();
      }
    }).catch(function () {
      renderAll();
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(typeof window !== 'undefined' ? window : globalThis);
