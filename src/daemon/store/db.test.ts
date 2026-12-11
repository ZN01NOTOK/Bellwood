// db.ts 的嵌套事务：内层用 SAVEPOINT，内层抛错只撤掉内层自己写的，外层接住后照常提交（不把内层写了一半的带进去）。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase, type Db } from "./db.ts";

let db: Db;

const xs = () => db.all<{ x: number }>("SELECT x FROM t ORDER BY x").map((r) => r.x);

beforeEach(() => {
  db = openDatabase(":memory:");
  db.exec("CREATE TABLE t (x INTEGER)");
});

afterEach(() => {
  db.close();
});

describe("嵌套事务（SAVEPOINT）", () => {
  it("内层抛错被外层接住：内层写了一半的回滚，外层自己的写照常提交", () => {
    db.transaction(() => {
      db.run("INSERT INTO t VALUES (1)");
      try {
        db.transaction(() => {
          db.run("INSERT INTO t VALUES (2)");
          throw new Error("inner boom");
        });
      } catch (error) {
        expect((error as Error).message).toBe("inner boom");
      }
      db.run("INSERT INTO t VALUES (3)");
    });
    expect(xs()).toEqual([1, 3]);
    expect(db.inTransaction).toBe(false);
  });

  it("内层正常返回：随外层一起提交，返回值透传", () => {
    const inner = db.transaction(() => {
      db.run("INSERT INTO t VALUES (1)");
      return db.transaction(() => db.run("INSERT INTO t VALUES (2)").changes);
    });
    expect(inner).toBe(1);
    expect(xs()).toEqual([1, 2]);
  });

  it("内层成功、外层之后抛错：内外一起回滚", () => {
    expect(() =>
      db.transaction(() => {
        db.transaction(() => db.run("INSERT INTO t VALUES (1)"));
        throw new Error("outer boom");
      }),
    ).toThrow("outer boom");
    expect(xs()).toEqual([]);
    expect(db.inTransaction).toBe(false);
  });

  it("三层：最里层失败只撤最里层，中间层接住后继续写，最外层提交", () => {
    db.transaction(() => {
      db.run("INSERT INTO t VALUES (1)");
      db.transaction(() => {
        db.run("INSERT INTO t VALUES (2)");
        try {
          db.transaction(() => {
            db.run("INSERT INTO t VALUES (3)");
            throw new Error("deep");
          });
        } catch {
          // 中间层接住
        }
        db.run("INSERT INTO t VALUES (4)");
      });
    });
    expect(xs()).toEqual([1, 2, 4]);
  });

  it("内层回滚后 savepoint 已释放：同一层再开内层事务照常提交，不残留在栈上", () => {
    db.transaction(() => {
      for (const x of [1, 2, 3]) {
        try {
          db.transaction(() => {
            db.run("INSERT INTO t VALUES (?)", x);
            if (x === 2) throw new Error("skip 2");
          });
        } catch {
          // 只跳过 2
        }
      }
    });
    expect(xs()).toEqual([1, 3]);
    // 栈上没残留：再开一个外层事务、内层失败、外层回滚，库里不多不少
    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO t VALUES (9)");
        throw new Error("rollback all");
      }),
    ).toThrow("rollback all");
    expect(xs()).toEqual([1, 3]);
    expect(db.inTransaction).toBe(false);
  });

  it("回调返回 Promise（在事务里 await）：拒绝并回滚，不让异步写混进同步事务", () => {
    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO t VALUES (1)");
        return Promise.resolve();
      }),
    ).toThrow(/同步/);
    expect(xs()).toEqual([]);
    expect(db.inTransaction).toBe(false);
    db.transaction(() => {
      db.run("INSERT INTO t VALUES (5)");
      expect(() => db.transaction(async () => undefined)).toThrow(/同步/);
      db.run("INSERT INTO t VALUES (6)");
    });
    expect(xs()).toEqual([5, 6]);
  });
});

