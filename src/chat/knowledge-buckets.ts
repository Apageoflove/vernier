/** Deterministic multi-probe cosine buckets. SQLite stores only derived keys, never extra copies of source text or vectors. */
import type { DatabaseSync } from 'node:sqlite';
import { kernelFor } from './native-kernel.ts';

const native = kernelFor('index');
let cached: {width: number; project: (rows: readonly Float32Array[]) => Uint32Array} | undefined;

function projectBatch(rows: readonly Float32Array[]) {
  const width = rows[0]?.length ?? 0;
  if (!native || width > 65536 || rows.some(row => row.length !== width)) return rows.map(projectSingle);
  if (!cached || cached.width !== width) {
    const plan = new native.SearchIndex(width);
    cached = {width,project: batch => plan.project(batch)};
  }
  const values = cached.project(rows);
  return rows.map((_,index) => {
    const keys: [number,number,number][] = [];
    for (let band=0;band<bands;band++) {
      const offset=(index*bands+band)*3;
      keys.push([values[offset]!,values[offset+1]!,values[offset+2]!]);
    }
    return keys;
  });
}

const bands = 6, bits = 10;
const exactLimit = 192, perProbe = 24;
let matrix = new Float32Array();

/** A fixed seed, iteration order and dimension define revision 1. Changing them requires a new revision. */
function planes(dimensions:number) {
  const size = dimensions * bands * bits;
  if (matrix.length !== size) {
    matrix = new Float32Array(size);
    let state = 0x74d2ec59;
    for (let i=0;i<size;i++) {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      matrix[i] = state / 0x80000000;
    }
  }
  return matrix;
}

/** Each table probes its primary signature and flips either of the two least certain signs. */
export function projections(vector:Float32Array): [number,number,number][] {
  return native ? projectBatch([vector])[0]! : projectSingle(vector);
}

function projectSingle(vector:Float32Array): [number,number,number][] {
  let norm=0;
  for (const v of vector) norm+=v*v;
  if (!Number.isFinite(norm) || norm < 1e-12) throw Error('Invalid bucket vector');
  const weights = planes(vector.length);
  const groups:[number,number,number][] = [];
  let position = 0;
  for (let band=0;band<bands;band++) {
    let key=0;
    const distances:number[]=[];
    for (let bit=0;bit<bits;bit++) {
      let dot=0;
      for (let j=0;j<vector.length;j++) dot+=vector[j]!*weights[position++]!;
      if (dot>=0) key|=1<<bit;
      distances.push(Math.abs(dot));
    }
    const order = distances.map((_,i)=>i).sort((a,b)=>distances[a]!-distances[b]! || a-b);
    groups.push([key,key^(1<<order[0]!),key^(1<<order[1]!)]);
  }
  return groups;
}

type Key = {section_id:string; document_id:string; slot:number};
type Model = {id:string; dimensions:number};
type Address = {id:string; document_id:string};

