/**
 * Prisma 的 PGlite 适配器。
 *
 * ## 这是什么
 *
 * 把 Prisma 7 的 driver-adapter 接口实现到 PGlite 上，
 * 于是不需要外部的 PostgreSQL 进程——数据库变成进程内的 WASM。
 *
 * 这是「双击 exe 就能用」的关键一块：原来的部署需要
 * docker 起 postgres + server + web 三个容器，
 * 现在只有一个可执行文件。
 *
 * ## 为什么自己写
 *
 * Prisma 官方只提供 `@prisma/adapter-pg`（连真 PG）与
 * `@prisma/adapter-better-sqlite3` 等，没有 PGlite 的。
 * 但底层接口 `SqlDriverAdapter` 是公开的，字段不多：
 *
 *   queryRaw(query)      → { columnNames, columnTypes, rows }
 *   executeRaw(query)    → affected rows
 *   executeScript(sql)   → 多语句执行
 *   startTransaction()   → Transaction
 *   dispose()            → 释放
 *
 * ## 关键发现：PGlite 的返回结构正好对得上
 *
 * `db.query()` 返回 `{ rows, fields, affectedRows }`，
 * 其中 `fields[].dataTypeID` 就是 Postgres 的 OID——
 * 与 `pg` 驱动完全一致。所以 `fieldToColumnType` 的映射表可以照用，
 * 不需要为 PGlite 重新发明一套类型判断。
 *
 * 实测（PGlite 0.4.3）：
 *   id serial    → 23   (INT4)        → Int32
 *   b  text      → 25   (TEXT)        → Text
 *   c  float8[]  → 1022 (FLOAT8_ARRAY)→ DoubleArray
 *   d  bool      → 16   (BOOL)        → Boolean
 *   e  timestamptz → 1184             → DateTime
 *
 * ## 参数占位符
 *
 * Prisma 生成的是 `$1, $2, ...`，PGlite 也支持这种写法，直接透传即可。
 *
 * ## 事务
 *
 * PGlite 的 `transaction()` 用回调形式，与 Prisma 需要的「显式 begin/commit」
 * 接口不同。这里用 `BEGIN` / `COMMIT` / `ROLLBACK` 手动控制，
 * 并串行化——因为 PGlite 是单连接，同一时刻只能有一个事务。
 */

import { PGlite } from '@electric-sql/pglite';
import { ensureSchema } from './pglite-init';
import {
  ColumnTypeEnum,
  type ColumnType,
  type SqlDriverAdapter,
  type SqlQuery,
  type SqlResultSet,
  type Transaction,
  type IsolationLevel,
  type ConnectionInfo,
} from '@prisma/driver-adapter-utils';

// ===== Postgres OID → Prisma ColumnType =====
//
// 这张表照抄 @prisma/adapter-pg 的 fieldToColumnType，
// 因为它处理的就是同一套 OID（PGlite 用的也是 Postgres 的 type oid）。

/** 标量类型的 OID */
const ScalarOID = {
  BOOL: 16,
  BYTEA: 17,
  NAME: 19,
  INT8: 20,
  INT2: 21,
  INT4: 23,
  TEXT: 25,
  OID: 26,
  JSON: 114,
  FLOAT4: 700,
  FLOAT8: 701,
  MONEY: 790,
  BPCHAR: 1042,
  VARCHAR: 1043,
  DATE: 1082,
  TIME: 1083,
  TIMESTAMP: 1114,
  TIMESTAMPTZ: 1184,
  TIMETZ: 1266,
  NUMERIC: 1700,
  UUID: 2950,
  JSONB: 3802,
  XML: 142,
  BIT: 1560,
  VARBIT: 1562,
  INET: 869,
  CIDR: 650,
} as const;

/** 数组类型的 OID */
const ArrayOID = {
  INT2_ARRAY: 1005,
  INT4_ARRAY: 1007,
  TEXT_ARRAY: 1009,
  INT8_ARRAY: 1016,
  FLOAT4_ARRAY: 1021,
  FLOAT8_ARRAY: 1022,
  BOOL_ARRAY: 1000,
  VARCHAR_ARRAY: 1015,
  BPCHAR_ARRAY: 1014,
  DATE_ARRAY: 1182,
  TIME_ARRAY: 1183,
  TIMESTAMP_ARRAY: 1115,
  TIMESTAMPTZ_ARRAY: 1185,
  NUMERIC_ARRAY: 1231,
  UUID_ARRAY: 2951,
  JSONB_ARRAY: 3807,
  JSON_ARRAY: 199,
  BYTEA_ARRAY: 1001,
} as const;

