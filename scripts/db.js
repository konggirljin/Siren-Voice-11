// scripts/db.js
import { getSirenSettings } from "./settings.js";

const DB_NAME = "SirenVoiceDB";
const STORE_NAME = "TTS_History";
const DB_VERSION = 4;
const AMBIENCE_STORE_NAME = "AMBIENCE_Cache"; // 👈 [新增] Ambience 专属存储库名

/** @type {Map<string, Object[]>} cache of getTtsHistory results keyed by chatId */
const ttsHistoryCache = new Map();

function invalidateTtsCache() {
  ttsHistoryCache.clear();
}

/**
 * 初始化并打开数据库
 */
function openDB() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, {
          keyPath: "id",
        });
        store.createIndex("timestamp", "timestamp", { unique: false });
      }

      // 👇 [新增] 创建 Ambience 专属库，用 url 作为主键，完美防跨层重复！
      if (!db.objectStoreNames.contains(AMBIENCE_STORE_NAME)) {
        const ambienceStore = db.createObjectStore(AMBIENCE_STORE_NAME, {
          keyPath: "url",
        });
        ambienceStore.createIndex("timestamp", "timestamp", {
          unique: false,
        });
      }

      const ttsStore = event.target.transaction.objectStore(STORE_NAME);
      if (ttsStore && !ttsStore.indexNames.contains("chatId")) {
        ttsStore.createIndex("chatId", "chatId", { unique: false });
      }
    };

    request.onsuccess = (event) => resolve(event.target.result);
    request.onerror = (event) => reject(event.target.error);
  });
}

/**
 * 添加一条 TTS 记录到数据库
 * @param {Object} record - 包含 provider, char, text, floor, audioBlob, chatId 的对象
 */
export async function addTtsRecord(record) {
  try {
    const db = await openDB();
    const settings = getSirenSettings();
    const maxLimit = settings?.tts?.history_length ?? 30;

    // 🌟 核心修复 1：将 Blob 降维转换成 ArrayBuffer，彻底解决手机端存取错乱 Bug
    let bufferToStore = record.audioBlob;
    let mimeType = "audio/mpeg"; // 默认兜底
    if (record.audioBlob instanceof Blob) {
      bufferToStore = await record.audioBlob.arrayBuffer();
      mimeType = record.audioBlob.type;
    }

    const newRecord = {
      id: Date.now().toString() + Math.random().toString(36).substring(2, 6),
      timestamp: Date.now(),
      isFavorite: false,
      chatId: record.chatId || "default",
      ...record,
      audioBlob: bufferToStore,
      mimeType: mimeType,
    };

    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);
    await new Promise((resolve, reject) => {
      const addReq = store.add(newRecord);
      addReq.onsuccess = () => resolve();
      addReq.onerror = (e) => reject(e.target.error);
    });

    if (maxLimit > 0) {
      await enforceHistoryLimit(db, maxLimit);
    }
    invalidateTtsCache();
  } catch (err) {
    console.error("[Siren Voice] 💾 写入 IndexedDB 失败:", err);
  }
}

/**
 * 获取特定聊天窗口的 TTS 历史记录
 * @param {string} chatId - 聊天窗口 ID
 */
export async function getTtsHistory(chatId) {
  try {
    if (ttsHistoryCache.has(chatId)) {
      return ttsHistoryCache.get(chatId);
    }
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, "readonly");
      const store = transaction.objectStore(STORE_NAME);
      let request;
      let usedIndex = true;
      try {
        request = store.index("chatId").getAll(IDBKeyRange.only(chatId));
      } catch {
        request = store.getAll();
        usedIndex = false;
      }
      request.onsuccess = () => {
        const raw = request.result;
        const results = (usedIndex ? raw : raw.filter((r) => r.chatId === chatId))
          .sort((a, b) => b.timestamp - a.timestamp)
          .map((r) => {
            if (r.audioBlob instanceof ArrayBuffer) {
              r.audioBlob = new Blob([r.audioBlob], {
                type: r.mimeType || "audio/mpeg",
              });
            }
            return r;
          });
        ttsHistoryCache.set(chatId, results);
        resolve(results);
      };
      request.onerror = (e) => reject(e.target.error);
    });
  } catch (err) {
    return [];
  }
}

/**
 * 维持数据库数量不超过设定限制（🚨 核心修改：忽略收藏项）
 */
async function enforceHistoryLimit(db, maxLimit) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE_NAME, "readwrite");
    const store = transaction.objectStore(STORE_NAME);

    // 获取所有记录来过滤
    const request = store.getAll();

    request.onsuccess = () => {
      const records = request.result;
      // 👇 过滤出【未收藏】的记录，并按时间从小到大（最旧在前）排序
      const unFavRecords = records
        .filter((r) => !r.isFavorite)
        .sort((a, b) => a.timestamp - b.timestamp);

      // 如果未收藏的记录超过了限制
      if (unFavRecords.length > maxLimit) {
        const deleteCount = unFavRecords.length - maxLimit;
        for (let i = 0; i < deleteCount; i++) {
          store.delete(unFavRecords[i].id);
        }
      }
      resolve();
    };
    request.onerror = (e) => reject(e.target.error);
  });
}

/**
 * 👇 [新增] 删除单条记录
 */
export async function deleteTtsRecord(id) {
  try {
    const db = await openDB();
    const result = await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, "readwrite");
      const store = transaction.objectStore(STORE_NAME);
      const request = store.delete(id);
      request.onsuccess = () => resolve();
      request.onerror = (e) => reject(e.target.error);
    });
    invalidateTtsCache();
    return result;
  } catch (err) {
    console.error("[Siren Voice] 💾 删除记录失败:", err);
  }
}

