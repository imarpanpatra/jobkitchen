/**
 * An in-memory stand-in for the slice of Firestore this app actually uses.
 *
 * The Firestore emulator needs a JDK, which turns "clone and run the tests"
 * into "clone, install Java, start an emulator, then run the tests". This
 * double keeps the suite dependency-free while still exercising the real write
 * path — `setDb()` in store/firestore.ts is the seam it plugs into.
 *
 * It implements only what the code calls, and throws loudly on anything else,
 * so it can never quietly diverge from the real client by pretending to support
 * an operation it does not.
 */

import type { Firestore } from '@google-cloud/firestore';

type Doc = Record<string, unknown>;

export interface Snapshot {
  id: string;
  exists: boolean;
  data(): Doc | undefined;
}

function snapshotOf(id: string, value: Doc | undefined): Snapshot {
  return { id, exists: value !== undefined, data: () => (value ? structuredClone(value) : undefined) };
}

export class FakeFirestore {
  /** collection name -> document id -> document */
  readonly store = new Map<string, Map<string, Doc>>();

  /** Every write issued, so tests can assert that a re-run wrote nothing. */
  writes: Array<{ collection: string; id: string }> = [];

  private bucket(name: string): Map<string, Doc> {
    let found = this.store.get(name);
    if (!found) {
      found = new Map();
      this.store.set(name, found);
    }
    return found;
  }

  resetWrites(): void {
    this.writes = [];
  }

  countIn(collection: string): number {
    return this.bucket(collection).size;
  }

  collection(name: string): FakeCollection {
    return new FakeCollection(this, name);
  }

  async getAll(...refs: FakeDocRef[]): Promise<Snapshot[]> {
    return refs.map((ref) => snapshotOf(ref.id, this.bucket(ref.collectionName).get(ref.id)));
  }

  bulkWriter(): FakeBulkWriter {
    return new FakeBulkWriter(this);
  }

  /** Used by the repo's write helpers. */
  write(collection: string, id: string, data: Doc, merge: boolean): void {
    const bucket = this.bucket(collection);
    const prior = merge ? (bucket.get(id) ?? {}) : {};
    bucket.set(id, { ...prior, ...structuredClone(data) });
    this.writes.push({ collection, id });
  }

  delete(collection: string, id: string): void {
    this.bucket(collection).delete(id);
  }

  read(collection: string, id: string): Doc | undefined {
    return this.bucket(collection).get(id);
  }

  all(collection: string): Array<{ id: string; value: Doc }> {
    return [...this.bucket(collection).entries()].map(([id, value]) => ({ id, value }));
  }

  /** Present the double as the real type at the single seam that accepts it. */
  asFirestore(): Firestore {
    return this as unknown as Firestore;
  }
}

class FakeCollection {
  constructor(
    private readonly db: FakeFirestore,
    readonly name: string,
  ) {}

  doc(id: string): FakeDocRef {
    return new FakeDocRef(this.db, this.name, id);
  }

  where(field: string, op: string, value: unknown): FakeQuery {
    if (op !== '==') throw new Error(`FakeFirestore supports only "==" queries, got "${op}"`);
    return new FakeQuery(this.db, this.name, [{ field, value }]);
  }

  orderBy(field: string): FakeQuery {
    return new FakeQuery(this.db, this.name, []).orderBy(field);
  }

  limit(n: number): FakeQuery {
    return new FakeQuery(this.db, this.name, []).limit(n);
  }

  async add(data: Doc): Promise<FakeDocRef> {
    const id = `auto_${Math.random().toString(36).slice(2, 12)}`;
    this.db.write(this.name, id, data, false);
    return new FakeDocRef(this.db, this.name, id);
  }

  async get(): Promise<QuerySnapshot> {
    return new FakeQuery(this.db, this.name, []).get();
  }
}

class FakeDocRef {
  constructor(
    private readonly db: FakeFirestore,
    readonly collectionName: string,
    readonly id: string,
  ) {}

  async get(): Promise<Snapshot> {
    return snapshotOf(this.id, this.db.read(this.collectionName, this.id));
  }

  async set(data: Doc, options?: { merge?: boolean }): Promise<void> {
    this.db.write(this.collectionName, this.id, data, options?.merge === true);
  }

  async delete(): Promise<void> {
    this.db.delete(this.collectionName, this.id);
  }
}

interface QuerySnapshot {
  docs: Array<{ id: string; data(): Doc }>;
  empty: boolean;
  size: number;
}

class FakeQuery {
  private order: string | null = null;
  private max: number | null = null;
  private after: string | null = null;

  constructor(
    private readonly db: FakeFirestore,
    private readonly collectionName: string,
    private readonly filters: Array<{ field: string; value: unknown }>,
  ) {}

  where(field: string, op: string, value: unknown): FakeQuery {
    if (op !== '==') throw new Error(`FakeFirestore supports only "==" queries, got "${op}"`);
    this.filters.push({ field, value });
    return this;
  }

  orderBy(field: string): FakeQuery {
    this.order = field;
    return this;
  }

  limit(n: number): FakeQuery {
    this.max = n;
    return this;
  }

  startAfter(cursor: { id: string }): FakeQuery {
    this.after = cursor.id;
    return this;
  }

  async get(): Promise<QuerySnapshot> {
    let rows = this.db.all(this.collectionName).filter((row) => this.filters.every((f) => row.value[f.field] === f.value));

    if (this.order) {
      const field = this.order;
      rows.sort((a, b) => String(a.value[field] ?? '').localeCompare(String(b.value[field] ?? '')));
    }

    if (this.after) {
      const index = rows.findIndex((row) => row.id === this.after);
      if (index >= 0) rows = rows.slice(index + 1);
    }

    if (this.max !== null) rows = rows.slice(0, this.max);

    const docs = rows.map((row) => ({ id: row.id, data: () => structuredClone(row.value) }));
    return { docs, empty: docs.length === 0, size: docs.length };
  }
}

class FakeBulkWriter {
  private readonly queued: Array<() => void> = [];

  constructor(private readonly db: FakeFirestore) {}

  set(ref: FakeDocRef, data: Doc, options?: { merge?: boolean }): Promise<void> {
    this.queued.push(() => this.db.write(ref.collectionName, ref.id, data, options?.merge === true));
    return Promise.resolve();
  }

  async close(): Promise<void> {
    for (const run of this.queued) run();
    this.queued.length = 0;
  }
}
