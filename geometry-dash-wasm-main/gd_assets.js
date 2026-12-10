/* Lossless, cacheable assets on static hosts.
 * Split WASM gzip files are concatenated before decompression.
 * Chunks are cached, stall-watched, and retried with integrity checks. */
(function () {
  'use strict';
  var manifestPromise;
  var pending = Object.create(null);
  var maxJobs = 2;
  try {
    var q = new URLSearchParams(location.search).get('jobs');
    if (q) { var n = parseInt(q, 10); if (n >= 1 && n <= 8) maxJobs = n; }
  } catch (e) { }
  var activeJobs = 0, jobWaiters = [];
  function acquire() {
    if (activeJobs < maxJobs) { activeJobs++; return Promise.resolve(); }
    return new Promise(function (resolve) { jobWaiters.push(resolve); });
  }
  function release() {
    activeJobs--;
    var next = jobWaiters.shift();
    if (next) { activeJobs++; next(); }
  }

  var assetCachePromise;
  function assetCache() {
    if (!assetCachePromise) {
      assetCachePromise = ('caches' in window ? caches.open('gdwasm-assets') : Promise.reject(0))
        .catch(function () { return null; });
    }
    return assetCachePromise;
  }

  var stallMs = 30000;
  function readChunk(reader, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () {
        reject(new Error('Asset transfer stalled for ' + Math.round(timeoutMs / 1000) + 's'));
      }, timeoutMs);
      reader.read().then(function (r) { clearTimeout(timer); resolve(r); },
        function (e) { clearTimeout(timer); reject(e); });
    });
  }

  async function readAllBytes(body, timeoutMs, expectedSize) {
    var reader = body.getReader();
    var out = expectedSize ? new Uint8Array(expectedSize) : null;
    var parts = out ? null : [], total = 0;
    for (; ;) {
      var next;
      try { next = await readChunk(reader, timeoutMs); }
      catch (e) { try { await reader.cancel(e); } catch (_) { } throw e; }
      if (next.done) break;
      if (out) {
        if (total + next.value.length > out.length) {
          try { await reader.cancel(); } catch (_) { }
          throw new Error('Asset is larger than expected');
        }
        out.set(next.value, total);
      } else parts.push(next.value);
      total += next.value.length;
    }
    if (out) {
      if (total !== out.length) throw new Error('Asset download was interrupted');
      return out;
    }
    var joined = new Uint8Array(total);
    for (var i = 0, off = 0; i < parts.length; i++) {
      joined.set(parts[i], off);
      off += parts[i].length;
    }
    return joined;
  }

  function watchdogStream(body, timeoutMs, onProgress) {
    var reader = body.getReader();
    return new ReadableStream({
      async pull(ctrl) {
        var next;
        try { next = await readChunk(reader, timeoutMs); }
        catch (e) {
          try { await reader.cancel(e); } catch (_) { }
          ctrl.error(e);
          return;
        }
        if (next.done) { ctrl.close(); return; }
        if (onProgress) onProgress(next.value.length);
        ctrl.enqueue(next.value);
      },
      cancel: function (reason) {
        try { return reader.cancel(reason); } catch (_) { }
      }
    });
  }

  function version() {
    return typeof GD_BUILD_ID === 'string' ? GD_BUILD_ID : 'dev';
  }

  function manifest() {
    if (!manifestPromise) {
      manifestPromise = fetch('gd_assets.json?v=' + version(), { cache: 'no-cache' })
        .then(function (r) {
          if (!r.ok) throw new Error('Asset manifest HTTP ' + r.status);
          return r.json();
        });
    }
    return manifestPromise;
  }

  function report(kind, loaded, total) {
    if (typeof setAssetBar === 'function') setAssetBar(kind, loaded, total);
    if (window.Module) {
      Module.dataFileDownloads = Module.dataFileDownloads || {};
      Module.dataFileDownloads['gd_web.' + (kind === 'data' ? 'data' : 'wasm')] =
        { loaded: loaded, total: total };
    }
  }

  async function openCompressedStream(entry, signal, attempt) {
    var cache = await assetCache();
    var r = null;

    if (cache && !attempt) {
      try { r = await cache.match(entry.url); } catch (e) { }
    }

    var cachePut = null;
    if (!r) {
      r = await fetch(entry.url, {
        cache: attempt ? 'reload' : 'force-cache',
        signal: signal
      });

      if (!r.ok) throw new Error(entry.url + ': HTTP ' + r.status);
      if (!r.body) throw new Error('This browser cannot stream game assets.');

      if (cache) {
        // Defer awaiting until the stream finishes so cloned tees never pile up in RAM.
        cachePut = cache.put(entry.url, r.clone()).catch(function () { });
      }
    }

    return { body: r.body, cachePut: cachePut };
  }

  async function openGzipStream(entry, signal, attempt) {
    var opened = await openCompressedStream(entry, signal, attempt);
    var guarded = watchdogStream(opened.body, stallMs);
    var body = guarded.pipeThrough(new DecompressionStream('gzip'));
    return { body: body, cachePut: opened.cachePut };
  }

  function concatPartsStream(parts, signal, attempt) {
    var partIdx = 0;
    var reader = null;
    var cachePut = null;
    return new ReadableStream({
      async pull(ctrl) {
        for (;;) {
          if (!reader) {
            if (partIdx >= parts.length) {
              ctrl.close();
              return;
            }
            var opened = await openCompressedStream(parts[partIdx], signal, attempt);
            cachePut = opened.cachePut;
            reader = opened.body.getReader();
          }
          var next;
          try {
            next = await readChunk(reader, stallMs);
          } catch (e) {
            try { await reader.cancel(e); } catch (_) { }
            reader = null;
            cachePut = null;
            ctrl.error(e);
            return;
          }
          if (!next.done) {
            ctrl.enqueue(next.value);
            return;
          }
          try { reader.releaseLock(); } catch (_) { }
          reader = null;
          if (cachePut) {
            await cachePut;
            cachePut = null;
          }
          partIdx++;
        }
      },
      cancel: function (reason) {
        if (reader) {
          var r = reader;
          reader = null;
          cachePut = null;
          try { return r.cancel(reason); } catch (_) { }
        }
      }
    });
  }

  async function wasmResponse(m, signal, attempt) {
    if (typeof DecompressionStream === 'undefined') {
      var fallback = await fetch('gd_web.wasm?v=' + version(), {
        cache: attempt ? 'reload' : 'force-cache',
        signal: signal
      });
      if (!fallback.ok) throw new Error('Game WASM HTTP ' + fallback.status);
      return fallback;
    }

    // Stream split gzip pieces directly into DecompressionStream with no giant staging buffer.
    var parts = (m.wasm.parts && m.wasm.parts.length) ? m.wasm.parts : [m.wasm];
    var body = concatPartsStream(parts, signal, attempt).pipeThrough(new DecompressionStream('gzip'));
    return new Response(body, { headers: { 'Content-Type': 'application/wasm' } });
  }

  async function retry(operation, signal, retryable) {
    for (var attempt = 0; ; attempt++) {
      try { return await operation(attempt); }
      catch (e) {
        if (signal && signal.aborted) throw e;
        if (attempt >= 4) throw e;
        if (retryable && !retryable(e)) throw e;
        await new Promise(function (resolve) {
          setTimeout(resolve, 400 * (attempt + 1));
        });
      }
    }
  }

  function isNetworkError(e) {
    var msg = String(e && e.message || e);
    return /Network error|Failed to read|ERR_|fetch|aborted|stream|stalled|interrupted|HTTP 5\d\d/i.test(msg);
  }

  function isRangeAllocationError(e) {
    return (e instanceof RangeError) || /Array buffer allocation failed/i.test(String(e && e.message || e));
  }

  async function retryChunk(operation, signal) {
    var rangeRetried = false;
    for (var attempt = 0; ; attempt++) {
      try { return await operation(attempt); }
      catch (e) {
        if (signal && signal.aborted) throw e;
        if (isRangeAllocationError(e)) {
          if (rangeRetried) throw e;
          rangeRetried = true;
          await new Promise(function (resolve) { setTimeout(resolve, 600); });
          continue;
        }
        if (attempt >= 4) throw e;
        await new Promise(function (resolve) { setTimeout(resolve, 400 * (attempt + 1)); });
      }
    }
  }

  var wasmDonePromise = null;
  var wasmFailed = null;

  async function waitForWasmSettled() {
    if (wasmDonePromise) {
      await wasmDonePromise;
      if (wasmFailed) throw wasmFailed;
      // Allow transient WASM compiler allocations to be reclaimed before chunked data loads.
      await new Promise(function (resolve) { setTimeout(resolve, 50); });
    }
  }

  async function fetchAndVerifyDataChunk(chunk, signal) {
    return await retryChunk(async function (attempt) {
      await acquire();
      try {
        var opened = await openGzipStream(chunk, signal, attempt);
        var bytes = await readAllBytes(opened.body, stallMs, chunk.size);
        if (opened.cachePut) await opened.cachePut;
        if (window.crypto && crypto.subtle) {
          var digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
          var hex = Array.from(digest, function (v) {
            return v.toString(16).padStart(2, '0');
          }).join('');
          if (hex !== chunk.sha256) throw new Error('Corrupt asset: ' + chunk.url);
        }
        return bytes;
      } finally { release(); }
    }, signal);
  }

  async function data(url, expectedSize) {
    await waitForWasmSettled();
    if (typeof DecompressionStream === 'undefined') return rawData(url, expectedSize);
    var m = await manifest();
    if (m.data.size !== expectedSize) {
      throw new Error('Game files belong to different builds. Reload to update.');
    }
    var out = new Uint8Array(expectedSize);
    var controller = new AbortController();
    var index = 0, loaded = 0;

    async function worker() {
      while (index < m.data.chunks.length) {
        var chunk = m.data.chunks[index++];
        var bytes = await fetchAndVerifyDataChunk(chunk, controller.signal);
        out.set(bytes, chunk.offset);
        loaded += bytes.length;
        report('data', loaded, expectedSize);
      }
    }

    try { await Promise.all([worker(), worker()]); }
    catch (e) { controller.abort(); throw e; }
    return out.buffer;
  }

  async function dataChunks(url, expectedSize, onChunk) {
    await waitForWasmSettled();
    if (typeof DecompressionStream === 'undefined') return rawDataChunks(url, expectedSize, onChunk);
    var m = await manifest();
    if (m.data.size !== expectedSize) {
      throw new Error('Game files belong to different builds. Reload to update.');
    }
    var chunks = m.data.chunks;
    var windowSize = Math.min(maxJobs, 2);
    var controller = new AbortController();
    var nextFetch = 0, nextCommit = 0, loaded = 0;
    var committing = false;
    var ready = Object.create(null);
    var waiters = [];

    function wakeWaiters() {
      while (waiters.length) waiters.shift()();
    }

    async function drainReady() {
      if (committing) return;
      committing = true;
      try {
        while (Object.prototype.hasOwnProperty.call(ready, nextCommit)) {
          var idx = nextCommit;
          var bytes = ready[idx];
          var chunk = chunks[idx];
          delete ready[idx];
          await onChunk(bytes, chunk.offset);
          loaded += bytes.length;
          report('data', loaded, expectedSize);
          nextCommit++;
          wakeWaiters();
          if ((nextCommit & 3) === 0) {
            await new Promise(function (resolve) { setTimeout(resolve, 0); });
          }
        }
      } finally {
        committing = false;
      }
    }

    async function worker() {
      while (!controller.signal.aborted) {
        while (nextFetch < chunks.length && nextFetch - nextCommit >= windowSize && !controller.signal.aborted) {
          await new Promise(function (resolve) { waiters.push(resolve); });
        }
        if (controller.signal.aborted || nextFetch >= chunks.length) break;
        var idx = nextFetch++;
        var bytes = await fetchAndVerifyDataChunk(chunks[idx], controller.signal);
        if (controller.signal.aborted) break;
        ready[idx] = bytes;
        await drainReady();
      }
      wakeWaiters();
    }

    var workers = [];
    for (var i = 0; i < windowSize; i++) workers.push(worker());
    try { await Promise.all(workers); }
    catch (e) {
      controller.abort();
      wakeWaiters();
      throw e;
    }
  }

  async function rawDataChunks(url, expectedSize, onChunk) {
    await acquire();
    try {
      var r = await fetch(url, { cache: 'force-cache' });
      if (!r.ok) throw new Error('Game data HTTP ' + r.status);
      var reader = r.body.getReader();
      var CHUNK = 4 * 1024 * 1024;
      var buf = new Uint8Array(CHUNK);
      var filled = 0, totalOffset = 0;
      for (;;) {
        var next = await reader.read();
        if (next.done) break;
        var src = next.value, srcOff = 0;
        while (srcOff < src.length) {
          var take = Math.min(CHUNK - filled, src.length - srcOff);
          buf.set(src.subarray(srcOff, srcOff + take), filled);
          filled += take;
          srcOff += take;
          if (filled === CHUNK) {
            await onChunk(buf, totalOffset);
            totalOffset += filled;
            report('data', totalOffset, expectedSize);
            buf = new Uint8Array(CHUNK);
            filled = 0;
          }
        }
      }
      if (filled > 0) {
        var tail = buf.slice(0, filled);
        await onChunk(tail, totalOffset);
        totalOffset += filled;
        report('data', totalOffset, expectedSize);
      }
      if (totalOffset !== expectedSize) throw new Error('Game data download was interrupted.');
    } finally { release(); }
  }

  async function rawData(url, expectedSize) {
    await acquire();
    try {
      var r = await fetch(url, { cache: 'force-cache' });
      if (!r.ok) throw new Error('Game data HTTP ' + r.status);
      var out = new Uint8Array(expectedSize), offset = 0;
      var reader = r.body.getReader();
      for (; ;) {
        var next = await reader.read();
        if (next.done) break;
        if (offset + next.value.length > out.length) {
          throw new Error('Game data has the wrong size.');
        }
        out.set(next.value, offset);
        offset += next.value.length;
        report('data', offset, expectedSize);
      }
      if (offset !== expectedSize) throw new Error('Game data download was interrupted.');
      return out.buffer;
    } finally { release(); }
  }

  // Exact uncompressed offsets for GD 2.209 (build 26002420) so Unlock All can patch
  // the streaming DecompressionStream output in-place without buffering 123.5 MB in RAM.
  var STREAM_UNLOCK_PATCH = {
    sha256: '523d9362955eba27a8ce64ec9b4fda496c8ecc30e6ac9ca1f01cc76c89a5a15a',
    stubPrefix: new Uint8Array([
      0x01,0x01,0x7e,0x20,0x00,0x29,0x03,0x20,0x21,0x01,0x41,0xb0,0xfd,0x91,0xa5,0x01,
      0x28,0x02,0x00,0x04,0x40,0x41,0xb0,0xfd,0x91,0xa5,0x01,0x41,0x00,0x36,0x02,0x00,
      0x0b,0x20,0x00,0x41,0xc0,0xf7,0x8b,0xa5,0x01,0x28,0x02,0x00,0x20,0x01,0xa7,0x6a,
      0x29,0x00,0x00,0x37,0x03,0xc0,0x01,0x20,0x00,0x20,0x01,0x42,0x08,0x7c,0x37,0x03,
      0x20,0x20,0x00,0x42,0x01,0x37,0x03,0x00
    ]),
    targets: [
      { off: 31835350, len: 3388, head: [0x02, 0x10, 0x7e, 0x09, 0x7f, 0x20, 0x00, 0x29] },
      { off: 79718941, len: 3978, head: [0x02, 0x13, 0x7e, 0x0a, 0x7f, 0x20, 0x00, 0x29] },
      { off: 96331413, len: 11273, head: [0x02, 0x19, 0x7e, 0x09, 0x7f, 0x20, 0x00, 0x29] }
    ]
  };

  function applyStreamUnlockPatch(body, timeoutMs, onProgress, patchSpec) {
    var reader = body.getReader();
    var targets = patchSpec.targets;
    var stubPrefix = patchSpec.stubPrefix;
    var stubLen = stubPrefix.length;
    var streamPos = 0;
    var tIdx = 0;
    return new ReadableStream({
      async pull(ctrl) {
        var next;
        try { next = await readChunk(reader, timeoutMs); }
        catch (e) {
          try { await reader.cancel(e); } catch (_) { }
          ctrl.error(e);
          return;
        }
        if (next.done) { ctrl.close(); return; }
        var chunk = next.value;
        var chunkStart = streamPos;
        var chunkEnd = chunkStart + chunk.length;
        while (tIdx < targets.length && targets[tIdx].off + targets[tIdx].len <= chunkStart) {
          tIdx++;
        }
        var out = null;
        for (var i = tIdx; i < targets.length; i++) {
          var p = targets[i];
          if (p.off >= chunkEnd) break;
          if (!out) out = chunk.slice();
          var startInChunk = Math.max(0, p.off - chunkStart);
          var endInChunk = Math.min(chunk.length, p.off + p.len - chunkStart);
          for (var k = startInChunk; k < endInChunk; k++) {
            var rel = (chunkStart + k) - p.off;
            if (rel < p.head.length && chunk[k] !== p.head[rel]) {
              var mismatch = new Error('Unexpected WASM target prologue at offset ' + (p.off + rel));
              try { await reader.cancel(mismatch); } catch (_) { }
              ctrl.error(mismatch);
              return;
            }
            if (rel < stubLen) out[k] = stubPrefix[rel];
            else if (rel === stubLen) out[k] = 0x0f;
            else if (rel === p.len - 1) out[k] = 0x0b;
            else out[k] = 0x01;
          }
        }
        streamPos = chunkEnd;
        if (onProgress) onProgress(chunk.length);
        ctrl.enqueue(out || chunk);
      },
      cancel: function (reason) {
        try { return reader.cancel(reason); } catch (_) { }
      }
    });
  }

  function isUnlockAllActive() {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem('gdUnlockAllActive') === '1';
    } catch (e) {
      return false;
    }
  }

  // Patches GameManager::isIconUnlocked, GameManager::isColorUnlocked, and
  // GameStatsManager::isItemUnlocked in-place in the lifted GD 2.209 WASM binary
  // so every icon, vehicle, trail, ship fire, death effect, and color stays unlocked
  // regardless of boot-time stat/achievement revalidation.
  function patchWasmUnlockAll(bytes) {
    function uleb(b, pos) {
      var v = 0, s = 0, byte;
      for (;;) {
        byte = b[pos++];
        v |= (byte & 0x7f) << s;
        if (!(byte & 0x80)) return [v, pos];
        s += 7;
      }
    }
    function sleb(b, pos) {
      var v = 0, s = 0, byte;
      for (;;) {
        byte = b[pos++];
        v |= (byte & 0x7f) << s;
        s += 7;
        if (!(byte & 0x80)) {
          if (byte & 0x40) v -= (1 << s);
          return [v, pos];
        }
      }
    }

    var p = 8;
    var secs = {};
    while (p < bytes.length) {
      var sid = bytes[p++];
      var r = uleb(bytes, p);
      secs[sid] = [r[1], r[0]];
      p = r[1] + r[0];
    }
    if (!secs[2] || !secs[9] || !secs[10] || !secs[11]) return 0;

    var numImportFuncs = 0;
    var r2 = uleb(bytes, secs[2][0]);
    var icnt = r2[0], q = r2[1];
    for (var i = 0; i < icnt; i++) {
      var n1 = uleb(bytes, q); q = n1[1] + n1[0];
      var n2 = uleb(bytes, q); q = n2[1] + n2[0];
      var kind = bytes[q++];
      if (kind === 0) {
        q = uleb(bytes, q)[1];
        numImportFuncs++;
      } else if (kind === 1) {
        q++;
        var fl1 = uleb(bytes, q);
        q = uleb(bytes, fl1[1])[1];
        if (fl1[0] & 1) q = uleb(bytes, q)[1];
      } else if (kind === 2) {
        var fl2 = uleb(bytes, q);
        q = uleb(bytes, fl2[1])[1];
        if (fl2[0] & 1) q = uleb(bytes, q)[1];
      } else if (kind === 3) {
        q += 2;
      }
    }

    var elem = [0];
    q = secs[9][0];
    q = uleb(bytes, q)[1];
    q++;
    if (bytes[q] === 0x41) q = sleb(bytes, q + 1)[1];
    q++;
    var ec = uleb(bytes, q);
    var ecnt = ec[0]; q = ec[1];
    for (var j = 0; j < ecnt; j++) {
      var fx = uleb(bytes, q);
      elem.push(fx[0]);
      q = fx[1];
    }

    q = secs[11][0];
    q = uleb(bytes, q)[1];
    q++;
    if (bytes[q] === 0x41) q = sleb(bytes, q + 1)[1];
    q++;
    var segInfo = uleb(bytes, q);
    var seg0Len = segInfo[0], seg0Start = segInfo[1];
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

    var t1Start = -1;
    for (var off = seg0Start; off + 32 <= seg0Start + seg0Len; off += 8) {
      if (dv.getUint32(off, true) === 0x401000 && dv.getUint32(off + 4, true) === 0 &&
          dv.getUint32(off + 8, true) === 1 && dv.getUint32(off + 12, true) === 0 &&
          dv.getUint32(off + 16, true) === 0x401020 && dv.getUint32(off + 24, true) === 2) {
        t1Start = off;
        break;
      }
    }
    if (t1Start < 0) return 0;

    var STUB_VA = 0x43fcd0;
    var TARGET_VAS = [0x6773d0, 0x6777a0, 0x6e9470];
    var resolved = {};
    for (var mOff = t1Start; mOff + 16 <= seg0Start + seg0Len; mOff += 16) {
      var hi = dv.getUint32(mOff + 4, true);
      var va = dv.getUint32(mOff, true);
      if (hi !== 0 || va < 0x401000) break;
      if (va === STUB_VA || va === TARGET_VAS[0] || va === TARGET_VAS[1] || va === TARGET_VAS[2]) {
        resolved[va] = elem[dv.getUint32(mOff + 8, true)];
      }
      if (va > 0x6e9470) break;
    }

    var bHdr = uleb(bytes, secs[10][0]);
    var nbodies = bHdr[0];
    q = bHdr[1];
    var bodyOffsets = new Array(nbodies);
    for (var k = 0; k < nbodies; k++) {
      var br = uleb(bytes, q);
      bodyOffsets[k] = [br[1], br[0]];
      q = br[1] + br[0];
    }

    var stubFn = resolved[STUB_VA];
    if (!stubFn) return 0;
    var stubPair = bodyOffsets[stubFn - numImportFuncs];
    if (!stubPair || stubPair[1] > 128) return 0;
    var stubBody = bytes.slice(stubPair[0], stubPair[0] + stubPair[1]);
    if (stubBody[stubBody.length - 1] !== 0x0b) return 0;

    var patched = 0;
    for (var t = 0; t < TARGET_VAS.length; t++) {
      var fn = resolved[TARGET_VAS[t]];
      if (!fn) continue;
      var pair = bodyOffsets[fn - numImportFuncs];
      if (!pair || pair[1] < stubBody.length + 1) continue;
      var boff = pair[0], bsz = pair[1];
      bytes.set(stubBody.subarray(0, stubBody.length - 1), boff);
      bytes[boff + stubBody.length - 1] = 0x0f;
      bytes.fill(0x01, boff + stubBody.length, boff + bsz - 1);
      bytes[boff + bsz - 1] = 0x0b;
      patched++;
    }
    return patched;
  }

  async function wasm(imports, success) {
    var m = await manifest();
    var unlockAll = isUnlockAllActive();
    var canStreamUnlock = !!(unlockAll && m.wasm && m.wasm.sha256 === STREAM_UNLOCK_PATCH.sha256);
    var result = await retry(async function (attempt) {
      await acquire();
      try {
        var r = await wasmResponse(m, undefined, attempt);
        var loaded = 0;
        function onProg(n) {
          loaded += n;
          report('wasm', loaded, m.wasm.size);
        }
        var stream = canStreamUnlock
          ? applyStreamUnlockPatch(r.body, stallMs, onProg, STREAM_UNLOCK_PATCH)
          : watchdogStream(r.body, stallMs, onProg);
        if (!unlockAll || canStreamUnlock) {
          var resp = new Response(stream, {
            headers: { 'Content-Type': 'application/wasm' }
          });
          return await WebAssembly.instantiateStreaming(resp, imports);
        }
        var bytes = await readAllBytes(stream, stallMs, m.wasm.size);
        try {
          patchWasmUnlockAll(bytes);
        } catch (e) {
          console.warn('[gd] unlock-all WASM patch skipped:', e);
        }
        return await WebAssembly.instantiate(bytes, imports);
      } finally {
        release();
      }
    }, undefined, isNetworkError);

    report('wasm', m.wasm.size, m.wasm.size);
    success(result.instance, result.module);
  }

  function fail(e) {
    console.error(e);
    var el = document.getElementById('errOverlay');
    if (el) {
      el.textContent = 'Could not load the game: ' + e.message +
        '. Reload to retry; completed chunks stay cached.';
      el.classList.add('on');
    }
  }

  window.GDAssets = {
    loadScript: async function () {
      var m = await manifest();
      if (m.game && m.game.gameVersion && m.game.steamBuild) {
        var badge = document.getElementById('version');
        if (badge) {
          badge.textContent = 'GD ' + m.game.gameVersion + ' · Steam ' +
            m.game.steamBuild + ' · Port ' + String(m.build || 'dev').slice(0, 8);
          badge.title = 'Port package ' + (m.build || 'dev');
        }
        document.title = 'Geometry Dash ' + m.game.gameVersion + ' · ' + m.game.steamBuild;
      }
      await acquire();
      try {
        var bytes;
        if (typeof DecompressionStream === 'undefined') {
          var response = await fetch('gd_web.js?v=' + version(), { cache: 'force-cache' });
          if (!response.ok) throw new Error('Game script HTTP ' + response.status);
          bytes = await readAllBytes(response.body, stallMs, m.loader && m.loader.size);
        } else {
          var opened = await openGzipStream(m.loader);
          bytes = await readAllBytes(opened.body, stallMs, m.loader && m.loader.size);
          if (opened.cachePut) await opened.cachePut;
        }
        return new TextDecoder('utf-8').decode(bytes);
      } finally {
        release();
      }
    },

    loadData: function (url, size) {
      if (!pending[url]) {
        pending[url] = data(url, size).catch(function (e) {
          delete pending[url];
          fail(e);
          throw e;
        });
      }
      return pending[url].then(function (result) {
        delete pending[url];
        return result;
      });
    },

    loadDataChunks: function (url, size, onChunk) {
      return dataChunks(url, size, onChunk).catch(function (e) {
        fail(e);
        throw e;
      });
    },

    instantiateWasm: function (imports, success) {
      var resolveGate;
      wasmFailed = null;
      wasmDonePromise = new Promise(function (resolve) { resolveGate = resolve; });
      wasm(imports, success).then(
        function () { resolveGate(); },
        function (e) { wasmFailed = e; resolveGate(); fail(e); }
      );
      return {};
    },

    fail: fail
  };
})();