/**
 * 👇 [新增] 切换收藏状态
 */
export async function toggleFavoriteTtsRecord(id, isFavorite) {
  try {
    const db = await openDB();
    const result = await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, "readwrite");
      const store = transaction.objectStore(STORE_NAME);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const data = getReq.result;
        if (data) {
          data.isFavorite = isFavorite; // 更新字段
          const putReq = store.put(data);
          putReq.onsuccess = () => resolve();
          putReq.onerror = (e) => reject(e.target.error);
        } else {
          resolve();
        }
      };
      getReq.onerror = (e) => reject(e.target.error);
    });
    invalidateTtsCache();
    return result;
  } catch (err) {
    console.error("[Siren Voice] 💾 切换收藏状态失败:", err);
  }
}

/**
 * 清空历史记录 (这里也修改一下，保留被收藏的)
 */
export async function clearTtsHistory() {
  try {
    const db = await openDB();
    const result = await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, "readwrite");
      const store = transaction.objectStore(STORE_NAME);
      const request = store.getAll();

      request.onsuccess = () => {
        const records = request.result;
        records.forEach((r) => {
          if (!r.isFavorite) store.delete(r.id);
        });
        resolve();
      };
      request.onerror = (e) => reject(e.target.error);
    });
    invalidateTtsCache();
    return result;
  } catch (err) {
    console.error("[Siren Voice] 💾 清空 IndexedDB 失败:", err);
  }
}

/**
 * 查找特定条件的最新的 TTS 缓存记录 (用于点击直接播放)
 * @param {string} chatId - 当前聊天窗口 ID
 * @param {string|number} floor - 消息楼层 ID
 * @param {string} char - 角色名
 * @param {string} text - 语音文本
 * @param {string} mood - 情绪 (新增)
 * @param {string} detail - 情绪细节 (新增)
 */
export async function findExactTtsRecord(
  chatId,
  floor,
  char,
  text,
  mood = "",
  detail = "",
) {
  try {
    const history = await getTtsHistory(chatId);
    const match = history.find(
      (r) =>
        String(r.floor) === String(floor) &&
        r.char === char &&
        r.text === text &&
        (r.mood || "") === mood &&
        (r.detail || "") === detail,
    );

    if (match) {
      // 🌟 核心修复 2：如果拿出来的是 ArrayBuffer，就在内存里当场捏成 Blob 还给调度器
      if (match.audioBlob instanceof ArrayBuffer) {
        match.audioBlob = new Blob([match.audioBlob], {
          type: match.mimeType || "audio/mpeg",
        });
      }
      return match;
    }
    return null;
  } catch (err) {
    console.error("[Siren Voice] 💾 查找精确 TTS 缓存失败:", err);
    return null;
  }
}

/**
 * 👇 [新增] 获取 Ambience 缓存
 * 在 ambience_logic.js 播放前调用，命中则直接用 Blob，并顺手更新一下活跃时间戳
 */
export async function getAmbienceRecord(url) {
  try {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const transaction = db.transaction(AMBIENCE_STORE_NAME, "readwrite"); // 使用 readwrite 以便顺手更新时间
      const store = transaction.objectStore(AMBIENCE_STORE_NAME);
      const request = store.get(url);

      request.onsuccess = () => {
        const record = request.result;
        if (record) {
          // 如果被读取了，就更新时间戳，防止被 LRU 误杀
          record.timestamp = Date.now();
          store.put(record);
        }
        resolve(record);
      };
      request.onerror = (e) => reject(e.target.error);
    });
  } catch (err) {
    console.error("[Siren Voice] 💾 读取 Ambience 缓存失败:", err);
    return null;
  }
}

/**
 * 👇 [新增] 保存 Ambience 缓存，并自动触发 LRU 清理
 */
export async function saveAmbienceRecord(url, audioBlob) {
  try {
    const db = await openDB();
    const MAX_AMBIENCE_CACHE = 20; // 👈 设定最大缓存数量，超过则淘汰最旧的

    const record = {
      url: url,
      audioBlob: audioBlob,
      timestamp: Date.now(), // 存入时打上时间戳
    };

    await new Promise((resolve, reject) => {
      const transaction = db.transaction(AMBIENCE_STORE_NAME, "readwrite");
      const store = transaction.objectStore(AMBIENCE_STORE_NAME);
      // 使用 put：如果存在同样的 url，会自动覆盖并更新 Blob 和 timestamp
      const request = store.put(record);
      request.onsuccess = () => resolve();
      request.onerror = (e) => reject(e.target.error);
    });

    // 保存完毕后，触发容量检测
    await enforceAmbienceLimit(db, MAX_AMBIENCE_CACHE);
  } catch (err) {
    console.error("[Siren Voice] 💾 写入 Ambience 缓存失败:", err);
  }
}

/**
 * 👇 [新增] Ambience 容量限制清理逻辑
 */
async function enforceAmbienceLimit(db, maxLimit) {
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(AMBIENCE_STORE_NAME, "readwrite");
    const store = transaction.objectStore(AMBIENCE_STORE_NAME);
    const request = store.getAll();

    request.onsuccess = () => {
      const records = request.result;

      // 如果数量超标，则按时间从小到大排序 (旧 -> 新)
      if (records.length > maxLimit) {
        records.sort((a, b) => a.timestamp - b.timestamp);

        const deleteCount = records.length - maxLimit;
        for (let i = 0; i < deleteCount; i++) {
          store.delete(records[i].url);
          console.log(
            `[Siren Voice] 🗑️ Ambience 缓存超过 ${maxLimit} 首，已自动清理最旧音频`,
          );
        }
      }
      resolve();
    };
    request.onerror = (e) => reject(e.target.error);
  });
}
