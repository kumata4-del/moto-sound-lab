import { ENGINES } from '../types.ts'
import type { Clip, Engine } from '../types.ts'

/** 比べる基準として取っておく録音 */
export interface Base {
  clip: Clip
  engine: Engine
  octave: number
  title: string
  at: number
}
/** ディスクに置く形。波形だけ 16 ビット整数にして半分の大きさにする */
type Packed = Omit<Base, 'clip'> & { clip: Omit<Clip, 'pcm'> & { pcm: Int16Array } }

/** ディスクに置けなかった基準。ページを閉じるまで持つ */
let memory: Base | null = null

export function pack(record: Base): Packed {
  const { clip } = record
  const pcm = new Int16Array(clip.pcm.length)
  for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(Math.max(-1, Math.min(1, clip.pcm[i])) * 32767)
  return { ...record, clip: { ...clip, pcm } }
}

/** ディスクから戻ったものを確かめて組み立てる。欠けや壊れがあれば null */
export function unpack(value: unknown): Base | null {
  const { clip, engine, octave, title, at } = (value ?? {}) as Partial<Packed>
  if (!(clip?.pcm instanceof Int16Array) || !clip.pcm.length || typeof clip.name !== 'string' || typeof clip.rate !== 'number') return null
  // AudioBuffer が受け取れる範囲
  if (!(clip.rate >= 8000 && clip.rate <= 96000)) return null
  if (!engine || !ENGINES.some((e) => e.kind === engine.kind) || (engine.stroke !== 2 && engine.stroke !== 4)) return null
  if (!Number.isFinite(octave) || typeof title !== 'string' || !Number.isFinite(at)) return null
  const pcm = new Float32Array(clip.pcm)
  for (let i = 0; i < pcm.length; i++) pcm[i] /= 32767
  return { clip: { name: clip.name, rate: clip.rate, pcm }, engine, octave: octave!, title, at: at! }
}

async function disk<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const open = indexedDB.open('moto-sound-lab', 1)
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    open.onupgradeneeded = () => open.result.createObjectStore('base')
    open.onsuccess = () => resolve(open.result)
    open.onerror = () => reject(open.error)
  })
  try {
    const tx = db.transaction('base', mode)
    const request = work(tx.objectStore('base'))
    // 容量不足は request ではなく、確定のときに分かる
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve()
      tx.onabort = () => reject(tx.error)
    })
    return request.result
  } finally {
    db.close()
  }
}

/** false なら、このページを閉じるまでしか残らない */
export async function saveBase(record: Base): Promise<boolean> {
  try {
    await disk('readwrite', (store) => store.put(pack(record), 'base'))
    memory = null
    return true
  } catch {
    memory = record
    return false
  }
}

export async function loadBase(): Promise<Base | null> {
  if (memory) return memory
  try {
    return unpack(await disk('readonly', (store) => store.get('base')))
  } catch {
    return null
  }
}

export async function clearBase(): Promise<void> {
  memory = null
  try {
    await disk('readwrite', (store) => store.delete('base'))
  } catch {
    // 使えない環境には、もともと残っていない
  }
}
