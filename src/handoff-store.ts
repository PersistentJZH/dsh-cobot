import type { DatabaseSync } from 'node:sqlite'
import { createHash, createHmac } from 'node:crypto'
import { StoreError, type Ref } from './store.ts'

export interface Checkout { branch: string | null; commit: string | null }
export interface ProgressNote { text: string; checkSeqs: number[] }
export interface TaskNotes { goal: string; progress: ProgressNote[]; blocker: string; next: string }
export interface Checkpoint { workdir: string; command: string; result: string; failed: boolean; seq: number; turn: number }
export interface HandoffCard {
  id: string
  session: string
  stream: string
  anchor: { seq: number; turn: number } | null
  position: Checkout
  notes: TaskNotes
  checks: Checkpoint[]
  agreements: (Ref & { turn: number })[]
}

export const handoffSchema = `
  DROP TABLE IF EXISTS handoff_inputs;
  DROP TABLE IF EXISTS task_handoffs;
  CREATE TABLE IF NOT EXISTS handoff_receipt_key (id INTEGER PRIMARY KEY CHECK(id=1), secret BLOB NOT NULL);
  INSERT OR IGNORE INTO handoff_receipt_key VALUES(1,randomblob(32));
  CREATE TABLE IF NOT EXISTS handoff_cards (
    domain TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL, saved INTEGER NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0, card TEXT NOT NULL, PRIMARY KEY(domain,id)
  );
  CREATE INDEX IF NOT EXISTS active_handoff_cards ON handoff_cards(domain,archived,saved DESC);
  CREATE TABLE IF NOT EXISTS handoff_card_inputs (
    domain TEXT NOT NULL, session TEXT NOT NULL, stream TEXT NOT NULL, first_seq INTEGER NOT NULL,
    digest TEXT NOT NULL, chars INTEGER NOT NULL, agreements TEXT NOT NULL, id TEXT NOT NULL,
    PRIMARY KEY(domain,session,stream,first_seq,digest),
    FOREIGN KEY(domain,id) REFERENCES handoff_cards(domain,id)
  );
  CREATE TABLE IF NOT EXISTS handoff_ticket_order (
    destination TEXT PRIMARY KEY, issued INTEGER NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS handoff_pending_inputs (
    domain TEXT NOT NULL, session TEXT NOT NULL, stream TEXT NOT NULL, first_seq INTEGER NOT NULL,
    digest TEXT NOT NULL, id TEXT NOT NULL, serial INTEGER NOT NULL, agreements TEXT NOT NULL,
    PRIMARY KEY(domain,session,stream,first_seq,digest),
    FOREIGN KEY(domain,id) REFERENCES handoff_cards(domain,id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS handoff_card_approvals (
    domain TEXT NOT NULL, session TEXT NOT NULL, stream TEXT NOT NULL, first_seq INTEGER NOT NULL,
    digest TEXT NOT NULL, id TEXT NOT NULL, agreements TEXT NOT NULL, generation INTEGER NOT NULL,
    project_generation INTEGER NOT NULL, claimed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(domain,session,stream),
    FOREIGN KEY(domain,id) REFERENCES handoff_cards(domain,id) ON DELETE CASCADE
  );`

const hash = (text: string) => createHash('sha256').update(text).digest('hex')

/** Task cards have a user-selected lifetime and never enter the memory index. */
export class HandoffStore {
  private readonly db: DatabaseSync
  private readonly transaction: <T>(work: () => T) => T
  constructor(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
    this.db = db
    this.transaction = transaction
  }