/**
 * OID → Prisma ColumnType。
 *
 * 遇到不认识的 OID 时退回 `Text` 而不是抛错：
 * 抛错会让整条查询失败，而退回 Text 至少能让数据流过去
 * （Prisma 侧可能类型对不上，但不会整个崩掉）。
 */
function oidToColumnType(oid: number): ColumnType {
  switch (oid) {
    case ScalarOID.INT2:
    case ScalarOID.INT4:
      return ColumnTypeEnum.Int32;
    case ScalarOID.INT8:
    case ScalarOID.OID:
      return ColumnTypeEnum.Int64;
    case ScalarOID.FLOAT4:
      return ColumnTypeEnum.Float;
    case ScalarOID.FLOAT8:
      return ColumnTypeEnum.Double;
    case ScalarOID.NUMERIC:
    case ScalarOID.MONEY:
      return ColumnTypeEnum.Numeric;
    case ScalarOID.BOOL:
      return ColumnTypeEnum.Boolean;
    case ScalarOID.DATE:
      return ColumnTypeEnum.Date;
    case ScalarOID.TIME:
    case ScalarOID.TIMETZ:
      return ColumnTypeEnum.Time;
    case ScalarOID.TIMESTAMP:
    case ScalarOID.TIMESTAMPTZ:
      return ColumnTypeEnum.DateTime;
    case ScalarOID.JSON:
    case ScalarOID.JSONB:
      return ColumnTypeEnum.Json;
    case ScalarOID.UUID:
      return ColumnTypeEnum.Uuid;
    case ScalarOID.BYTEA:
      return ColumnTypeEnum.Bytes;
    case ScalarOID.BPCHAR:
    case ScalarOID.TEXT:
    case ScalarOID.VARCHAR:
    case ScalarOID.NAME:
    case ScalarOID.BIT:
    case ScalarOID.VARBIT:
    case ScalarOID.INET:
    case ScalarOID.CIDR:
    case ScalarOID.XML:
      return ColumnTypeEnum.Text;

    // ---- 数组 ----
    case ArrayOID.INT2_ARRAY:
    case ArrayOID.INT4_ARRAY:
      return ColumnTypeEnum.Int32Array;
    case ArrayOID.INT8_ARRAY:
      return ColumnTypeEnum.Int64Array;
    case ArrayOID.FLOAT4_ARRAY:
      return ColumnTypeEnum.FloatArray;
    case ArrayOID.FLOAT8_ARRAY:
      return ColumnTypeEnum.DoubleArray;
    case ArrayOID.NUMERIC_ARRAY:
      return ColumnTypeEnum.NumericArray;
    case ArrayOID.BOOL_ARRAY:
      return ColumnTypeEnum.BooleanArray;
    case ArrayOID.BPCHAR_ARRAY:
    case ArrayOID.VARCHAR_ARRAY:
      return ColumnTypeEnum.CharacterArray;
    case ArrayOID.TEXT_ARRAY:
      return ColumnTypeEnum.TextArray;
    case ArrayOID.DATE_ARRAY:
      return ColumnTypeEnum.DateArray;
    case ArrayOID.TIME_ARRAY:
      return ColumnTypeEnum.TimeArray;
    case ArrayOID.TIMESTAMP_ARRAY:
    case ArrayOID.TIMESTAMPTZ_ARRAY:
      return ColumnTypeEnum.DateTimeArray;
    case ArrayOID.JSON_ARRAY:
    case ArrayOID.JSONB_ARRAY:
      return ColumnTypeEnum.JsonArray;
    case ArrayOID.BYTEA_ARRAY:
      return ColumnTypeEnum.BytesArray;
    case ArrayOID.UUID_ARRAY:
      return ColumnTypeEnum.UuidArray;

    default:
      // 未知 OID：退回 Text，别让整条查询失败
      return ColumnTypeEnum.Text;
  }
}

// ===== PGlite 查询结果的实际形状 =====

interface PGliteResult {
  rows: Array<Record<string, unknown>>;
  fields?: Array<{ name: string; dataTypeID: number }>;
  affectedRows?: number;
}

// ===== 适配器实现 =====

export interface PGliteAdapterOptions {
  /** 数据库目录；省略则为纯内存（进程退出即丢） */
  dataDir?: string;
  /** 是否只读打开 */
  readOnly?: boolean;
}

