/**
 * 向量工具（thought.md v2.4 步 4）：embed + 归一化 + 点积。
 *
 * embedding：本机 ollama，模型 bge-m3（1024 维），**走 OpenAI 兼容端点
 * `/v1/embeddings`**（与 vision 同一条路、同一套 baseUrl 拼法）。原生
 * `/api/embed` 本机 CUDA 崩，禁用（v2.1 实测）。返回向量做 L2 归一化，
 * 点积即 cosine。
 *
 * **无持久向量索引**：SQLite 无原生向量扩展，点积仍在应用层算；每次相似度
 * 检索由 retrieve.mjs 从 `thoughts.embedding` 列按需解码候选池向量，算完即弃，
 * 不在应用内存里保留任何 qq 级向量缓存。
 */

export const DEFAULT_EMBED = {
  enabled: true,
  model: 'bge-m3',
  baseUrl: 'http://127.0.0.1:11434/v1',
  /** bge-m3 输出维度；换模型时只改这里 + embedding_model 列（混模即失效） */
  dim: 1024,
};

/** L2 归一化（返回新向量）。零向量原样返回（避免除 0）。 */
export function normalize(vec) {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i] * vec[i];
  const norm = Math.sqrt(sum);
  if (!norm) return vec;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

/** 点积。两输入都应已归一化（此时点积 = cosine）。 */
export function dot(a, b) {
  const n = Math.min(a.length, b.length);
  let s = 0;
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

/**
 * 调 /v1/embeddings 生成归一化向量。失败返回 null（调用方留 embedding=NULL，
 * 维护任务按 idx_thoughts_pending 重算），绝不抛进主链路。
 * @param {string} text
 * @param {{model:string, baseUrl:string, fetchImpl?:Function}} opts
 * @returns {Promise<Float32Array|null>}
 */
export async function embedText(text, { model, baseUrl, fetchImpl } = {}) {
  const doFetch = fetchImpl || fetch;
  try {
    const res = await doFetch(`${baseUrl}/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: text }),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const arr = data?.data?.[0]?.embedding; // OpenAI 响应形状：data[0].embedding
    if (!Array.isArray(arr) || arr.length === 0) throw new Error('embedding 字段缺失');
    return normalize(Float32Array.from(arr));
  } catch {
    return null;
  }
}
