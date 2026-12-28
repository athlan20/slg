// AISLG-367：把幂等建表脚本拆成单条 SQL，逐条提交。
// 多语句 simple query 会被 PostgreSQL 放进同一个隐式事务，ALTER/CREATE INDEX 会同时占住
// accounts、cities 等多张表的锁；与运行中请求（先锁 cities 行、再读 accounts）互等即成死锁。
// 拆分只影响建表语句的事务边界，脚本里的每条语句本身幂等；Dollar quote 内的函数体与注释不拆。

export function splitSqlStatements(script: string): string[] {
  const statements: string[] = [];
  let buffer = '';
  let hasCode = false;
  let i = 0;
  const n = script.length;

  const flush = (): void => {
    if (hasCode) {
      const statement = buffer.trim();
      if (statement) {
        statements.push(statement);
      }
    }
    buffer = '';
    hasCode = false;
  };

  while (i < n) {
    const ch = script[i];
    const next = script[i + 1];

    if (ch === '-' && next === '-') {
      const newline = script.indexOf('\n', i + 2);
      const end = newline === -1 ? n : newline + 1;
      buffer += script.slice(i, end);
      i = end;
      continue;
    }

    if (ch === '/' && next === '*') {
      let depth = 1;
      let j = i + 2;
      while (j < n && depth > 0) {
        if (script[j] === '/' && script[j + 1] === '*') {
          depth += 1;
          j += 2;
        } else if (script[j] === '*' && script[j + 1] === '/') {
          depth -= 1;
          j += 2;
        } else {
          j += 1;
        }
      }
      buffer += script.slice(i, j);
      i = j;
      continue;
    }

    if (ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (script[j] === "'") {
          if (script[j + 1] === "'") {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      buffer += script.slice(i, j);
      hasCode = true;
      i = j;
      continue;
    }

    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (script[j] === '"') {
          if (script[j + 1] === '"') {
            j += 2;
            continue;
          }
          j += 1;
          break;
        }
        j += 1;
      }
      buffer += script.slice(i, j);
      hasCode = true;
      i = j;
      continue;
    }

    if (ch === '$') {
      const match = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(script.slice(i));
      if (match) {
        const tag = match[0];
        const close = script.indexOf(tag, i + tag.length);
        const end = close === -1 ? n : close + tag.length;
        buffer += script.slice(i, end);
        hasCode = true;
        i = end;
        continue;
      }
    }

    if (ch === ';') {
      buffer += ch;
      flush();
      i += 1;
      continue;
    }

    if (!/\s/.test(ch)) {
      hasCode = true;
    }
    buffer += ch;
    i += 1;
  }

  flush();
  return statements;
}