describe("拒写超出 JS 安全整数范围的整数", () => {
  const unsafe = 2 ** 53;

  it("number 2^53：写入抛错、不落库，整张表仍可读", () => {
    db.run("INSERT INTO t VALUES (1)");
    expect(() => db.run("INSERT INTO t VALUES (?)", unsafe)).toThrow(/safe integer range/);
    expect(xs()).toEqual([1]);
  });

  it("bigint 超出安全范围同样抛错，范围内的 bigint 和边界值照常写入读出", () => {
    expect(() => db.run("INSERT INTO t VALUES (?)", 2n ** 53n)).toThrow(RangeError);
    expect(() => db.run("INSERT INTO t VALUES (?)", -(2n ** 53n))).toThrow(RangeError);
    db.run("INSERT INTO t VALUES (?)", 7n);
    db.run("INSERT INTO t VALUES (?)", Number.MAX_SAFE_INTEGER);
    db.run("INSERT INTO t VALUES (?)", BigInt(Number.MIN_SAFE_INTEGER));
    expect(xs()).toEqual([Number.MIN_SAFE_INTEGER, 7, Number.MAX_SAFE_INTEGER]);
  });

  it("小数、NaN、Infinity 不属于整数，不被误伤", () => {
    db.exec("CREATE TABLE f (v)");
    for (const v of [1.5, 1e-7, Number.NaN, Number.POSITIVE_INFINITY]) db.run("INSERT INTO f VALUES (?)", v);
    expect(db.all("SELECT v FROM f")).toHaveLength(4);
  });

  it("RETURNING 走 get/all 同样被拦：不能绕过 run 写进去", () => {
    expect(() => db.get("INSERT INTO t VALUES (?) RETURNING x", unsafe)).toThrow(/safe integer range/);
    expect(() => db.all("UPDATE t SET x = ? RETURNING x", unsafe)).toThrow(/safe integer range/);
    expect(xs()).toEqual([]);
  });

  it("纯 SELECT 带超范围参数不拦：只是查不到", () => {
    db.run("INSERT INTO t VALUES (1)");
    expect(db.all("SELECT x FROM t WHERE x < ?", unsafe)).toEqual([{ x: 1 }]);
    expect(db.get("SELECT x FROM t WHERE x > ?", unsafe)).toBeUndefined();
    expect(db.all("-- c\n  select x from t where x = ?", 2n ** 60n)).toEqual([]);
    expect(db.all("WITH c AS (SELECT x FROM t) SELECT x FROM c WHERE x > ?", unsafe)).toEqual([]);
  });

  it("以 WITH 开头的写语句经 get/all 同样被拦", () => {
    expect(() => db.all("WITH c AS (SELECT ? AS v) INSERT INTO t SELECT v FROM c RETURNING x", unsafe)).toThrow(/safe integer range/);
    expect(() => db.get("WITH c AS (SELECT 1) UPDATE t SET x = ? RETURNING x", unsafe)).toThrow(/safe integer range/);
    expect(() => db.all("REPLACE INTO t VALUES (?) RETURNING x", unsafe)).toThrow(/safe integer range/);
    expect(() => db.all("DELETE FROM t WHERE x < ? RETURNING x", unsafe)).toThrow(/safe integer range/);
    expect(xs()).toEqual([]);
  });

  it("事务里抛错整体回滚，之前的写入撤销，表仍可读", () => {
    expect(() =>
      db.transaction(() => {
        db.run("INSERT INTO t VALUES (1)");
        db.run("INSERT INTO t VALUES (?)", unsafe);
      }),
    ).toThrow(/safe integer range/);
    expect(db.inTransaction).toBe(false);
    expect(xs()).toEqual([]);
  });

  it("报错写明哪个参数、哪条 SQL 和怎么改", () => {
    expect(() => db.run("INSERT INTO t VALUES (?)", unsafe)).toThrow(
      /Refusing to write integer 9007199254740992 \(parameter 1 of "INSERT INTO t VALUES \(\?\)"\).*Clamp the value or store it as TEXT/,
    );
  });
});