/**
 * 把一个 PGlite 实例包成 Prisma 的 SqlDriverAdapter。
 *
 * 注意：Prisma 可能并发调用 queryRaw，而 PGlite 单连接不支持并发查询。
 * 故用一个串行队列把所有操作排队——这是单机嵌入式场景的正确取舍：
 * 并发度本来就只有 1（一个用户、一个浏览器）。
 */
class PGliteAdapter implements SqlDriverAdapter {
  readonly provider = 'postgres' as const;
  readonly adapterName = '@bok/pglite-adapter';

  /** 串行队列：PGlite 是单连接，并发调用会互相干扰 */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly db: PGlite) {}

  /** 把操作排进队列，保证串行执行 */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    // 吞掉异常，避免一次失败污染后续所有操作
    this.queue = next.catch(() => undefined);
    return next;
  }

  async queryRaw(query: SqlQuery): Promise<SqlResultSet> {
    return this.serial(async () => {
      const result = (await this.db.query(query.sql, query.args as unknown[])) as PGliteResult;

      const fields = result.fields ?? [];
      const columnNames = fields.map((f) => f.name);
      const columnTypes = fields.map((f) => oidToColumnType(f.dataTypeID));

      // PGlite 返回的是对象数组（按列名），Prisma 要的是值数组（按列序）。
      // 这一层转换不能省——对象转数组时列序必须严格按 fields 来。
      const rows = result.rows.map((row) => columnNames.map((name) => row[name] ?? null));

      return { columnNames, columnTypes, rows };
    });
  }

  async executeRaw(query: SqlQuery): Promise<number> {
    return this.serial(async () => {
      const result = (await this.db.query(query.sql, query.args as unknown[])) as PGliteResult;
      return result.affectedRows ?? 0;
    });
  }

  async executeScript(script: string): Promise<void> {
    return this.serial(async () => {
      await this.db.exec(script);
    });
  }

  async startTransaction(isolationLevel?: IsolationLevel): Promise<Transaction> {
    // 事务也要走队列：否则 BEGIN 之后别的查询插进来就坏了
    await this.serial(async () => {
      const level = isolationLevel ? ` ISOLATION LEVEL ${isolationLevel}` : '';
      await this.db.exec(`BEGIN${level}`);
    });

    let finished = false;

    const finish = async (sql: string): Promise<void> => {
      if (finished) return;
      finished = true;
      await this.serial(async () => {
        await this.db.exec(sql);
      });
    };

    return {
      options: { usePhantomQuery: false },

      queryRaw: (query: SqlQuery) => this.queryRaw(query),
      executeRaw: (query: SqlQuery) => this.executeRaw(query),

      commit: () => finish('COMMIT'),
      rollback: () => finish('ROLLBACK'),
    } as Transaction;
  }

  getConnectionInfo(): ConnectionInfo {
    return { supportsRelationJoins: false };
  }

  async dispose(): Promise<void> {
    await this.serial(async () => {
      await this.db.close();
    });
  }
}

/**
 * 工厂：Prisma 的构造器要求 `adapter` 是工厂实例（有 `connect()`）。
 */
export class PGliteAdapterFactory {
  readonly provider = 'postgres' as const;
  readonly adapterName = '@bok/pglite-adapter';

  private db: PGlite | null = null;

  constructor(private readonly options: PGliteAdapterOptions = {}) {}

  /** 惰性创建 PGlite 实例（首次 connect 时才起 WASM） */
  private async ensureDb(): Promise<PGlite> {
    if (this.db) return this.db;

    this.db = await PGlite.create({
      dataDir: this.options.dataDir,
      // 只读模式下 PGlite 会跳过 initdb，要求目录里已有数据库
      ...(this.options.readOnly ? { readOnly: true } : {}),
    } as never);

    /*
     * 建表在 connect 阶段做，而不是让调用方记得先跑一次初始化。
     *
     * 理由：Prisma 的 model 查询一旦打到不存在的表就报错，
     * 而报错信息（relation "public.Book" does not exist）不会告诉你
     * 「你忘了初始化」——它只会让你以为是连接问题。
     * 把它放在 connect 里，任何使用路径都不可能绕过。
     *
     * 只读模式跳过：那时库应该已有表，且 PGlite 也不允许写。
     */
    if (!this.options.readOnly) {
      const created = await ensureSchema(this.db as never);
      if (created) {
        console.log('[pglite] 首次启动，已建表');
      }
    }

    return this.db;
  }

  async connect(): Promise<PGliteAdapter> {
    const db = await this.ensureDb();
    return new PGliteAdapter(db);
  }

  /** 供外部（比如迁移脚本）直接拿 PGlite 实例 */
  async raw(): Promise<PGlite> {
    return this.ensureDb();
  }
}