/** Install the derived index in the catalog upgrade transaction. Old payloads are queued, never read at startup. */
export function openBuckets(db:DatabaseSync) {
  if (!db.prepare('PRAGMA table_info(sections)').all().some(row=>row.name==='bucket_revision')) {
    db.exec('ALTER TABLE sections ADD COLUMN bucket_revision INTEGER NOT NULL DEFAULT 0');
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS knowledge_buckets(
      section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
      slot INTEGER NOT NULL, band INTEGER NOT NULL, signature INTEGER NOT NULL,
      document_id TEXT NOT NULL, model TEXT NOT NULL,
      PRIMARY KEY(section_id,slot,band)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS knowledge_probe ON knowledge_buckets(model,band,signature,document_id);
    CREATE INDEX IF NOT EXISTS knowledge_small ON knowledge_buckets(model,document_id) WHERE band=0;
    CREATE INDEX IF NOT EXISTS knowledge_model_queue ON sections(document_id,vector_model);
    CREATE INDEX IF NOT EXISTS knowledge_backfill ON sections(vector_model,document_id)
      WHERE bucket_revision=0 AND vector_model IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS knowledge_reset_vector AFTER UPDATE OF vector_model,embedding ON sections BEGIN
      DELETE FROM knowledge_buckets WHERE section_id=NEW.id;
      UPDATE sections SET bucket_revision=0 WHERE id=NEW.id;
    END;
  `);
  // Edits outside the regular replace transaction must invalidate all siblings of a changed window.
  for (const action of ['INSERT','UPDATE','DELETE']) {
    const ref = action==='INSERT' ? 'NEW' : 'OLD';
    db.exec(`CREATE TRIGGER IF NOT EXISTS knowledge_reset_window_${action} AFTER ${action} ON knowledge_windows
      WHEN (SELECT bucket_revision FROM sections WHERE id=${ref}.section_id)=1 BEGIN
        DELETE FROM knowledge_buckets WHERE section_id=${ref}.section_id;
        UPDATE sections SET bucket_revision=0 WHERE id=${ref}.section_id;
      END;`);
  }
  const remove=db.prepare('DELETE FROM knowledge_buckets WHERE section_id=?');
  const insert=db.prepare('INSERT INTO knowledge_buckets(section_id,slot,band,signature,document_id,model) VALUES(?,?,?,?,?,?)');
  const publish=db.prepare('UPDATE sections SET bucket_revision=1 WHERE id=?');

  /** Slot -1 denotes the intact section. Split windows use their actual UTF-16 start offsets, including zero. */
  function replace(part:Address,model:Model,windows:readonly {slot:number;vector:Float32Array}[],prepared?:number[][]) {
    if (!db.isTransaction || !windows.length || windows.length>32) throw Error('Invalid bucket write');
    remove.run(part.id);
    const projected = prepared ?? projectBatch(windows.map(window => window.vector)).map(row=>row.map(group=>group[0]));
    for (const [index,{slot}] of windows.entries()) {
      for (const [band,signature] of projected[index]!.entries()) {
        insert.run(part.id,slot,band,signature,part.document_id,model.id);
      }
    }
    publish.run(part.id);
  }
  // ACL membership is checked inside every probe, before LIMIT. Foreign keys cannot crowd out a visible hit.
  const selected = 'document_id IN (SELECT value FROM json_each(?))';
  const columns = 'document_id,section_id,slot';
  const sample = db.prepare(`SELECT ${columns} FROM knowledge_buckets INDEXED BY knowledge_small
    WHERE band=0 AND model=? AND ${selected} LIMIT ?`);
  const probe = db.prepare(`SELECT ${columns} FROM knowledge_buckets INDEXED BY knowledge_probe
    WHERE model=? AND band=? AND signature=? AND ${selected} LIMIT ?`);
  const literal = db.prepare(`SELECT ${columns} FROM knowledge_buckets
    WHERE band=0 AND model=? AND ${selected} AND section_id IN (SELECT value FROM json_each(?)) LIMIT ?`);
  /** Select only keys here. Large catalogs have at most 3 views × 6 bands × 3 probes × 24 rows. */
  function shortlist(ids:string,model:Model,views:readonly Float32Array[],exact?:readonly string[]) {
    if (exact) return literal.all(model.id,ids,JSON.stringify(exact),exactLimit) as unknown as Key[];
    const small = sample.all(model.id,ids,exactLimit+1) as unknown as Key[];
    if (small.length<=exactLimit) return small;
    const votes = new Map<string,{key:Key;score:number}>();
    const seen = new Set<number>();
    for (const projection of projectBatch(views.slice(0,3))) {
      for (const [band,signatures] of projection.entries()) {
        for (const [distance,signature] of signatures.entries()) {
          const address = (band<<bits) | signature;
          if (seen.has(address)) continue;
          seen.add(address);
          const hits = probe.all(model.id,band,signature,ids,perProbe) as unknown as Key[];
          // Favor independent collisions and rare buckets over repeated generic boilerplate.
          const weight = (distance===0 ? 2 : 1) / Math.sqrt(1+hits.length);
          for (const key of hits) {
            const handle = key.section_id+':'+key.slot;
            const row = votes.get(handle) ?? {key,score:0};
            row.score+=weight;
            votes.set(handle,row);
          }
        }
      }
    }
    // A small query-independent reference sample keeps the relative confidence floor meaningful.
    const winners = [...votes.values()].sort((a,b)=>b.score-a.score).slice(0,exactLimit-32);
    const unique = new Map(winners.map(({key})=>[key.section_id+':'+key.slot,key]));
    for (const key of small.slice(0,32)) unique.set(key.section_id+':'+key.slot,key);
    return [...unique.values()];
  }

  const read = db.prepare(`SELECT s.id,s.document_id,s.heading_path,w.start_offset,w.end_offset,
      coalesce(w.embedding,s.embedding) AS vector
    FROM sections s JOIN documents d ON d.id=s.document_id
    LEFT JOIN knowledge_windows w ON w.section_id=s.id AND w.start_offset=?1
    WHERE s.id=?2 AND s.document_id=?3 AND s.vector_model=?4 AND s.bucket_revision=1
      AND s.version=d.version AND d.active=1 AND d.deleted=0 AND d.source_error=0
      AND (?1=-1 OR w.section_id IS NOT NULL)`);
  /** The payload lookup is always a single current section/window by key, including for tiny catalogs. */
  function* candidates(ids:string,model:Model,views:readonly Float32Array[],exact?:readonly string[]) {
    for (const key of shortlist(ids,model,views,exact)) {
      const row = read.get({'1':key.slot,'2':key.section_id,'3':key.document_id,'4':model.id});
      if (row) yield row;
    }
  }
  const queue = db.prepare(`SELECT s.id,s.document_id,s.end_offset-s.start_offset AS size FROM sections s INDEXED BY knowledge_backfill
    JOIN documents d ON d.id=s.document_id
    WHERE s.bucket_revision=0 AND s.vector_model=? AND s.document_id IN (SELECT value FROM json_each(?))
      AND s.version=d.version AND d.active=1 AND d.source_error=0 AND d.deleted=0 LIMIT ?`);
  const windows = db.prepare(`SELECT start_offset,end_offset,length(embedding) AS bytes FROM knowledge_windows
    WHERE section_id=? ORDER BY start_offset LIMIT 33`);
  const payloads = db.prepare(`SELECT w.start_offset,coalesce(w.embedding,s.embedding) AS vector
    FROM sections s LEFT JOIN knowledge_windows w ON s.id=w.section_id
    WHERE s.id=? AND s.vector_model=? ORDER BY w.start_offset LIMIT 32`);
  const invalidate=db.prepare('UPDATE sections SET vector_model=NULL WHERE id=?');

  /** Detect incomplete upgrades by a partial index without walking the vector table. */
  function pending(ids:string,model:Model) {
    return Boolean(queue.get(model.id,ids,1));
  }

  /** Migrate whole sections atomically. A corrupt section returns to normal encoding on the next index pass. */
  function migrate(ids:string,model:Model) {
    if (!db.isTransaction) throw Error('Bucket migration needs a transaction');
    let remaining=32;
    for (const item of queue.all(model.id,ids,16)) {
      if (typeof item.id!=='string' || typeof item.document_id!=='string') continue;
      const metadata=windows.all(item.id);
      // Only the first window may inherit the section payload. Other NULLs mean a broken index.
      if (metadata.length===1 || metadata.length>32 || metadata.some((w,i)=>typeof w.start_offset!=='number' || typeof w.end_offset!=='number'
        || !Number.isSafeInteger(w.start_offset) || !Number.isSafeInteger(w.end_offset) || w.start_offset<0 || w.end_offset<=w.start_offset
        || typeof item.size!=='number' || w.end_offset>item.size || (i===0 ? w.bytes!==null : w.bytes!==model.dimensions*4))) {
        invalidate.run(item.id);
        continue;
      }
      const size=metadata.length || 1;
      if (size>remaining) break;
      remaining-=size;
      const batch:{slot:number;vector:Float32Array}[]=[];
      for (const row of payloads.all(item.id,model.id)) {
        const bytes=row.vector;
        if (!(bytes instanceof Uint8Array) || bytes.byteLength!==model.dimensions*4) break;
        const view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
        const vector=Float32Array.from({length:model.dimensions},(_,i)=>view.getFloat32(i*4,true));
        const square=vector.reduce((sum,x)=>sum+x*x,0);
        if (!Number.isFinite(square) || Math.abs(square-1)>0.001) break;
        batch.push({slot:typeof row.start_offset==='number' ? row.start_offset : -1,vector});
      }
      if (batch.length!==size) invalidate.run(item.id);
      else replace({id:item.id,document_id:item.document_id},model,batch);
    }
  }
  return {replace,candidates,migrate,pending};
}