  save(domain: string, card: HandoffCard) {
    const body = JSON.stringify(card)
    const result = this.db.prepare('INSERT INTO handoff_cards(domain,id,source,saved,card) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING')
      .run(domain, card.id, card.session, Date.now(), body)
    if (!result.changes) {
      const old = this.db.prepare('SELECT card,archived FROM handoff_cards WHERE domain=? AND id=?').get(domain, card.id)
      if (old?.card !== body || old.archived) throw new StoreError('conflict')
    }
  }
  list(domain: string) {
    return this.db.prepare(`SELECT id,source,saved,json_extract(card,'$.notes.goal') AS goal,
      json_extract(card,'$.notes.next') AS next,json_extract(card,'$.position.branch') AS branch
      FROM handoff_cards WHERE domain=? AND archived=0 ORDER BY saved DESC,id`)
      .all(domain) as {id: string; source: string; saved: number; goal: string; next: string; branch: string | null}[]
  }
  count(domain: string, allows: (session: string) => boolean) {
    const rows = this.db.prepare('SELECT source,count(*) AS n FROM handoff_cards WHERE domain=? AND archived=0 GROUP BY source')
    let total = 0
    for (const row of rows.iterate(domain)) if (allows(String(row.source))) total += Number(row.n)
    return total
  }
  read(domain: string, id: string) {
    const row = this.db.prepare('SELECT card FROM handoff_cards WHERE domain=? AND id=? AND archived=0').get(domain, id)
    if (!row) throw new StoreError('not_found')
    return JSON.parse(String(row.card)) as HandoffCard
  }
  delete(domain: string, id: string, allows: (session: string) => boolean) {
    return this.transaction(() => {
      const card = this.db.prepare('SELECT source FROM handoff_cards WHERE domain=? AND id=? AND archived=0').get(domain, id)
      if (!card) return []
      if (!allows(String(card.source))) throw new StoreError('unavailable')
      const inputs = this.db.prepare('DELETE FROM handoff_card_inputs WHERE domain=? AND id=? RETURNING session').all(domain, id)
      inputs.push(...this.db.prepare('DELETE FROM handoff_pending_inputs WHERE domain=? AND id=? RETURNING session').all(domain, id))
      this.db.prepare('DELETE FROM handoff_cards WHERE domain=? AND id=?').run(domain, id)
      return [...new Set(inputs.map(row => String(row.session)))]
    })
  }
  // Two drafts can be loaded before the next session event. Order their
  // tickets independently of the event cursor and RPC response order.
  issueInput(scope: {domain:string; session:string; stream:string; firstSeq:number; id:string},
    digest: string, refs: Ref[], previous: number, authorize: () => void) {
    const {domain, session, stream, firstSeq, id} = scope
    return this.transaction(() => {
      authorize()
      const row = this.db.prepare(`INSERT INTO handoff_ticket_order(destination,issued) VALUES(?,1)
        ON CONFLICT(destination) DO UPDATE SET issued=issued+1 RETURNING issued`)
        .get(hash(JSON.stringify([domain, session, stream])))
      const serial = Number(row!.issued)
      // Renewing this exact draft replaces its pending selection, even if
      // unrelated events advanced the cursor or the new selection is empty.
      this.db.prepare(`DELETE FROM handoff_pending_inputs
        WHERE domain=? AND session=? AND stream=? AND digest=? AND first_seq>?`)
        .run(domain, session, stream, digest, previous)
      // A ticket can explain an omission, but cannot authorize recall or prove receipt.
      if (refs.length) this.db.prepare(`INSERT INTO handoff_pending_inputs(domain,session,stream,first_seq,digest,id,serial,agreements)
        VALUES(?,?,?,?,?,?,?,?)`)
        .run(domain, session, stream, firstSeq, digest, id, serial, JSON.stringify(refs))
      return serial
    })
  }
  unconfirmed(domain: string, session: string, stream: string, previous: number, seq: number, text: string) {
    const row = this.db.prepare(`SELECT h.source,p.agreements FROM handoff_pending_inputs p JOIN handoff_cards h USING(domain,id)
      WHERE p.domain=? AND p.session=? AND p.stream=? AND p.digest=? AND h.archived=0
        AND p.first_seq>? AND p.first_seq<=? ORDER BY p.first_seq DESC LIMIT 1`)
      .get(domain, session, stream, hash(text), previous, seq)
    if (row) return {source:String(row.source), agreements:JSON.parse(String(row.agreements)) as Ref[]}
  }
  signInput(scope: {domain:string; generation:number; session:string; stream:string; firstSeq:number; id:string;
    projectGeneration?:number; serial?:number}, digest: string, refs: Ref[]) {
    // A reconnect may start a new dispatcher. Keep its signing key with this profile's receipt ledger.
    const key = this.db.prepare('SELECT secret FROM handoff_receipt_key WHERE id=1').get()!.secret as Uint8Array
    return createHmac('sha256', key).update(JSON.stringify([scope, digest, refs])).digest('hex')
  }
  confirmInput(domain: string, session: string, stream: string, firstSeq: number, id: string, text: string, agreements: Ref[],
    authorize: () => void, serial: number | undefined, approval?: {generation:number; projectGeneration:number}) {
    this.transaction(() => {
      authorize()
      if (approval) {
        if (serial === undefined) throw new StoreError('handoff_changed')
        const order = this.db.prepare(`UPDATE handoff_ticket_order SET confirmed=?
          WHERE destination=? AND confirmed<=? AND issued>=?`)
          .run(serial, hash(JSON.stringify([domain, session, stream])), serial, serial)
        if (!order.changes) throw new StoreError('handoff_changed')
      }
      const digest = hash(text), refs = JSON.stringify(agreements)
      const inserted = this.db.prepare(`INSERT INTO handoff_card_inputs(domain,session,stream,first_seq,digest,chars,agreements,id)
        SELECT domain,?,?,?,?,?,?,id FROM handoff_cards WHERE domain=? AND id=? AND archived=0
        ON CONFLICT(domain,session,stream,first_seq,digest) DO UPDATE SET id=excluded.id,agreements=excluded.agreements`)
        .run(session, stream, firstSeq, digest, text.length, refs, domain, id)
      if (!inserted.changes) throw new StoreError('not_found')
      if (serial !== undefined) this.db.prepare(`DELETE FROM handoff_pending_inputs
        WHERE domain=? AND session=? AND stream=? AND first_seq=? AND digest=? AND serial=?`)
        .run(domain, session, stream, firstSeq, digest, serial)
      // History repairs never authorize delivery. Only the current composer can
      // issue a one-use approval, and retrying a consumed ticket cannot renew it.
      if (approval) this.db.prepare(`INSERT INTO handoff_card_approvals
        (domain,session,stream,first_seq,digest,id,agreements,generation,project_generation)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(domain,session,stream) DO UPDATE SET
          first_seq=excluded.first_seq,digest=excluded.digest,id=excluded.id,agreements=excluded.agreements,
          generation=excluded.generation,project_generation=excluded.project_generation,claimed=0
        WHERE excluded.first_seq>first_seq OR (excluded.first_seq=first_seq AND claimed=0)`)
        .run(domain, session, stream, firstSeq, digest, id, refs, approval.generation, approval.projectGeneration)
    })
  }
  claimInput(domain: string, session: string, stream: string, text: string, generation: number, projectGeneration: number,
    lastUserSeq: number, nextSeq: number) {
    const row = this.db.prepare(`UPDATE handoff_card_approvals SET claimed=1
      WHERE domain=? AND session=? AND stream=? AND digest=? AND generation=? AND project_generation=?
        AND first_seq>? AND first_seq<=? AND claimed=0 RETURNING id,agreements`)
      .get(domain, session, stream, hash(text), generation, projectGeneration, lastUserSeq, nextSeq)
    if (row) return {id:String(row.id), stream, projectGeneration, agreements:JSON.parse(String(row.agreements)) as Ref[]}
  }
  source(domain: string, id: string) {
    const row = this.db.prepare('SELECT source FROM handoff_cards WHERE domain=? AND id=? AND archived=0').get(domain, id)
    if (row) return String(row.source)
  }
  received(domain: string, session: string, stream: string, seq: number, text: string) {
    const row = this.db.prepare(`SELECT h.id,h.source,json_extract(h.card,'$.notes.goal') AS goal,i.agreements
      FROM handoff_card_inputs i JOIN handoff_cards h USING(domain,id)
      WHERE i.domain=? AND i.session=? AND i.stream=? AND i.first_seq<=? AND i.chars=? AND i.digest=?
      ORDER BY i.first_seq DESC LIMIT 1`).get(domain, session, stream, seq, text.length, hash(text))
    if (row) return {id:String(row.id), source:String(row.source), goal:String(row.goal),
      agreements:JSON.parse(String(row.agreements)) as Ref[]}
  }
}
