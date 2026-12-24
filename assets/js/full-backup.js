// Full local backup: export every record of the app's IndexedDB (RPHubDB) plus the small localStorage keys
// into one JSON file, and restore it after clearing the local data.
// Format: { type: 'rp-hub-full-backup', version: 1, exportedAt, build: {...}, records: [...], local: {...} }
// Each record: { key: string | Array, value: any }  (keys use the same shape as in the object store)
(function () {
    const DB_NAME = 'RPHubDB';
    const STORE_NAME = 'store';
    const BACKUP_TYPE = 'rp-hub-full-backup';
    const BACKUP_VERSION = 1;
    const LIST_PREFIXES = ['rp_hub_chat_', 'rp_hub_classic_memories_'];
    const MODERN_LIST_PREFIXES = ['rp_hub_chat_', 'rp_hub_classic_memories_'];
    // localStorage keys that belong to the app (not theme-only browser settings we can skip)
    const LOCAL_KEYS = ['rphub-appearance', 'rphub-build-seen'];

    const openDB = () => new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME);
        request.onupgradeneeded = () => {
            if (!request.result.objectStoreNames.contains(STORE_NAME)) request.result.createObjectStore(STORE_NAME);
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('无法打开数据库'));
    });

    // 列表型键：主键是字符串，但实际内容按 [key, n] 分页存放（见 data-services.js 的 prepareListSave/dbGetFrom）。
    // 导出时要把分页拼回完整数组，否则恢复出来的聊天会只剩一个 header。
    const isListKey = (key) => typeof key === 'string'
        && (key.startsWith('rp_hub_chat_') || key.startsWith('rp_hub_classic_memories_') || key === 'rp_hub_token_usage_history');

    // 把 [key, 0] 的 header 和 [key, 1..] 的分页 rows 拼回完整数组（与 data-services.js dbGetFrom 的逻辑一致）。
    const assembleList = (key, scalarValue, pg) => {
        if (!pg || !Array.isArray(scalarValue)) return scalarValue;
        const parts = Object.keys(pg).filter(k => k !== '0').map(k => pg[k]).filter(Boolean);
        if (!parts.length) return scalarValue;
        if (key === 'rp_hub_token_usage_history') {
            const head = Array.isArray(pg['0']) ? pg['0'] : scalarValue;
            return parts.flatMap(p => Array.isArray(p) ? p : []).concat(head || []);
        }
        const whole = scalarValue.slice();
        if (Array.isArray(pg['0'])) whole.length = pg['0'].length;
        for (const part of parts) {
            if (!part || !Array.isArray(part.rows)) continue;
            const start = Number(part.start) || 0;
            part.rows.forEach((row, i) => { whole[start + i] = row; });
        }
        return whole;
    };

    // 用游标把整个 store 读一遍（不调用 getAll(range)：在某些 WebView 里 getAll + 复合键会静默不回调）。
    const dumpStore = (db) => new Promise((resolve, reject) => {
        const store = db.transaction(STORE_NAME, 'readonly').objectStore(STORE_NAME);
        const scalars = new Map();      // 字符串键 → 值
        const pages = new Map();        // 字符串键 → { 0: header, n: {start, rows} }
        const req = store.openCursor();
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) {
                try {
                    const out = [];
                    for (const [key, value] of scalars) {
                        out.push({ key, value: isListKey(key) ? assembleList(key, value, pages.get(key)) : value });
                    }
                    resolve(out);
                } catch (e) { reject(e); }
                return;
            }
            const key = cursor.key;
            const value = cursor.value;
            if (Array.isArray(key)) {
                const base = key[0];
                if (typeof base === 'string') {
                    if (!pages.has(base)) pages.set(base, {});
                    pages.get(base)[key[1]] = value;
                }
            } else if (typeof key === 'string') {
                scalars.set(key, value);
            }
            cursor.continue();
        };
    });

    const clearStore = (db) => new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.clear();
        req.onerror = () => reject(req.error);
        req.onsuccess = () => resolve();
        tx.onerror = () => reject(tx.error);
    });

    const writeRecords = (db, records) => new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        let pending = records.length;
        if (!pending) { resolve(); return; }
        let failed = null;
        for (const record of records) {
            try {
                const req = store.put(record.value, record.key);
                req.onerror = (event) => { failed ||= event.target.error; };
                req.onsuccess = () => { pending--; if (!pending) resolve(); };
            } catch (e) {
                failed = e; pending--;
                if (!pending) reject(failed);
            }
        }
        tx.oncomplete = () => { if (!failed) resolve(); else reject(failed); };
        tx.onerror = () => reject(tx.error || failed);
        tx.onabort = () => reject(tx.error || failed || new Error('导入事务被中止'));
    });

    const readLocal = () => {
        const out = {};
        for (const k of LOCAL_KEYS) {
            try { const v = localStorage.getItem(k); if (v !== null) out[k] = v; } catch (_) {}
        }
        // 也带上 AI 角色工坊的索引（active_index）
        try { const v = localStorage.getItem('ai_chargen_active_index'); if (v !== null) out['ai_chargen_active_index'] = v; } catch (_) {}
        return out;
    };

    const exportAll = async () => {
        const db = await openDB();
        try {
            const records = await dumpStore(db);
            const local = readLocal();
            return {
                type: BACKUP_TYPE,
                version: BACKUP_VERSION,
                exportedAt: new Date().toISOString(),
                recordCount: records.length,
                build: document.querySelector('meta[name="rphub-build"]')?.content || '',
                records,
                local
            };
        } finally {
            try { db.close(); } catch (_) {}
        }
    };

    const importAll = async (payload, { onProgress } = {}) => {
        if (!payload || payload.type !== BACKUP_TYPE) throw new Error('不是 RP Hub 的全量备份文件');
        if (Number(payload.version) !== BACKUP_VERSION) throw new Error(`不支持的备份版本：${payload.version}`);
        if (!Array.isArray(payload.records)) throw new Error('备份文件缺少数据记录');
        // 校验：keys 只能是字符串（或字符串数组的首元素是字符串），值不能是 undefined
        for (const r of payload.records) {
            if (!r || !('key' in r)) throw new Error('备份数据格式不正确');
            if (Array.isArray(r.key) && typeof r.key[0] !== 'string') throw new Error('备份数据键格式不正确');
        }
        onProgress?.({ label: '正在清空本地数据', percent: 10 });
        const db = await openDB();
        try {
            await clearStore(db);
            onProgress?.({ label: '正在写入数据', percent: 40 });
            await writeRecords(db, payload.records);
            onProgress?.({ label: '正在恢复本地设置', percent: 90 });
            const local = payload.local && typeof payload.local === 'object' ? payload.local : {};
            for (const [k, v] of Object.entries(local)) {
                try { localStorage.setItem(k, String(v)); } catch (_) {}
            }
            onProgress?.({ label: '完成', percent: 100 });
            return { count: payload.records.length };
        } finally {
            try { db.close(); } catch (_) {}
        }
    };

    window.RPHubFullBackup = Object.freeze({ exportAll, importAll, BACKUP_TYPE, BACKUP_VERSION });
})();
